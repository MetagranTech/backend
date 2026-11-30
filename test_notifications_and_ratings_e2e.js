process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-notifications-ratings';

const assert = require('assert');
const http = require('http');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const jwt = require('jsonwebtoken');

const { app, processOutboxQueue } = require('./server');
const { signAccess } = require('./src/authTokens');
const fcmService = require('./src/services/fcmService');
const User = require('./src/models/User');
const Service = require('./src/models/Service');
const Booking = require('./src/models/Booking');
const Review = require('./src/models/Review');
const Notification = require('./src/models/Notification');
const NotificationOutbox = require('./src/models/NotificationOutbox');

function requestJson(baseUrl, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      url,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      res => {
        let raw = '';
        res.on('data', chunk => {
          raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : null });
          } catch (e) {
            resolve({ status: res.statusCode, data: raw });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTests() {
  let mongod;
  let server;
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`PASS: ${name}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL: ${name}:`, err);
      failed += 1;
    }
  }

  try {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await Promise.all([
      User.init(),
      Service.init(),
      Booking.init(),
      Review.init(),
      Notification.init(),
      NotificationOutbox.init(),
    ]);

    const dispatchedPayloads = [];
    fcmService.setTestFcmTransport(async (payload, appType) => {
      dispatchedPayloads.push({ ...payload, appType });
      return {
        successCount: payload.tokens.length,
        failureCount: 0,
        responses: payload.tokens.map((_, idx) => ({
          success: true,
          messageId: `projects/homestepin-bf3b8/messages/fcm_msg_${dispatchedPayloads.length}_${idx}`,
        })),
      };
    });

    server = app.listen(0);
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const customer = await User.create({
      customId: 'usr_cust_e2e',
      name: 'Test Customer',
      email: 'cust_e2e@example.com',
      phone: '9999990001',
      role: 'customer',
      passwordHash: 'hash',
      fcmTokens: [{ token: 'fcm-token-cust-e2e-1', platform: 'android', appType: 'customer' }],
    });

    const worker = await User.create({
      customId: 'usr_worker_e2e',
      name: 'Test Partner',
      email: 'worker_e2e@example.com',
      phone: '9999990002',
      role: 'worker',
      passwordHash: 'hash',
    });

    const customerToken = signAccess(customer);
    const workerToken = signAccess(worker);

    const svcA = await Service.create({
      customId: 'srv_test_a',
      name: 'Test Service A',
      category: 'HVAC',
      priceStart: '₹499',
      priceNum: 499,
      finalPrice: 499,
      ratingAvg: 4.8,
      ratingCount: 45,
      is_visible: true,
      active: true,
    });
    const svcB = await Service.create({
      customId: 'srv_test_b',
      name: 'Test Service B',
      category: 'Plumbing',
      priceStart: '₹299',
      priceNum: 299,
      finalPrice: 299,
      ratingAvg: 4.8,
      ratingCount: 45,
      is_visible: true,
      active: true,
    });
    const svcC = await Service.create({
      customId: 'srv_test_c',
      name: 'Test Service C',
      category: 'Cleaning',
      priceStart: '₹699',
      priceNum: 699,
      finalPrice: 699,
      // Intentionally seed stale 4.8 / 45 on DB doc to prove API ignores stale values
      ratingAvg: 4.8,
      ratingCount: 45,
      is_visible: true,
      active: true,
    });

    // Bookings for Notification Tests
    const baseBookingFields = {
      customerName: customer.name,
      category: 'General',
      price: '₹548',
      priceNum: 548,
      address: '12 Test Street, Trichy',
      latitude: 10.7905,
      longitude: 78.7047,
      status: 'COMPLETED',
    };

    const codBooking1 = await Booking.create({
      ...baseBookingFields,
      customId: 'BK-COD-001',
      customerId: customer.customId,
      customerName: customer.name,
      providerId: String(worker._id),
      providerName: worker.name,
      service: svcA.name,
      serviceId: svcA.customId,
      paymentMethod: 'COD',
      paymentStatus: 'PENDING',
      amount: 548,
      finalTotal: 548,
    });

    const codBooking2 = await Booking.create({
      ...baseBookingFields,
      customId: 'BK-COD-002',
      customerId: customer.customId,
      customerName: customer.name,
      providerId: String(worker._id),
      providerName: worker.name,
      service: svcB.name,
      serviceId: svcB.customId,
      price: '₹348',
      paymentMethod: 'COD',
      paymentStatus: 'PENDING',
      amount: 348,
      finalTotal: 348,
    });

    // Wait helper for async outbox
    const flushOutbox = async () => {
      await new Promise(r => setTimeout(r, 150));
      await processOutboxQueue();
      await new Promise(r => setTimeout(r, 100));
    };

    // ── NOTIFICATION TESTS ──────────────────────────────────────────
    await test('1. Confirm cash collection once sends exactly 1 notification', async () => {
      const res = await requestJson(baseUrl, 'POST', `/api/worker/jobs/${codBooking1.customId}/collect-cash`, {
        token: workerToken,
      });
      assert.strictEqual(res.status, 200);
      await flushOutbox();

      const notifs = await Notification.find({ eventId: `evt_cod_collected_${codBooking1.customId}` }).lean();
      const outboxes = await NotificationOutbox.find({ eventId: `evt_cod_collected_${codBooking1.customId}` }).lean();
      assert.strictEqual(notifs.length, 1);
      assert.strictEqual(outboxes.length, 1);
      assert.strictEqual(outboxes[0].status, 'ACCEPTED');
      assert.strictEqual(dispatchedPayloads.length, 1);
      assert.strictEqual(outboxes[0].providerResponse.provider, 'fcm');
      assert.strictEqual(dispatchedPayloads[0].data.correlationId, `evt_cod_collected_${codBooking1.customId}`);
      assert.strictEqual(dispatchedPayloads[0].android.notification.tag, `evt_cod_collected_${codBooking1.customId}`);
    });

    await test('2. Retrying confirm-cash-collected API returns 409 and sends 0 duplicate notifications', async () => {
      const res = await requestJson(baseUrl, 'POST', `/api/worker/jobs/${codBooking1.customId}/collect-cash`, {
        token: workerToken,
      });
      assert.strictEqual(res.status, 409);
      await flushOutbox();

      const notifs = await Notification.find({ eventId: `evt_cod_collected_${codBooking1.customId}` }).lean();
      assert.strictEqual(notifs.length, 1);
      assert.strictEqual(dispatchedPayloads.length, 1);
    });

    await test('3. Retrying outbox processing does not re-send already delivered notification', async () => {
      await processOutboxQueue();
      await processOutboxQueue();
      assert.strictEqual(dispatchedPayloads.length, 1);
    });

    await test('4. Concurrent Notification.create with same eventId+recipientId+type is blocked by unique index', async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 5 }).map((_, idx) =>
          Notification.create({
            notificationId: `notif_conc_${idx}_${Date.now()}`,
            recipientId: customer.customId,
            eventId: 'evt_concurrent_test_1',
            type: 'PAYMENT_CONFIRMED',
            title: 'Concurrent Test',
            body: 'Body',
          })
        )
      );
      const fulfilled = results.filter(r => r.status === 'fulfilled');
      const rejected = results.filter(r => r.status === 'rejected');
      assert.strictEqual(fulfilled.length, 1);
      assert.strictEqual(rejected.length, 4);
    });

    await test('5. Different legitimate booking cash collection generates its own notification', async () => {
      const res = await requestJson(baseUrl, 'POST', `/api/worker/jobs/${codBooking2.customId}/collect-cash`, {
        token: workerToken,
      });
      assert.strictEqual(res.status, 200);
      await flushOutbox();

      assert.strictEqual(dispatchedPayloads.length, 2);
      assert.strictEqual(dispatchedPayloads[1].data.correlationId, `evt_cod_collected_${codBooking2.customId}`);
    });

    // ── RATING TESTS ────────────────────────────────────────────────
    // Seed 5 reviews for Service A: 5,4,5,4,5 -> avg = 4.6, count = 5
    const svcARatings = [5, 4, 5, 4, 5];
    for (let i = 0; i < svcARatings.length; i++) {
      const bkId = `BK-RA-${i + 1}`;
      await Booking.create({
        ...baseBookingFields,
        customId: bkId,
        customerId: customer.customId,
        providerId: worker.customId,
        service: svcA.name,
        rating: svcARatings[i],
      });
      await Review.create({
        booking: bkId,
        customer: customer.customId,
        worker: worker.customId,
        service: svcA.name,
        serviceId: svcA.customId,
        rating: svcARatings[i],
        moderationStatus: 'Approved',
        isDeleted: false,
      });
    }

    // Seed 2 reviews for Service B: 3,4 -> avg = 3.5, count = 2
    const svcBRatings = [3, 4];
    for (let i = 0; i < svcBRatings.length; i++) {
      const bkId = `BK-RB-${i + 1}`;
      await Booking.create({
        ...baseBookingFields,
        customId: bkId,
        customerId: customer.customId,
        providerId: worker.customId,
        service: svcB.name,
        rating: svcBRatings[i],
      });
      await Review.create({
        booking: bkId,
        customer: customer.customId,
        worker: worker.customId,
        service: svcB.name,
        serviceId: svcB.customId,
        rating: svcBRatings[i],
        moderationStatus: 'Approved',
        isDeleted: false,
      });
    }

    // Add an ineligible (deleted + rejected) review on Service C -> must NOT count!
    await Review.create({
      booking: 'BK-RC-DEL',
      customer: customer.customId,
      worker: worker.customId,
      service: svcC.name,
      serviceId: svcC.customId,
      rating: 1,
      moderationStatus: 'Approved',
      isDeleted: true,
    });
    await Review.create({
      booking: 'BK-RC-REJ',
      customer: customer.customId,
      worker: worker.customId,
      service: svcC.name,
      serviceId: svcC.customId,
      rating: 2,
      moderationStatus: 'Rejected',
      isDeleted: false,
    });

    await test('6. GET /api/services returns independent genuine ratings (A=4.6/5, B=3.5/2, C=null/0)', async () => {
      const res = await requestJson(baseUrl, 'GET', '/api/services');
      assert.strictEqual(res.status, 200);
      const byId = Object.fromEntries(res.data.services.map(s => [s.customId, s]));

      assert.strictEqual(byId.srv_test_a.ratingAvg, 4.6);
      assert.strictEqual(byId.srv_test_a.ratingCount, 5);
      assert.strictEqual(byId.srv_test_b.ratingAvg, 3.5);
      assert.strictEqual(byId.srv_test_b.ratingCount, 2);
      assert.strictEqual(byId.srv_test_c.ratingAvg, null);
      assert.strictEqual(byId.srv_test_c.ratingCount, 0);
    });

    await test('7. GET /api/services/:id/ratings returns matching per-service ratings', async () => {
      const rA = await requestJson(baseUrl, 'GET', '/api/services/srv_test_a/ratings');
      const rB = await requestJson(baseUrl, 'GET', '/api/services/srv_test_b/ratings');
      const rC = await requestJson(baseUrl, 'GET', '/api/services/srv_test_c/ratings');

      assert.strictEqual(rA.data.averageRating, 4.6);
      assert.strictEqual(rA.data.reviewCount, 5);
      assert.strictEqual(rB.data.averageRating, 3.5);
      assert.strictEqual(rB.data.reviewCount, 2);
      assert.strictEqual(rC.data.averageRating, null);
      assert.strictEqual(rC.data.reviewCount, 0);
    });

    await test('8. Submitting a new review updates only that service and invalidates catalog cache', async () => {
      // codBooking2 is Completed for svcB, currently unrated. Submit 5 stars -> (3 + 4 + 5)/3 = 4.0, count = 3
      const rateRes = await requestJson(baseUrl, 'POST', `/api/customer/bookings/${codBooking2.customId}/rate`, {
        token: customerToken,
        body: { rating: 5, reviewText: 'Great plumbing work' },
      });
      assert.strictEqual(rateRes.status, 200);

      const catalogRes = await requestJson(baseUrl, 'GET', '/api/services');
      const byId = Object.fromEntries(catalogRes.data.services.map(s => [s.customId, s]));
      assert.strictEqual(byId.srv_test_b.ratingAvg, 4);
      assert.strictEqual(byId.srv_test_b.ratingCount, 3);
      assert.strictEqual(byId.srv_test_a.ratingAvg, 4.6);
      assert.strictEqual(byId.srv_test_c.ratingCount, 0);
    });

    await test('9. Submitting duplicate review for same booking is rejected with 409', async () => {
      const dupRes = await requestJson(baseUrl, 'POST', `/api/customer/bookings/${codBooking2.customId}/rate`, {
        token: customerToken,
        body: { rating: 1, reviewText: 'Duplicate attempt' },
      });
      assert.strictEqual(dupRes.status, 409);
      assert.strictEqual(dupRes.data.code, 'ALREADY_RATED');

      const rB = await requestJson(baseUrl, 'GET', '/api/services/srv_test_b/ratings');
      assert.strictEqual(rB.data.reviewCount, 3);
      assert.strictEqual(rB.data.averageRating, 4);
    });

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    if (server) server.close();
    await mongoose.disconnect().catch(() => {});
    if (mongod) await mongod.stop().catch(() => {});
  }
}

runTests();
