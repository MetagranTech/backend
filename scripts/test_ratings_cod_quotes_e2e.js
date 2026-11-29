process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'homestepin_test_secret';

const http = require('http');
const { signAccess } = require('../src/authTokens');
const { connectDb, disconnectDb } = require('../src/db');
const { app, setupWebSocketServer } = require('../server');
const User = require('../src/models/User');
const Service = require('../src/models/Service');
const Booking = require('../src/models/Booking');
const Notification = require('../src/models/Notification');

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
    await connectDb();
    server = http.createServer(app);
    setupWebSocketServer(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const adminUser = await User.create({
      customId: 'USR_ADM_RCQ',
      name: 'Admin RCQ',
      email: 'admin.rcq@homestepin.local',
      phone: '9000001001',
      passwordHash: 'hash',
      role: 'admin',
      status: 'active',
    });
    const customer = await User.create({
      customId: 'USR_CUST_RCQ',
      name: 'Customer RCQ',
      email: 'cust.rcq@homestepin.local',
      phone: '9000001002',
      passwordHash: 'hash',
      role: 'customer',
      status: 'active',
    });
    const worker = await User.create({
      customId: 'USR_WRK_RCQ',
      name: 'Partner RCQ',
      email: 'wrk.rcq@homestepin.local',
      phone: '9000001003',
      passwordHash: 'hash',
      role: 'worker',
      status: 'active',
      kycStatus: 'approved',
      online: true,
    });

    const svc = await Service.create({
      customId: 'srv_ac_rcq',
      name: 'AC Service RCQ',
      category: 'HVAC',
      priceNum: 499,
      finalPrice: 499,
      priceStart: '₹499',
    });

    const adminToken = signAccess(adminUser);
    const custToken = signAccess(customer);
    const workerToken = signAccess(worker);

    console.log('\n1. Real Ratings Verification');
    const emptyRatingRes = await request('GET', `/api/services/${svc.customId}/ratings`);
    assert(
      emptyRatingRes.status === 200 &&
        emptyRatingRes.body.averageRating === null &&
        emptyRatingRes.body.reviewCount === 0,
      'Service with 0 reviews returns averageRating: null and reviewCount: 0 (no fake 4.8/45)'
    );

    const bk1 = await Booking.create({
      customId: 'BK-RCQ-101',
      customerId: customer.customId,
      customer: customer._id,
      customerName: customer.name,
      customerPhone: customer.phone,
      providerId: worker.customId,
      worker: worker._id,
      providerName: worker.name,
      service: svc.name,
      category: svc.category,
      address: '123 Test St',
      latitude: 10.79,
      longitude: 78.7,
      price: '₹548',
      priceNum: 548,
      originalPriceNum: 548,
      paymentMethod: 'CASH_ON_DELIVERY',
      paymentStatus: 'PENDING',
      status: 'ARRIVED',
    });

    console.log('\n2. Extra Work Quotations Lifecycle');
    const q1Res = await request(
      'POST',
      `/api/worker/jobs/${bk1.customId}/quote`,
      {
        items: [
          { name: 'AC coil cleaning', category: 'Service', quantity: 1, unitPrice: 300 },
          { name: 'AC filter replacement', category: 'Spare Parts', quantity: 1, unitPrice: 450 },
        ],
        labourCharge: 150,
        reason: 'Coil heavily clogged during inspection',
      },
      workerToken
    );
    assert(
      q1Res.status === 200 && q1Res.body.extraQuotes?.length === 1 && q1Res.body.extraQuotes[0].totalAmount === 900,
      'Partner submits multi-item extra work quotation and server computes ₹900 total'
    );
    const quote1Id = q1Res.body.extraQuotes[0].quoteId;

    await new Promise(r => setTimeout(r, 100));
    const qNotif = await Notification.findOne({ recipientId: customer.customId, type: 'QUOTE_SUBMITTED' }).lean();
    assert(Boolean(qNotif), 'Customer receives QUOTE_SUBMITTED notification');

    const appQ1 = await request('POST', `/api/bookings/${bk1.customId}/approve-quote`, { quoteId: quote1Id }, custToken);
    assert(
      appQ1.status === 200 &&
        appQ1.body.booking.priceNum === 1448 &&
        appQ1.body.booking.originalPriceNum === 548 &&
        appQ1.body.booking.approvedExtraAmount === 900,
      'Customer approves quote: booking total increases from ₹548 to ₹1448 once'
    );

    const dupAppQ1 = await request('POST', `/api/bookings/${bk1.customId}/approve-quote`, { quoteId: quote1Id }, custToken);
    assert(dupAppQ1.status === 409, 'Duplicate approval of same quotation is rejected (409)');

    // Second quotation rejected
    const q2Res = await request(
      'POST',
      `/api/worker/jobs/${bk1.customId}/quote`,
      { items: [{ name: 'Optional stabilizer check', quantity: 1, unitPrice: 200 }], labourCharge: 0 },
      workerToken
    );
    const quote2Id = q2Res.body.extraQuotes[1].quoteId;
    const rejQ2 = await request('POST', `/api/bookings/${bk1.customId}/reject-quote`, { quoteId: quote2Id }, custToken);
    assert(
      rejQ2.status === 200 && rejQ2.body.booking.priceNum === 1448 && rejQ2.body.booking.approvedExtraAmount === 900,
      'Customer rejects second quotation: rejected charges are NOT added to total'
    );

    console.log('\n3. COD Payment Lifecycle');
    // Start job & finish work
    await Booking.updateOne({ _id: bk1._id }, { $set: { status: 'WORK_STARTED' } });
    const finRes = await request('POST', `/api/worker/jobs/${bk1.customId}/finish-work`, {}, workerToken);
    assert(
      finRes.status === 200 &&
        ['COMPLETED', 'Completed'].includes(finRes.body.job.status) &&
        finRes.body.job.paymentStatus === 'COD_DUE',
      'Completing COD job sets work status COMPLETED and paymentStatus COD_DUE (not PAID)'
    );

    const finBeforeCod = await request('GET', '/api/admin/financials', null, adminToken);
    assert(
      finBeforeCod.body.summary.codOutstanding === 1448 &&
        finBeforeCod.body.summary.codCollected === 0 &&
        finBeforeCod.body.summary.totalRevenueNum === 0,
      'Admin financials counts uncollected COD as codOutstanding (₹1448), NOT collected revenue'
    );

    const codBadAmt = await request('POST', `/api/worker/jobs/${bk1.customId}/collect-cash`, { amount: 500 }, workerToken);
    assert(codBadAmt.status === 400, 'Rejects mismatched arbitrary cash collection amount (400)');

    const codOk = await request('POST', `/api/worker/jobs/${bk1.customId}/collect-cash`, { amount: 1448 }, workerToken);
    assert(
      codOk.status === 200 &&
        codOk.body.job.paymentStatus === 'COD_COLLECTED' &&
        codOk.body.booking.codConfirmedAmount === 1448,
      'Partner confirms cash collected (₹1448) -> paymentStatus COD_COLLECTED'
    );

    const codDup = await request('POST', `/api/worker/jobs/${bk1.customId}/collect-cash`, { amount: 1448 }, workerToken);
    assert(codDup.status === 409, 'Duplicate cash collection confirmation is rejected (409)');

    const finAfterCod = await request('GET', '/api/admin/financials', null, adminToken);
    assert(
      finAfterCod.body.summary.codCollected === 1448 &&
        finAfterCod.body.summary.codOutstanding === 0 &&
        finAfterCod.body.summary.totalRevenueNum === 1448 &&
        finAfterCod.body.summary.approvedExtrasTotal === 900,
      'Admin financials updates codCollected (₹1448), totalRevenue (₹1448), and approvedExtrasTotal (₹900)'
    );

    console.log('\n4. Rating Submission, Admin Reviews & Moderation');
    const rateRes = await request(
      'POST',
      `/api/customer/bookings/${bk1.customId}/rate`,
      {
        rating: 5,
        serviceQuality: 5,
        professionalBehaviour: 5,
        workQuality: 5,
        reviewText: 'Excellent AC repair and clear quote!',
      },
      custToken
    );
    assert(rateRes.status === 200 && rateRes.body.rating === 5, 'Customer submits 5-star review with sub-scores');

    const dupRate = await request('POST', `/api/customer/bookings/${bk1.customId}/rate`, { rating: 4 }, custToken);
    assert(dupRate.status === 409, 'Duplicate review for same booking is prevented (409)');

    const svcRating = await request('GET', `/api/services/${svc.customId}/ratings`);
    assert(
      svcRating.body.averageRating === 5 && svcRating.body.reviewCount === 1,
      'Service rating updates accurately to 5.0 (1 review)'
    );

    const admReviews = await request('GET', '/api/admin/reviews', null, adminToken);
    assert(
      admReviews.status === 200 &&
        admReviews.body.reviews.length === 1 &&
        admReviews.body.reviews[0].serviceQuality === 5,
      'Review appears in Admin /api/admin/reviews with sub-scores'
    );

    const modRej = await request(
      'PATCH',
      `/api/admin/reviews/${admReviews.body.reviews[0].id}/moderate`,
      { moderationStatus: 'Rejected', reason: 'Test moderation' },
      adminToken
    );
    assert(modRej.status === 200, 'Admin moderates review to Rejected');

    const svcRatingAfterRej = await request('GET', `/api/services/${svc.customId}/ratings`);
    assert(
      svcRatingAfterRej.body.averageRating === null && svcRatingAfterRej.body.reviewCount === 0,
      'Rejected review is excluded from public service rating'
    );

    console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  } catch (err) {
    console.error('Test suite error:', err);
    failed++;
  } finally {
    if (server) server.close();
    await disconnectDb();
    process.exit(failed > 0 ? 1 : 0);
  }
}

run();
