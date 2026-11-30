'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'test-finance-access-secret-key-long-123456';
process.env.JWT_REFRESH_SECRET = 'test-finance-refresh-secret-key-long-123456';
process.env.PAYMENT_WEBHOOK_SECRET = 'test-finance-payment-webhook-secret-123456';
process.env.OTP_SECRET = 'test-finance-otp-secret-key-long-123456';
delete process.env.FINANCE_MONGODB_URI;
delete process.env.MONGO_FINANCE_URI;

const assert = require('assert');
const http = require('http');
const jwt = require('jsonwebtoken');
const { connectDb, disconnectDb } = require('../src/db');
const { connectFinanceDb, disconnectFinanceDb, getFinanceConnection } = require('../src/financeDb');
const { getFinanceModels } = require('../src/models/financeModels');
const User = require('../src/models/User');
const Payment = require('../src/models/Payment');
const Notification = require('../src/models/Notification');
const NotificationOutbox = require('../src/models/NotificationOutbox');
const fcmService = require('../src/services/fcmService');
const { app } = require('../server');

let server;
let baseUrl;

async function request(method, path, token, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contentType = response.headers.get('content-type') || '';
  const raw = await response.text();
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  return { status: response.status, contentType, json, raw };
}

function tokenFor(user) {
  return jwt.sign(
    { sub: String(user._id), role: user.role, name: user.name, email: user.email, tv: user.tokenVersion || 0 },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '10m' }
  );
}

function assertJson(response, status) {
  assert.strictEqual(response.status, status);
  assert.match(response.contentType, /application\/json/i);
  assert.ok(response.json && typeof response.json === 'object', 'expected a JSON object response');
}

