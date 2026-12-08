#!/usr/bin/env node
const assert = require('assert');
const http = require('http');
const { MongoMemoryServer } = require('mongodb-memory-server');

let passed = 0;
let failed = 0;

function check(cond, label) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}`);
  }
}

(async () => {
  process.env.NODE_ENV = 'test';
  const mainMongo = await MongoMemoryServer.create({ instance: { dbName: 'homestepin' } });
  const finMongo = await MongoMemoryServer.create({ instance: { dbName: 'homestepin_finance' } });
  process.env.MONGODB_URI = mainMongo.getUri();
  process.env.FINANCE_MONGODB_URI = finMongo.getUri();

  const { connectDb, disconnectDb } = require('../src/db');
  const { connectFinanceDb, disconnectFinanceDb } = require('../src/financeDb');
  const FinanceOutbox = require('../src/models/FinanceOutbox');
  const financeService = require('../src/services/financeService');
  const sharedState = require('../src/services/sharedState');

  await connectDb();
  await connectFinanceDb();

  const { app } = require('../server');
  const testServer = http.createServer(app);
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${testServer.address().port}`;

  try {
    console.log('\n1. Trust Proxy & Health/Readiness Endpoints');
    check(app.get('trust proxy') === 1, 'Express trust proxy is configured (1)');

    const healthRes = await fetch(`${baseUrl}/health`);
    const healthJson = await healthRes.json();
    check(healthRes.status === 200, 'GET /health returns 200');
    check(healthJson.liveness === true && !healthJson.metrics, 'GET /health omits sensitive internal metrics');

    const readyRes = await fetch(`${baseUrl}/ready`);
    const readyJson = await readyRes.json();
    check(readyRes.status === 200 && readyJson.readiness === true, 'GET /ready returns 200 when both DBs connected');
    check(readyJson.checks?.mainDb === true && readyJson.checks?.financeDb === true, 'GET /ready checks both mainDb and financeDb');

    console.log('\n2. Readiness Fails Closed (503) When Finance DB Disconnects');
    await disconnectFinanceDb();
    const downRes = await fetch(`${baseUrl}/ready`);
    const downJson = await downRes.json();
    check(downRes.status === 503 && downJson.readiness === false, 'GET /ready returns 503 when financeDb is disconnected');
    await connectFinanceDb();
    const upAgainRes = await fetch(`${baseUrl}/ready`);
    check(upAgainRes.status === 200, 'GET /ready recovers to 200 after financeDb reconnects');

    console.log('\n3. Multi-Instance Redis Guard & Rate Limiter');
    const prevMulti = process.env.MULTI_INSTANCE;
    const prevRedis = process.env.REDIS_URL;
    process.env.MULTI_INSTANCE = 'true';
    delete process.env.REDIS_URL;
    let guardThrew = false;
    try {
      await sharedState.initSharedState();
    } catch (err) {
      guardThrew = err.message.includes('REDIS_URL is required');
    }
    check(guardThrew, 'MULTI_INSTANCE=true without REDIS_URL throws explicit error instead of unsafe fallback');
    process.env.MULTI_INSTANCE = prevMulti || 'false';
    if (prevRedis) process.env.REDIS_URL = prevRedis;

    const rl1 = await sharedState.checkRateLimit('1.2.3.4_/test', 2, 10000);
    const rl2 = await sharedState.checkRateLimit('1.2.3.4_/test', 2, 10000);
    const rl3 = await sharedState.checkRateLimit('1.2.3.4_/test', 2, 10000);
    check(rl1.allowed && rl2.allowed && !rl3.allowed, 'Rate limiter enforces maxRequests and blocks on 3rd request');

    console.log('\n4. Distributed FinanceOutbox Stale-Lock Recovery');
    const staleDoc = await FinanceOutbox.create({
      eventId: `evt_stale_${Date.now()}`,
      eventType: 'COD_COLLECTION',
      bookingId: 'BK-STALE-1',
      partnerId: '6b01873ebe03b4ca50a3cfd2',
      customerId: '6b01873ebe03b4ca50a3cfd3',
      amount: 500,
      payload: { bookingId: 'BK-STALE-1', amount: 500 },
      status: 'PROCESSING',
      lockedBy: 'crashed_worker_999',
      lockedAt: new Date(Date.now() - 120000),
      attempts: 1,
      nextRetryAt: new Date(Date.now() - 1000),
    });
    await financeService.processFinanceOutbox();
    const afterDoc = await FinanceOutbox.findById(staleDoc._id).lean();
    check(afterDoc.lockedBy === null && afterDoc.status !== 'PROCESSING', 'Abandoned FinanceOutbox lock recovered and lock released');
  } finally {
    await new Promise((resolve) => testServer.close(resolve));
    await sharedState.closeSharedState();
    await disconnectFinanceDb();
    await disconnectDb();
    await finMongo.stop();
    await mainMongo.stop();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
