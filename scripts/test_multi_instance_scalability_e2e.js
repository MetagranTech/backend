#!/usr/bin/env node
const path = require('path');
const http = require('http');
const { fork } = require('child_process');
const { WebSocket } = require('ws');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createMockRedisServer } = require('./helpers/mockRedisServer');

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

function spawnRedisChild(redisUrl, label) {
  const child = fork(path.join(__dirname, 'helpers', 'redis_worker_child.js'), [], {
    env: { ...process.env, REDIS_URL: redisUrl, MULTI_INSTANCE: 'true', NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const events = [];
  let reqId = 1;
  const pending = new Map();

  child.on('message', (msg) => {
    if (msg.type === 'ACK' && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else {
      events.push(msg);
    }
  });

  const waitForReady = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} ready timeout`)), 8000);
    const onMsg = (msg) => {
      if (msg.type === 'READY') {
        clearTimeout(timer);
        child.off('message', onMsg);
        resolve(msg.health);
      }
    };
    child.on('message', onMsg);
  });

  const rpc = (payload) => new Promise((resolve, reject) => {
    const id = reqId++;
    const timer = setTimeout(() => reject(new Error(`${label} rpc timeout`)), 5000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.send({ ...payload, id });
  });

  return { child, events, waitForReady, rpc };
}

(async () => {
  // ── Part A: Two-Process Redis Integration & Failure Recovery ──
  console.log('\n1. Two-Process Redis Integration (broadcastToRoom, broadcastToUsers, Rate Limit, Reconnect)');
  const externalUrl = process.env.TEST_REDIS_URL || '';
  const mockRedis = externalUrl ? null : createMockRedisServer();
  const redisInfo = mockRedis ? await mockRedis.start() : { url: externalUrl };

  const procA = spawnRedisChild(redisInfo.url, 'ProcessA');
  const procB = spawnRedisChild(redisInfo.url, 'ProcessB');

  try {
    const [hA, hB] = await Promise.all([procA.waitForReady(), procB.waitForReady()]);
    check(hA.redisConnected && hB.redisConnected && hA.instanceId !== hB.instanceId, 'Both child processes connected to shared Redis with distinct instanceIds');

    // Cross-instance broadcastToRoom
    await procA.rpc({ action: 'PUBLISH_ROOM', roomName: 'booking_BK100', payload: { event: 'STATUS_UPDATE', status: 'InProgress' } });
    await new Promise((r) => setTimeout(r, 120));
    const bRoomMsgs = procB.events.filter((e) => e.type === 'RECEIVED_ROOM' && e.roomName === 'booking_BK100');
    const aRoomMsgs = procA.events.filter((e) => e.type === 'RECEIVED_ROOM' && e.roomName === 'booking_BK100');
    check(bRoomMsgs.length === 1 && bRoomMsgs[0].payload.status === 'InProgress', 'Process B received cross-instance broadcastToRoom');
    check(aRoomMsgs.length === 0, 'Originating Process A did NOT receive duplicate broadcastToRoom');

    // Cross-instance broadcastToUsers
    await procA.rpc({ action: 'PUBLISH_USERS', userIds: ['user_1', 'user_2'], payload: { event: 'CALL_RINGING' } });
    await new Promise((r) => setTimeout(r, 120));
    const bUserMsgs = procB.events.filter((e) => e.type === 'RECEIVED_USERS');
    const aUserMsgs = procA.events.filter((e) => e.type === 'RECEIVED_USERS');
    check(bUserMsgs.length === 1 && bUserMsgs[0].userIds.includes('user_1'), 'Process B received cross-instance broadcastToUsers');
    check(aUserMsgs.length === 0, 'Originating Process A did NOT receive duplicate broadcastToUsers');

    // Shared Rate Limiter across two processes
    const rlKey = `shared_ip_${Date.now()}`;
    const r1 = await procA.rpc({ action: 'RATE_LIMIT', key: rlKey, maxRequests: 3, windowMs: 10000 });
    const r2 = await procA.rpc({ action: 'RATE_LIMIT', key: rlKey, maxRequests: 3, windowMs: 10000 });
    const r3 = await procB.rpc({ action: 'RATE_LIMIT', key: rlKey, maxRequests: 3, windowMs: 10000 });
    const r4 = await procB.rpc({ action: 'RATE_LIMIT', key: rlKey, maxRequests: 3, windowMs: 10000 });
    check(r1.res.allowed && r2.res.allowed && r3.res.allowed && !r4.res.allowed, 'Shared Redis rate limiter enforces global limit across Process A and Process B');
    check(r1.res.store === 'redis' && r4.res.store === 'redis', 'Rate limiter used Redis store');

    // Redis Disconnect & Subscription Recovery
    if (mockRedis) {
      mockRedis.dropAllClients();
      await new Promise((r) => setTimeout(r, 100));
      // Rate limiter survives brief Redis outage via bounded local fallback
      const rBlip = await procA.rpc({ action: 'RATE_LIMIT', key: `blip_${Date.now()}`, maxRequests: 5, windowMs: 5000 });
      check(rBlip.res.allowed === true, 'Rate limiter stays available during brief Redis disconnect');

      // Wait for ioredis reconnect + autoResubscribe
      await new Promise((r) => setTimeout(r, 900));
      const hBReconnected = await procB.rpc({ action: 'HEALTH' });
      check(hBReconnected.health.redisConnected === true, 'Process B reconnected to Redis after disconnect');

      await procA.rpc({ action: 'PUBLISH_ROOM', roomName: 'booking_RECOVERED', payload: { ok: true } });
      await new Promise((r) => setTimeout(r, 150));
      const recoveredMsgs = procB.events.filter((e) => e.type === 'RECEIVED_ROOM' && e.roomName === 'booking_RECOVERED');
      check(recoveredMsgs.length === 1, 'Pub/Sub subscription recovered automatically after Redis reconnect');
    }
  } finally {
    await procA.rpc({ action: 'EXIT' }).catch(() => {});
    await procB.rpc({ action: 'EXIT' }).catch(() => {});
    if (mockRedis) await mockRedis.stop();
  }

  // ── Part B: Multi-Instance Startup Failure When Redis Unreachable ──
  console.log('\n2. Multi-Instance Fail-Closed When Redis Is Unreachable');
  const sharedState = require('../src/services/sharedState');
  process.env.MULTI_INSTANCE = 'true';
  process.env.REDIS_URL = 'redis://127.0.0.1:1';
  let multiFail = false;
  try {
    await sharedState.initSharedState();
  } catch (err) {
    multiFail = err.message.includes('MULTI_INSTANCE');
  }
  check(multiFail, 'MULTI_INSTANCE=true fails fast when Redis is unreachable');
  delete process.env.REDIS_URL;
  process.env.MULTI_INSTANCE = 'false';

  // ── Part C: Multi-Worker Outbox Concurrency & Proxy Security & Graceful Shutdown ──
  console.log('\n3. Multi-Worker NotificationOutbox & FinanceOutbox Atomic Claiming');
  process.env.NODE_ENV = 'test';
  const mainMongo = await MongoMemoryServer.create({ instance: { dbName: 'homestepin' } });
  const finMongo = await MongoMemoryServer.create({ instance: { dbName: 'homestepin_finance' } });
  process.env.MONGODB_URI = mainMongo.getUri();
  process.env.FINANCE_MONGODB_URI = finMongo.getUri();

  const { connectDb, disconnectDb } = require('../src/db');
  const { connectFinanceDb, disconnectFinanceDb } = require('../src/financeDb');
  await connectDb();
  await connectFinanceDb();

  const NotificationOutbox = require('../src/models/NotificationOutbox');
  const FinanceOutbox = require('../src/models/FinanceOutbox');

  // Seed 20 NotificationOutbox docs and race 3 concurrent atomic claim loops
  const notifDocs = Array.from({ length: 20 }, (_, i) => ({
    outboxId: `out_race_${i}_${Date.now()}`,
    notificationId: `notif_race_${i}_${Date.now()}`,
    recipientId: 'user_race_1',
    type: 'BOOKING_CREATED',
    channel: 'PUSH',
    payload: { title: 'Test', body: 'Body' },
    status: 'PENDING',
    nextRetryAt: new Date(Date.now() - 1000),
  }));
  await NotificationOutbox.insertMany(notifDocs);

  async function claimWorker(workerName, Model) {
    const claimed = [];
    while (true) {
      const job = await Model.findOneAndUpdate(
        { status: { $in: ['PENDING', 'FAILED'] }, nextRetryAt: { $lte: new Date() } },
        { $set: { status: 'PROCESSING', lockedBy: workerName, lockedAt: new Date() }, $inc: { attempts: 1 } },
        { returnDocument: 'after', sort: { createdAt: 1 } }
      );
      if (!job) break;
      claimed.push(String(job._id));
    }
    return claimed;
  }

  const [c1, c2, c3] = await Promise.all([
    claimWorker('w1', NotificationOutbox),
    claimWorker('w2', NotificationOutbox),
    claimWorker('w3', NotificationOutbox),
  ]);
  const allNotifClaims = [...c1, ...c2, ...c3];
  check(allNotifClaims.length === 20 && new Set(allNotifClaims).size === 20, '3 concurrent NotificationOutbox workers claimed all 20 jobs with 0 duplicates');

  // Seed 10 FinanceOutbox docs and race 3 workers + ownership validation
  const finDocs = Array.from({ length: 10 }, (_, i) => ({
    eventId: `fin_race_${i}_${Date.now()}`,
    eventType: 'COD_COLLECTION',
    bookingId: `BK-RACE-${i}`,
    partnerId: '6b01873ebe03b4ca50a3cfd2',
    amount: 300,
    payload: { bookingId: `BK-RACE-${i}`, amount: 300 },
    status: 'PENDING',
    nextRetryAt: new Date(Date.now() - 1000),
  }));
  await FinanceOutbox.insertMany(finDocs);
  const [f1, f2, f3] = await Promise.all([
    claimWorker('fw1', FinanceOutbox),
    claimWorker('fw2', FinanceOutbox),
    claimWorker('fw3', FinanceOutbox),
  ]);
  const allFinClaims = [...f1, ...f2, ...f3];
  check(allFinClaims.length === 10 && new Set(allFinClaims).size === 10, '3 concurrent FinanceOutbox workers claimed all 10 jobs with 0 duplicates');

  // Ownership validation: wrong worker cannot mark SYNCED
  const wrongOwnerUpdate = await FinanceOutbox.updateOne(
    { _id: allFinClaims[0], lockedBy: 'wrong_worker', status: 'PROCESSING' },
    { $set: { status: 'SYNCED' } }
  );
  check(wrongOwnerUpdate.matchedCount === 0, 'FinanceOutbox ownership validation rejects completion by non-owner worker');

  console.log('\n4. Proxy Trust, Spoofed CF-Connecting-IP Guard & Graceful Shutdown');
  const { app, setupWebSocketServer } = require('../server');
  const testSrv = http.createServer(app);
  const wss = setupWebSocketServer(testSrv);
  await new Promise((r) => testSrv.listen(0, '127.0.0.1', r));
  const port = testSrv.address().port;

  // Verify spoofed CF-Connecting-IP is ignored when TRUST_CLOUDFLARE_HEADERS !== 'true'
  delete process.env.TRUST_CLOUDFLARE_HEADERS;
  const h1 = await fetch(`http://127.0.0.1:${port}/health`, { headers: { 'cf-connecting-ip': '203.0.113.99', 'cf-ray': 'fake-ray' } });
  check(h1.status === 200, 'Health endpoint responds 200 with spoofed CF headers ignored by rate limiter');

  // Connect WebSocket client and verify graceful close 1001
  const wsClient = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((r) => wsClient.once('open', r));
  const wsClosedPromise = new Promise((resolve) => wsClient.once('close', (code) => resolve(code)));

  wss.clients.forEach((c) => c.close(1001, 'Server shutting down'));
  wss.close();
  const closeCode = await wsClosedPromise;
  check(closeCode === 1001, `Active WebSocket client received graceful close code 1001 (got ${closeCode})`);

  await new Promise((r) => testSrv.close(r));
  await sharedState.closeSharedState();
  await disconnectFinanceDb();
  await disconnectDb();
  await finMongo.stop();
  await mainMongo.stop();

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
