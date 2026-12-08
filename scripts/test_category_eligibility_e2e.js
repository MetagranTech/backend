#!/usr/bin/env node
const http = require('http');
const { WebSocket } = require('ws');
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
  await connectDb();
  await connectFinanceDb();

  const User = require('../src/models/User');
  const Service = require('../src/models/Service');
  const Category = require('../src/models/Category');
  const Notification = require('../src/models/Notification');
  const NotificationOutbox = require('../src/models/NotificationOutbox');
  const { signAccess } = require('../src/authTokens');
  const { app, setupWebSocketServer } = require('../server');

  const srv = http.createServer(app);
  const wss = setupWebSocketServer(srv);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const wsUrl = `ws://127.0.0.1:${srv.address().port}/ws`;

  async function api(method, path, body, token) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  async function connectWs(token) {
    const msgs = [];
    const ws = new WebSocket(wsUrl);
    await new Promise((r) => ws.once('open', r));
    ws.on('message', (raw) => {
      try { msgs.push(JSON.parse(String(raw))); } catch (_) {}
    });
    ws.send(JSON.stringify({ type: 'auth', token }));
    await new Promise((r) => setTimeout(r, 120));
    return { ws, msgs };
  }

  try {
    // Seed categories & services
    await Category.insertMany([
      { name: 'AC & Climate', slug: 'ac-climate', active: true },
      { name: 'Plumbing', slug: 'plumbing', active: true },
      { name: 'Electrical', slug: 'electrical', active: true },
      { name: 'Painting', slug: 'painting', active: true },
    ]);
    await Service.insertMany([
      { customId: 'srv_ac', name: 'AC Service & Repair', category: 'AC & Climate', priceNum: 499, finalPrice: 499, duration: '45 mins', active: true, is_visible: true },
      { customId: 'srv_plumb', name: 'Plumbing Works', category: 'Plumbing', priceNum: 249, finalPrice: 249, duration: '40 mins', active: true, is_visible: true },
      { customId: 'srv_elec', name: 'Electrician Services', category: 'Electrical', priceNum: 199, finalPrice: 199, duration: '30 mins', active: true, is_visible: true },
      { customId: 'srv_paint', name: 'Home Painting', category: 'Painting', priceNum: 1499, finalPrice: 1499, duration: '1 day', active: true, is_visible: true },
    ]);

    const admin = await User.create({
      customId: 'ADM-CAT-1', name: 'Admin', email: 'adm_cat@example.com', phone: '+919900000001',
      passwordHash: 'test_hash', role: 'admin', adminRole: 'SUPER_ADMIN', status: 'active',
    });
    const customer = await User.create({
      customId: 'CUST-CAT-1', name: 'Customer', email: 'cust_cat@example.com', phone: '+919900000002',
      passwordHash: 'test_hash', role: 'customer', status: 'active',
    });

    // Workers:
    // 1. AC-only partner 1 (Trichy, active, online)
    const acPartner1 = await User.create({
      customId: 'WRK-AC-1', employeeId: 'EMP-AC1', name: 'AC Partner 1', email: 'ac1@example.com', phone: '+919900000011',
      passwordHash: 'test_hash', role: 'worker', status: 'active', kycStatus: 'approved', online: true,
      serviceArea: 'Cantonment, Tiruchirappalli', latitude: 10.805, longitude: 78.6856, serviceRadiusKm: 20,
      approvedCategories: ['AC & Climate'], approvedServices: ['AC Service & Repair'], services: ['AC Service & Repair'], skillsManaged: true,
    });
    // 2. AC-only partner 2 (Trichy, active, online)
    const acPartner2 = await User.create({
      customId: 'WRK-AC-2', employeeId: 'EMP-AC2', name: 'AC Partner 2', email: 'ac2@example.com', phone: '+919900000012',
      passwordHash: 'test_hash', role: 'worker', status: 'active', kycStatus: 'approved', online: true,
      serviceArea: 'Thillai Nagar, Tiruchirappalli', latitude: 10.810, longitude: 78.680, serviceRadiusKm: 20,
      approvedCategories: ['AC & Climate'], approvedServices: ['AC Service & Repair'], services: ['AC Service & Repair'], skillsManaged: true,
    });
    // 3. Multi-category partner (AC & Climate + Plumbing)
    const multiPartner = await User.create({
      customId: 'WRK-MULTI-1', employeeId: 'EMP-M1', name: 'Multi Partner', email: 'multi@example.com', phone: '+919900000013',
      passwordHash: 'test_hash', role: 'worker', status: 'active', kycStatus: 'approved', online: true,
      serviceArea: 'Srirangam, Tiruchirappalli', latitude: 10.820, longitude: 78.690, serviceRadiusKm: 25,
      categorySkills: [
        { categoryName: 'AC & Climate', active: true, approved: true, services: ['AC Service & Repair'] },
        { categoryName: 'Plumbing', active: true, approved: true, services: ['Plumbing Works'] },
      ],
      approvedCategories: ['AC & Climate', 'Plumbing'], approvedServices: ['AC Service & Repair', 'Plumbing Works'], services: ['AC Service & Repair', 'Plumbing Works'], skillsManaged: true,
    });
    // 4. Inactive AC partner (suspended)
    const inactiveAc = await User.create({
      customId: 'WRK-AC-INACT', employeeId: 'EMP-AC3', name: 'Suspended AC', email: 'ac_susp@example.com', phone: '+919900000014',
      passwordHash: 'test_hash', role: 'worker', status: 'suspended', kycStatus: 'approved', online: true,
      serviceArea: 'Cantonment, Tiruchirappalli', latitude: 10.805, longitude: 78.6856,
      approvedCategories: ['AC & Climate'], approvedServices: ['AC Service & Repair'], skillsManaged: true,
    });
    // 5. Unapproved category Electrical partner
    const unapprovedElec = await User.create({
      customId: 'WRK-ELEC-UNAPP', employeeId: 'EMP-EL1', name: 'Unapproved Elec', email: 'elec_un@example.com', phone: '+919900000015',
      passwordHash: 'test_hash', role: 'worker', status: 'active', kycStatus: 'pending', online: true,
      serviceArea: 'Cantonment, Tiruchirappalli', latitude: 10.805, longitude: 78.6856,
      categorySkills: [{ categoryName: 'Electrical', active: true, approved: false, services: ['Electrician Services'] }],
      pendingServices: ['Electrician Services'], approvedCategories: [], approvedServices: [], services: ['Electrician Services'], skillsManaged: true,
    });
    // 6. Out-of-area Plumbing partner (Chennai)
    const outOfAreaPlumb = await User.create({
      customId: 'WRK-PLUMB-OOR', employeeId: 'EMP-PL9', name: 'Chennai Plumber', email: 'plumb_ch@example.com', phone: '+919900000016',
      passwordHash: 'test_hash', role: 'worker', status: 'active', kycStatus: 'approved', online: true,
      serviceArea: 'Adyar, Chennai', latitude: 13.001, longitude: 80.256,
      approvedCategories: ['Plumbing'], approvedServices: ['Plumbing Works'], skillsManaged: true,
    });

    const tokAdmin = signAccess({ _id: admin._id, id: admin.customId, role: 'admin' });
    const tokCust = signAccess({ _id: customer._id, id: customer.customId, role: 'customer' });
    const tokAc1 = signAccess({ _id: acPartner1._id, id: acPartner1.customId, role: 'worker' });
    const tokAc2 = signAccess({ _id: acPartner2._id, id: acPartner2.customId, role: 'worker' });
    const tokMulti = signAccess({ _id: multiPartner._id, id: multiPartner.customId, role: 'worker' });
    const tokElecUnapp = signAccess({ _id: unapprovedElec._id, id: unapprovedElec.customId, role: 'worker' });

    const wsAc1 = await connectWs(tokAc1);
    const wsMulti = await connectWs(tokMulti);
    const wsElecUnapp = await connectWs(tokElecUnapp);

    console.log('\n1. AC Booking -> Notifies ONLY AC-approved Trichy Partners');
    const acBook = await api('POST', '/api/bookings', {
      service: 'AC Service & Repair',
      date: '2026-12-20',
      time: '10:00 AM',
      address: 'Cantonment, Tiruchirappalli',
      latitude: 10.805,
      longitude: 78.6856,
    }, tokCust);
    check(acBook.status === 201 && acBook.data.dispatch?.eligibleWorkersCount === 3, `AC booking dispatched to 3 eligible AC partners (got ${acBook.data.dispatch?.eligibleWorkersCount})`);
    await new Promise((r) => setTimeout(r, 180));

    const ac1Notifs = await Notification.find({ recipientId: acPartner1._id.toString(), bookingId: acBook.data.booking.customId }).lean();
    const ac1Outbox = await NotificationOutbox.find({ recipientId: acPartner1._id.toString(), 'payload.bookingId': acBook.data.booking.customId }).lean();
    const inactNotifs = await Notification.find({ recipientId: inactiveAc._id.toString(), bookingId: acBook.data.booking.customId }).lean();
    const elecNotifs = await Notification.find({ recipientId: unapprovedElec._id.toString(), bookingId: acBook.data.booking.customId }).lean();

    check(ac1Notifs.length === 1 && ac1Outbox.length === 1, 'AC partner 1 received exactly 1 notification & 1 outbox job (no duplicates)');
    check(inactNotifs.length === 0, 'Suspended AC partner received 0 notifications');
    check(elecNotifs.length === 0, 'Unapproved/other-category partner received 0 notifications');
    check(wsAc1.msgs.some(m => m.type === 'NEW_JOB_OFFER' && m.job?.bookingId === acBook.data.booking.customId), 'AC partner 1 received WS NEW_JOB_OFFER');
    check(wsMulti.msgs.some(m => m.type === 'NEW_JOB_OFFER' && m.job?.bookingId === acBook.data.booking.customId), 'Multi-category partner received AC WS NEW_JOB_OFFER');
    check(!wsElecUnapp.msgs.some(m => m.type === 'NEW_JOB_OFFER' || m.type === 'NEW_JOB_AVAILABLE'), 'Other-category/unapproved partner received 0 WS job broadcasts');

    console.log('\n2. Plumbing Booking -> Multi-Category Receives, AC-Only Excluded, Out-of-Area Excluded');
    const plumbBook = await api('POST', '/api/bookings', {
      service: 'Plumbing Works',
      date: '2026-12-20',
      time: '11:00 AM',
      address: 'Cantonment, Tiruchirappalli',
      latitude: 10.805,
      longitude: 78.6856,
    }, tokCust);
    check(plumbBook.status === 201 && plumbBook.data.dispatch?.eligibleWorkersCount === 1, `Plumbing booking dispatched ONLY to Multi partner (got ${plumbBook.data.dispatch?.eligibleWorkersCount})`);
    await new Promise((r) => setTimeout(r, 150));

    const ac1PlumbNotifs = await Notification.find({ recipientId: acPartner1._id.toString(), bookingId: plumbBook.data.booking.customId }).lean();
    const oorPlumbNotifs = await Notification.find({ recipientId: outOfAreaPlumb._id.toString(), bookingId: plumbBook.data.booking.customId }).lean();
    check(ac1PlumbNotifs.length === 0, 'AC-only partner never receives Plumbing notifications');
    check(oorPlumbNotifs.length === 0, 'Out-of-area (Chennai) Plumbing partner excluded by Trichy restriction');
    check(!wsAc1.msgs.some(m => (m.job?.bookingId || m.booking?.bookingId) === plumbBook.data.booking.customId), 'AC-only partner received 0 WS events for Plumbing booking');

    console.log('\n3. Unauthorized Partner Accept Rejected (HTTP 403) & Job Feed Filtered');
    const acJobsFeed = await api('GET', '/api/worker/jobs', null, tokAc1);
    check(
      acJobsFeed.status === 200 &&
      acJobsFeed.data.jobs.some(j => j.bookingId === acBook.data.booking.customId) &&
      !acJobsFeed.data.jobs.some(j => j.bookingId === plumbBook.data.booking.customId),
      'AC partner /api/worker/jobs shows AC booking and excludes Plumbing booking'
    );

    const unauthAccept = await api('POST', `/api/worker/jobs/${plumbBook.data.booking.customId}/accept`, {}, tokAc1);
    check(unauthAccept.status === 403, `AC partner attempting to accept Plumbing job rejected with 403 (got ${unauthAccept.status})`);

    console.log('\n4. Electrical Booking (Unapproved Partner Only) -> AWAITING_ASSIGNMENT + Admin Alert');
    const elecBook = await api('POST', '/api/bookings', {
      service: 'Electrician Services',
      date: '2026-12-20',
      time: '12:00 PM',
      address: 'Cantonment, Tiruchirappalli',
      latitude: 10.805,
      longitude: 78.6856,
    }, tokCust);
    check(elecBook.status === 201 && elecBook.data.dispatch?.status === 'AWAITING_ASSIGNMENT' && elecBook.data.dispatch?.eligibleWorkersCount === 0, 'Booking with 0 approved partners returns AWAITING_ASSIGNMENT (no fallback broadcast)');
    const adminAlert = await Notification.find({ recipientId: admin._id.toString(), bookingId: elecBook.data.booking.customId, type: 'BOOKING_AWAITING_ASSIGNMENT' }).lean();
    check(adminAlert.length === 1, 'Admin notified when no eligible partner exists');

    console.log('\n5. Concurrent Acceptance Race + Admin Skill Update');
    const [race1, race2] = await Promise.all([
      api('POST', `/api/worker/jobs/${acBook.data.booking.customId}/accept`, {}, tokAc1),
      api('POST', `/api/worker/jobs/${acBook.data.booking.customId}/accept`, {}, tokAc2),
    ]);
    const statuses = [race1.status, race2.status].sort();
    check(statuses[0] === 200 && statuses[1] === 409, `Concurrent acceptance yielded 1 winner (200) and 1 conflict (409): ${statuses.join(', ')}`);

    // Admin revokes AC skill from AC Partner 2 and grants Electrical skill
    const skillUpdate = await api('PATCH', `/api/admin/workers/${acPartner2.customId}/skills`, {
      categorySkills: [{ categoryName: 'Electrical', active: true, approved: true, services: ['Electrician Services'] }],
    }, tokAdmin);
    check(skillUpdate.status === 200, 'Admin updated partner categorySkills via PATCH /api/admin/workers/:id/skills');
    const nowElecAccept = await api('POST', `/api/worker/jobs/${elecBook.data.booking.customId}/accept`, {}, tokAc2);
    check(nowElecAccept.status === 200, 'Partner can accept Electrical job after Admin approves Electrical skill');

    wsAc1.ws.close();
    wsMulti.ws.close();
    wsElecUnapp.ws.close();
  } finally {
    wss.close();
    await new Promise((r) => srv.close(r));
    await disconnectFinanceDb();
    await disconnectDb();
    await finMongo.stop();
    await mainMongo.stop();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
