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
    if (body) req.write(JSON.stringify(body));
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
  const admin = await User.create({
    customId: `ADM_PF_${Date.now()}`,
    name: 'Admin Finance',
    email: `adm.pf.${Date.now()}@homestepin.com`,
    passwordHash: hash,
    role: 'admin',
    adminRole: 'SUPER_ADMIN',
    status: 'active',
    emailVerified: true,
  });
  const partnerA = await User.create({
    customId: `WRK_PF_A_${Date.now()}`,
    employeeId: '888',
    name: 'Partner A',
    email: `wrka.pf.${Date.now()}@homestepin.com`,
    passwordHash: hash,
    role: 'worker',
    status: 'active',
    emailVerified: true,
  });
  const partnerB = await User.create({
    customId: `WRK_PF_B_${Date.now()}`,
    employeeId: '889',
    name: 'Partner B',
    email: `wrkb.pf.${Date.now()}@homestepin.com`,
    passwordHash: hash,
    role: 'worker',
    status: 'active',
    emailVerified: true,
  });
  const customer = await User.create({
    customId: `CUST_PF_${Date.now()}`,
    name: 'Customer PF',
    email: `cust.pf.${Date.now()}@homestepin.com`,
    passwordHash: hash,
    role: 'customer',
    status: 'active',
    emailVerified: true,
  });

  const adminToken = jwt.sign({ sub: admin._id.toString(), role: 'admin', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const partnerAToken = jwt.sign({ sub: partnerA._id.toString(), role: 'worker', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const partnerBToken = jwt.sign({ sub: partnerB._id.toString(), role: 'worker', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const customerToken = jwt.sign({ sub: customer._id.toString(), role: 'customer', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });

  // 1. Unauthorized & RBAC
  const unauth = await request('GET', '/api/partner/finance/history?page=1&limit=10');
  check('1. Unauthenticated /api/partner/finance/history returns 401', unauth.status === 401);

  const custForbidden = await request('GET', '/api/partner/finance/history?page=1&limit=10', customerToken);
  check('2. Customer accessing partner finance history returns 403', custForbidden.status === 403);

  // 2. Empty history
  const emptyHist = await request('GET', '/api/partner/finance/history?page=1&limit=10', partnerAToken);
  check('3. Empty history returns 200 with empty transactions and pagination',
    emptyHist.status === 200 &&
    Array.isArray(emptyHist.data?.transactions) &&
    emptyHist.data.transactions.length === 0 &&
    emptyHist.data?.pagination?.total === 0 &&
    emptyHist.data?.pagination?.totalPages === 1
  );

  // 3. Invalid pagination
  const badPage = await request('GET', '/api/partner/finance/history?page=0&limit=10', partnerAToken);
  check('4. Invalid page=0 returns 400 INVALID_PAGINATION', badPage.status === 400 && badPage.data?.code === 'INVALID_PAGINATION');

  const badLimit = await request('GET', '/api/partner/finance/history?page=1&limit=500', partnerAToken);
  check('5. Invalid limit=500 returns 400 INVALID_PAGINATION', badLimit.status === 400 && badLimit.data?.code === 'INVALID_PAGINATION');

  // 4. Configure 20% commission and seed genuine Partner A & B earnings
  await financeService.setCommissionConfig({ ratePercent: 20, adminId: admin._id.toString(), reason: 'Standard 20% test policy' });
  const { PartnerFinancialAccount, PartnerEarning } = getFinanceModels(getFinanceConnection());
  await PartnerFinancialAccount.create({
    partnerId: partnerA._id.toString(),
    partnerName: 'Partner A',
    totalCodCollected: 3000,
    grossEarnings: 3000,
    totalCommissionPayable: 600,
    netEarnings: 2400,
    outstandingCommission: 600,
    completedCodBookingsCount: 3,
  });
  await PartnerEarning.create([
    { eventId: 'evt_a_1', earningId: 'earn_a_1', bookingId: 'BK-A-1', partnerId: partnerA._id.toString(), service: 'AC Service', grossAmount: 1000, commissionRatePercent: 20, commissionAmount: 200, netAmount: 800, earnedAt: new Date(Date.now() - 3000) },
    { eventId: 'evt_a_2', earningId: 'earn_a_2', bookingId: 'BK-A-2', partnerId: partnerA._id.toString(), service: 'Plumbing', grossAmount: 1000, commissionRatePercent: 20, commissionAmount: 200, netAmount: 800, earnedAt: new Date(Date.now() - 2000) },
    { eventId: 'evt_a_3', earningId: 'earn_a_3', bookingId: 'BK-A-3', partnerId: partnerA._id.toString(), service: 'Electrical', grossAmount: 1000, commissionRatePercent: 20, commissionAmount: 200, netAmount: 800, earnedAt: new Date(Date.now() - 1000) },
    { eventId: 'evt_b_1', earningId: 'earn_b_1', bookingId: 'BK-B-1', partnerId: partnerB._id.toString(), service: 'Painting', grossAmount: 2000, commissionRatePercent: 20, commissionAmount: 400, netAmount: 1600, earnedAt: new Date() },
  ]);

  // 5. Commission summary & history isolation + pagination
  const sumA = await request('GET', '/api/partner/finance/summary', partnerAToken);
  check('6. Partner A summary returns accurate 20% rate and ₹600 outstanding',
    sumA.status === 200 &&
    sumA.data?.outstandingCommission === 600 &&
    sumA.data?.currentCommissionRatePercent === 20
  );

  const histPage1 = await request('GET', '/api/partner/finance/history?page=1&limit=2', partnerAToken);
  check('7. Partner A pagination page=1&limit=2 returns 2 of 3 records and excludes Partner B',
    histPage1.status === 200 &&
    histPage1.data?.transactions?.length === 2 &&
    histPage1.data?.pagination?.total === 3 &&
    histPage1.data?.pagination?.totalPages === 2 &&
    histPage1.data.transactions.every(t => t.bookingId.startsWith('BK-A-'))
  );

  const histPage2 = await request('GET', '/api/partner/finance/history?page=2&limit=2', partnerAToken);
  check('8. Partner A pagination page=2&limit=2 returns remaining 1 record',
    histPage2.status === 200 && histPage2.data?.transactions?.length === 1
  );

  // Partner B cannot see Partner A records even if passing ?partnerId=...
  const histB = await request('GET', `/api/partner/finance/history?page=1&limit=10&partnerId=${partnerA._id}`, partnerBToken);
  check('9. Partner B cannot access Partner A records via query parameter',
    histB.status === 200 &&
    histB.data?.transactions?.length === 1 &&
    histB.data.transactions[0].bookingId === 'BK-B-1'
  );

  // 6. Settlement submission + idempotency + admin approval
  const idemKey = `idem_pf_${Date.now()}`;
  const settle1 = await request('POST', '/api/partner/finance/settlements', partnerAToken, {
    amount: 250,
    paymentMethod: 'UPI',
    utrReference: 'UTR123456789',
    idempotencyKey: idemKey,
  });
  check('10. Settlement submission creates PENDING settlement',
    settle1.status === 200 && settle1.data?.success === true && settle1.data?.settlement?.status === 'PENDING'
  );

  const settleDup = await request('POST', '/api/partner/finance/settlements', partnerAToken, {
    amount: 250,
    paymentMethod: 'UPI',
    utrReference: 'UTR123456789',
    idempotencyKey: idemKey,
  });
  check('11. Duplicate settlement idempotencyKey returns same settlementId without duplicating',
    settleDup.status === 200 && settleDup.data?.settlement?.settlementId === settle1.data?.settlement?.settlementId
  );

  const approveRes = await request('POST', `/api/admin/finance/settlements/${settle1.data.settlement.settlementId}/review`, adminToken, {
    action: 'APPROVE',
  });
  check('12. Admin approval transitions settlement to APPROVED and updates outstanding commission to ₹350',
    approveRes.status === 200 && approveRes.data?.settlement?.status === 'APPROVED'
  );

  const sumAfterApprove = await request('GET', '/api/partner/finance/summary', partnerAToken);
  check('13. Outstanding commission reduced from ₹600 to ₹350 after admin approval',
    sumAfterApprove.status === 200 && sumAfterApprove.data?.outstandingCommission === 350
  );

  // 7. Zero commission configuration + historical preservation
  await financeService.setCommissionConfig({ ratePercent: 0, adminId: admin._id.toString(), reason: 'Promo 0% test' });
  const sumZero = await request('GET', '/api/partner/finance/summary', partnerAToken);
  const histAfterZero = await request('GET', '/api/partner/finance/history?page=1&limit=10', partnerAToken);
  check('14. Zero commission config reflects 0% in summary while preserving historical 20% earnings',
    sumZero.status === 200 &&
    sumZero.data?.currentCommissionRatePercent === 0 &&
    histAfterZero.data?.transactions?.every(t => t.commissionRatePercent === 20)
  );

  // 8. Finance DB unavailable returns 503 JSON
  await disconnectFinanceDb();
  const prevFinanceUri = process.env.FINANCE_MONGODB_URI;
  process.env.FINANCE_MONGODB_URI = 'mongodb://127.0.0.1:1/partner_finance_unavailable_test';
  const dbDownRes = await request('GET', '/api/partner/finance/history?page=1&limit=10', partnerAToken);
  check('15. Finance DB unavailable returns JSON 503 FINANCE_DB_UNAVAILABLE',
    dbDownRes.status === 503 && dbDownRes.data?.code === 'FINANCE_DB_UNAVAILABLE'
  );
  if (prevFinanceUri !== undefined) process.env.FINANCE_MONGODB_URI = prevFinanceUri;
  else delete process.env.FINANCE_MONGODB_URI;

  await new Promise(resolve => server.close(resolve));
  await disconnectDb();
  console.log(`\nPARTNER FINANCE E2E SUMMARY: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
