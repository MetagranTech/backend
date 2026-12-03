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
    if (data) req.write(data);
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
    name: 'Admin Confirm',
    email: `adm_conf_${ts}@test.local`,
    phone: `99911${String(ts).slice(-5)}`,
    role: 'admin',
    passwordHash,
    status: 'active',
  });
  const partnerUser = await User.create({
    name: 'Partner Confirm',
    email: `p_conf_${ts}@test.local`,
    phone: `88811${String(ts).slice(-5)}`,
    role: 'worker',
    employeeId: `EMP_CONF_${ts}`,
    passwordHash,
    status: 'active',
  });

  const adminToken = jwt.sign({ sub: String(adminUser._id), role: 'admin', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const models = getFinanceModels(getFinanceConnection());
  const pid = String(partnerUser._id);

  await models.PartnerFinancialAccount.create({
    partnerId: pid,
    partnerName: 'Partner Confirm',
    totalCodCollected: 10000,
    commissionGenerated: 1500,
    commissionPaid: 0,
    outstandingCommission: 1500,
  });
  await models.PartnerEarning.create({
    earningId: `EARN_CONF_${ts}`,
    eventId: `EVT_CONF_${ts}`,
    partnerId: pid,
    bookingId: `BK_CONF_${ts}`,
    service: 'AC Repair',
    grossAmount: 10000,
    commissionRatePercent: 15,
    commissionAmount: 1500,
    netAmount: 8500,
    status: 'EARNED',
    earnedAt: new Date(),
  });

  const sPartial = `SET_PARTIAL_${ts}`;
  const sExceed = `SET_EXCEED_${ts}`;
  const sFull = `SET_FULL_${ts}`;
  const sConc = `SET_CONC_${ts}`;
  await models.PartnerAdminSettlement.create([
    { settlementId: sPartial, partnerId: pid, amount: 500, paymentMethod: 'UPI', utrReference: `UTR1_${ts}`, status: 'PENDING', submittedAt: new Date() },
    { settlementId: sExceed, partnerId: pid, amount: 200, paymentMethod: 'UPI', utrReference: `UTR2_${ts}`, status: 'PENDING', submittedAt: new Date() },
    { settlementId: sFull, partnerId: pid, amount: 400, paymentMethod: 'UPI', utrReference: `UTR3_${ts}`, status: 'PENDING', submittedAt: new Date() },
    { settlementId: sConc, partnerId: pid, amount: 300, paymentMethod: 'UPI', utrReference: `UTR4_${ts}`, status: 'PENDING', submittedAt: new Date() },
  ]);

  // 1. Invalid amounts rejected (0, negative, NaN)
  const rZero = await request('POST', `/api/admin/finance/partners/${pid}/settlements/${sPartial}/confirm`, adminToken, { confirmedAmount: 0 });
  const rNeg = await request('POST', `/api/admin/finance/partners/${pid}/settlements/${sPartial}/confirm`, adminToken, { confirmedAmount: -50 });
  const rBad = await request('POST', `/api/admin/finance/partners/${pid}/settlements/${sPartial}/confirm`, adminToken, { confirmedAmount: 'abc' });
  check('Invalid amounts (0, -50, "abc") rejected with 400', rZero.status === 400 && rNeg.status === 400 && rBad.status === 400);

  // 2. Exceeding outstanding (1500) rejected
  const rOver = await request('POST', `/api/admin/finance/partners/${pid}/settlements/${sExceed}/confirm`, adminToken, { confirmedAmount: 1600 });
  check('Amount exceeding outstanding rejected with 400 AMOUNT_EXCEEDS_OUTSTANDING', rOver.status === 400);

  // 3. Partial / edited amount: partner claimed 500, Admin confirms 300
  const rPartial = await request('POST', `/api/admin/finance/partners/${pid}/settlements/${sPartial}/confirm`, adminToken, { confirmedAmount: 300 });
  const accAfterPartial = await models.PartnerFinancialAccount.findOne({ partnerId: pid }).lean();
  const settleAfterPartial = await models.PartnerAdminSettlement.findOne({ settlementId: sPartial }).lean();
  const ledPartial = await models.FinancialLedger.findOne({ settlementId: sPartial, entryType: 'COMMISSION_PAYMENT_UPI' }).lean();
  const auditPartial = await models.FinancialAuditLog.findOne({ settlementId: sPartial, action: 'SETTLEMENT_APPROVED' }).lean();
  check(
    'Partial/edited confirmation deducts 300, preserves original claim 500, and logs diff -200 in ledger & audit',
    rPartial.status === 200 &&
      settleAfterPartial.amount === 500 &&
      settleAfterPartial.verifiedAmount === 300 &&
      accAfterPartial.outstandingCommission === 1200 &&
      ledPartial.amount === 300 &&
      ledPartial.metadata.originalClaimedAmount === 500 &&
      ledPartial.metadata.confirmedAmount === 300 &&
      ledPartial.metadata.amountDifference === -200 &&
      auditPartial.afterState.originalClaimedAmount === 500 &&
      auditPartial.afterState.confirmedAmount === 300 &&
      auditPartial.afterState.amountDifference === -200,
    JSON.stringify({ out: accAfterPartial?.outstandingCommission, amt: settleAfterPartial?.amount, ver: settleAfterPartial?.verifiedAmount })
  );

  // 4. Duplicate confirmation does not deduct again
  const rDup = await request('POST', `/api/admin/finance/partners/${pid}/settlements/${sPartial}/confirm`, adminToken, { confirmedAmount: 300 });
  const accAfterDup = await models.PartnerFinancialAccount.findOne({ partnerId: pid }).lean();
  check('Duplicate confirmation is idempotent and does not deduct twice', rDup.status === 200 && rDup.json.alreadyConfirmed === true && accAfterDup.outstandingCommission === 1200);

  // 5. Unchanged full confirmation (400)
  const rFull = await request('POST', `/api/admin/finance/partners/${pid}/settlements/${sFull}/confirm`, adminToken, { confirmedAmount: 400 });
  const accAfterFull = await models.PartnerFinancialAccount.findOne({ partnerId: pid }).lean();
  check('Unchanged amount confirmation (400) deducts 400 -> 800 remaining', rFull.status === 200 && accAfterFull.outstandingCommission === 800);

  // 6. Concurrent confirmation race (300) -> only 1 deduction & 1 ledger entry
  const [c1, c2] = await Promise.all([
    request('POST', `/api/admin/finance/partners/${pid}/settlements/${sConc}/confirm`, adminToken, { confirmedAmount: 300 }),
    request('POST', `/api/admin/finance/partners/${pid}/settlements/${sConc}/confirm`, adminToken, { confirmedAmount: 300 }),
  ]);
  const accAfterConc = await models.PartnerFinancialAccount.findOne({ partnerId: pid }).lean();
  const concLedgers = await models.FinancialLedger.countDocuments({ settlementId: sConc, entryType: 'COMMISSION_PAYMENT_UPI' });
  check(
    'Concurrent confirmation deducts once (800 -> 500) and writes 1 ledger entry',
    c1.status === 200 && c2.status === 200 && accAfterConc.outstandingCommission === 500 && concLedgers === 1
  );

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
