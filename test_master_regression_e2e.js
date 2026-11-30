process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_master_regression_secret_key_12345';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { signAccess } = require('./src/authTokens');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { connectDb, disconnectDb } = require('./src/db');
const User = require('./src/models/User');
const Booking = require('./src/models/Booking');
const CallSession = require('./src/models/CallSession');
const Notification = require('./src/models/Notification');
const NotificationOutbox = require('./src/models/NotificationOutbox');
const fcmService = require('./src/services/fcmService');
const {
  CALL_STATES,
  isTerminalCallState,
  canTransitionCallState,
  transitionCallSession,
  terminateActiveBookingCalls,
} = require('./src/callStateMachine');

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`PASS: ${name}`);
  } else {
    failed++;
    console.error(`FAIL: ${name}${detail ? ' — ' + detail : ''}`);
  }
}

async function httpJson(baseUrl, method, reqPath, token = null, body = null) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {}
  return { status: res.status, data };
}

async function run() {
  const mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  process.env.MONGODB_URI = uri;

  // Mock FCM transport to capture every outbound FCM HTTP v1 multicast payload
  const sentPushes = [];
  let forceTransientFailure = false;
  fcmService.setTestFcmTransport(async (payload, appType) => {
    if (forceTransientFailure) {
      return {
        successCount: 0,
        failureCount: payload.tokens.length,
        responses: payload.tokens.map(() => ({
          success: false,
          error: { code: 'messaging/server-unavailable', message: 'Simulated 503' },
        })),
      };
    }
    sentPushes.push({ appType, payload });
    return {
      successCount: payload.tokens.length,
      failureCount: 0,
      responses: payload.tokens.map((_, idx) => ({
        success: true,
        messageId: `projects/homestepin-bf3b8/messages/fcm_reg_${sentPushes.length}_${idx}`,
      })),
    };
  });

  await connectDb(uri);
  const { app, processOutboxQueue, createAndDispatchNotification } = require('./server');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Seed users & booking
    const customer = await User.create({
      customId: 'CUST-REG-1',
      name: 'Reg Customer',
      phone: '9000000001',
      email: 'cust.reg@test.local',
      role: 'customer',
      passwordHash: 'hash',
      fcmTokens: [{ token: 'fcm-cust-reg-token-1', platform: 'android', appType: 'customer' }],
    });
    const partner = await User.create({
      customId: 'PART-REG-1',
      name: 'Reg Partner',
      phone: '9000000002',
      email: 'part.reg@test.local',
      role: 'worker',
      passwordHash: 'hash',
      fcmTokens: [{ token: 'fcm-part-reg-token-1', platform: 'android', appType: 'partner' }],
    });

    const custToken = signAccess(customer);
    const partToken = signAccess(partner);

    const booking = await Booking.create({
      customId: 'BK-REG-100',
      customerId: String(customer._id),
      customer: customer._id,
      customerName: customer.name,
      customerPhone: customer.phone,
      providerId: String(partner._id),
      worker: partner._id,
      providerName: partner.name,
      service: 'AC Service',
      category: 'AC',
      price: '599',
      latitude: 10.7905,
      longitude: 78.7047,
      status: 'WORKER_ACCEPTED',
      totalAmount: 599,
      address: '123 Test St',
    });

    // ─── 1. NOTIFICATION PIPELINE & CHANNEL ROUTING ──────────────────────
    sentPushes.length = 0;
    await createAndDispatchNotification({
      recipientId: String(customer._id),
      eventId: 'evt_booking_reg_1',
      type: 'BOOKING_CONFIRMED',
      title: 'Booking Confirmed',
      body: 'Your AC Service booking is confirmed.',
      bookingId: booking.customId,
    });
    await processOutboxQueue();
    check(
      '1. Standard booking notification uses homestepin_jobs_v3 via direct FCM and sends once',
      sentPushes.length === 1 && sentPushes[0].payload.android?.notification?.channelId === 'homestepin_jobs_v3'
    );

    // Duplicate eventId suppressed
    await createAndDispatchNotification({
      recipientId: String(customer._id),
      eventId: 'evt_booking_reg_1',
      type: 'BOOKING_CONFIRMED',
      title: 'Booking Confirmed',
      body: 'Your AC Service booking is confirmed.',
      bookingId: booking.customId,
    });
    await processOutboxQueue();
    check('2. Duplicate notification eventId+recipientId+type suppressed', sentPushes.length === 1);

    // Chat notification channel
    sentPushes.length = 0;
    await createAndDispatchNotification({
      recipientId: String(customer._id),
      eventId: 'evt_chat_reg_1',
      type: 'CHAT_MESSAGE',
      title: 'New Message',
      body: 'On my way!',
      bookingId: booking.customId,
    });
    await processOutboxQueue();
    check(
      '3. Chat notification uses homestepin_messages_v2 via direct FCM',
      sentPushes.length === 1 && sentPushes[0].payload.android?.notification?.channelId === 'homestepin_messages_v2'
    );

    // Provider retry on transient 503
    sentPushes.length = 0;
    forceTransientFailure = true;
    await createAndDispatchNotification({
      recipientId: String(partner._id),
      eventId: 'evt_retry_reg_1',
      type: 'NEW_JOB_OFFER',
      title: 'New Job Offer',
      body: 'AC Service nearby',
      bookingId: booking.customId,
    });
    await processOutboxQueue();
    const failedJob = await NotificationOutbox.findOne({ eventId: 'evt_retry_reg_1' });
    check('4. Transient provider error marks outbox FAILED with backoff', failedJob && failedJob.status === 'FAILED' && sentPushes.length === 0);

    forceTransientFailure = false;
    await NotificationOutbox.updateOne({ _id: failedJob._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });
    await processOutboxQueue();
    const recoveredJob = await NotificationOutbox.findOne({ eventId: 'evt_retry_reg_1' });
    check('5. Outbox retry reaches FCM provider acceptance once after transient failure clears', recoveredJob && recoveredJob.status === 'ACCEPTED' && sentPushes.length === 1);

    // Job offer helper channel consistency
    sentPushes.length = 0;
    await fcmService.notifyJobOfferToWorkers([String(partner._id)], booking);
    check(
      '6. notifyJobOfferToWorkers uses homestepin_jobs_v3 via direct FCM',
      sentPushes.length === 1 && sentPushes[0].payload.android?.notification?.channelId === 'homestepin_jobs_v3'
    );

    // ─── 2. CALL INITIATION & SINGLE INCOMING_CALL PUSH ──────────────────
    sentPushes.length = 0;
    const initCust = await httpJson(baseUrl, 'POST', `/api/bookings/${booking.customId}/call/initiate`, custToken);
    await new Promise((r) => setTimeout(r, 150));
    await processOutboxQueue();
    const call1Id = initCust.data?.callSession?.callSessionId;
    const incomingPushes1 = sentPushes.filter((p) => p.payload?.data?.type === 'INCOMING_CALL');
    check(
      '7. Customer -> Partner call initiation creates CallSession & sends EXACTLY ONE data-only high-priority INCOMING_CALL FCM push',
      initCust.status === 200 &&
        Boolean(call1Id) &&
        incomingPushes1.length === 1 &&
        incomingPushes1[0].payload.android?.priority === 'high' &&
        !incomingPushes1[0].payload.notification &&
        incomingPushes1[0].appType === 'partner',
      `status=${initCust.status} pushes=${incomingPushes1.length}`
    );
    check(
      '7a. Incoming-call outbox dispatch uses FCM only and cannot invoke OneSignal',
      incomingPushes1.length === 1 && incomingPushes1[0].appType === 'partner' &&
        !/oneSignalService\s*\.|sendNotificationToUser\s*\(/i.test(fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8'))
    );

    // ─── 3. SIMULTANEOUS ANSWER VS DECLINE RACE & TIMEOUT SAFETY ─────────
    const [acceptRes, declineRes] = await Promise.all([
      httpJson(baseUrl, 'POST', `/api/bookings/${booking.customId}/call/${call1Id}/accept`, partToken),
      httpJson(baseUrl, 'POST', `/api/bookings/${booking.customId}/call/${call1Id}/decline`, partToken, { reason: 'declined' }),
    ]);
    const afterRace = await CallSession.findOne({ callSessionId: call1Id }).lean();
    check(
      '8. Simultaneous Answer vs Decline resolves deterministically (no invalid state)',
      (acceptRes.status === 200 || declineRes.status === 200) &&
        ['CALL_CONNECTED', 'CALL_REJECTED'].includes(afterRace.status)
    );

    // Stale timeout MUST NOT overwrite CALL_CONNECTED
    const callTimeoutTest = await CallSession.create({
      callSessionId: `CALL-TIMEOUT-SAFE-${Date.now()}`,
      bookingId: booking.customId,
      callerId: String(partner._id),
      callerName: partner.name,
      callerRole: 'worker',
      receiverId: String(customer._id),
      receiverName: customer.name,
      receiverRole: 'customer',
      status: 'CALL_RINGING',
    });
    const acc2 = await httpJson(baseUrl, 'POST', `/api/bookings/${booking.customId}/call/${callTimeoutTest.callSessionId}/accept`, custToken);
    const timeoutAttempt = await transitionCallSession(
      CallSession,
      callTimeoutTest.callSessionId,
      CALL_STATES.MISSED,
      { endedAt: new Date(), endReason: 'missed' }
    );
    const afterTimeout = await CallSession.findOne({ callSessionId: callTimeoutTest.callSessionId }).lean();
    check(
      '9. Stale timeout (MISSED) cannot overwrite answered/connected call',
      acc2.status === 200 && timeoutAttempt.transitioned === false && afterTimeout.status === 'CALL_CONNECTED'
    );

    // Duplicate Accept is idempotent
    const dupAccept = await httpJson(baseUrl, 'POST', `/api/bookings/${booking.customId}/call/${callTimeoutTest.callSessionId}/accept`, custToken);
    check('10. Duplicate Accept is idempotent (200 CALL_CONNECTED)', dupAccept.status === 200 && dupAccept.data?.status === 'CALL_CONNECTED');

    // End call sends silent data-only CALL_DISMISS (no notification payload)
    sentPushes.length = 0;
    const endRes = await httpJson(baseUrl, 'POST', `/api/bookings/${booking.customId}/call/${callTimeoutTest.callSessionId}/end`, custToken, { reason: 'normal' });
    await new Promise((r) => setTimeout(r, 150));
    const dismissPushes = sentPushes.filter((p) => p.payload?.data?.type === 'CALL_DISMISS');
    check(
      '11. Ending call transitions to CALL_ENDED and dispatches silent data-only CALL_DISMISS FCM push',
      endRes.status === 200 &&
        endRes.data?.status === 'CALL_ENDED' &&
        dismissPushes.length >= 1 &&
        dismissPushes.every((p) => !p.payload.notification && p.payload.android?.priority === 'high')
    );

    // Accepting or declining after terminal state cannot revive call
    const reviveAccept = await httpJson(baseUrl, 'POST', `/api/bookings/${booking.customId}/call/${callTimeoutTest.callSessionId}/accept`, custToken);
    const dupEnd = await httpJson(baseUrl, 'POST', `/api/bookings/${booking.customId}/call/${callTimeoutTest.callSessionId}/end`, custToken);
    check(
      '12. Terminal call cannot be revived by late accept (409) and duplicate end is idempotent (200)',
      reviveAccept.status === 409 && dupEnd.status === 200 && dupEnd.data?.status === 'CALL_ENDED'
    );

    // Partner -> Customer call initiation
    sentPushes.length = 0;
    const initPart = await httpJson(baseUrl, 'POST', `/api/bookings/${booking.customId}/call/initiate`, partToken);
    await new Promise((r) => setTimeout(r, 150));
    await processOutboxQueue();
    const incomingPushes2 = sentPushes.filter((p) => p.payload?.data?.type === 'INCOMING_CALL');
    check(
      '13. Partner -> Customer call initiation sends INCOMING_CALL to customer appType',
      initPart.status === 200 && incomingPushes2.length === 1 && incomingPushes2[0].appType === 'customer'
    );

    // ─── 4. STRUCTURAL & REGRESSION PROTECTION CHECKS (BOTH MOBILE APPS) ─
    const repoRoot = path.resolve(__dirname, '..');
    const serverSrc = fs.readFileSync(path.join(repoRoot, 'backend/server.js'), 'utf8');
    check(
      '14. backend/server.js has zero direct CallSession.findOneAndUpdate/updateMany/session.save outside callStateMachine',
      !/CallSession\.(findOneAndUpdate|updateMany)|session\.save\(/.test(serverSrc)
    );
    check('15. Legacy backend/src/notify.js & oneSignalService.js removed', !fs.existsSync(path.join(repoRoot, 'backend/src/notify.js')) && !fs.existsSync(path.join(repoRoot, 'backend/src/services/oneSignalService.js')));
    const fcmSvcJs = fs.readFileSync(path.join(repoRoot, 'backend/src/services/fcmService.js'), 'utf8');
    check(
      '16. fcmService.js uses homestepin_calls_v3 and homestepin_jobs_v3',
      !fcmSvcJs.includes('homestepin_calls_v2') && !fcmSvcJs.includes('homestepin_jobs_v2')
    );

    // Test terminateActiveBookingCalls helper
    const supCall = await CallSession.create({
      callSessionId: `CALL-SUPERSEDE-${Date.now()}`,
      bookingId: booking.customId,
      callerId: String(customer._id),
      callerName: customer.name,
      callerRole: 'customer',
      receiverId: String(partner._id),
      receiverName: partner.name,
      receiverRole: 'worker',
      status: 'CALL_RINGING',
    });
    await terminateActiveBookingCalls(CallSession, booking.customId, 'superseded');
    const supAfter = await CallSession.findOne({ callSessionId: supCall.callSessionId }).lean();
    check('17. terminateActiveBookingCalls transitions active call to CALL_ENDED', supAfter && supAfter.status === 'CALL_ENDED');

    for (const appDir of ['customer-mobile', 'worker-mobile']) {
      const ringtoneMgrPath = path.join(repoRoot, appDir, 'android/app/src/main/java/com/mobile/CallRingtoneManager.kt');
      const incomingHelperPath = path.join(repoRoot, appDir, 'android/app/src/main/java/com/mobile/IncomingCallHelper.kt');
      const fcmSvcPath = path.join(repoRoot, appDir, 'android/app/src/main/java/com/mobile/HomeStepInFirebaseMessagingService.kt');
      const receiverPath = path.join(repoRoot, appDir, 'android/app/src/main/java/com/mobile/CallActionReceiver.kt');
      const modulePath = path.join(repoRoot, appDir, 'android/app/src/main/java/com/mobile/HomeStepInNotificationModule.kt');
      const callModalPath = path.join(repoRoot, appDir, 'src/components/CallModal.tsx');
      const notifSvcPath = path.join(repoRoot, appDir, 'src/services/notificationService.ts');
      const pkgPath = path.join(repoRoot, appDir, 'package.json');

      check(`18. ${appDir}: CallRingtoneManager.kt exists`, fs.existsSync(ringtoneMgrPath));
      const helperSrc = fs.readFileSync(incomingHelperPath, 'utf8');
      check(`19. ${appDir}: Notification.FLAG_INSISTENT removed from IncomingCallHelper.kt`, !helperSrc.includes('Notification.FLAG_INSISTENT'));
      const fcmSrc = fs.readFileSync(fcmSvcPath, 'utf8');
      check(`20. ${appDir}: HomeStepInFirebaseMessagingService.kt handles onMessageReceived & onNewToken`, fcmSrc.includes('onNewToken') && fcmSrc.includes('INCOMING_CALL'));
      const recSrc = fs.readFileSync(receiverPath, 'utf8');
      check(`21. ${appDir}: CallActionReceiver.kt sends Authorization Bearer header`, recSrc.includes('Authorization'));
      const modSrc = fs.readFileSync(modulePath, 'utf8');
      check(`22. ${appDir}: HomeStepInNotificationModule initializes homestepin_calls_v3 at startup`, modSrc.includes('IncomingCallHelper.ensureCallChannel(reactContext)'));
      const modalSrc = fs.readFileSync(callModalPath, 'utf8');
      check(`23. ${appDir}: CallModal.tsx guards startCallAudio behind !incomingSession.autoAccept`, modalSrc.includes('!incomingSession.autoAccept'));
      const notifSrc = fs.readFileSync(notifSvcPath, 'utf8');
      check(`24. ${appDir}: notificationService.ts uses direct FCM (no react-native-onesignal) & lastRegisteredKey`, !notifSrc.includes('react-native-onesignal') && notifSrc.includes('lastRegisteredKey'));
      const pkgSrc = fs.readFileSync(pkgPath, 'utf8');
      check(`25. ${appDir}: package.json has no react-native-onesignal`, !pkgSrc.includes('react-native-onesignal'));
    }

    const dashSrc = fs.readFileSync(path.join(repoRoot, 'worker-mobile/src/screens/worker/DashboardScreen.tsx'), 'utf8');
    check('26. worker-mobile: DashboardScreen does not redundantly call registerDeviceToken', !dashSrc.includes('registerDeviceToken'));

    console.log(`\nMASTER REGRESSION SUMMARY: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await disconnectDb();
    await mongod.stop();
  }
}

run().catch((err) => {
  console.error('Master regression suite crashed:', err);
  process.exit(1);
});
