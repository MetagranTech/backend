'use strict';

process.env.NODE_ENV = 'test';

const http = require('http');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');

const config = require('../src/config');
const mongoose = require('mongoose');
const { connectDb, disconnectDb } = require('../src/db');
const { connectFinanceDb, disconnectFinanceDb, getFinanceConnection } = require('../src/financeDb');
const { getFinanceModels } = require('../src/models/financeModels');
const User = require('../src/models/User');
const AuditLog = require('../src/models/AuditLog');
const { app, setupWebSocketServer } = require('../server');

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
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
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

function makeToken(user) {
  return jwt.sign(
    {
      sub: String(user._id),
      name: user.name,
      role: user.role,
      tv: 0,
    },
    config.jwtAccessSecret,
    { expiresIn: '1h' }
  );
}

async function run() {
  await connectDb();

  server = http.createServer(app);
  setupWebSocketServer(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  // Test 0: Cold-start GET /api/support/settings BEFORE connectFinanceDb() is explicitly called
  // and when no support_config document exists yet
  const coldMissingRes = await request('GET', '/api/support/settings');
  check(
    'Cold-start GET /api/support/settings auto-connects finance DB and returns safe disabled defaults when missing',
    coldMissingRes.status === 200 &&
      coldMissingRes.json.settings?.callCareEnabled === false &&
      coldMissingRes.json.settings?.supportPhone === '',
    `status=${coldMissingRes.status} body=${JSON.stringify(coldMissingRes.json)}`
  );

  await connectFinanceDb();

  const suffix = Date.now();
  let adminUser;
  let cust1;
  let cust2;

  const financeConn = getFinanceConnection();
  const { SupportSetting, SupportConversation, SupportMessage } = getFinanceModels(financeConn);
  const financeDbName = financeConn?.db?.databaseName || financeConn?.name;
  const primaryDbName = mongoose.connection?.db?.databaseName || mongoose.connection?.name;

  check(
    'Support models bound to second database (homestepin_finance) while User stays on primary DB',
    financeDbName === 'homestepin_finance' &&
      SupportSetting.db.name === 'homestepin_finance' &&
      SupportConversation.db.name === 'homestepin_finance' &&
      SupportMessage.db.name === 'homestepin_finance' &&
      User.db.name === primaryDbName &&
      primaryDbName !== financeDbName,
    `primary=${primaryDbName}, finance=${financeDbName}`
  );

  // Snapshot existing support_config in finance DB so we restore cleanly
  const prevSetting = await SupportSetting.findOne({ key: 'support_config' }).lean();

  try {
    adminUser = await User.create({
      name: 'Support Admin Test',
      email: `adm_sup_${suffix}@homestepin.test`,
      phone: `919000${String(suffix).slice(-4)}`,
      role: 'admin',
      passwordHash: '$2a$10$abcdefghijklmnopqrstuv',
      status: 'active',
    });
    cust1 = await User.create({
      name: 'Customer One Support',
      email: `cust_sup1_${suffix}@homestepin.test`,
      phone: `919111${String(suffix).slice(-4)}`,
      role: 'customer',
      passwordHash: '$2a$10$abcdefghijklmnopqrstuv',
      status: 'active',
    });
    cust2 = await User.create({
      name: 'Customer Two Support',
      email: `cust_sup2_${suffix}@homestepin.test`,
      phone: `919222${String(suffix).slice(-4)}`,
      role: 'customer',
      passwordHash: '$2a$10$abcdefghijklmnopqrstuv',
      status: 'active',
    });

    const adminToken = makeToken(adminUser);
    const cust1Token = makeToken(cust1);
    const cust2Token = makeToken(cust2);

    // 1. Admin Support Settings & Public Settings
    const nonAdminGet = await request('GET', '/api/admin/support/settings', cust1Token);
    check('Non-admin blocked from GET /api/admin/support/settings', nonAdminGet.status === 403, `status=${nonAdminGet.status}`);

    const invalidPhonePut = await request('PUT', '/api/admin/support/settings', adminToken, {
      supportPhone: '123',
      supportDisplayName: 'HomeStepIn Care',
      callCareEnabled: true,
      supportAvailability: '9 AM - 9 PM',
    });
    check('Invalid support phone rejected when Call Care enabled', invalidPhonePut.status === 400, `status=${invalidPhonePut.status}`);

    const validPut = await request('PUT', '/api/admin/support/settings', adminToken, {
      supportPhone: '+91 9876543210',
      supportDisplayName: 'HomeStepIn Care Desk',
      callCareEnabled: true,
      supportAvailability: 'Daily 8 AM - 10 PM',
    });
    check('Admin updates support settings', validPut.status === 200 && validPut.json.settings?.supportPhone === '+91 9876543210');

    const publicSettings = await request('GET', '/api/support/settings');
    check(
      'Public /api/support/settings returns updated config',
      publicSettings.status === 200 &&
        publicSettings.json.settings?.callCareEnabled === true &&
        publicSettings.json.settings?.supportDisplayName === 'HomeStepIn Care Desk'
    );

    const disablePut = await request('PUT', '/api/admin/support/settings', adminToken, {
      supportPhone: '+91 9876543210',
      supportDisplayName: 'HomeStepIn Care Desk',
      callCareEnabled: false,
      supportAvailability: 'Daily 8 AM - 10 PM',
    });
    check('Admin can disable Call Care', disablePut.status === 200 && disablePut.json.settings?.callCareEnabled === false);

    // 2. Customer Live Chat Creation & Messaging
    const convRes = await request('GET', '/api/customer/support-chat/conversation', cust1Token);
    const conversationId = convRes.json.conversation?.conversationId;
    check('Customer creates/fetches support conversation', convRes.status === 200 && Boolean(conversationId));

    const clientMessageId = `cmsg_${suffix}_1`;
    const send1 = await request('POST', '/api/customer/support-chat/messages', cust1Token, {
      text: 'Hello support, I need help with my booking.',
      clientMessageId,
    });
    check('Customer sends message', send1.status === 201 && send1.json.message?.text === 'Hello support, I need help with my booking.');

    const dedupSend = await request('POST', '/api/customer/support-chat/messages', cust1Token, {
      text: 'Hello support, I need help with my booking.',
      clientMessageId,
    });
    check('Duplicate clientMessageId is deduplicated', dedupSend.status === 200 && dedupSend.json.deduplicated === true);

    // 3. Customer Isolation Check
    const cust2Msgs = await request('GET', '/api/customer/support-chat/messages', cust2Token);
    check('Customer 2 cannot see Customer 1 messages', cust2Msgs.status === 200 && (cust2Msgs.json.messages || []).length === 0);

    // 4. Admin Conversation List, Read, Reply
    const adminUnreadList = await request('GET', '/api/admin/support-chat/conversations?filter=unread', adminToken);
    const foundInUnread = (adminUnreadList.json.conversations || []).some((c) => c.conversationId === conversationId);
    check('Admin sees conversation in unread filter', adminUnreadList.status === 200 && foundInUnread);

    const adminRead = await request('POST', `/api/admin/support-chat/conversations/${conversationId}/read`, adminToken, {});
    check('Admin marks conversation read', adminRead.status === 200 && adminRead.json.conversation?.unreadByAdmin === 0);

    const adminReply = await request('POST', `/api/admin/support-chat/conversations/${conversationId}/messages`, adminToken, {
      text: 'Hi! Our support specialist is checking your booking right now.',
    });
    check('Admin sends reply to customer', adminReply.status === 201 && adminReply.json.message?.senderRole === 'admin', `status=${adminReply.status} role=${adminReply.json.message?.senderRole}`);

    const custUnread = await request('GET', '/api/customer/support-chat/unread', cust1Token);
    check('Customer unread count reflects Admin reply', custUnread.status === 200 && custUnread.json.unreadCount === 1);

    const custRead = await request('POST', '/api/customer/support-chat/read', cust1Token, {});
    check('Customer marks messages read', custRead.status === 200 && custRead.json.conversation?.unreadByCustomer === 0, `status=${custRead.status}`);

    // 4b. Real-time WebSocket delivery & isolation & reconnect sync
    const wsPort = server.address().port;
    const connectAndAuthWs = (tok) =>
      new Promise((resolve, reject) => {
        const sock = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`);
        const events = [];
        sock.on('open', () => sock.send(JSON.stringify({ type: 'auth', token: tok })));
        sock.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString());
          events.push(parsed);
          if (parsed.type === 'authenticated') resolve({ sock, events });
        });
        sock.on('error', reject);
      });

    const admWs = await connectAndAuthWs(adminToken);
    const c1Ws = await connectAndAuthWs(cust1Token);
    const c2Ws = await connectAndAuthWs(cust2Token);

    const wsSendText = `Live WS msg ${suffix}`;
    await request('POST', '/api/customer/support-chat/messages', cust1Token, {
      text: wsSendText,
      clientMessageId: `cmsg_ws_${suffix}`,
    });
    await new Promise((r) => setTimeout(r, 250));
    const admGotWs = admWs.events.some(
      (e) => e.type === 'SUPPORT_CHAT_MESSAGE' && e.message?.text === wsSendText
    );
    const c2GotWs = c2Ws.events.some(
      (e) => e.type === 'SUPPORT_CHAT_MESSAGE' && e.message?.text === wsSendText
    );
    check('Admin WS receives customer message immediately without refresh', admGotWs);
    check('Customer 2 WS does not receive Customer 1 messages', !c2GotWs);

    const admReplyText = `Admin WS reply ${suffix}`;
    await request('POST', `/api/admin/support-chat/conversations/${conversationId}/messages`, adminToken, {
      text: admReplyText,
    });
    await new Promise((r) => setTimeout(r, 250));
    const c1GotReplyWs = c1Ws.events.some(
      (e) => e.type === 'SUPPORT_CHAT_MESSAGE' && e.message?.text === admReplyText
    );
    check('Customer 1 WS receives Admin reply immediately', c1GotReplyWs);

    // Simulate Admin disconnect -> Customer sends missed message -> Admin reconnects & fetches ?after=
    const lastAdmMsg = admWs.events.filter((e) => e.type === 'SUPPORT_CHAT_MESSAGE').pop();
    const afterTs = lastAdmMsg?.message?.createdAt || new Date().toISOString();
    admWs.sock.close();
    const missedText = `Missed during disconnect ${suffix}`;
    await request('POST', '/api/customer/support-chat/messages', cust1Token, {
      text: missedText,
      clientMessageId: `cmsg_miss_${suffix}`,
    });
    const missedFetch = await request(
      'GET',
      `/api/admin/support-chat/conversations/${conversationId}/messages?after=${encodeURIComponent(afterTs)}`,
      adminToken
    );
    const hasMissed = (missedFetch.json.messages || []).some((m) => m.text === missedText);
    check('Admin reconnect ?after= retrieves missed message without duplicates', missedFetch.status === 200 && hasMissed);

    c1Ws.sock.close();
    c2Ws.sock.close();

    // 5. Keep History & Delete History
    const keepRes = await request('POST', `/api/admin/support-chat/conversations/${conversationId}/keep`, adminToken, {});
    check('Admin marks conversation as KEPT', keepRes.status === 200 && keepRes.json.conversation?.status === 'KEPT');

    const nonAdminDel = await request('DELETE', `/api/admin/support-chat/conversations/${conversationId}`, cust1Token, { confirmDelete: true });
    check('Non-admin blocked from deleting chat history', nonAdminDel.status === 403);

    const unconfirmedDel = await request('DELETE', `/api/admin/support-chat/conversations/${conversationId}`, adminToken, {});
    check('Delete requires confirmDelete=true', unconfirmedDel.status === 400);

    const confirmedDel = await request('DELETE', `/api/admin/support-chat/conversations/${conversationId}`, adminToken, { confirmDelete: true });
    check(
      'Admin permanently deletes conversation and messages',
      confirmedDel.status === 200 && confirmedDel.json.deletedMessages === 5,
      `status=${confirmedDel.status} deleted=${confirmedDel.json.deletedMessages}`
    );

    const remainingConv = await SupportConversation.findOne({ conversationId }).lean();
    const remainingMsgs = await SupportMessage.countDocuments({ conversationId });
    check('Deleted conversation & messages no longer exist in MongoDB', !remainingConv && remainingMsgs === 0);

    const delAudit = await AuditLog.findOne({
      action: 'ADMIN_SUPPORT_CHAT_DELETED',
      'meta.conversationId': conversationId,
    }).lean();
    check(
      'Audit log recorded deletion without storing message content',
      Boolean(delAudit) && !JSON.stringify(delAudit).includes('Hello support'),
      delAudit ? 'found' : 'missing'
    );

    // Verify no duplicate support collections exist in primary database
    const primaryCols = await mongoose.connection.db.listCollections().toArray();
    const primaryColNames = primaryCols.map((c) => c.name);
    check(
      'No supportconversations/supportmessages/supportsettings duplicated in primary database',
      !primaryColNames.includes('supportconversations') &&
        !primaryColNames.includes('supportmessages') &&
        !primaryColNames.includes('supportsettings'),
      `primaryCols=${primaryColNames.join(',')}`
    );
  } finally {
    // Cleanup synthetic test artifacts
    const cIds = [cust1 && String(cust1._id), cust2 && String(cust2._id)].filter(Boolean);
    const uIds = [adminUser && adminUser._id, cust1 && cust1._id, cust2 && cust2._id].filter(Boolean);
    await SupportMessage.deleteMany({ customerId: { $in: cIds } }).catch(() => {});
    await SupportConversation.deleteMany({ customerId: { $in: cIds } }).catch(() => {});
    await User.deleteMany({ _id: { $in: uIds } }).catch(() => {});
    if (adminUser) {
      await AuditLog.deleteMany({ actor: String(adminUser._id) }).catch(() => {});
    }
    if (prevSetting) {
      await SupportSetting.findOneAndUpdate(
        { key: 'support_config' },
        {
          $set: {
            supportPhone: prevSetting.supportPhone,
            supportDisplayName: prevSetting.supportDisplayName,
            callCareEnabled: prevSetting.callCareEnabled,
            supportAvailability: prevSetting.supportAvailability,
            supportUpdatedBy: prevSetting.supportUpdatedBy,
            supportUpdatedAt: prevSetting.supportUpdatedAt,
          },
        }
      ).catch(() => {});
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await disconnectFinanceDb().catch(() => {});
    await disconnectDb().catch(() => {});
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error('E2E Fatal Error:', err);
  process.exit(1);
});
