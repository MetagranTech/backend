process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'homestepin_test_secret';

const http = require('http');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { signAccess } = require('../src/authTokens');
const { connectDb, disconnectDb } = require('../src/db');
const { app } = require('../server');
const User = require('../src/models/User');
const Booking = require('../src/models/Booking');
const ServiceGuarantee = require('../src/models/ServiceGuarantee');
const WarrantyConfig = require('../src/models/WarrantyConfig');
const AuditLog = require('../src/models/AuditLog');
const passportAndGuaranteeService = require('../src/services/passportAndGuaranteeService');

let mongod;
let server;
let baseUrl;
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

async function run() {
  try {
    mongod = await MongoMemoryServer.create();
    process.env.MONGODB_URI = mongod.getUri();
    await connectDb();

    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    console.log(`\nRunning Guarantee Snapshot E2E suite on ${baseUrl}\n`);

    const adminUser = await User.create({
      customId: 'ADM_GUAR_1',
      name: 'Guarantee Admin',
      email: 'guar-admin@test.local',
      phone: '9000000001',
      passwordHash: 'test_hash',
      role: 'admin',
      isActive: true,
    });
    const customerUser = await User.create({
      customId: 'CUST_GUAR_1',
      name: 'Guarantee Customer',
      email: 'guar-cust@test.local',
      phone: '9000000002',
      passwordHash: 'test_hash',
      role: 'customer',
      isActive: true,
    });
    const partnerUser = await User.create({
      customId: 'PART_GUAR_1',
      name: 'Guarantee Partner',
      email: 'guar-part@test.local',
      phone: '9000000003',
      passwordHash: 'test_hash',
      role: 'worker',
      status: 'active',
      employeeId: 'EMP_GUAR_1',
      kycStatus: 'approved',
      isActive: true,
    });

    const adminToken = signAccess(adminUser);
    const customerToken = signAccess(customerUser);
    const partnerToken = signAccess(partnerUser);

    // 1. Ensure global default is 7 days and create Booking A (Plumbing)
    console.log('1. Global guarantee 7 days -> Booking A');
    await WarrantyConfig.deleteMany({});
    const initCfgRes = await request('PUT', '/api/admin/warranty', {
      enabled: true,
      defaultWarrantyDays: 7,
      reason: 'Initial 7 day global policy',
    }, adminToken);
    if (initCfgRes.status !== 200) console.log('initCfgRes:', initCfgRes.status, initCfgRes.body);
    assert(initCfgRes.status === 200, 'Admin sets global guarantee to 7 days');

    const createARes = await request('POST', '/api/bookings', {
      service: 'Plumbing',
      category: 'Plumbing',
      price: '₹499',
      priceNum: 499,
      address: '12 Main Rd, Trichy',
      latitude: 10.7905,
      longitude: 78.7047,
      scheduledDate: 'Today',
      scheduledTime: '10:00 AM',
      paymentMethod: 'COD',
    }, customerToken);
    if (createARes.status !== 201) console.log('createARes:', createARes.status, createARes.body);
    assert(createARes.status === 201 && createARes.body.booking, 'Booking A created');
    const bookingAId = createARes.body.booking.id || createARes.body.booking.customId;
    assert(createARes.body.booking.guaranteePeriodDays === 7, 'Booking A has guaranteePeriodDays = 7');
    assert(createARes.body.booking.guaranteeSource === 'GLOBAL', 'Booking A has guaranteeSource = GLOBAL');
    assert(Boolean(createARes.body.booking.guaranteeSnapshotAt), 'Booking A has guaranteeSnapshotAt');

    // 2. Change global guarantee to 3 days -> Booking A unchanged, Booking B gets 3 days
    console.log('\n2. Global guarantee changed to 3 days -> Booking A stays 7, Booking B gets 3');
    const cfg3Res = await request('PUT', '/api/admin/warranty', {
      enabled: true,
      defaultWarrantyDays: 3,
      reason: 'Reduced global guarantee to 3 days',
    }, adminToken);
    assert(cfg3Res.status === 200, 'Admin updates global guarantee to 3 days');

    const bookingADbAfterGlobalChange = await Booking.findOne({ customId: bookingAId });
    assert(bookingADbAfterGlobalChange.guaranteePeriodDays === 7, 'Booking A DB snapshot remains 7 days');

    const createBRes = await request('POST', '/api/bookings', {
      service: 'Plumbing',
      category: 'Plumbing',
      price: '₹499',
      priceNum: 499,
      address: '14 Main Rd, Trichy',
      latitude: 10.7905,
      longitude: 78.7047,
      scheduledDate: 'Today',
      scheduledTime: '12:00 PM',
      paymentMethod: 'COD',
    }, customerToken);
    const bookingBId = createBRes.body.booking.id || createBRes.body.booking.customId;
    assert(createBRes.body.booking.guaranteePeriodDays === 3, 'Booking B gets guaranteePeriodDays = 3');
    assert(createBRes.body.booking.guaranteeSource === 'GLOBAL', 'Booking B has guaranteeSource = GLOBAL');

    // 3. Configure service-specific guarantee for AC Service & Repair = 10 days -> Booking C gets 10
    console.log('\n3. Service-specific AC Service & Repair = 10 days -> Booking C gets 10');
    const cfgAc10Res = await request('PUT', '/api/admin/warranty', {
      enabled: true,
      defaultWarrantyDays: 3,
      serviceOverrides: [{ service: 'AC Service & Repair', warrantyDays: 10, enabled: true }],
      reason: 'AC Service gets 10-day guarantee',
    }, adminToken);
    assert(cfgAc10Res.status === 200, 'Admin configures AC Service & Repair = 10 days');

    const createCRes = await request('POST', '/api/bookings', {
      service: 'AC Service & Repair',
      category: 'AC & Appliances',
      price: '₹799',
      priceNum: 799,
      address: '16 Main Rd, Trichy',
      latitude: 10.7905,
      longitude: 78.7047,
      scheduledDate: 'Today',
      scheduledTime: '02:00 PM',
      paymentMethod: 'COD',
    }, customerToken);
    const bookingCId = createCRes.body.booking.id || createCRes.body.booking.customId;
    assert(createCRes.body.booking.guaranteePeriodDays === 10, 'Booking C gets guaranteePeriodDays = 10');
    assert(createCRes.body.booking.guaranteeSource === 'SERVICE', 'Booking C has guaranteeSource = SERVICE');

    // 4. Change AC Service & Repair to 4 days -> Booking C stays 10, Booking D gets 4
    console.log('\n4. AC Service & Repair changed to 4 days -> Booking C stays 10, Booking D gets 4');
    await request('PUT', '/api/admin/warranty', {
      enabled: true,
      defaultWarrantyDays: 3,
      serviceOverrides: [{ service: 'AC Service & Repair', warrantyDays: 4, enabled: true }],
      reason: 'AC Service adjusted to 4 days',
    }, adminToken);

    const bookingCDbAfterServiceChange = await Booking.findOne({ customId: bookingCId });
    assert(bookingCDbAfterServiceChange.guaranteePeriodDays === 10, 'Booking C DB snapshot remains 10 days');

    const createDRes = await request('POST', '/api/bookings', {
      service: 'AC Service & Repair',
      category: 'AC & Appliances',
      price: '₹799',
      priceNum: 799,
      address: '18 Main Rd, Trichy',
      latitude: 10.7905,
      longitude: 78.7047,
      scheduledDate: 'Today',
      scheduledTime: '04:00 PM',
      paymentMethod: 'COD',
    }, customerToken);
    const bookingDId = createDRes.body.booking.id || createDRes.body.booking.customId;
    assert(createDRes.body.booking.guaranteePeriodDays === 4, 'Booking D gets guaranteePeriodDays = 4');
    assert(createDRes.body.booking.guaranteeSource === 'SERVICE', 'Booking D has guaranteeSource = SERVICE');

    // 5. Global change to 5 days preserves AC Service & Repair override (4 days)
    console.log('\n5. Global change to 5 days preserves service overrides');
    const cfgGlobal5Res = await request('PUT', '/api/admin/warranty', {
      enabled: true,
      defaultWarrantyDays: 5,
      reason: 'Global updated to 5 days',
    }, adminToken);
    assert(cfgGlobal5Res.status === 200, 'Admin updates global guarantee to 5 days without resending serviceOverrides');
    const preservedAc = Array.isArray(cfgGlobal5Res.body.config?.serviceOverrides)
      ? cfgGlobal5Res.body.config.serviceOverrides.find(s => s.service === 'AC Service & Repair')
      : null;
    assert(preservedAc && preservedAc.warrantyDays === 4, 'AC Service & Repair override (4d) preserved after global update');

    // 6. Client tampering ignored
    console.log('\n6. Client-supplied guarantee fields ignored on booking creation');
    const tamperRes = await request('POST', '/api/bookings', {
      service: 'Plumbing',
      category: 'Plumbing',
      price: '₹499',
      priceNum: 499,
      address: '20 Main Rd, Trichy',
      latitude: 10.7905,
      longitude: 78.7047,
      scheduledDate: 'Today',
      scheduledTime: '05:00 PM',
      paymentMethod: 'COD',
      guaranteePeriodDays: 99,
      warrantyDays: 99,
      guaranteeSource: 'MANUAL_OVERRIDE',
    }, customerToken);
    assert(tamperRes.body.booking.guaranteePeriodDays === 5, 'Server ignored client guaranteePeriodDays=99 and applied policy 5 days');
    assert(tamperRes.body.booking.guaranteeSource === 'GLOBAL', 'Server ignored client guaranteeSource and set GLOBAL');

    // 7. Manual booking override updates ONLY target booking + writes immutable audit
    console.log('\n7. Manual booking override updates ONLY target booking + audit log');
    const overrideRes = await request('POST', `/api/admin/bookings/${bookingCId}/guarantee-override`, {
      guaranteePeriodDays: 14,
      reason: 'Goodwill extension after parts delay',
    }, adminToken);
    assert(overrideRes.status === 200 && overrideRes.body.success, 'Admin manual override succeeded');
    assert(overrideRes.body.booking.guaranteePeriodDays === 14, 'Booking C updated to 14 days');
    assert(overrideRes.body.booking.guaranteeSource === 'MANUAL_OVERRIDE', 'Booking C source updated to MANUAL_OVERRIDE');

    const bookingCDbOverridden = await Booking.findOne({ customId: bookingCId });
    assert(
      Array.isArray(bookingCDbOverridden.guaranteeOverrideHistory) &&
      bookingCDbOverridden.guaranteeOverrideHistory.length === 1 &&
      bookingCDbOverridden.guaranteeOverrideHistory[0].previousDays === 10 &&
      bookingCDbOverridden.guaranteeOverrideHistory[0].newDays === 14,
      'Booking C guaranteeOverrideHistory recorded previousDays=10 -> newDays=14'
    );
    const auditLog = await AuditLog.findOne({ action: 'ADMIN_BOOKING_GUARANTEE_OVERRIDE', targetId: bookingCId });
    assert(Boolean(auditLog), 'AuditLog recorded ADMIN_BOOKING_GUARANTEE_OVERRIDE');

    const bookingDDbCheck = await Booking.findOne({ customId: bookingDId });
    assert(bookingDDbCheck.guaranteePeriodDays === 4, 'Booking D remained 4 days after Booking C override');

    // 8. Unauthorized RBAC checks
    console.log('\n8. Unauthorized Customer & Partner rejected on Admin endpoints');
    const custPutRes = await request('PUT', '/api/admin/warranty', { defaultWarrantyDays: 99 }, customerToken);
    const partOverrideRes = await request('POST', `/api/admin/bookings/${bookingCId}/guarantee-override`, { guaranteePeriodDays: 30, reason: 'hack' }, partnerToken);
    const custHistRes = await request('GET', '/api/admin/warranty/historical-review', null, customerToken);
    assert(custPutRes.status === 403, 'Customer rejected (403) on PUT /api/admin/warranty');
    assert(partOverrideRes.status === 403, 'Partner rejected (403) on POST /api/admin/bookings/:id/guarantee-override');
    assert(custHistRes.status === 403, 'Customer rejected (403) on GET /api/admin/warranty/historical-review');

    // 9. Customer & Partner endpoints return stored snapshot
    console.log('\n9. Customer and Partner endpoints return stored guarantee snapshot');
    await Booking.updateOne(
      { customId: bookingCId },
      { $set: { provider: partnerUser._id, providerId: String(partnerUser._id), providerName: partnerUser.name, status: 'ASSIGNED' } }
    );
    const custBookingsRes = await request('GET', '/api/bookings', null, customerToken);
    const custC = (custBookingsRes.body.bookings || []).find(b => b.id === bookingCId || b.customId === bookingCId);
    assert(custC && custC.guaranteePeriodDays === 14 && custC.guaranteeSource === 'MANUAL_OVERRIDE', 'Customer /api/bookings returns Booking C snapshot (14d MANUAL_OVERRIDE)');

    const workerJobRes = await request('GET', `/api/worker/jobs/${bookingCId}`, null, partnerToken);
    const workerC = workerJobRes.body.job;
    assert(workerC && workerC.guaranteePeriodDays === 14 && workerC.guaranteeSource === 'MANUAL_OVERRIDE', 'Partner /api/worker/jobs/:id returns Booking C snapshot (14d MANUAL_OVERRIDE)');

    // 10. Free revisit eligibility uses stored booking snapshot
    console.log('\n10. Free revisit eligibility enforces stored booking snapshot expiry');
    const completedAtNow = new Date();
    await Booking.updateOne(
      { customId: bookingCId },
      { $set: { status: 'COMPLETED', completedAt: completedAtNow } }
    );
    const completedC = await Booking.findOne({ customId: bookingCId });
    const guarRes = await passportAndGuaranteeService.createOrUpdatePassportAndGuarantee(completedC);
    const guaranteeDoc = guarRes.guarantee;
    assert(guaranteeDoc && guaranteeDoc.warrantyDays === 14, 'ServiceGuarantee created with booking snapshot warrantyDays = 14');

    const revisitOkRes = await request('POST', `/api/guarantees/${guaranteeDoc.guaranteeId}/revisit`, {
      issueDescription: 'Same issue returned within 14d override window',
    }, customerToken);
    assert(revisitOkRes.status === 201 || revisitOkRes.status === 200, 'Revisit request accepted within active snapshot window');

    // Expired snapshot even if global policy is 30d
    await request('PUT', '/api/admin/warranty', { enabled: true, defaultWarrantyDays: 30, reason: 'Global raised to 30d' }, adminToken);
    const expiredStart = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const expiredEnd = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await Booking.updateOne(
      { customId: bookingBId },
      {
        $set: {
          status: 'COMPLETED',
          completedAt: expiredStart,
          guaranteeStartAt: expiredStart,
          guaranteeExpiresAt: expiredEnd,
          warrantyEndDate: expiredEnd,
          providerId: partnerUser.customId,
          provider: partnerUser.name,
        },
      }
    );
    const expiredB = await Booking.findOne({ customId: bookingBId });
    const expiredGuar = await passportAndGuaranteeService.createOrUpdatePassportAndGuarantee(expiredB);
    const revisitExpiredRes = await request('POST', `/api/guarantees/${expiredGuar.guarantee.guaranteeId}/revisit`, {
      issueDescription: 'Should be rejected as expired',
    }, customerToken);
    assert(revisitExpiredRes.status === 400, 'Revisit request rejected (400) when booking snapshot guarantee is expired');

    // 11. Historical missing-snapshot review
    console.log('\n11. Historical missing-snapshot bookings flagged without silent mutation');
    await Booking.create({
      customId: 'BK_HIST_MISSING_1',
      customer: customerUser._id,
      customerId: customerUser.customId,
      customerName: customerUser.name,
      service: 'Legacy Plumbing',
      category: 'Plumbing',
      price: '₹300',
      priceNum: 300,
      address: 'Old St, Trichy',
      latitude: 10.7905,
      longitude: 78.7047,
      status: 'COMPLETED',
      completedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
      guaranteePeriodDays: null,
      warrantyDays: null,
      guaranteeSource: null,
      guaranteeReviewRequired: false,
    });
    const histReviewRes = await request('GET', '/api/admin/warranty/historical-review', null, adminToken);
    assert(histReviewRes.status === 200 && Array.isArray(histReviewRes.body.bookings), 'GET /api/admin/warranty/historical-review succeeded');
    const flagged = histReviewRes.body.bookings.find(b => b.id === 'BK_HIST_MISSING_1');
    assert(Boolean(flagged), 'Historical booking with missing snapshot is listed for Admin review');
    const histDb = await Booking.findOne({ customId: 'BK_HIST_MISSING_1' });
    assert(histDb.guaranteePeriodDays === null && histDb.warrantyDays === null, 'Historical booking was NOT silently mutated with an invented period');

    console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
    if (failed > 0) process.exitCode = 1;
  } catch (err) {
    console.error('Test suite crashed:', err);
    process.exitCode = 1;
  } finally {
    if (server) await new Promise(r => server.close(r));
    await disconnectDb().catch(() => {});
    if (mongod) await mongod.stop().catch(() => {});
  }
}

run();
