'use strict';

process.env.NODE_ENV = 'test';
// Explicitly unset all Razorpay / webhook secrets to verify backend starts without them
delete process.env.RAZORPAY_KEY_ID;
delete process.env.RAZORPAY_KEY_SECRET;
delete process.env.RAZORPAY_MODE;
delete process.env.RAZORPAY_WEBHOOK_SECRET;
delete process.env.PAYMENT_WEBHOOK_SECRET;

const http = require('http');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const config = require('../src/config');
const { connectDb, disconnectDb } = require('../src/db');
const { connectFinanceDb, disconnectFinanceDb, getFinanceConnection } = require('../src/financeDb');
const { getFinanceModels } = require('../src/models/financeModels');
const User = require('../src/models/User');
const Payment = require('../src/models/Payment');
const financeService = require('../src/services/financeService');
const { app } = require('../server');

let server;
let baseUrl;
let passed = 0;
let failed = 0;

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    failed++;
    console.error(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function request(method, path, token = null, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request(url, { method, headers }, res => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let data;
        try { data = JSON.parse(raw); } catch { data = raw; }
        resolve({ status: res.statusCode, headers: res.headers, data });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(JSON.stringify(body));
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
  const customer = await User.create({
    customId: `CUST_UPI_${ts}`,
    name: 'Customer COD',
    email: `cust.upi.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'customer',
    status: 'active',
    emailVerified: true,
  });
  const partnerA = await User.create({
    customId: `WRK_UPI_A_${ts}`,
    employeeId: '801',
    name: 'Partner One',
    email: `wrka.upi.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'worker',
    status: 'active',
    kycStatus: 'approved',
    emailVerified: true,
  });
  const partnerB = await User.create({
    customId: `WRK_UPI_B_${ts}`,
    employeeId: '802',
    name: 'Partner Two',
    email: `wrkb.upi.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'worker',
    status: 'active',
    kycStatus: 'approved',
    emailVerified: true,
  });

  const adminToken = jwt.sign({ sub: admin._id.toString(), role: 'admin', adminRole: 'SUPER_ADMIN', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const custToken = jwt.sign({ sub: customer._id.toString(), role: 'customer', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const partnerAToken = jwt.sign({ sub: partnerA._id.toString(), role: 'worker', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const partnerBToken = jwt.sign({ sub: partnerB._id.toString(), role: 'worker', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });

  const models = getFinanceModels(getFinanceConnection());

  // 1. Legacy Razorpay endpoints return clean JSON 410; /api/payments/config returns COD-only
  const payCfg = await request('GET', '/api/payments/config');
  check('1a. /api/payments/config returns COD-only without Razorpay', payCfg.status === 200 && payCfg.data?.paymentMode === 'CASH_ON_DELIVERY' && payCfg.data?.onlinePaymentsEnabled === false);

  const legOrder = await request('POST', '/api/payments/create-order', custToken, {});
  check('1b. Legacy /api/payments/create-order returns JSON 410', legOrder.status === 410 && legOrder.data?.code === 'PAYMENT_GATEWAY_REMOVED');

  const legVerify = await request('POST', '/api/payments/verify', custToken, {});
  check('1c. Legacy /api/payments/verify returns JSON 410', legVerify.status === 410);

  const legWebhook = await request('POST', '/api/payments/webhook', null, {});
  check('1d. Legacy /api/payments/webhook returns JSON 410', legWebhook.status === 410);

  const legCommOrder = await request('POST', '/api/partner/finance/commission/payment-order', partnerAToken, {});
  check('1e. Legacy /api/partner/finance/commission/payment-order returns JSON 410', legCommOrder.status === 410 && legCommOrder.data?.code === 'RAZORPAY_REMOVED');

  // 2. Historical Razorpay record remains readable (read-only audit)
  const histPayment = await Payment.create({
    customId: `PAY_HIST_${ts}`,
    bookingId: `BK_HIST_${ts}`,
    customerId: customer._id.toString(),
    orderId: `order_hist_${ts}`,
    razorpayOrderId: `order_hist_${ts}`,
    razorpayPaymentId: `pay_hist_${ts}`,
    amount: 499,
    currency: 'INR',
    status: 'PAID',
    method: 'upi',
  });
  await models.PartnerCommissionPayment.create({
    transactionId: `commpay_hist_${ts}`,
    partnerId: `HIST_WRK_${ts}`,
    partnerName: 'Historical Partner',
    razorpayOrderId: `order_comm_hist_${ts}`,
    razorpayPaymentId: `pay_comm_hist_${ts}`,
    amountPaise: 10000,
    amount: 100,
    currency: 'INR',
    paymentMode: 'test',
    status: 'CAPTURED',
    commissionReference: `HIST-${ts}`,
  });
  const histRead = await request('GET', `/api/payments/${histPayment.customId}/status`, custToken);
  check('2. Historical Razorpay booking payment remains readable', histRead.status === 200 && histRead.data?.razorpayPaymentId === `pay_hist_${ts}`);

  // 3. Admin UPI Settings (RBAC + Partner public read)
  const partnerWriteUpi = await request('PUT', '/api/admin/finance/upi-settings', partnerAToken, { upiId: 'hack@upi', payeeName: 'Hacker' });
  check('3a. Partner blocked from modifying Admin UPI settings (403)', partnerWriteUpi.status === 403);

  const saveUpi = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
    upiId: 'homestepin@okaxis',
    payeeName: 'HomeStepIn Services',
    paymentPhone: '+919876543210',
    instructions: 'Send via GPay and enter 12-digit UTR.',
    paymentDeadlineDays: 7,
    gracePeriodDays: 3,
  });
  check('3b. Admin saves UPI settings', saveUpi.status === 200 && saveUpi.data?.upiSettings?.upiId === 'homestepin@okaxis');

  const partnerUpi = await request('GET', '/api/partner/finance/upi-settings', partnerAToken);
  check('3c. Partner retrieves public Admin UPI details', partnerUpi.status === 200 && partnerUpi.data?.upiSettings?.upiId === 'homestepin@okaxis');

  // Invalid UPI ID rejected
  const badUpi = await request('PUT', '/api/admin/finance/upi-settings', adminToken, { upiId: 'invalid_upi_id', payeeName: 'Test' });
  check('3d. Invalid UPI ID format rejected (400)', badUpi.status === 400);

  // Admin changes UPI ID, payee name & QR code dynamically -> Partner sees new details + Change History recorded
  const updateUpi = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
    upiId: 'homestepin.new@okicici',
    payeeName: 'HomeStepIn Official',
    paymentPhone: '+919999888877',
    qrImageUrl: 'https://example.com/qr-new.png',
    instructions: 'Use new ICICI UPI ID.',
    isEnabled: true,
    changeReason: 'Rotated primary business bank UPI',
  });
  const partnerUpi2 = await request('GET', '/api/partner/finance/upi-settings', partnerAToken);
  const upiHistRes = await request('GET', '/api/admin/finance/upi-settings', adminToken);
  const latestHist = upiHistRes.data?.history?.[0];
  check(
    '3e. Admin UPI change updates Partner view immediately & logs change history',
    updateUpi.status === 200 &&
      partnerUpi2.data?.upiSettings?.upiId === 'homestepin.new@okicici' &&
      partnerUpi2.data?.upiSettings?.qrImageUrl === 'https://example.com/qr-new.png' &&
      latestHist?.previousUpiId === 'homestepin@okaxis' &&
      latestHist?.newUpiId === 'homestepin.new@okicici' &&
      latestHist?.changeReason === 'Rotated primary business bank UPI',
    JSON.stringify(latestHist)
  );

  // 4. Commission Rate 15% -> 20% with historical preservation & Decimal/paise accuracy (₹343.80 example: 15% of ₹2292 = ₹343.80)
  await financeService.setCommissionConfig({ ratePercent: 15, adminId: admin.customId, reason: 'Base 15%' });
  await financeService.enqueueCodCollectionEvent({
    booking: { customId: `BK_UPI_1_${ts}`, providerId: partnerA.customId, providerName: partnerA.name, service: 'Deep Cleaning', priceNum: 2292 },
    payment: { amount: 2292 },
    collectedBy: partnerA.customId,
    collectedAt: new Date(),
  });
  await financeService.processFinanceOutbox(10);
  await financeService.setCommissionConfig({ ratePercent: 20, adminId: admin.customId, reason: 'Update to 20%' });

  const sumA1 = await request('GET', '/api/partner/finance/summary', partnerAToken);
  check(
    '4. Partner summary shows ₹343.80 outstanding, ₹1948.20 netEarnings & 20% current rate while historical earning stays 15%',
    sumA1.status === 200 &&
      sumA1.data?.outstandingCommission === 343.8 &&
      sumA1.data?.netEarnings === 1948.2 &&
      sumA1.data?.currentCommissionRatePercent === 20,
    JSON.stringify(sumA1.data)
  );

  // 4b. Profile & Dashboard IST period totals match PartnerEarning netEarnings (₹1948.20, NOT hardcoded * 0.8 = ₹1834)
  const [profA, dashA] = await Promise.all([
    request('GET', '/api/worker/profile', partnerAToken),
    request('GET', '/api/worker/dashboard', partnerAToken),
  ]);
  check(
    '4b. Worker Profile & Dashboard IST period earnings match PartnerEarning netEarnings (₹1948.20)',
    profA.status === 200 &&
      dashA.status === 200 &&
      profA.data?.profile?.totalEarnings === 1948.2 &&
      profA.data?.profile?.todayEarnings === 1948.2 &&
      profA.data?.profile?.weekEarnings === 1948.2 &&
      profA.data?.profile?.monthEarnings === 1948.2 &&
      dashA.data?.profile?.totalEarnings === 1948.2 &&
      dashA.data?.profile?.todayEarnings === 1948.2 &&
      dashA.data?.profile?.weekEarnings === 1948.2 &&
      dashA.data?.profile?.monthEarnings === 1948.2,
    JSON.stringify({ prof: profA.data?.profile, dash: dashA.data?.profile })
  );

  // 5. Partner submits UTR claim — balance MUST NOT reduce yet!
  const claimRes = await request('POST', '/api/partner/finance/settlements', partnerAToken, {
    amount: 100,
    paymentMethod: 'GPAY',
    utrReference: `UTR100_${ts}`,
    notes: 'Paid ₹100 first',
  });
  const sumAfterClaim = await request('GET', '/api/partner/finance/summary', partnerAToken);
  check('5a. Partner UTR claim stays PENDING and does NOT reduce balance', claimRes.status === 200 && claimRes.data?.settlement?.status === 'PENDING' && sumAfterClaim.data?.outstandingCommission === 343.8);

  // Duplicate UTR rejected
  const dupClaim = await request('POST', '/api/partner/finance/settlements', partnerAToken, {
    amount: 100,
    paymentMethod: 'GPAY',
    utrReference: `utr100_${ts}`,
  });
  check('5b. Duplicate UTR claim rejected (409 DUPLICATE_UTR)', dupClaim.status === 409 && dupClaim.data?.code === 'DUPLICATE_UTR');

  // 6. Partner & Admin payment claim comment thread without altering balance, then Admin verifies ₹100 claim -> outstanding becomes ₹243.80
  const settlementId1 = claimRes.data.settlement.settlementId;
  const partnerCommentRes = await request(
    'POST',
    `/api/partner/finance/settlements/${settlementId1}/comments`,
    partnerAToken,
    { message: 'Paid via GPay from primary bank account' }
  );
  const adminCommentRes = await request(
    'POST',
    `/api/admin/finance/settlements/${settlementId1}/comments`,
    adminToken,
    { message: 'Checking bank statement now, please confirm last 4 digits', requestMoreInfo: true }
  );
  const partnerHistAfterComments = await request('GET', '/api/partner/finance/history?page=1&limit=10', partnerAToken);
  const commentedSettlement = (partnerHistAfterComments.data?.settlements || []).find(s => s.settlementId === settlementId1);
  const sumAfterComments = await request('GET', '/api/partner/finance/summary', partnerAToken);
  check(
    '5c. Partner & Admin settlement comments persist, set MORE_INFO_REQUIRED, and do NOT alter balance',
    partnerCommentRes.status === 200 &&
      adminCommentRes.status === 200 &&
      adminCommentRes.data?.settlement?.status === 'MORE_INFO_REQUIRED' &&
      (commentedSettlement?.comments?.length || 0) === 2 &&
      ['partner', 'worker'].includes(commentedSettlement?.comments?.[0]?.authorRole) &&
      commentedSettlement?.comments?.[1]?.authorRole === 'admin' &&
      sumAfterComments.data?.outstandingCommission === 343.8,
    JSON.stringify({ commentedSettlement, sumAfterComments: sumAfterComments.data?.outstandingCommission })
  );

  const approve1 = await request('POST', `/api/admin/finance/settlements/${settlementId1}/review`, adminToken, { action: 'APPROVE' });
  const sumAfterApp1 = await request('GET', '/api/partner/finance/summary', partnerAToken);
  check('6a. Admin approval reduces outstanding from ₹343.80 to ₹243.80', approve1.status === 200 && sumAfterApp1.data?.outstandingCommission === 243.8);

  const dupApprove = await request('POST', `/api/admin/finance/settlements/${settlementId1}/review`, adminToken, { action: 'APPROVE' });
  check('6b. Duplicate settlement confirmation rejected (409)', dupApprove.status === 409);

  // 7. Admin independently records partial ₹143.80 receipt + ₹100 waiver -> outstanding becomes ₹0
  const recPay = await request('POST', '/api/admin/finance/commission-payments/record', adminToken, {
    partnerId: partnerA.customId,
    amount: 143.8,
    paymentMethod: 'GPAY',
    utrReference: `GPAY_ADM_${ts}`,
    notes: 'Verified in GPay business',
  });
  check('7a. Admin independent record reduces outstanding to ₹100', recPay.status === 200 && recPay.data?.account?.outstandingCommission === 100);

  const dupAdminUtr = await request('POST', '/api/admin/finance/commission-payments/record', adminToken, {
    partnerId: partnerA.customId,
    amount: 50,
    paymentMethod: 'GPAY',
    utrReference: `gpay_adm_${ts}`,
  });
  check('7b. Admin duplicate UTR rejected (409)', dupAdminUtr.status === 409);

  const waiveRes = await request('POST', '/api/admin/finance/commission-waiver', adminToken, {
    partnerId: partnerA.customId,
    type: 'WAIVER',
    amount: 100,
    reason: 'Goodwill promo waiver',
  });
  const sumZero = await request('GET', '/api/partner/finance/summary', partnerAToken);
  check('7c. Admin waiver reduces outstanding to ₹0', waiveRes.status === 200 && sumZero.data?.outstandingCommission === 0 && sumZero.data?.totalCommissionWaived === 100);

  // 8. Temporary Partner Restriction (COMMISSION_PAYMENT_HOLD) blocks job acceptance, preserves login & payment, and Admin override restores
  const holdRes = await request('POST', `/api/admin/finance/partners/${partnerA.customId}/restriction`, adminToken, {
    action: 'HOLD',
    reason: 'Overdue commission hold test',
  });
  check('8a. Admin applies COMMISSION_PAYMENT_HOLD', holdRes.status === 200 && holdRes.data?.account?.restrictionStatus === 'COMMISSION_PAYMENT_HOLD');

  const blockedAccept = await request('POST', '/api/worker/jobs/NON_EXISTENT_JOB/accept', partnerAToken, {});
  check('8b. Held partner blocked from accepting new jobs (403 COMMISSION_PAYMENT_HOLD)', blockedAccept.status === 403 && blockedAccept.data?.code === 'COMMISSION_PAYMENT_HOLD');

  const stillCanViewSummary = await request('GET', '/api/partner/finance/summary', partnerAToken);
  check('8c. Held partner retains login & payment summary access', stillCanViewSummary.status === 200 && stillCanViewSummary.data?.restrictionStatus === 'COMMISSION_PAYMENT_HOLD');

  const disputeRes = await request('POST', '/api/partner/finance/commission/dispute', partnerAToken, { reason: 'Already paid via GPay yesterday' });
  check('8d. Held partner can submit payment dispute', disputeRes.status === 200);

  const overrideRes = await request('POST', `/api/admin/finance/partners/${partnerA.customId}/restriction`, adminToken, {
    action: 'OVERRIDE_RELEASE',
    reason: 'Verified dispute and cleared hold',
  });
  check('8e. Admin override restores ACTIVE status', overrideRes.status === 200 && overrideRes.data?.account?.restrictionStatus === 'ACTIVE');

  // 9. Admin Commission Payments overview includes historical Razorpay read-only records
  const adminCommOverview = await request('GET', '/api/admin/finance/commission-payments', adminToken);
  check('9. Admin overview includes manual settlements & read-only historical Razorpay records', adminCommOverview.status === 200 && (adminCommOverview.data?.historicalRazorpayPayments?.length || 0) >= 1);

  // 10. Partner ownership check on history
  const partnerBHist = await request('GET', `/api/partner/finance/commission/payments`, partnerBToken);
  check('10. Partner B sees only own records (0)', partnerBHist.status === 200 && partnerBHist.data?.total === 0);

  // 11. Disable UPI destination -> blocks new UPI claims, preserves historical records
  const disableUpi = await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
    upiId: 'homestepin.new@okicici',
    payeeName: 'HomeStepIn Official',
    isEnabled: false,
    changeReason: 'Maintenance pause',
  });
  const partnerDisabledUpi = await request('GET', '/api/partner/finance/upi-settings', partnerAToken);
  const blockedClaim = await request('POST', '/api/partner/finance/settlements', partnerAToken, {
    amount: 10,
    paymentMethod: 'GPAY',
    utrReference: `BLOCKED_${ts}`,
  });
  check(
    '11. Disabled UPI destination reports isEnabled=false & blocks new UPI claims while preserving history',
    disableUpi.status === 200 &&
      partnerDisabledUpi.data?.upiSettings?.isEnabled === false &&
      blockedClaim.status === 400 &&
      blockedClaim.data?.code === 'UPI_DESTINATION_DISABLED' &&
      sumAfterApp1.data?.outstandingCommission === 243.8
  );

  // 12. Reconciliation verification: stale negative cached account (-80) cannot reduce top Outstanding Commission card
  await financeService.enqueueCodCollectionEvent({
    booking: { customId: `BK_MAD_${ts}`, providerId: partnerB.customId, providerName: 'Madhu', service: 'Plumbing', priceNum: 411 },
    payment: { amount: 411 },
    collectedBy: partnerB.customId,
    collectedAt: new Date(),
  });
  await financeService.processFinanceOutbox(10);
  await models.PartnerFinancialAccount.create({
    partnerId: `STALE_NEG_${ts}`,
    partnerName: 'Stale Neg Partner',
    outstandingCommission: -80,
  });
  const ovRes = await request('GET', '/api/admin/finance/overview', adminToken);
  check(
    '12. Admin overview computes authoritative totalOutstandingCommission (₹82.20) ignoring stale negative cache & flags warning',
    ovRes.status === 200 &&
      ovRes.data?.overview?.totalOutstandingCommission === 82.2 &&
      (ovRes.data?.reconciliation?.warnings?.length || 0) >= 1,
    JSON.stringify({ ov: ovRes.data?.overview, rec: ovRes.data?.reconciliation })
  );

  // 13. Real backend Partner Search by Name, Employee ID, Partner ID & RBAC rejection
  const [searchByName, searchByEmp, searchById, unauthSearch] = await Promise.all([
    request('GET', '/api/admin/finance/partners?search=Partner%20One', adminToken),
    request('GET', '/api/admin/finance/partners?search=801', adminToken),
    request('GET', `/api/admin/finance/partners?search=${encodeURIComponent(partnerA.customId)}`, adminToken),
    request('GET', '/api/admin/finance/partners?search=Partner', partnerAToken),
  ]);
  check(
    '13. Backend partner search works by Name, Employee ID, Partner ID & enforces Admin RBAC',
    searchByName.status === 200 &&
      searchByName.data?.partners?.some(p => p.partnerId === partnerA.customId) &&
      searchByEmp.data?.partners?.some(p => p.partnerId === partnerA.customId) &&
      searchById.data?.partners?.some(p => p.partnerId === partnerA.customId) &&
      unauthSearch.status === 403
  );

  // 14. Partner 3-tab history detail (earnings, ledger, settlements)
  const detailA = await request('GET', `/api/admin/finance/partners/${encodeURIComponent(partnerA.customId)}`, adminToken);
  check(
    '14. Partner history endpoint returns earnings, ledger, settlements & partnerMeta',
    detailA.status === 200 &&
      (detailA.data?.earnings?.length || 0) >= 1 &&
      (detailA.data?.ledger?.length || 0) >= 1 &&
      (detailA.data?.settlements?.length || 0) >= 1 &&
      detailA.data?.partnerMeta?.employeeId === '801'
  );

  // 15. Re-enable UPI, Partner B submits claim, Admin rejects claim (balance unchanged at ₹82.20)
  await request('PUT', '/api/admin/finance/upi-settings', adminToken, {
    upiId: 'homestepin.new@okicici',
    payeeName: 'HomeStepIn Official',
    isEnabled: true,
    changeReason: 'Re-enabled UPI',
  });
  const claimB = await request('POST', '/api/partner/finance/settlements', partnerBToken, {
    amount: 50,
    paymentMethod: 'GPAY',
    utrReference: `UTR_REJ_${ts}`,
    notes: 'Testing rejection flow',
  });
  const rejectB = await request('POST', `/api/admin/finance/settlements/${claimB.data?.settlement?.settlementId}/review`, adminToken, {
    action: 'REJECT',
    reason: 'UTR not found in bank statement',
  });
  const sumBRej = await request('GET', '/api/partner/finance/summary', partnerBToken);
  check(
    '15. Admin rejects invalid payment claim and Partner B balance remains ₹82.20',
    rejectB.status === 200 &&
      rejectB.data?.settlement?.status === 'REJECTED' &&
      sumBRej.data?.outstandingCommission === 82.2
  );

  // 16. Add (CREDIT with reference) & Subtract (DEBIT with reference) adjustments
  const addAdj = await request('POST', '/api/admin/finance/adjustments', adminToken, {
    partnerId: partnerB.customId,
    type: 'CREDIT',
    amount: 10,
    reason: 'Customer fee credit',
    reference: `REF_ADD_${ts}`,
  });
  const subAdj = await request('POST', '/api/admin/finance/adjustments', adminToken, {
    partnerId: partnerB.customId,
    type: 'DEBIT',
    amount: 5,
    reason: 'Late cancellation debit',
    reference: `REF_SUB_${ts}`,
  });
  const sumBAfterAdj = await request('GET', '/api/partner/finance/summary', partnerBToken);
  check(
    '16. Add (CREDIT) & Subtract (DEBIT) with reference update Partner B balance from ₹82.20 to ₹77.20',
    addAdj.status === 200 &&
      subAdj.status === 200 &&
      addAdj.data?.adjustment?.reference === `REF_ADD_${ts}` &&
      subAdj.data?.adjustment?.reference === `REF_SUB_${ts}` &&
      sumBAfterAdj.data?.outstandingCommission === 77.2
  );

  // 17. Ban & Unban Partner (blocks job accept, preserves finance summary/login, restores on unban)
  const banRes = await request('POST', `/api/admin/finance/partners/${encodeURIComponent(partnerB.customId)}/ban`, adminToken, {
    action: 'BAN',
    reason: 'Repeated policy violation',
  });
  const bannedAccept = await request('POST', `/api/worker/jobs/BK_NONEXISTENT_${ts}/accept`, partnerBToken, {});
  const bannedSum = await request('GET', '/api/partner/finance/summary', partnerBToken);
  const unbanRes = await request('POST', `/api/admin/finance/partners/${encodeURIComponent(partnerB.customId)}/ban`, adminToken, {
    action: 'UNBAN',
    reason: 'Cleared after review',
  });
  check(
    '17. Ban prevents job acceptance (403 ACCOUNT_BANNED) while preserving finance access; Unban restores active status',
    banRes.status === 200 &&
      banRes.data?.partner?.accountStatus === 'banned' &&
      bannedAccept.status === 403 &&
      bannedAccept.data?.code === 'ACCOUNT_BANNED' &&
      bannedSum.status === 200 &&
      unbanRes.status === 200 &&
      unbanRes.data?.partner?.accountStatus === 'active',
    JSON.stringify({ ban: banRes.data, accept: bannedAccept.data, unban: unbanRes.data })
  );

  // 18. Partner list filters (ALL, OUTSTANDING, PAID) & CANONICAL_WORKER_ROLES inclusion
  const partnerCap = await User.create({
    customId: `WRK_CAP_${ts}`,
    employeeId: '899',
    phone: '+919876599899',
    name: 'Capital Role Partner',
    email: `cap.${ts}@homestepin.com`,
    passwordHash: hash,
    role: 'Partner',
    status: 'active',
    kycStatus: 'approved',
    emailVerified: true,
  });
  const [listAll, listDue, listPaid, searchPhone] = await Promise.all([
    request('GET', '/api/admin/finance/partners?filter=ALL&page=1&limit=25', adminToken),
    request('GET', '/api/admin/finance/partners?filter=OUTSTANDING', adminToken),
    request('GET', '/api/admin/finance/partners?filter=PAID', adminToken),
    request('GET', '/api/admin/finance/partners?search=9876599899', adminToken),
  ]);
  check(
    '18. Partner list ALL/Due/Paid filters & phone/canonical-role search return accurate backend records',
    listAll.status === 200 &&
      listAll.data?.partners?.some(p => p.partnerId === partnerCap.customId) &&
      listDue.data?.partners?.some(p => p.partnerId === partnerB.customId) &&
      listPaid.data?.partners?.some(p => p.partnerId === partnerA.customId) &&
      searchPhone.data?.partners?.some(p => p.partnerId === partnerCap.customId)
  );

  // 19. GET/POST comments on APPROVED settlement, 404 on invalid ID, 403 cross-partner ownership, balance unchanged
  const [adminGetCmt, partnerGetCmt, crossPartnerCmt, invalidCmt, adminReplyApproved] = await Promise.all([
    request('GET', `/api/admin/finance/settlements/${settlementId1}/comments`, adminToken),
    request('GET', `/api/partner/finance/settlements/${settlementId1}/comments`, partnerAToken),
    request('GET', `/api/partner/finance/settlements/${settlementId1}/comments`, partnerBToken),
    request('POST', `/api/admin/finance/settlements/INVALID_SETTLE_${ts}/comments`, adminToken, { message: 'Hello' }),
    request('POST', `/api/admin/finance/settlements/${settlementId1}/comments`, adminToken, { message: 'Receipt archived for audit.' }),
  ]);
  const sumAfterApprovedCmt = await request('GET', '/api/partner/finance/summary', partnerAToken);
  check(
    '19. GET/POST comments work on APPROVED claims, enforce 403/404, and never alter balance',
    adminGetCmt.status === 200 &&
      partnerGetCmt.status === 200 &&
      crossPartnerCmt.status === 403 &&
      invalidCmt.status === 404 &&
      adminReplyApproved.status === 200 &&
      (adminReplyApproved.data?.settlement?.comments?.length || 0) === 3 &&
      sumAfterApprovedCmt.data?.outstandingCommission === 0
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
