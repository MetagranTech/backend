'use strict';

process.env.NODE_ENV = 'test';

const http = require('http');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const config = require('../src/config');
const { connectDb, disconnectDb } = require('../src/db');
const { connectFinanceDb, disconnectFinanceDb, getFinanceConnection } = require('../src/financeDb');
const { getFinanceModels } = require('../src/models/financeModels');
const User = require('../src/models/User');
const financeService = require('../src/services/financeService');
const cloudinaryService = require('../src/services/cloudinaryService');
const { app } = require('../server');

let server;
let baseUrl;
let passed = 0;
let failed = 0;

function check(name, cond, details = '') {
  if (cond) {
    passed += 1;
    console.log(`PASS: ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL: ${name}${details ? ` — ${details}` : ''}`);
  }
}

async function request(method, reqPath, token, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const data = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      url,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      res => {
        let raw = '';
        res.on('data', chunk => (raw += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : {} });
          } catch {
            resolve({ status: res.statusCode, raw });
          }
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function multipartUpload(reqPath, token, fieldName, fileName, contentType, buffer) {
  return new Promise((resolve, reject) => {
    const boundary = '----HomeStepInTestBoundary7MA4YWxkTrZu0gW';
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: ${contentType}\r\n\r\n`,
      'utf8'
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([head, buffer, tail]);
    const url = new URL(reqPath, baseUrl);
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      res => {
        let raw = '';
        res.on('data', chunk => (raw += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : {} });
          } catch {
            resolve({ status: res.statusCode, raw });
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function run() {
  await connectDb();
  await connectFinanceDb();
  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const hash = await bcrypt.hash('Password123!', 10);
  const ts = Date.now();
  const admin = await User.create({
    customId: `ADM_FLEX_${ts}`,
    name: 'Admin Flex',
    email: `adm.flex.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'admin',
    adminRole: 'SUPER_ADMIN',
    status: 'active',
    emailVerified: true,
  });
  const partner = await User.create({
    customId: `WRK_FLEX_${ts}`,
    employeeId: '921',
    name: 'Partner Flex',
    email: `wrk.flex.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'worker',
    status: 'active',
    kycStatus: 'approved',
    emailVerified: true,
  });

  const adminToken = jwt.sign({ sub: String(admin._id), role: 'admin', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const partnerToken = jwt.sign({ sub: String(partner._id), role: 'worker', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });

  await financeService.enqueueCodCollectionEvent({
    booking: { customId: `BK_FLEX_${ts}`, providerId: partner.customId, service: 'Plumbing', priceNum: 2000, category: 'Plumbing' },
    collectedBy: partner.customId,
    collectedAt: new Date(),
  });
  await financeService.processFinanceOutbox();
  const sum0 = await request('GET', '/api/partner/finance/summary', partnerToken);
  const initialDue = Number(sum0.data?.outstandingCommission || 0);

  // Case 4: Neither UTR nor Screenshot -> rejected (400)
  const neitherRes = await request('POST', '/api/partner/finance/settlements', partnerToken, {
    amount: 50,
    paymentMethod: 'GPAY',
    notes: 'Missing both proof fields',
  });
  check(
    'Case 4. Neither UTR nor Screenshot -> rejected (400)',
    neitherRes.status === 400 &&
      String(neitherRes.data?.error || '').includes('Provide at least one payment proof')
  );

  // Case 1: UTR only (no screenshot) -> accepted & Admin confirms without Cloudinary upload
  const utrOnlyRes = await request('POST', '/api/partner/finance/settlements', partnerToken, {
    amount: 50,
    paymentMethod: 'GPAY',
    utrReference: `UTRONLY_${ts}`,
    notes: 'Paid via GPay UTR only',
  });
  const sid1 = utrOnlyRes.data?.settlement?.settlementId;
  const sumAfterSubmit1 = await request('GET', '/api/partner/finance/summary', partnerToken);
  const conf1 = await request('POST', `/api/admin/finance/partners/${encodeURIComponent(partner.customId)}/settlements/${sid1}/confirm`, adminToken, {});
  const conf1Dup = await request('POST', `/api/admin/finance/partners/${encodeURIComponent(partner.customId)}/settlements/${sid1}/confirm`, adminToken, {});
  const sumAfterConf1 = await request('GET', '/api/partner/finance/summary', partnerToken);
  check(
    'Case 1. UTR only -> accepted as PENDING, Admin confirms without Cloudinary, deducts once, duplicate prevented',
    (utrOnlyRes.status === 200 || utrOnlyRes.status === 201) &&
      utrOnlyRes.data?.settlement?.status === 'PENDING' &&
      sumAfterSubmit1.data?.outstandingCommission === initialDue &&
      conf1.status === 200 &&
      conf1.data?.settlement?.status === 'APPROVED' &&
      conf1Dup.status === 200 &&
      conf1Dup.data?.alreadyConfirmed === true &&
      sumAfterConf1.data?.outstandingCommission === initialDue - 50
  );

  // Mock Cloudinary for Cases 2 & 3
  process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
  process.env.CLOUDINARY_API_KEY = '1234567890';
  process.env.CLOUDINARY_API_SECRET = 'secret123';
  const origUploadStream = cloudinaryService.cloudinary.uploader.upload_stream;
  const samplePngDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  cloudinaryService.cloudinary.uploader.upload_stream = (opts, cb) => {
    const { Writable } = require('stream');
    return new Writable({
      write(_chunk, _enc, next) { next(); },
      final(next) {
        cb(null, {
          secure_url: `https://res.cloudinary.com/test-cloud/image/upload/v1/${opts.folder}/${opts.public_id}.png`,
          public_id: `${opts.folder}/${opts.public_id}`,
          resource_type: 'image',
          folder: opts.folder,
        });
        next();
      },
    });
  };

  try {
    // Multipart Upload Validation Tests: valid PNG, invalid magic bytes, oversized (>8MB), unauth
    const validPngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const upOk = await multipartUpload('/api/partner/finance/settlements/upload-proof', partnerToken, 'screenshot', 'proof.png', 'image/png', validPngBuf);
    const upBadType = await multipartUpload('/api/partner/finance/settlements/upload-proof', partnerToken, 'screenshot', 'fake.png', 'image/png', Buffer.from('NOT_A_REAL_PNG_FILE'));
    const upOversized = await multipartUpload('/api/partner/finance/settlements/upload-proof', partnerToken, 'screenshot', 'huge.png', 'image/png', Buffer.alloc(8 * 1024 * 1024 + 100, 0));
    const upUnauth = await multipartUpload('/api/partner/finance/settlements/upload-proof', null, 'screenshot', 'proof.png', 'image/png', validPngBuf);
    check(
      'Multipart upload: valid PNG succeeds, invalid magic bytes (400), >8MB (400), unauth (401)',
      upOk.status === 200 &&
        String(upOk.data?.secureUrl || '').startsWith('https://res.cloudinary.com/') &&
        String(upOk.data?.publicId || '').startsWith('homestepin/payment-proofs/') &&
        upBadType.status === 400 &&
        upOversized.status === 400 &&
        upUnauth.status === 401
    );

    // Case 2: Screenshot only (no UTR) -> accepted & Admin confirms with Cloudinary upload
    const ssOnlyRes = await request('POST', '/api/partner/finance/settlements', partnerToken, {
      amount: 40,
      paymentMethod: 'GPAY',
      paymentProofUrl: samplePngDataUri,
      notes: 'Paid via GPay screenshot only',
    });
    const sid2 = ssOnlyRes.data?.settlement?.settlementId;
    const conf2 = await request('POST', `/api/admin/finance/partners/${encodeURIComponent(partner.customId)}/settlements/${sid2}/confirm`, adminToken, {});
    const sumAfterConf2 = await request('GET', '/api/partner/finance/summary', partnerToken);
    check(
      'Case 2. Screenshot only -> accepted as PENDING, Admin confirms with Cloudinary upload, deducts once',
      (ssOnlyRes.status === 200 || ssOnlyRes.status === 201) &&
        ssOnlyRes.data?.settlement?.utrReference === '' &&
        conf2.status === 200 &&
        conf2.data?.settlement?.proofStorageStatus === 'CLOUDINARY_STORED' &&
        String(conf2.data?.settlement?.paymentProofUrl || '').startsWith('https://res.cloudinary.com/') &&
        sumAfterConf2.data?.outstandingCommission === initialDue - 90
    );

    // Case 3: Both UTR and Screenshot -> accepted & Admin confirms preserving both
    const bothRes = await request('POST', '/api/partner/finance/settlements', partnerToken, {
      amount: 30,
      paymentMethod: 'UPI',
      utrReference: `UTRBOTH_${ts}`,
      paymentProofUrl: samplePngDataUri,
      notes: 'Paid via UPI with both UTR and screenshot',
    });
    const sid3 = bothRes.data?.settlement?.settlementId;
    const conf3 = await request('POST', `/api/admin/finance/partners/${encodeURIComponent(partner.customId)}/settlements/${sid3}/confirm`, adminToken, {});
    const models = getFinanceModels(getFinanceConnection());
    const ledgerCount = await models.FinancialLedger.countDocuments({
      partnerId: partner.customId,
      entryType: 'COMMISSION_PAYMENT_UPI',
    });
    const sumAfterConf3 = await request('GET', '/api/partner/finance/summary', partnerToken);
    check(
      'Case 3. Both UTR & Screenshot -> accepted, Admin confirms with Cloudinary, preserves both & 3 ledger entries',
      (bothRes.status === 200 || bothRes.status === 201) &&
        conf3.status === 200 &&
        conf3.data?.settlement?.utrReference === `UTRBOTH_${ts}` &&
        conf3.data?.settlement?.proofStorageStatus === 'CLOUDINARY_STORED' &&
        ledgerCount === 3 &&
        sumAfterConf3.data?.outstandingCommission === initialDue - 120
    );
  } finally {
    cloudinaryService.cloudinary.uploader.upload_stream = origUploadStream;
  }

  await new Promise(resolve => server.close(resolve));
  await disconnectFinanceDb();
  await disconnectDb();

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(async err => {
  console.error('FATAL TEST ERROR:', err);
  try {
    if (server) await new Promise(resolve => server.close(resolve));
    await disconnectFinanceDb();
    await disconnectDb();
  } catch {}
  process.exit(1);
});
