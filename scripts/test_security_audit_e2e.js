process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'homestepin_test_secret';

const http = require('http');
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const { signAccess } = require('../src/authTokens');
const { connectDb, disconnectDb } = require('../src/db');
const { app, setupWebSocketServer } = require('../server');
const User = require('../src/models/User');
const Service = require('../src/models/Service');
const Booking = require('../src/models/Booking');
const CallSession = require('../src/models/CallSession');
const ServiceGuarantee = require('../src/models/ServiceGuarantee');
const Complaint = require('../src/models/Complaint');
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
          resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data || '{}') });
        } catch {
          resolve({ status: res.statusCode, headers: res.headers, body: data });
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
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

    const admin = await User.create({
      customId: 'SEC_ADM',
      name: 'Sec Admin',
      email: 'sec.adm@homestepin.local',
      phone: '9000002001',
      passwordHash: 'hash',
      role: 'admin',
      status: 'active',
    });
    const custA = await User.create({
      customId: 'SEC_CUST_A',
      name: 'Sec Cust A',
      email: 'sec.a@homestepin.local',
      phone: '9000002002',
      passwordHash: 'hash',
      role: 'customer',
      status: 'active',
      tokenVersion: 1,
    });
    const custB = await User.create({
      customId: 'SEC_CUST_B',
      name: 'Sec Cust B',
      email: 'sec.b@homestepin.local',
      phone: '9000002003',
      passwordHash: 'hash',
      role: 'customer',
      status: 'active',
    });
    const worker = await User.create({
      customId: 'SEC_WRK',
      name: 'Sec Worker',
      email: 'sec.wrk@homestepin.local',
      phone: '9000002004',
      passwordHash: 'hash',
      role: 'worker',
      status: 'active',
      kycStatus: 'approved',
    });

    await Service.create({
      customId: 'srv_sec_1',
      name: 'Sec AC Service',
      category: 'HVAC',
      priceNum: 499,
      finalPrice: 499,
      priceStart: '₹499',
    });

    const bkA = await Booking.create({
      customId: 'BK-SEC-101',
      customerId: custA.customId,
      customer: custA._id,
      customerName: custA.name,
      customerPhone: custA.phone,
      providerId: worker.customId,
      worker: worker._id,
      providerName: worker.name,
      service: 'Sec AC Service',
      category: 'HVAC',
      address: '123 Sec St',
      latitude: 10.79,
      longitude: 78.7,
      price: '₹548',
      priceNum: 548,
      status: 'WORK_STARTED',
      extraQuotes: [
        {
          quoteId: 'QT-SEC-1',
          items: [{ name: 'Gas top-up', quantity: 1, unitPrice: 300, total: 300 }],
          labourCharge: 0,
          totalAmount: 300,
          status: 'SUBMITTED',
        },
      ],
    });

    await ServiceGuarantee.create({
      guaranteeId: 'GRT-SEC-1',
      customerId: custA.customId,
      customerName: custA.name,
      originalBookingId: bkA.customId,
      workerId: worker.customId,
      service: 'Sec AC Service',
      category: 'HVAC',
      address: '123 Sec St',
      completionDate: new Date(),
      startDate: new Date(),
      endDate: new Date(Date.now() + 86400000),
      warrantyDays: 7,
      status: 'ACTIVE',
    });

    await Complaint.create({
      complaintId: 'CMP-SEC-1',
      customId: 'CMP-SEC-1',
      customerId: custA.customId,
      customerName: custA.name,
      bookingId: bkA.customId,
      subject: 'Private complaint',
      description: 'Private issue',
      status: 'SUBMITTED',
    });

    await CallSession.create({
      callSessionId: 'CALL-SEC-1',
      bookingId: bkA.customId,
      callerId: custA.customId,
      callerName: custA.name,
      callerRole: 'customer',
      receiverId: worker.customId,
      receiverName: worker.name,
      receiverRole: 'worker',
      status: 'CALL_RINGING',
    });

    const admToken = signAccess(admin);
    const custAToken = jwt.sign({ sub: String(custA._id), role: 'customer', tv: 1 }, config.jwtAccessSecret, { expiresIn: '1h' });
    const custAStaleToken = jwt.sign({ sub: String(custA._id), role: 'customer', tv: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
    const expiredToken = jwt.sign({ sub: String(custA._id), role: 'customer' }, config.jwtAccessSecret, { expiresIn: '-10s' });
    const tamperedToken = custAToken.slice(0, -4) + 'XXXX';
    const custBToken = signAccess(custB);
    const workerToken = signAccess(worker);

    console.log('\n1. Authentication, JWT & RBAC');
    const noAuth = await request('GET', '/api/customer/bookings');
    assert(noAuth.status === 401, 'Unauthenticated access to /api/customer/bookings returns 401');

    const expRes = await request('GET', '/api/customer/bookings', null, expiredToken);
    assert(expRes.status === 401, 'Expired JWT rejected (401)');

    const tampRes = await request('GET', '/api/customer/bookings', null, tamperedToken);
    assert(tampRes.status === 401, 'Tampered JWT signature rejected (401)');

    const staleRes = await request('GET', '/api/customer/bookings', null, custAStaleToken);
    assert(staleRes.status === 401, 'Revoked tokenVersion rejected on protected route (401)');

    const staleRef = await request('POST', '/api/auth/refresh', { token: custAStaleToken });
    assert(staleRef.status === 401, 'Revoked tokenVersion rejected on /api/auth/refresh (401)');

    const custToWorker = await request('GET', '/api/worker/jobs', null, custAToken);
    assert(custToWorker.status === 403, 'Customer accessing Partner endpoint returns 403');

    const workerToAdmin = await request('GET', '/api/admin/metrics', null, workerToken);
    assert(workerToAdmin.status === 403, 'Partner accessing Admin endpoint returns 403');

    const custToFinance = await request('GET', '/api/admin/financials', null, custAToken);
    assert(custToFinance.status === 403, 'Customer accessing Finance API returns 403 (Finance DB isolation)');

    const wrkToFinance = await request('GET', '/api/admin/financials', null, workerToken);
    assert(wrkToFinance.status === 403, 'Partner accessing Finance API returns 403 (Finance DB isolation)');

    console.log('\n2. IDOR & Ownership Checks');
    const idorBooking = await request('GET', `/api/bookings/${bkA.customId}`, null, custBToken);
    assert(idorBooking.status === 403, 'Customer B blocked from Customer A booking detail (403)');

    const idorGuarantee = await request('GET', '/api/guarantees/GRT-SEC-1', null, custBToken);
    assert(idorGuarantee.status === 403, 'Customer B blocked from Customer A guarantee (403)');

    const idorComplaint = await request('GET', '/api/customer/complaints/CMP-SEC-1', null, custBToken);
    assert(idorComplaint.status === 403, 'Customer B blocked from Customer A complaint (403)');

    const custPatchComp = await request('PATCH', '/api/admin/complaints/CMP-SEC-1', { status: 'RESOLVED' }, custAToken);
    assert(custPatchComp.status === 403, 'Customer blocked from changing complaint status via admin endpoint (403)');

    const idorQuote = await request('POST', `/api/bookings/${bkA.customId}/approve-quote`, { quoteId: 'QT-SEC-1' }, custBToken);
    assert(idorQuote.status === 403, 'Customer B blocked from approving Customer A quote (403)');

    console.log('\n3. Coupon & Call Security Remediations');
    const unauthCouponRedemp = await request('GET', `/api/coupons/my-redemptions?customerId=${custA.customId}`);
    assert(unauthCouponRedemp.status === 401, 'Unauthenticated /api/coupons/my-redemptions?customerId=... rejected (401)');

    const unauthCouponApply = await request('POST', '/api/coupons/apply', { code: 'SAVE100', customerId: custA.customId, amount: 500 });
    assert(unauthCouponApply.status === 401, 'Unauthenticated /api/coupons/apply with spoofed customerId rejected (401)');

    const unauthCallEnd = await request('POST', `/api/bookings/${bkA.customId}/call/CALL-SEC-1/decline`, { reason: 'declined' });
    assert(unauthCallEnd.status === 401, 'Unauthenticated call decline rejected (401)');

    const crossUserCallEnd = await request('POST', `/api/bookings/${bkA.customId}/call/CALL-SEC-1/decline`, { reason: 'declined' }, custBToken);
    assert(crossUserCallEnd.status === 403, 'Non-participant Customer B blocked from declining Customer A call (403)');

    console.log('\n4. API & Database Security (NoSQL Injection, ReDoS, Headers)');
    const nosqlLogin = await request('POST', '/api/auth/login', { identifier: custA.email, password: { $ne: '' } });
    assert(nosqlLogin.status === 400, 'NoSQL object injection in login password rejected with 400 (no 500)');

    const redosSearch = await request('GET', '/api/admin/search?q=(a%2B)%2B%24', null, admToken);
    assert(redosSearch.status === 200, 'Regex metacharacters in /api/admin/search safely escaped (200)');

    const redosGuarantees = await request('GET', '/api/admin/guarantees?search=(a%2B)%2B%24', null, admToken);
    assert(redosGuarantees.status === 200, 'Regex metacharacters in /api/admin/guarantees safely escaped (200)');

    assert(redosSearch.headers['x-content-type-options'] === 'nosniff', 'X-Content-Type-Options: nosniff header set');
    assert(redosSearch.headers['x-frame-options'] === 'DENY', 'X-Frame-Options: DENY header set');
    assert(!redosSearch.headers['x-powered-by'], 'X-Powered-By header disabled');

    console.log('\n5. WebSocket Unauthenticated / Cross-User Protection');
    const wsBlocked = await new Promise(resolve => {
      const ws = new WebSocket(wsUrl);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'join_room', bookingId: bkA.customId }));
      });
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString());
        ws.close();
        resolve(msg.code === 'UNAUTHORIZED');
      });
      setTimeout(() => resolve(false), 1500);
    });
    assert(wsBlocked, 'Unauthenticated WebSocket join_room rejected with UNAUTHORIZED');

    console.log('\n6. Phase 2 ReDoS & Long-Input Admin Filter Hardening');
    const longReDos = encodeURIComponent('(a+)+$' + 'x'.repeat(300));
    for (const ep of [
      `/api/admin/workers?search=${longReDos}&kycStatus=${longReDos}`,
      `/api/admin/customers?search=${longReDos}`,
      `/api/admin/bookings?search=${longReDos}&status=${longReDos}&service=${longReDos}`,
      `/api/admin/coupons?search=${longReDos}`,
    ]) {
      const r = await request('GET', ep, null, admToken);
      assert(r.status === 200, `Malicious regex & long input safely handled on ${ep.split('?')[0]} (200)`);
    }

    console.log(`\nSecurity Audit Summary: ${passed} passed, ${failed} failed.`);
  } catch (err) {
    console.error('Security test error:', err);
    failed++;
  } finally {
    if (server) server.close();
    await disconnectDb();
    process.exit(failed > 0 ? 1 : 0);
  }
}

run();