async function main() {
  let passed = 0;
  const check = async (name, operation) => {
    await operation();
    passed++;
    console.log(`[PASS] ${name}`);
  };

  await connectDb();
  await connectFinanceDb();
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const admin = await User.create({ customId: 'fin_admin_e2e', name: 'Finance Admin', email: 'finance-admin@test.local', phone: '9000000101', passwordHash: 'test', role: 'admin', status: 'active' });
  const customer = await User.create({ customId: 'fin_customer_e2e', name: 'Finance Customer', email: 'finance-customer@test.local', phone: '9000000102', passwordHash: 'test', role: 'customer', status: 'active' });
  customer.fcmTokens = [{ token: 'finance-e2e-fcm-token', appType: 'customer', platform: 'android' }];
  await customer.save();
  fcmService.setTestFcmTransport(async payload => ({
    successCount: payload.tokens.length,
    failureCount: 0,
    responses: payload.tokens.map((_, index) => ({ success: true, messageId: `finance-e2e-fcm-${index}` })),
  }));
  const adminToken = tokenFor(admin);
  const customerToken = tokenFor(customer);
  const paymentsBefore = await Payment.countDocuments({});

  await check('Unauthenticated finance overview is JSON 401', async () => {
    const response = await request('GET', '/api/admin/finance/overview');
    assertJson(response, 401);
  });

  await check('Non-admin finance access is JSON 403', async () => {
    const response = await request('GET', '/api/admin/finance/overview', customerToken);
    assertJson(response, 403);
  });

  await check('Connected empty finance DB is distinct from unavailable DB', async () => {
    const response = await request('GET', '/api/admin/finance/overview', adminToken);
    assertJson(response, 200);
    assert.strictEqual(response.json.dataAvailable, true);
    assert.strictEqual(response.json.dataState, 'empty');
    assert.strictEqual(response.json.financeDb.isConnected, true);
    assert.strictEqual(response.json.overview.partnerAccountsCount, 0);
    assert.strictEqual(response.json.commissionConfig, null);
  });

  await check('Partner account lookup does not create a fabricated zero balance', async () => {
    const response = await request('GET', '/api/admin/finance/partners/partner-with-no-ledger', adminToken);
    assertJson(response, 200);
    assert.strictEqual(response.json.account, null);
    assert.deepStrictEqual(response.json.ledger, []);
    const models = getFinanceModels(getFinanceConnection());
    assert.strictEqual(await models.PartnerFinancialAccount.countDocuments({ partnerId: 'partner-with-no-ledger' }), 0);
  });

  await check('Settlement list endpoint returns JSON independently', async () => {
    const response = await request('GET', '/api/admin/finance/settlements', adminToken);
    assertJson(response, 200);
    assert.deepStrictEqual(response.json.settlements, []);
  });

  await check('Commission GET distinguishes no configured policy', async () => {
    const response = await request('GET', '/api/admin/finance/commission', adminToken);
    assertJson(response, 200);
    assert.strictEqual(response.json.commission, null);
  });

  let commission;
  await check('Commission POST uses the finance service and returns JSON', async () => {
    const response = await request('POST', '/api/admin/finance/commission', adminToken, {
      ratePercent: 10,
      effectiveFrom: new Date().toISOString(),
      reason: 'Isolated API test policy',
    });
    assertJson(response, 200);
    assert.strictEqual(response.json.commission.ratePercent, 10);
    commission = response.json.commission;
  });

  await check('Admin adjustment endpoint records only in isolated finance DB', async () => {
    const response = await request('POST', '/api/admin/finance/adjustments', adminToken, {
      partnerId: 'partner_finance_e2e',
      type: 'CREDIT',
      amount: 12.5,
      reason: 'Isolated API test adjustment',
      idempotencyKey: 'finance-api-e2e-adjustment-1',
    });
    assertJson(response, 200);
    assert.ok(response.json.adjustment.adjustmentId);
  });

  await check('Partner account endpoint returns the recorded finance ledger', async () => {
    const response = await request('GET', '/api/admin/finance/partners/partner_finance_e2e', adminToken);
    assertJson(response, 200);
    assert.strictEqual(response.json.account.partnerId, 'partner_finance_e2e');
    assert.strictEqual(response.json.ledger.length, 1);
  });

  await check('Settlement review rejects invalid action with JSON 400', async () => {
    const response = await request('POST', '/api/admin/finance/settlements/no-such-settlement/review', adminToken, { action: 'INVALID' });
    assertJson(response, 400);
  });

  await check('Reconciliation endpoint returns its independent result', async () => {
    const response = await request('POST', '/api/admin/finance/reconcile', adminToken, {});
    assertJson(response, 200);
    assert.strictEqual(response.json.result.checkedBookings, 0);
    assert.strictEqual(response.json.result.missingEnqueued, 0);
  });

  await check('Incorrect API route returns JSON 404', async () => {
    const response = await request('GET', '/api/admin/finance/not-a-route', adminToken);
    assertJson(response, 404);
    assert.strictEqual(response.json.code, 'API_ROUTE_NOT_FOUND');
  });

  await check('Obsolete-provider dead letter can be safely requeued through direct FCM once', async () => {
    const outboxCountBefore = await NotificationOutbox.countDocuments({});
    const notificationCountBefore = await Notification.countDocuments({});
    await Notification.create({
      notificationId: 'obsolete-provider-notification-finance-e2e',
      recipientId: String(customer._id),
      eventId: 'obsolete-provider-event-finance-e2e',
      type: 'GENERAL',
      title: 'Existing notification',
      body: 'Retry the existing event',
    });
    const outbox = await NotificationOutbox.create({
      outboxId: 'obsolete-provider-finance-e2e',
      notificationId: 'obsolete-provider-notification-finance-e2e',
      eventId: 'obsolete-provider-event-finance-e2e',
      recipientId: String(customer._id),
      type: 'GENERAL',
      channel: 'PUSH',
      payload: { title: 'Existing notification', body: 'Retry the existing event', data: {} },
      status: 'DEAD_LETTER',
      attempts: 1,
      lastError: '[ONESIGNAL_HTTP_ERR] status=400 idempotency_key is not a valid UUID',
      nextRetryAt: null,
    });
    const response = await request('POST', '/api/admin/notifications/outbox/requeue-obsolete-provider', adminToken, { limit: 10 });
    assertJson(response, 200);
    assert.strictEqual(response.json.requeued, 1);
    let finalRecord;
    for (let attempt = 0; attempt < 30; attempt++) {
      finalRecord = await NotificationOutbox.findById(outbox._id).lean();
      if (finalRecord.status === 'ACCEPTED') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.strictEqual(finalRecord.status, 'ACCEPTED');
    assert.strictEqual(finalRecord.notificationId, 'obsolete-provider-notification-finance-e2e');
    assert.strictEqual(await NotificationOutbox.countDocuments({}), outboxCountBefore + 1);
    assert.strictEqual(await Notification.countDocuments({}), notificationCountBefore + 1);
    assert.strictEqual(await Notification.countDocuments({ notificationId: finalRecord.notificationId }), 1);
    const repeated = await request('POST', '/api/admin/notifications/outbox/requeue-obsolete-provider', adminToken, { limit: 10 });
    assertJson(repeated, 200);
    assert.strictEqual(repeated.json.requeued, 0);
  });

  await check('Obsolete-provider requeue remains admin-only', async () => {
    const response = await request('POST', '/api/admin/notifications/outbox/requeue-obsolete-provider', customerToken, { limit: 10 });
    assertJson(response, 403);
  });

  await check('Finance DB connection failure returns JSON 503 with unavailable state and no balances', async () => {
    await disconnectFinanceDb();
    process.env.FINANCE_MONGODB_URI = 'mongodb://127.0.0.1:1/finance_api_unavailable_test';
    const response = await request('GET', '/api/admin/finance/overview', adminToken);
    assertJson(response, 503);
    assert.strictEqual(response.json.dataAvailable, false);
    assert.strictEqual(response.json.financeDb.isConnected, false);
    assert.strictEqual(response.json.code, 'FINANCE_DB_UNAVAILABLE');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(response.json, 'overview'), false);
    assert.doesNotMatch(JSON.stringify(response.json), /mongodb:\/\/[^\s"']+:[^\s"']+@/i);
    delete process.env.FINANCE_MONGODB_URI;
  });

  await check('Historical payment collection remains unchanged by finance routes', async () => {
    assert.strictEqual(await Payment.countDocuments({}), paymentsBefore);
  });

  assert.ok(commission);
  console.log(`Finance API E2E: ${passed} passed, 0 failed.`);
}

main()
  .catch(err => {
    console.error('Finance API E2E failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { if (server) await new Promise(resolve => server.close(resolve)); } catch {}
    try { await disconnectFinanceDb(); } catch {}
    try { await disconnectDb(); } catch {}
  });
