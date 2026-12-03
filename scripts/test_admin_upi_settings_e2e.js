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
    customId: `ADM_UPI_${ts}`,
    name: 'Admin UPI',
    email: `adm.upi.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'admin',
    adminRole: 'SUPER_ADMIN',
    status: 'active',
    emailVerified: true,
  });
  const partner = await User.create({
    customId: `WRK_UPI_${ts}`,
    employeeId: '911',
    name: 'Partner UPI',
    email: `wrk.upi.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'worker',
    status: 'active',
    kycStatus: 'approved',
    emailVerified: true,
  });
  const customer = await User.create({
    customId: `CUST_UPI_${ts}`,
    name: 'Customer UPI',
    email: `cust.upi.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'customer',
    status: 'active',
    emailVerified: true,
  });

  const adminToken = jwt.sign({ sub: String(admin._id), role: 'admin', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const partnerToken = jwt.sign({ sub: String(partner._id), role: 'worker', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const customerToken = jwt.sign({ sub: String(customer._id), role: 'customer', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });

  const models = getFinanceModels(getFinanceConnection());

  // Seed existing commission history to verify it stays untouched
  await financeService.enqueueCodCollectionEvent({
    booking: { customId: `BK_UPI_${ts}`, providerId: partner.customId, service: 'Plumbing', priceNum: 1000, category: 'Plumbing' },
    collectedBy: partner.customId,
    collectedAt: new Date(),
  });
  await financeService.processFinanceOutbox();
  const beforeSum = await request('GET', '/api/partner/finance/summary', partnerToken);

  // 1 & 2. Admin saves UPI ID and Payee Name without a QR code
  const save1 = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
    upiId: 'business@okaxis',
    payeeName: 'HomeStepIn',
    isEnabled: true,
  });
  const partnerGet1 = await request('GET', '/api/partner/finance/upi-settings', partnerToken);
  check(
    '1 & 2. Admin saves UPI ID & Payee Name without QR -> Partner receives them dynamically',
    save1.status === 200 &&
      save1.data?.upiSettings?.upiId === 'business@okaxis' &&
      save1.data?.upiSettings?.payeeName === 'HomeStepIn' &&
      save1.data?.upiSettings?.qrImageUrl === '' &&
      partnerGet1.status === 200 &&
      partnerGet1.data?.upiSettings?.upiId === 'business@okaxis' &&
      partnerGet1.data?.upiSettings?.configured === true
  );

  // 3. Admin uploads a QR code successfully via Cloudinary
  process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
  process.env.CLOUDINARY_API_KEY = '1234567890';
  process.env.CLOUDINARY_API_SECRET = 'secret123';
  const origUploadStream = cloudinaryService.cloudinary.uploader.upload_stream;
  const origDestroy = cloudinaryService.cloudinary.uploader.destroy;
  let qrSeq = 0;
  const destroyedIds = [];
  cloudinaryService.cloudinary.uploader.upload_stream = (opts, cb) => {
    qrSeq += 1;
    const { Writable } = require('stream');
    return new Writable({
      write(_chunk, _enc, next) { next(); },
      final(next) {
        cb(null, {
          secure_url: `https://res.cloudinary.com/test-cloud/image/upload/v${qrSeq}/${opts.folder}/${opts.public_id}.png`,
          public_id: `${opts.folder}/${opts.public_id}`,
          resource_type: 'image',
          folder: opts.folder,
        });
        next();
      },
    });
  };
  cloudinaryService.cloudinary.uploader.destroy = async publicId => {
    destroyedIds.push(publicId);
    return { result: 'ok' };
  };

  try {
    const samplePngDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const saveQr1 = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
      upiId: 'business@okaxis',
      payeeName: 'HomeStepIn',
      isEnabled: true,
      qrImageData: samplePngDataUri,
    });
    const firstPublicId = saveQr1.data?.upiSettings?.qrPublicId;
    check(
      '3. Admin uploads QR code -> stored in Cloudinary homestepin/upi-qr & saved in DB',
      saveQr1.status === 200 &&
        String(saveQr1.data?.upiSettings?.qrImageUrl || '').startsWith('https://res.cloudinary.com/') &&
        String(firstPublicId || '').startsWith('homestepin/upi-qr/')
    );

    // 4. Admin replaces the QR code -> old QR deleted only after replacement succeeds
    const saveQr2 = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
      upiId: 'business@okaxis',
      payeeName: 'HomeStepIn',
      isEnabled: true,
      qrImageData: samplePngDataUri,
    });
    const secondPublicId = saveQr2.data?.upiSettings?.qrPublicId;
    check(
      '4. Admin replaces QR code -> new URL saved and previous QR deleted from Cloudinary',
      saveQr2.status === 200 &&
        secondPublicId !== firstPublicId &&
        destroyedIds.includes(firstPublicId)
    );

    // 5 & 6. Admin changes UPI ID -> Partner immediately sees updated UPI ID
    const saveUpi2 = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
      upiId: 'homestepin.new@okicici',
      payeeName: 'HomeStepIn Official',
      isEnabled: true,
    });
    const partnerGet2 = await request('GET', '/api/partner/finance/upi-settings', partnerToken);
    check(
      '5 & 6. Admin changes UPI ID -> Partner immediately sees updated UPI ID & keeps QR',
      saveUpi2.status === 200 &&
        partnerGet2.data?.upiSettings?.upiId === 'homestepin.new@okicici' &&
        partnerGet2.data?.upiSettings?.payeeName === 'HomeStepIn Official' &&
        partnerGet2.data?.upiSettings?.qrPublicId === secondPublicId
    );

    // 7. Admin removes QR code -> clears QR & deletes from Cloudinary
    const removeQrRes = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
      upiId: 'homestepin.new@okicici',
      payeeName: 'HomeStepIn Official',
      isEnabled: true,
      removeQr: true,
    });
    check(
      '7. Admin removes QR code -> qrImageUrl cleared and Cloudinary QR deleted',
      removeQrRes.status === 200 &&
        removeQrRes.data?.upiSettings?.qrImageUrl === '' &&
        destroyedIds.includes(secondPublicId)
    );
  } finally {
    cloudinaryService.cloudinary.uploader.upload_stream = origUploadStream;
    cloudinaryService.cloudinary.uploader.destroy = origDestroy;
  }

  // 9. Disabled UPI prevents payment initiation (configured: false)
  const disableRes = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
    upiId: 'homestepin.new@okicici',
    payeeName: 'HomeStepIn Official',
    isEnabled: false,
  });
  const partnerDisabled = await request('GET', '/api/partner/finance/upi-settings', partnerToken);
  check(
    '9. Disabled UPI sets isEnabled=false and configured=false for Partner',
    disableRes.status === 200 &&
      partnerDisabled.data?.upiSettings?.isEnabled === false &&
      partnerDisabled.data?.upiSettings?.configured === false
  );

  // 10. Invalid UPI & Unauthorized access rejected (400 / 403)
  const badUpi = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
    upiId: 'not-a-valid-upi',
    payeeName: 'HomeStepIn',
  });
  const unauthPartnerPut = await request('PUT', '/api/admin/finance/upi-settings', partnerToken, {
    upiId: 'hack@okaxis',
    payeeName: 'Hacker',
  });
  const unauthCustGet = await request('GET', '/api/admin/finance/upi-settings', customerToken);
  check(
    '10. Invalid UPI rejected (400) and unauthorized users rejected (403)',
    badUpi.status === 400 && unauthPartnerPut.status === 403 && unauthCustGet.status === 403
  );

  // 11. Audit logs recorded & existing commission/payment history unchanged
  const auditLogs = await models.FinancialAuditLog.find({ action: 'ADMIN_UPI_SETTINGS_UPDATED' }).lean();
  const afterSum = await request('GET', '/api/partner/finance/summary', partnerToken);
  check(
    '11. Audit logs recorded and existing commission balance unchanged',
    auditLogs.length >= 5 &&
      Number(beforeSum.data?.outstandingCommission || 0) > 0 &&
      afterSum.data?.outstandingCommission === beforeSum.data?.outstandingCommission
  );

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
