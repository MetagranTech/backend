'use strict';

process.env.NODE_ENV = 'test';

const http = require('http');
const assert = require('assert');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const config = require('../src/config');
const { connectDb, disconnectDb } = require('../src/db');
const User = require('../src/models/User');
const Service = require('../src/models/Service');
const Category = require('../src/models/Category');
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
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function run() {
  await connectDb();
  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const hash = await bcrypt.hash('Password123!', 10);
  const admin = await User.create({
    customId: `ADM_SRV_${Date.now()}`,
    name: 'Admin Tester',
    email: `admin.srv.${Date.now()}@homestepin.com`,
    passwordHash: hash,
    role: 'admin',
    adminRole: 'SUPER_ADMIN',
    status: 'active',
    emailVerified: true,
  });
  const customer = await User.create({
    customId: `CUST_SRV_${Date.now()}`,
    name: 'Customer Tester',
    email: `cust.srv.${Date.now()}@homestepin.com`,
    passwordHash: hash,
    role: 'customer',
    status: 'active',
    emailVerified: true,
  });

  const adminToken = jwt.sign({ sub: admin._id.toString(), role: 'admin', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });
  const custToken = jwt.sign({ sub: customer._id.toString(), role: 'customer', tokenVersion: 0 }, config.jwtAccessSecret, { expiresIn: '1h' });

  await Category.create([
    { name: 'Electrical', slug: 'electrical', displayOrder: 1 },
    { name: 'Plumbing', slug: 'plumbing', displayOrder: 2 },
  ]);

  await Service.create([
    {
      customId: 'srv_vis_1',
      name: 'Switchboard Repair',
      slug: 'switchboard-repair',
      category: 'Electrical',
      priceStart: '₹299',
      priceNum: 299,
      finalPrice: 299,
      duration: '30 mins',
      durationMinutes: 30,
      displayOrder: 1,
      is_visible: true,
      active: true,
    },
    {
      customId: 'srv_hid_1',
      name: 'Hidden Pipe Inspection',
      slug: 'hidden-pipe-inspection',
      category: 'Plumbing',
      priceStart: '₹599',
      priceNum: 599,
      finalPrice: 599,
      duration: '60 mins',
      durationMinutes: 60,
      displayOrder: 2,
      is_visible: false,
      active: false,
    },
  ]);

  // 1. RBAC
  const unauth = await request('GET', '/api/admin/services');
  check('1. Unauthenticated /api/admin/services returns 401', unauth.status === 401, `got ${unauth.status}`);

  const custForbidden = await request('GET', '/api/admin/services', custToken);
  check('2. Customer /api/admin/services returns 403', custForbidden.status === 403, `got ${custForbidden.status}`);

  // 2. Admin lists both visible and hidden services + categories
  const listRes = await request('GET', '/api/admin/services', adminToken);
  check('3. Admin GET /api/admin/services returns 200', listRes.status === 200, `got ${listRes.status}`);
  check('4. Admin receives both visible and hidden services', Array.isArray(listRes.data?.services) && listRes.data.services.length >= 2);
  check('5. Admin receives categories array', Array.isArray(listRes.data?.categories) && listRes.data.categories.length >= 2);

  // 3. Filters & Search
  const hiddenOnly = await request('GET', '/api/admin/services?status=hidden', adminToken);
  check('6. status=hidden returns only hidden services', hiddenOnly.status === 200 && hiddenOnly.data.services.some(s => s.customId === 'srv_hid_1') && !hiddenOnly.data.services.some(s => s.customId === 'srv_vis_1'));

  const searchRes = await request('GET', '/api/admin/services?search=Switchboard&category=Electrical', adminToken);
  check('7. search + category filter returns matching service', searchRes.status === 200 && searchRes.data.services.length === 1 && searchRes.data.services[0].customId === 'srv_vis_1');

  // 4. Create service
  const createRes = await request('POST', '/api/admin/services', adminToken, {
    name: 'Ceiling Fan Installation',
    category: 'Electrical',
    priceNum: 399,
    duration: '45 mins',
    inclusions: ['Mounting & wiring', 'Safety check'],
    is_visible: true,
  });
  check('8. POST /api/admin/services creates service (201)', createRes.status === 201 && createRes.data?.service?.name === 'Ceiling Fan Installation');
  const createdId = createRes.data?.service?.customId;

  // 5. Update price & toggle visibility
  const putRes = await request('PUT', `/api/admin/services/${createdId}`, adminToken, {
    priceNum: 449,
    finalPrice: 449,
    duration: '50 mins',
  });
  check('9. PUT /api/admin/services/:id updates price & duration', putRes.status === 200 && putRes.data?.service?.finalPrice === 449);

  const visRes = await request('PATCH', `/api/admin/services/${createdId}/visibility`, adminToken, { is_visible: false });
  check('10. PATCH visibility hides service', visRes.status === 200 && visRes.data?.is_visible === false);

  // 6. Public /api/services (Customer & Partner) shows only visible services
  const publicRes = await request('GET', '/api/services');
  check('11. Public GET /api/services returns 200', publicRes.status === 200 && Array.isArray(publicRes.data?.services));
  check('12. Public catalog includes visible service and excludes hidden services',
    publicRes.data.services.some(s => s.customId === 'srv_vis_1') &&
    !publicRes.data.services.some(s => s.customId === 'srv_hid_1') &&
    !publicRes.data.services.some(s => s.customId === createdId)
  );

  await new Promise(resolve => server.close(resolve));
  await disconnectDb();
  console.log(`\nADMIN SERVICES E2E SUMMARY: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
