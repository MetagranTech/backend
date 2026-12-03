'use strict';

process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');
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
    customId: `ADM_CLD_${ts}`,
    name: 'Admin Finance',
    email: `adm.cld.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'admin',
    adminRole: 'SUPER_ADMIN',
    status: 'active',
    emailVerified: true,
  });
  const partner1 = await User.create({
    customId: `WRK_CLD_1_${ts}`,
    employeeId: '901',
    name: 'Arun Kumar',
    email: `arun.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'worker',
    status: 'active',
    kycStatus: 'approved',
    emailVerified: true,
  });
  const partner2 = await User.create({
    customId: `WRK_CLD_2_${ts}`,
    employeeId: '902',
    name: 'Meena Devi',
    email: `meena.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'Partner',
    status: 'active',
    kycStatus: 'approved',
    emailVerified: true,
  });
  const partnerPending = await User.create({
    customId: `WRK_PEND_${ts}`,
    employeeId: '903',
    name: 'Pending KYC Partner',
    email: `pending.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'worker',
    status: 'active',
    kycStatus: 'pending',
    emailVerified: true,
  });
  const partnerRejected = await User.create({
    customId: `WRK_REJ_${ts}`,
    employeeId: '904',
    name: 'Rejected KYC Partner',
    email: `rejected.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'worker',
    status: 'active',
    kycStatus: 'rejected',
    emailVerified: true,
  });

  const adminToken = jwt.sign(
    { sub: admin._id.toString(), role: 'admin', adminRole: 'SUPER_ADMIN', tokenVersion: 0 },
    config.jwtAccessSecret,
    { expiresIn: '1h' }
  );
  const partner1Token = jwt.sign(
    { sub: partner1._id.toString(), role: 'worker', tokenVersion: 0 },
    config.jwtAccessSecret,
    { expiresIn: '1h' }
  );

  await financeService.updateAdminUpiSettings({
    upiId: 'homestepin@okicici',
    payeeName: 'HomeStepIn',
    isEnabled: true,
    adminId: admin.customId,
    changeReason: 'Test setup',
  });
  await financeService.setCommissionConfig({
    ratePercent: 20,
    adminId: admin.customId,
    reason: 'Base 20%',
  });

  // Seed COD booking earning for partner1: ₹1000 gross, 20% = ₹200 commission
  await financeService.enqueueCodCollectionEvent({
    booking: {
      customId: `BK_CLD_1_${ts}`,
      providerId: partner1.customId,
      providerName: partner1.name,
      service: 'AC Repair',
      priceNum: 1000,
    },
    payment: { amount: 1000 },
    collectedBy: partner1.customId,
    collectedAt: new Date(),
  });
  // Seed historical COD/commission record on rejected partner to verify it is excluded from active list yet preserved in DB
  await financeService.enqueueCodCollectionEvent({
    booking: {
      customId: `BK_REJ_1_${ts}`,
      providerId: partnerRejected.customId,
      providerName: partnerRejected.name,
      service: 'Plumbing',
      priceNum: 500,
    },
    payment: { amount: 500 },
    collectedBy: partnerRejected.customId,
    collectedAt: new Date(),
  });
  await financeService.processFinanceOutbox(10);

  // 1-3: Partner list (KYC-approved only) & search by name / Partner ID
  const [allRes, byName, byId, searchPend, searchRej, unauthList] = await Promise.all([
    request('GET', '/api/admin/finance/partners?page=1&limit=100', adminToken),
    request('GET', '/api/admin/finance/partners?search=Arun%20Kumar', adminToken),
    request('GET', `/api/admin/finance/partners?search=${encodeURIComponent(partner2.customId)}`, adminToken),
    request('GET', '/api/admin/finance/partners?search=Pending%20KYC', adminToken),
    request('GET', '/api/admin/finance/partners?search=Rejected%20KYC', adminToken),
    request('GET', '/api/admin/finance/partners', partner1Token),
  ]);
  check(
    '1-3 & 17. Only KYC-approved partners appear (pending & rejected excluded even from search), search works, unauthorized rejected (403)',
    allRes.status === 200 &&
      allRes.data?.partners?.some(p => p.partnerId === partner1.customId) &&
      allRes.data?.partners?.some(p => p.partnerId === partner2.customId) &&
      !allRes.data?.partners?.some(p => p.partnerId === partnerPending.customId) &&
      !allRes.data?.partners?.some(p => p.partnerId === partnerRejected.customId) &&
      byName.data?.partners?.some(p => p.partnerId === partner1.customId) &&
      byId.data?.partners?.some(p => p.partnerId === partner2.customId) &&
      (searchPend.data?.partners?.length || 0) === 0 &&
      (searchRej.data?.partners?.length || 0) === 0 &&
      unauthList.status === 403
  );

  // KYC approval & revocation workflow + historical record preservation
  const approveKycRes = await request('PATCH', `/api/admin/workers/${encodeURIComponent(partnerPending.customId)}/kyc`, adminToken, {
    status: 'approved',
    notes: 'Verified KYC docs',
  });
  const afterApproveList = await request('GET', '/api/admin/finance/partners?page=1&limit=100', adminToken);
  const revokeKycRes = await request('PATCH', `/api/admin/workers/${encodeURIComponent(partnerPending.customId)}/kyc`, adminToken, {
    status: 'rejected',
    notes: 'KYC revoked',
  });
  const afterRevokeList = await request('GET', '/api/admin/finance/partners?page=1&limit=100', adminToken);
  const rejectedPartnerDetail = await request('GET', `/api/admin/finance/partners/${encodeURIComponent(partnerRejected.customId)}`, adminToken);
  check(
    'KYC-1. Newly approved partner appears on refresh, revoked partner disappears, and excluded partner historical finance records remain preserved',
    approveKycRes.status === 200 &&
      afterApproveList.data?.partners?.some(p => p.partnerId === partnerPending.customId) &&
      revokeKycRes.status === 200 &&
      !afterRevokeList.data?.partners?.some(p => p.partnerId === partnerPending.customId) &&
      (rejectedPartnerDetail.data?.codHistory?.length || 0) === 1 &&
      (rejectedPartnerDetail.data?.earnings?.length || 0) === 1
  );

  // Create temp local screenshot file for payment proof
  const tempDir = path.resolve(__dirname, '..', 'public', 'uploads', 'services');
  fs.mkdirSync(tempDir, { recursive: true });
  const tempFileName = `temp_proof_${ts}.png`;
  const tempFilePath = path.join(tempDir, tempFileName);
  const tempProofUrl = `/uploads/services/${tempFileName}`;
  fs.writeFileSync(tempFilePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));

  // Partner1 submits pending payment proof (₹100)
  const submitRes = await request('POST', '/api/partner/finance/settlements', partner1Token, {
    amount: 100,
    paymentMethod: 'GPAY',
    utrReference: `UTR_CLD_${ts}`,
    paymentProofUrl: tempProofUrl,
    notes: 'Paid ₹100 via GPay',
  });
  const sid1 = submitRes.data?.settlement?.settlementId;

  // 4-9: Profile returns COD History, Commission History, Payment Proof History; pending does not deduct
  const prof1 = await request('GET', `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}`, adminToken);
  check(
    '4-9. Partner profile returns COD History, Commission History, Payment Proof History; pending proof does not deduct',
    prof1.status === 200 &&
      (prof1.data?.codHistory?.length || 0) === 1 &&
      prof1.data?.codHistory?.[0]?.bookingId === `BK_CLD_1_${ts}` &&
      prof1.data?.codHistory?.[0]?.amount === 1000 &&
      (prof1.data?.ledger?.length || 0) >= 1 &&
      prof1.data?.settlements?.[0]?.paymentProofUrl === tempProofUrl &&
      prof1.data?.settlements?.[0]?.proofStorageStatus === 'TEMPORARY' &&
      prof1.data?.settlements?.[0]?.notes === 'Paid ₹100 via GPay' &&
      prof1.data?.account?.outstandingCommission === 200
  );

  // 11: Cloudinary failure causes no deduction and preserves temp screenshot
  const models = getFinanceModels(getFinanceConnection());
  let cloudinaryFailCaught = false;
  try {
    await financeService.reviewSettlement(sid1, {
      action: 'APPROVE',
      adminId: admin.customId,
      partnerId: partner1.customId,
      idempotent: true,
      proofUploader: async () => {
        const err = new Error('Simulated Cloudinary outage');
        err.status = 502;
        throw err;
      },
    });
  } catch (err) {
    cloudinaryFailCaught = err.message.includes('Simulated Cloudinary outage');
  }
  const afterFailSett = await models.PartnerAdminSettlement.findOne({ settlementId: sid1 }).lean();
  const afterFailSummary = await request('GET', '/api/partner/finance/summary', partner1Token);
  check(
    '11. Cloudinary failure causes no confirmation, no deduction (still ₹200), and preserves temp screenshot',
    cloudinaryFailCaught &&
      afterFailSett?.status === 'PENDING' &&
      afterFailSett?.proofStorageStatus === 'UPLOAD_FAILED' &&
      afterFailSummary.data?.outstandingCommission === 200 &&
      fs.existsSync(tempFilePath)
  );

  // 10 & 12: Configure Cloudinary mock for endpoint tests -> confirm succeeds, deletes temp file, and repeated confirms are idempotent
  process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
  process.env.CLOUDINARY_API_KEY = '1234567890';
  process.env.CLOUDINARY_API_SECRET = 'secret123';
  const origUploadStream = cloudinaryService.cloudinary.uploader.upload_stream;
  let uploadCount = 0;
  cloudinaryService.cloudinary.uploader.upload_stream = (opts, cb) => {
    uploadCount += 1;
    const { Writable } = require('stream');
    const chunks = [];
    return new Writable({
      write(chunk, _enc, next) {
        chunks.push(chunk);
        next();
      },
      final(next) {
        cb(null, {
          secure_url: `https://res.cloudinary.com/test-cloud/image/upload/v1/${opts.folder}/${opts.public_id}.png`,
          public_id: `${opts.folder}/${opts.public_id}`,
          asset_id: 'asset_123',
          folder: opts.folder,
          format: 'png',
          bytes: Buffer.concat(chunks).length,
        });
        next();
      },
    });
  };

  try {
    const [conf1, conf2] = await Promise.all([
      request('POST', `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}/settlements/${sid1}/confirm`, adminToken, {}),
      request('POST', `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}/settlements/${sid1}/confirm`, adminToken, {}),
    ]);
    const conf3 = await request(
      'POST',
      `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}/settlements/${sid1}/confirm`,
      adminToken,
      {}
    );
    const ledgerPayments = await models.FinancialLedger.find({
      partnerId: partner1.customId,
      settlementId: sid1,
      entryType: 'COMMISSION_PAYMENT_UPI',
    }).lean();
    const sumAfterConfirm = await request('GET', '/api/partner/finance/summary', partner1Token);
    check(
      '10 & 12. Cloudinary upload + confirmation creates 1 ledger entry, deducts ₹100 (to ₹100), deletes temp file, and prevents duplicate deductions',
      conf1.status === 200 &&
        conf2.status === 200 &&
        conf3.status === 200 &&
        conf3.data?.alreadyConfirmed === true &&
        ledgerPayments.length === 1 &&
        conf1.data?.settlement?.cloudinaryPublicId === `homestepin/payment-proofs/proof_${sid1}` &&
        conf1.data?.settlement?.proofStorageStatus === 'CLOUDINARY_STORED' &&
        String(conf1.data?.settlement?.paymentProofUrl || '').startsWith('https://res.cloudinary.com/') &&
        sumAfterConfirm.data?.outstandingCommission === 100 &&
        !fs.existsSync(tempFilePath),
      JSON.stringify({ uploadCount, ledgerCount: ledgerPayments.length, bal: sumAfterConfirm.data?.outstandingCommission })
    );
  } finally {
    cloudinaryService.cloudinary.uploader.upload_stream = origUploadStream;
  }

  // 17, 19, 12-16 & 18: Delete proof RBAC, Cloudinary failure preservation, Admin Delete Proof, and idempotency
  const unauthDel = await request(
    'DELETE',
    `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}/settlements/${sid1}/proof`,
    partner1Token
  );
  check('17. Unauthorized partner cannot delete payment proof (403)', unauthDel.status === 403);

  const origDestroy = cloudinaryService.cloudinary.uploader.destroy;
  let destroyFailCaught = false;
  cloudinaryService.cloudinary.uploader.destroy = async () => {
    throw new Error('Simulated Cloudinary delete failure');
  };
  try {
    const failDelRes = await request(
      'DELETE',
      `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}/settlements/${sid1}/proof`,
      adminToken
    );
    destroyFailCaught = failDelRes.status >= 500;
  } finally {
    cloudinaryService.cloudinary.uploader.destroy = origDestroy;
  }
  const afterDelFailSett = await models.PartnerAdminSettlement.findOne({ settlementId: sid1 }).lean();
  const afterDelFailSum = await request('GET', '/api/partner/finance/summary', partner1Token);
  check(
    '19. Cloudinary delete failure records DELETE_FAILED and preserves financial history (status APPROVED, ₹100)',
    destroyFailCaught &&
      afterDelFailSett?.proofStorageStatus === 'DELETE_FAILED' &&
      afterDelFailSett?.status === 'APPROVED' &&
      afterDelFailSum.data?.outstandingCommission === 100
  );

  let destroyCalls = 0;
  cloudinaryService.cloudinary.uploader.destroy = async (publicId, opts) => {
    destroyCalls += 1;
    check('Delete targets expected Cloudinary folder and image resource_type', publicId === `homestepin/payment-proofs/proof_${sid1}` && opts?.resource_type === 'image');
    return { result: 'ok' };
  };
  try {
    const delRes1 = await request(
      'DELETE',
      `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}/settlements/${sid1}/proof`,
      adminToken
    );
    const delRes2 = await request(
      'DELETE',
      `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}/settlements/${sid1}/proof`,
      adminToken
    );
    const afterDelProf = await request('GET', `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}`, adminToken);
    const afterDelSett = (afterDelProf.data?.settlements || []).find(s => s.settlementId === sid1);
    const ledgerAfterDel = await models.FinancialLedger.find({
      partnerId: partner1.customId,
      settlementId: sid1,
      entryType: 'COMMISSION_PAYMENT_UPI',
    }).lean();
    check(
      '12-16 & 18. Admin deletes proof -> SCREENSHOT_DELETED, image URL & publicId cleared, idempotent repeat, Commission/COD history & ₹100 preserved',
      delRes1.status === 200 &&
        delRes2.status === 200 &&
        delRes2.data?.alreadyDeleted === true &&
        destroyCalls === 1 &&
        afterDelSett?.proofStorageStatus === 'SCREENSHOT_DELETED' &&
        afterDelSett?.paymentProofUrl === null &&
        afterDelSett?.cloudinaryPublicId === null &&
        Boolean(afterDelSett?.proofDeletedAt) &&
        afterDelSett?.status === 'APPROVED' &&
        ledgerAfterDel.length === 1 &&
        (afterDelProf.data?.codHistory?.length || 0) === 1 &&
        afterDelProf.data?.account?.outstandingCommission === 100
    );
  } finally {
    cloudinaryService.cloudinary.uploader.destroy = origDestroy;
  }

  // 13: Rejecting a payment does not change balance
  const submit2 = await request('POST', '/api/partner/finance/settlements', partner1Token, {
    amount: 50,
    paymentMethod: 'GPAY',
    utrReference: `UTR_REJ_${ts}`,
    notes: 'Second claim to reject',
  });
  const sid2 = submit2.data?.settlement?.settlementId;
  const rejRes = await request(
    'POST',
    `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}/settlements/${sid2}/reject`,
    adminToken,
    { reason: 'UTR mismatch' }
  );
  const sumAfterReject = await request('GET', '/api/partner/finance/summary', partner1Token);
  check(
    '13. Rejecting payment does not change outstanding balance (still ₹100)',
    rejRes.status === 200 &&
      rejRes.data?.settlement?.status === 'REJECTED' &&
      sumAfterReject.data?.outstandingCommission === 100
  );

  // 14-16: MANUAL_ADD (+50 -> 150), MANUAL_SUBTRACT (-30 -> 120), invalid & exceeding amounts rejected
  const addRes = await request('POST', '/api/admin/finance/adjustments', adminToken, {
    partnerId: partner1.customId,
    type: 'MANUAL_ADD',
    amount: 50,
    reason: 'Manual penalty addition',
  });
  const subRes = await request('POST', '/api/admin/finance/adjustments', adminToken, {
    partnerId: partner1.customId,
    type: 'MANUAL_SUBTRACT',
    amount: 30,
    reason: 'Manual fee reduction',
  });
  const badZero = await request('POST', '/api/admin/finance/adjustments', adminToken, {
    partnerId: partner1.customId,
    type: 'MANUAL_ADD',
    amount: 0,
    reason: 'Zero invalid',
  });
  const badExceed = await request('POST', '/api/admin/finance/adjustments', adminToken, {
    partnerId: partner1.customId,
    type: 'MANUAL_SUBTRACT',
    amount: 9999,
    reason: 'Exceeds outstanding',
  });
  const unauthAdj = await request('POST', '/api/admin/finance/adjustments', partner1Token, {
    partnerId: partner1.customId,
    type: 'MANUAL_ADD',
    amount: 10,
    reason: 'Unauthorized',
  });

  // 18: Historical COD & booking commission rate remain unchanged
  const profFinal = await request('GET', `/api/admin/finance/partners/${encodeURIComponent(partner1.customId)}`, adminToken);
  const hasManualAdd = profFinal.data?.ledger?.some(l => l.entryType === 'MANUAL_ADD' && l.amount === 50);
  const hasManualSub = profFinal.data?.ledger?.some(l => l.entryType === 'MANUAL_SUBTRACT' && l.amount === 30);
  check(
    '14-18. MANUAL_ADD (+50), MANUAL_SUBTRACT (-30), invalid/unauth rejections, and unchanged COD & 20% commission rate',
    addRes.status === 200 &&
      subRes.status === 200 &&
      badZero.status === 400 &&
      badExceed.status === 400 &&
      unauthAdj.status === 403 &&
      hasManualAdd &&
      hasManualSub &&
      profFinal.data?.account?.outstandingCommission === 120 &&
      profFinal.data?.codHistory?.[0]?.amount === 1000 &&
      profFinal.data?.earnings?.[0]?.commissionRatePercent === 20
  );

  // 20: Temporary cleanup failure does not lose permanent Cloudinary proof
  const claim20 = await request('POST', '/api/partner/finance/settlements', partner1Token, {
    amount: 20,
    paymentMethod: 'GPAY',
    utrReference: `UTRCLD20_${ts}`,
    paymentProofUrl: tempProofUrl,
    notes: 'Temp cleanup failure test',
  });
  const sid20 = claim20.data?.settlement?.settlementId;
  const conf20 = await financeService.reviewSettlement(sid20, {
    action: 'APPROVE',
    adminId: admin.customId,
    partnerId: partner1.customId,
    proofUploader: async () => ({
      secure_url: `https://res.cloudinary.com/test-cloud/image/upload/v1/homestepin/payment-proofs/proof_${sid20}.png`,
      public_id: `homestepin/payment-proofs/proof_${sid20}`,
      resource_type: 'image',
      folder: 'homestepin/payment-proofs',
    }),
    proofDeleter: async () => ({ deleted: false, reason: 'cleanup_failed', error: 'Simulated EPERM temp cleanup failure' }),
  });
  check(
    '20. Temporary cleanup failure preserves permanent Cloudinary proof (CLOUDINARY_STORED + tempProofCleanupStatus FAILED)',
    conf20?.status === 'APPROVED' &&
      conf20?.proofStorageStatus === 'CLOUDINARY_STORED' &&
      conf20?.tempProofCleanupStatus === 'FAILED' &&
      String(conf20?.paymentProofUrl || '').startsWith('https://res.cloudinary.com/')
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
