process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'homestepin_test_secret';

const http = require('http');
const WebSocket = require('ws');
const { signAccess } = require('../src/authTokens');
const { connectDb, disconnectDb } = require('../src/db');
const { app, setupWebSocketServer } = require('../server');
const User = require('../src/models/User');
const Booking = require('../src/models/Booking');
const Complaint = require('../src/models/Complaint');
const Notification = require('../src/models/Notification');
const ServiceGuarantee = require('../src/models/ServiceGuarantee');
const config = require('../src/config');

let server;
let baseUrl;
let wsUrl;
let passed = 0;
let failed = 0;

function assert(cond, msg) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${msg}`);
  } else {
    failed++;
    console.error(`  ✗ FAIL: ${msg}`);
  }
}

function request(method, path, body = null, token = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const req = http.request(url, { method, headers }, res => {
      let data = '';
      res.on('data', chunk => (data += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data || '{}') });
        } catch {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function connectWs(token, room) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const events = [];
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'join', room, token }));
      setTimeout(() => resolve({ ws, events }), 150);
    });
    ws.on('message', raw => {
      try {
        events.push(JSON.parse(raw.toString()));
      } catch {}
    });
    ws.on('error', reject);
  });
}

async function waitForEvent(events, predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise(r => setTimeout(r, 50));
  }
  return null;
}

async function run() {
  try {
    await connectDb();
    server = http.createServer(app);
    setupWebSocketServer(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}/ws`;

    // Seed Users
    const adminUser = await User.create({
      customId: 'USR_ADM_TEST',
      name: 'Test Admin',
      email: 'admin.test@homestepin.local',
      phone: '9000000001',
      passwordHash: 'test_hash',
      role: 'admin',
      status: 'active',
    });
    const custA = await User.create({
      customId: 'USR_CUST_A',
      name: 'Customer Alpha',
      email: 'alpha@homestepin.local',
      phone: '9000000002',
      passwordHash: 'test_hash',
      role: 'customer',
      status: 'active',
    });
    const custB = await User.create({
      customId: 'USR_CUST_B',
      name: 'Customer Beta',
      email: 'beta@homestepin.local',
      phone: '9000000003',
      passwordHash: 'test_hash',
      role: 'customer',
      status: 'active',
    });

    const adminToken = signAccess(adminUser);
    const custAToken = signAccess(custA);
    const custBToken = signAccess(custB);

    // Seed Booking for Customer A
    const bookingA = await Booking.create({
      customId: 'BK-TEST-101',
      customerId: custA.customId,
      customer: custA._id,
      customerName: custA.name,
      customerPhone: custA.phone,
      service: 'AC Service & Repair',
      category: 'HVAC',
      address: '123 Test Street',
      latitude: 10.7905,
      longitude: 78.7047,
      price: '₹548',
      priceNum: 548,
      totalAmount: 548,
      status: 'COMPLETED',
    });

    console.log('\n1. Real-Time WebSocket Connections');
    const adminWs = await connectWs(adminToken, 'admins');
    const custAWs = await connectWs(custAToken, `user_${custA.customId}`);

    console.log('\n2. Customer Complaint Creation & Validation');
    const badBk = await request(
      'POST',
      '/api/customer/complaints',
      { bookingId: 'BK-NONEXISTENT', category: 'Booking Issue', subject: 'Missing booking', description: 'Cannot find booking' },
      custAToken
    );
    assert(badBk.status === 404, 'Invalid booking ID returns 404');

    const otherBk = await request(
      'POST',
      '/api/customer/complaints',
      { bookingId: bookingA.customId, category: 'Service Quality', subject: 'Unauthorized test', description: 'Trying another customer booking' },
      custBToken
    );
    assert(otherBk.status === 403, 'Cannot submit complaint for another customer booking (403)');

    const createdRes = await request(
      'POST',
      '/api/customer/complaints',
      {
        bookingId: bookingA.customId,
        category: 'Service Quality',
        subject: 'AC cooling issue remains',
        description: 'Technician left before checking gas pressure.',
      },
      custAToken
    );
    assert(createdRes.status === 201 && createdRes.body.success, 'Customer A creates booking-linked complaint (201)');
    const cId = createdRes.body.complaint.complaintId;
    assert(createdRes.body.complaint.status === 'SUBMITTED', 'Initial status is SUBMITTED');

    const dupRes = await request(
      'POST',
      '/api/customer/complaints',
      {
        bookingId: bookingA.customId,
        category: 'Service Quality',
        subject: 'AC cooling issue remains',
        description: 'Duplicate retry click.',
      },
      custAToken
    );
    assert(dupRes.status === 409, 'Duplicate complaint submission within 60s returns 409');

    const generalRes = await request(
      'POST',
      '/api/customer/complaints',
      {
        bookingId: null,
        category: 'App or Technical Issue',
        subject: 'App map pin glitch',
        description: 'Map pin jumps slightly on edit address.',
      },
      custAToken
    );
    assert(generalRes.status === 201, 'Customer A creates general/app complaint without bookingId (201)');

    console.log('\n3. Real-Time Admin Sync & Notifications');
    const wsCreated = await waitForEvent(adminWs.events, e => e.type === 'COMPLAINT_CREATED' && e.complaint?.complaintId === cId);
    assert(Boolean(wsCreated), 'Admin WebSocket received COMPLAINT_CREATED in real time');
    assert(wsCreated?.counts?.all >= 1 && wsCreated?.counts?.pending >= 1, 'WS event includes live counts');

    await new Promise(r => setTimeout(r, 150));
    const admNotif = await Notification.findOne({ recipientId: adminUser.customId, type: 'NEW_COMPLAINT' }).lean();
    assert(Boolean(admNotif), 'Admin persistent/FCM notification record created for new complaint');

    console.log('\n4. Ownership Isolation');
    const listB = await request('GET', '/api/customer/complaints', null, custBToken);
    assert(listB.status === 200 && listB.body.complaints.length === 0, 'Customer B cannot see Customer A complaints');

    const detailB = await request('GET', `/api/customer/complaints/${cId}`, null, custBToken);
    assert(detailB.status === 403, 'Customer B gets 403 on Customer A complaint detail');

    const msgB = await request('POST', `/api/customer/complaints/${cId}/messages`, { message: 'Snooping' }, custBToken);
    assert(msgB.status === 403, 'Customer B gets 403 when posting follow-up on Customer A complaint');

    console.log('\n5. Admin Complaint Management & Customer Sync');
    const admList = await request('GET', `/api/admin/complaints?search=${encodeURIComponent(cId)}`, null, adminToken);
    assert(admList.status === 200 && admList.body.complaints.length === 1, 'Admin search by complaintId returns exact match');

    const admUpd1 = await request(
      'PATCH',
      `/api/admin/complaints/${cId}`,
      { status: 'WAITING_FOR_CUSTOMER', adminResponse: 'Please share a photo of the AC unit.', assignToMe: true },
      adminToken
    );
    assert(admUpd1.status === 200 && admUpd1.body.complaint.status === 'WAITING_FOR_CUSTOMER', 'Admin sets status to WAITING_FOR_CUSTOMER with response');

    const wsCustUpd = await waitForEvent(
      custAWs.events,
      e => e.type === 'COMPLAINT_UPDATED' && e.complaint?.complaintId === cId && e.complaint?.status === 'WAITING_FOR_CUSTOMER'
    );
    assert(Boolean(wsCustUpd), 'Customer A WebSocket received COMPLAINT_UPDATED in real time');

    const followUpRes = await request(
      'POST',
      `/api/customer/complaints/${cId}/messages`,
      { message: 'I have uploaded the details, please check.' },
      custAToken
    );
    assert(
      followUpRes.status === 200 && followUpRes.body.complaint.status === 'UNDER_REVIEW',
      'Customer follow-up while WAITING_FOR_CUSTOMER transitions back to UNDER_REVIEW'
    );

    const admResolve = await request(
      'PATCH',
      `/api/admin/complaints/${cId}`,
      { status: 'RESOLVED', adminResponse: 'Revisit scheduled and issue resolved.' },
      adminToken
    );
    assert(
      admResolve.status === 200 &&
        admResolve.body.complaint.status === 'RESOLVED' &&
        admResolve.body.complaint.statusHistory.length >= 4,
      'Admin resolves complaint and full statusHistory is preserved'
    );

    const lockedFollowUp = await request(
      'POST',
      `/api/customer/complaints/${cId}/messages`,
      { message: 'Trying to edit after resolve' },
      custAToken
    );
    assert(lockedFollowUp.status === 400, 'Customer cannot modify/message a RESOLVED complaint (400)');

    console.log('\n6. Warranty Policy API (404 Fix) & Expiry Status Consistency');
    const nonAdmWar = await request('GET', '/api/admin/warranty', null, custAToken);
    assert(nonAdmWar.status === 403, 'Customer cannot access /api/admin/warranty (403 RBAC)');

    const getWar = await request('GET', '/api/admin/warranty', null, adminToken);
    assert(getWar.status === 200 && getWar.body.config, 'GET /api/admin/warranty returns 200 with config');

    const putWar = await request(
      'PUT',
      '/api/admin/warranty',
      {
        enabled: true,
        defaultWarrantyDays: 14,
        categoryOverrides: [{ category: 'HVAC', warrantyDays: 30, enabled: true }],
        reason: 'E2E test policy update',
      },
      adminToken
    );
    assert(
      putWar.status === 200 &&
        putWar.body.config.defaultWarrantyDays === 14 &&
        putWar.body.auditHistory.length >= 1,
      'PUT /api/admin/warranty saves 14-day policy & category override with audit entry'
    );

    // Seed expired ACTIVE warranty and expired CLAIM_REQUESTED warranty
    const pastDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
    const oldStart = new Date(Date.now() - 12 * 24 * 60 * 60 * 1000);
    await ServiceGuarantee.create({
      guaranteeId: 'GRT-EXP-001',
      customerId: custA.customId,
      customerName: custA.name,
      originalBookingId: 'BK-OLD-1',
      workerId: 'WRK-1',
      service: 'Plumbing',
      category: 'Plumbing',
      address: '123 Test',
      completionDate: oldStart,
      startDate: oldStart,
      endDate: pastDate,
      warrantyDays: 7,
      status: 'ACTIVE',
    });
    await ServiceGuarantee.create({
      guaranteeId: 'GRT-CLM-002',
      customerId: custA.customId,
      customerName: custA.name,
      originalBookingId: 'BK-OLD-2',
      workerId: 'WRK-1',
      service: 'AC Repair',
      category: 'HVAC',
      address: '123 Test',
      completionDate: oldStart,
      startDate: oldStart,
      endDate: pastDate,
      warrantyDays: 7,
      status: 'CLAIM_REQUESTED',
      claim: { requestedAt: new Date(oldStart.getTime() + 86400000), reason: 'Still leaking' },
    });

    const grtList = await request('GET', '/api/admin/guarantees', null, adminToken);
    const expItem = grtList.body.guarantees.find(g => g.guaranteeId === 'GRT-EXP-001');
    const clmItem = grtList.body.guarantees.find(g => g.guaranteeId === 'GRT-CLM-002');
    assert(expItem && expItem.status === 'EXPIRED', 'Past-expiry ACTIVE guarantee auto-transitions to EXPIRED');
    assert(clmItem && clmItem.status === 'CLAIM_REQUESTED', 'Active claim retains CLAIM_REQUESTED status even after warranty expiry');

    adminWs.ws.close();
    custAWs.ws.close();

    console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
    if (failed > 0) process.exitCode = 1;
  } catch (err) {
    console.error('Test suite error:', err);
    process.exitCode = 1;
  } finally {
    if (server) server.close();
    await disconnectDb();
    process.exit(failed > 0 ? 1 : 0);
  }
}

run();
