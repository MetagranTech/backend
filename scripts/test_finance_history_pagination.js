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

async function request(method, reqPath, token) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const req = http.request(
      url,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      res => {
        let raw = '';
        res.on('data', c => (raw += c));
        res.on('end', () => {
          let json = {};
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch (_) {
            json = { raw };
          }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function run() {
  await connectDb();
  await connectFinanceDb();

  await new Promise(resolve => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const ts = Date.now();
  const passwordHash = await bcrypt.hash('Pass@1234', 6);
  const adminUser = await User.create({
    name: 'Admin Pagination',
    email: `adm_pag_${ts}@test.local`,
    phone: `99900${String(ts).slice(-5)}`,
    role: 'admin',
    passwordHash,
    status: 'active',
  });
  const partnerA = await User.create({
    name: 'Partner A',
    email: `pa_${ts}@test.local`,
    phone: `88800${String(ts).slice(-5)}`,
    role: 'worker',
    employeeId: `EMP_A_${ts}`,
    passwordHash,
    status: 'active',
  });
  const partnerB = await User.create({
    name: 'Partner B',
    email: `pb_${ts}@test.local`,
    phone: `77700${String(ts).slice(-5)}`,
    role: 'worker',
    employeeId: `EMP_B_${ts}`,
    passwordHash,
    status: 'active',
  });
  const partnerZero = await User.create({
    name: 'Partner Zero',
    email: `pz_${ts}@test.local`,
    phone: `66600${String(ts).slice(-5)}`,
    role: 'worker',
    employeeId: `EMP_Z_${ts}`,
    passwordHash,
    status: 'active',
  });

  const adminToken = jwt.sign({ sub: String(adminUser._id), role: 'admin', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const tokenA = jwt.sign({ sub: String(partnerA._id), role: 'worker', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const tokenB = jwt.sign({ sub: String(partnerB._id), role: 'worker', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const tokenZ = jwt.sign({ sub: String(partnerZero._id), role: 'worker', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });

  const models = getFinanceModels(getFinanceConnection());
  const pidA = String(partnerA._id);
  const pidB = String(partnerB._id);

  // Seed Partner A: 12 COD, 12 Earnings, 7 Settlements, 9 Commission Ledger entries
  await models.PartnerFinancialAccount.create({
    partnerId: pidA,
    partnerName: 'Partner A',
    totalCodCollected: 12000,
    commissionGenerated: 1800,
    commissionPaid: 500,
    outstandingCommission: 1300,
  });
  await models.PartnerFinancialAccount.create({
    partnerId: pidB,
    partnerName: 'Partner B',
    totalCodCollected: 5000,
    commissionGenerated: 750,
    commissionPaid: 0,
    outstandingCommission: 750,
  });

  const now = Date.now();
  for (let i = 0; i < 12; i++) {
    const dt = new Date(now - i * 86400000); // i=0 is newest, i=11 is 11 days ago
    await models.PartnerEarning.create({
      earningId: `EARN_A_${ts}_${i}`,
      eventId: `EVT_EARN_A_${ts}_${i}`,
      partnerId: pidA,
      bookingId: `BK_A_${ts}_${i}`,
      service: `Service A ${i}`,
      grossAmount: 1000,
      commissionRatePercent: 15,
      commissionAmount: 150,
      netAmount: 850,
      status: 'EARNED',
      earnedAt: dt,
    });
    await models.CODCollection.create({
      collectionId: `COD_A_${ts}_${i}`,
      eventId: `EVT_COD_A_${ts}_${i}`,
      partnerId: pidA,
      collectedBy: pidA,
      bookingId: `BK_A_${ts}_${i}`,
      serviceName: `Service A ${i}`,
      amount: 1000,
      status: 'COLLECTED',
      collectedAt: dt,
    });
  }
  for (let i = 0; i < 7; i++) {
    const dt = new Date(now - i * 3600000);
    await models.PartnerAdminSettlement.create({
      settlementId: `SET_A_${ts}_${i}`,
      partnerId: pidA,
      amount: 100 + i,
      paymentMethod: 'UPI',
      utrReference: `UTRA${i}`,
      status: 'PENDING',
      submittedAt: dt,
    });
  }
  for (let i = 0; i < 9; i++) {
    const dt = new Date(now - i * 3600000);
    await models.FinancialLedger.create({
      ledgerId: `LED_A_${ts}_${i}`,
      eventId: `EVT_LED_A_${ts}_${i}`,
      partnerId: pidA,
      entryType: 'COMMISSION_ACCRUED',
      direction: 'DEBIT',
      amount: 150,
      balanceBefore: i * 150,
      balanceAfter: (i + 1) * 150,
      description: `Ledger A ${i}`,
      actorId: 'SYSTEM',
      actorRole: 'system',
      createdAt: dt,
    });
  }

  // Seed Partner B: exactly 5 records each
  for (let i = 0; i < 5; i++) {
    const dt = new Date(now - i * 3600000);
    await models.PartnerEarning.create({
      earningId: `EARN_B_${ts}_${i}`,
      eventId: `EVT_EARN_B_${ts}_${i}`,
      partnerId: pidB,
      bookingId: `BK_B_${ts}_${i}`,
      service: `Service B ${i}`,
      grossAmount: 1000,
      commissionRatePercent: 15,
      commissionAmount: 150,
      netAmount: 850,
      status: 'EARNED',
      earnedAt: dt,
    });
    await models.CODCollection.create({
      collectionId: `COD_B_${ts}_${i}`,
      eventId: `EVT_COD_B_${ts}_${i}`,
      partnerId: pidB,
      collectedBy: pidB,
      bookingId: `BK_B_${ts}_${i}`,
      serviceName: `Service B ${i}`,
      amount: 1000,
      status: 'COLLECTED',
      collectedAt: dt,
    });
    await models.PartnerAdminSettlement.create({
      settlementId: `SET_B_${ts}_${i}`,
      partnerId: pidB,
      amount: 200,
      paymentMethod: 'UPI',
      utrReference: `UTRB${i}`,
      status: 'PENDING',
      submittedAt: dt,
    });
    await models.FinancialLedger.create({
      ledgerId: `LED_B_${ts}_${i}`,
      eventId: `EVT_LED_B_${ts}_${i}`,
      partnerId: pidB,
      entryType: 'COMMISSION_ACCRUED',
      direction: 'DEBIT',
      amount: 150,
      balanceBefore: 0,
      balanceAfter: 150,
      description: `Ledger B ${i}`,
      actorId: 'SYSTEM',
      actorRole: 'system',
      createdAt: dt,
    });
  }

  // 1. Partner A initial load (limit=5) -> 5 latest records & exact totals
  const pAInit = await request('GET', '/api/partner/finance/history?page=1&limit=5', tokenA);
  check(
    'Partner A initial load returns 5 latest records & exact totals',
    pAInit.status === 200 &&
      pAInit.json.transactions.length === 5 &&
      pAInit.json.transactions[0].earningId === `EARN_A_${ts}_0` &&
      pAInit.json.pagination.total === 12 &&
      pAInit.json.settlements.length === 5 &&
      pAInit.json.settlementsPagination.total === 7 &&
      pAInit.json.ledger.length === 5 &&
      pAInit.json.ledgerPagination.total === 9,
    JSON.stringify(pAInit.json.pagination)
  );

  // 2. Partner A multi-page fetch for all 3 sections -> no duplicates, all records, newest-first
  async function fetchAllPartnerSection(section) {
    let pg = 1;
    let totalPages = 1;
    const all = [];
    do {
      const r = await request('GET', `/api/partner/finance/history?section=${section}&page=${pg}&limit=5`, tokenA);
      all.push(...(r.json[section] || []));
      totalPages = r.json.pagination.totalPages;
      pg += 1;
    } while (pg <= totalPages);
    return all;
  }
  const allTxA = await fetchAllPartnerSection('transactions');
  const allSetA = await fetchAllPartnerSection('settlements');
  const allLedA = await fetchAllPartnerSection('ledger');
  check(
    'Partner A View All pagination retrieves 12 tx, 7 settlements, 9 ledger without duplicates',
    new Set(allTxA.map(x => x.earningId)).size === 12 &&
      allTxA.length === 12 &&
      new Set(allSetA.map(x => x.settlementId)).size === 7 &&
      allSetA.length === 7 &&
      new Set(allLedA.map(x => x.ledgerId)).size === 9 &&
      allLedA.length === 9
  );

  // 3. Partner date filter works with pagination (last 3 days -> i=0,1,2,3 -> 4 records)
  const threeDaysAgo = new Date(now - 3 * 86400000 - 1000).toISOString();
  const pADate = await request(
    'GET',
    `/api/partner/finance/history?section=transactions&page=1&limit=5&startDate=${encodeURIComponent(threeDaysAgo)}`,
    tokenA
  );
  check(
    'Partner date filter returns filtered count & records',
    pADate.status === 200 && pADate.json.transactions.length === 4 && pADate.json.pagination.total === 4,
    `got ${pADate.json.transactions?.length}`
  );

  // 4. Partner B (exactly 5) & Partner Zero (0 records) + Ownership isolation
  const pBInit = await request('GET', '/api/partner/finance/history?page=1&limit=5', tokenB);
  const pZInit = await request('GET', '/api/partner/finance/history?page=1&limit=5', tokenZ);
  check(
    'Partner B gets only own 5 records; Partner Zero gets 0 records',
    pBInit.json.transactions.every(t => t.earningId.startsWith(`EARN_B_${ts}`)) &&
      pBInit.json.pagination.total === 5 &&
      pZInit.json.transactions.length === 0 &&
      pZInit.json.settlements.length === 0 &&
      pZInit.json.ledger.length === 0
  );

  // 5. Admin Partner A initial load (limit=5) & multi-page section expansion + totals unchanged
  const admAInit = await request('GET', `/api/admin/finance/partners/${pidA}?limit=5`, adminToken);
  check(
    'Admin Partner A initial load returns 5 latest & exact totals',
    admAInit.status === 200 &&
      admAInit.json.codHistory.length === 5 &&
      admAInit.json.pagination.cod.total === 12 &&
      admAInit.json.ledger.length === 5 &&
      admAInit.json.pagination.commission.total === 9 &&
      admAInit.json.settlements.length === 5 &&
      admAInit.json.pagination.settlements.total === 7 &&
      admAInit.json.account.totalCodCollected === 12000 &&
      admAInit.json.account.outstandingCommission === 1800,
    JSON.stringify({
      status: admAInit.status,
      codLen: admAInit.json.codHistory?.length,
      pag: admAInit.json.pagination,
      acc: admAInit.json.account,
    })
  );

  async function fetchAllAdminSection(section, key) {
    let pg = 1;
    let totalPages = 1;
    const all = [];
    do {
      const r = await request('GET', `/api/admin/finance/partners/${pidA}?section=${section}&page=${pg}&limit=5`, adminToken);
      all.push(...(r.json[key] || []));
      totalPages = r.json.pagination.totalPages;
      pg += 1;
    } while (pg <= totalPages);
    return all;
  }
  const admCodAll = await fetchAllAdminSection('cod', 'codHistory');
  const admCommAll = await fetchAllAdminSection('commission', 'ledger');
  const admSetAll = await fetchAllAdminSection('settlements', 'settlements');
  check(
    'Admin Partner A View All pagination retrieves 12 COD, 9 commission, 7 settlements with zero duplicates & partner isolation',
    admCodAll.length === 12 &&
      new Set(admCodAll.map(c => c.collectionId)).size === 12 &&
      admCodAll.every(c => c.partnerId === pidA) &&
      admCommAll.length === 9 &&
      new Set(admCommAll.map(l => l.ledgerId)).size === 9 &&
      admCommAll.every(l => l.partnerId === pidA) &&
      admSetAll.length === 7 &&
      new Set(admSetAll.map(s => s.settlementId)).size === 7 &&
      admSetAll.every(s => s.partnerId === pidA)
  );

  // 6. RBAC check: partner token cannot access admin partner profile
  const unauthAdmin = await request('GET', `/api/admin/finance/partners/${pidA}`, tokenA);
  check('RBAC blocks partner from admin finance endpoint', unauthAdmin.status === 403);

  // 7. Invalid partner ID returns 404
  const notFoundRes = await request('GET', '/api/admin/finance/partners/INVALID_PARTNER_999', adminToken);
  check('Invalid partner ID returns 404 Not Found', notFoundRes.status === 404, `got ${notFoundRes.status}`);

  await new Promise(resolve => server.close(resolve));
  await disconnectFinanceDb();
  await disconnectDb();

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(async err => {
  console.error(err);
  try {
    if (server) await new Promise(resolve => server.close(resolve));
    await disconnectFinanceDb();
    await disconnectDb();
  } catch (_) {}
  process.exit(1);
});
