const dns = require('dns');
try {
  dns.setDefaultResultOrder('ipv4first');
} catch (_) {}

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { WebSocketServer, WebSocket } = require('ws');
const compression = require('compression');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const mongoose = require('mongoose');
require('dotenv').config();

const { connectDb, disconnectDb, getDbHealth } = require('./src/db');
const config = require('./src/config');
const { seedDatabase } = require('./src/seed');

const User = require('./src/models/User');
const Service = require('./src/models/Service');
const Category = require('./src/models/Category');
const Booking = require('./src/models/Booking');
const Message = require('./src/models/Message');
const Notification = require('./src/models/Notification');
const NotificationOutbox = require('./src/models/NotificationOutbox');
const CallSession = require('./src/models/CallSession');
const {
  CALL_STATES,
  ACTIVE_CALL_STATES,
  RINGING_CALL_STATES,
  TERMINAL_CALL_STATES,
  isTerminalCallState,
  transitionCallSession,
  terminateActiveBookingCalls,
} = require('./src/callStateMachine');
const Payment = require('./src/models/Payment');
const Review = require('./src/models/Review');
const Complaint = require('./src/models/Complaint');
const Coupon = require('./src/models/Coupon');
const CouponUsage = require('./src/models/CouponUsage');
const Banner = require('./src/models/Banner');
const AuditLog = require('./src/models/AuditLog');
const HomeServiceRecord = require('./src/models/HomeServiceRecord');
const ServiceGuarantee = require('./src/models/ServiceGuarantee');
const IdempotencyKey = require('./src/models/IdempotencyKey');
const PlatformSetting = require('./src/models/PlatformSetting');
const ServiceArea = require('./src/models/ServiceArea');
const OutOfAreaAttempt = require('./src/models/OutOfAreaAttempt');
const {
  OUT_OF_AREA_MESSAGE,
  DEFAULT_TRICHY_COORDINATES,
  DEFAULT_APPROVED_PINCODES,
  DEFAULT_APPROVED_LOCALITIES,
  getActiveServiceAreas,
  invalidateServiceAreaCache,
  bootstrapDefaultTrichyArea,
  validateServiceLocation,
  logOutOfAreaAttempt,
  isWorkerServiceAreaValid,
} = require('./src/services/serviceAreaService');
const { BOOKING_STATES, TRANSITIONS, normalizeState, assertTransition } = require('./src/bookingStates');
const {
  createOrUpdatePassportAndGuarantee,
  calculateWorkerPerformance,
  backfillLegacyCompletedBookings,
} = require('./src/services/passportAndGuaranteeService');
const warrantyService = require('./src/services/warrantyService');
const complaintService = require('./src/services/complaintService');
const financeService = require('./src/services/financeService');
const { connectFinanceDb, disconnectFinanceDb, getFinanceDbHealth } = require('./src/financeDb');
const sharedState = require('./src/services/sharedState');
const { reverseGeocode, geocodeAddress, searchPlaces, searchNearby, calculateRouteAndETA } = require('./src/geo');
const OtpChallenge = require('./src/models/OtpChallenge');
const { sendOtpEmail, sendPasswordResetEmail, maskEmail, getEmailDeliveryEligibility, assertProductionSafety } = require('./src/services/emailService');
const otpService = require('./src/services/otpService');
const {
  issueOtpChallenge,
  verifyOtpChallenge,
  resendOtpChallenge,
  createOtpForUser,
  canResend,
  verifyOtpForUser,
} = otpService;
const fcmService = require('./src/services/fcmService');
const resendService = require('./src/services/resendService');
const couponService = require('./src/services/couponService');
const reportingService = require('./src/services/reportingService');
const cloudinaryService = require('./src/services/cloudinaryService');
const { handleServiceImageUpload } = require('./src/middleware/serviceImageUpload');
const categoryEligibility = require('./src/services/categoryEligibility');

// One signing secret is used by HTTP and WebSocket authentication.  Config refuses
// development fallbacks when NODE_ENV=production.
const JWT_SECRET = config.jwtAccessSecret;

const app = express();
// Trust Render/Cloudflare reverse-proxy hop(s) so req.ip reflects the real client IP
app.set('trust proxy', Number.isFinite(Number(process.env.TRUST_PROXY_HOPS)) ? Number(process.env.TRUST_PROXY_HOPS) : 1);
const server = http.createServer(app);
let isShuttingDown = false;
let wssInstance = null;

// ── Helper: DB Entity Finders ─────────────────────────────────────────
async function findBookingById(id) {
  if (!id) return null;
  const cleanId = String(id).trim();
  const bkId = cleanId.startsWith('JOB-') ? `BK-${cleanId.slice(4)}` : cleanId;
  return await Booking.findOne({
    $or: [
      { customId: cleanId },
      { customId: bkId },
      { _id: /^[0-9a-fA-F]{24}$/.test(cleanId) ? cleanId : null },
    ],
  });
}

const userLookupCache = new Map();
const USER_LOOKUP_CACHE_TTL_MS = 15000;

async function findUserByIdOrIdentifier(id) {
  if (!id) return null;
  const key = String(id).trim().toLowerCase();
  const cached = userLookupCache.get(key);
  if (cached && Date.now() - cached.ts < USER_LOOKUP_CACHE_TTL_MS) {
    return cached.user;
  }
  const user = await User.findOne({
    $or: [
      { customId: id },
      { email: key },
      { phone: String(id).trim() },
      { employeeId: String(id).trim().toUpperCase() },
      { _id: /^[0-9a-fA-F]{24}$/.test(id) ? id : null },
    ],
  });
  if (user) {
    const entry = { user, ts: Date.now() };
    userLookupCache.set(key, entry);
    if (user.customId) userLookupCache.set(String(user.customId).toLowerCase(), entry);
    if (user.email) userLookupCache.set(String(user.email).toLowerCase(), entry);
    if (user._id) userLookupCache.set(user._id.toString(), entry);
  }
  return user;
}

const serviceCatalogCache = new Map();
let serviceCatalogLoadedAt = 0;
const SERVICE_CATALOG_CACHE_TTL_MS = 60000;

async function getCachedService(query) {
  if (!query) return null;
  const now = Date.now();
  if (now - serviceCatalogLoadedAt > SERVICE_CATALOG_CACHE_TTL_MS || serviceCatalogCache.size === 0) {
    try {
      const allServices = await Service.find({}).lean();
      serviceCatalogCache.clear();
      for (const s of allServices) {
        if (s.name) serviceCatalogCache.set(s.name.toLowerCase(), s);
        if (s.customId) serviceCatalogCache.set(s.customId.toLowerCase(), s);
        if (s._id) serviceCatalogCache.set(s._id.toString(), s);
      }
      serviceCatalogLoadedAt = now;
    } catch (e) {
      // fallback to database on error
    }
  }
  const needle = String(query).toLowerCase();
  return serviceCatalogCache.get(needle) || null;
}

const workerCandidateCache = new Map();
async function getEligibleWorkerCandidates(service, category) {
  const cacheKey = `${service}__${category}`;
  const now = Date.now();
  const cached = workerCandidateCache.get(cacheKey);
  if (cached && now - cached.ts < 2000) {
    return cached.workers;
  }

  // Ensure service catalog cache is warm for category/service resolution
  await getCachedService(service).catch(() => null);
  const catalogList = Array.from(serviceCatalogCache.values());
  const bookingProbe = { service, category };

  const baseWorkerQuery = {
    role: { $in: ['worker', 'partner'] },
    status: 'active',
  };

  const allActiveWorkers = await User.find(baseWorkerQuery)
    .select('_id customId employeeId name phone latitude longitude serviceArea serviceRadiusKm online pushSubscriptions services approvedServices pendingServices approvedCategories categorySkills skillsManaged status role')
    .lean();

  const categoryMatched = (allActiveWorkers || []).filter(
    w => categoryEligibility.isWorkerEligibleForBookingCategory(w, bookingProbe, catalogList) && isWorkerServiceAreaValid(w)
  );

  // Prioritize online approved partners; if none online, return offline approved partners in the SAME category only.
  // Never fall back to partners from other categories.
  const onlineMatched = categoryMatched.filter(w => w.online === true);
  const workers = onlineMatched.length > 0 ? onlineMatched : categoryMatched;

  console.log(`[WORKER_DISCOVERY] service="${service}" category="${category}" onlineMatched=${onlineMatched.length} totalCategoryMatched=${categoryMatched.length}`);

  workerCandidateCache.set(cacheKey, { workers, ts: now });
  return workers;
}

let busyWorkerCache = null;
let busyWorkerCacheTs = 0;
async function getBusyWorkerBookings() {
  const now = Date.now();
  if (busyWorkerCache && now - busyWorkerCacheTs < 2000) {
    return busyWorkerCache;
  }
  const bookings = await Booking.find({
    providerId: { $ne: null },
    status: {
      $in: [
        BOOKING_STATES.WORKER_ACCEPTED,
        BOOKING_STATES.TRAVELLING,
        BOOKING_STATES.ARRIVED,
        BOOKING_STATES.ENTERED_HOME,
        BOOKING_STATES.WORK_STARTED,
        'Accepted',
        'Worker on the way',
        'Travelling',
        'Arrived',
        'EnteredHome',
        'Work started',
      ],
    },
  })
    .select('providerId')
    .lean();
  busyWorkerCache = bookings;
  busyWorkerCacheTs = now;
  return bookings;
}

// ── Canonical Completed Statuses & Worker Query Builders ──────────────
const CANONICAL_COMPLETED_STATUSES = [
  'COMPLETED',
  'Completed',
  'completed',
  'WORK_FINISHED',
  'work_finished',
  'CUSTOMER_CONFIRMED',
  'customer_confirmed',
  'PAYMENT_COMPLETED',
  'payment_completed',
  'PAYMENT_SETTLED',
  'payment_settled',
  'SETTLED',
  'settled',
  'CLOSED',
  'closed',
  'DONE',
  'done',
  'Finished',
  'finished',
];

function isCanonicalCompletedStatus(status) {
  if (!status) return false;
  const s = String(status).trim().toUpperCase();
  return [
    'COMPLETED',
    'WORK_FINISHED',
    'CUSTOMER_CONFIRMED',
    'PAYMENT_COMPLETED',
    'PAYMENT_SETTLED',
    'SETTLED',
    'CLOSED',
    'DONE',
    'FINISHED',
  ].includes(s);
}

const CANONICAL_WORKER_ROLES = ['worker', 'Worker', 'WORKER', 'partner', 'Partner', 'PARTNER', 'technician', 'Technician'];
function isWorkerRole(role) {
  if (!role) return false;
  return CANONICAL_WORKER_ROLES.includes(String(role).trim());
}

function isCommunicationDisabledForBooking(booking) {
  if (!booking) return true;
  if (booking.chatLocked === true) return true;
  if (isCanonicalCompletedStatus(booking.status)) return true;
  const s = String(booking.status || '').trim().toUpperCase();
  return ['CANCELLED', 'EXPIRED', 'DECLINED'].includes(s);
}

function buildWorkerBookingQuery(workerUser, extraConditions = {}) {
  if (!workerUser) return { _id: null, ...extraConditions };
  const idList = new Set();
  let objectId = null;

  if (typeof workerUser === 'object') {
    if (workerUser.customId) idList.add(workerUser.customId);
    if (workerUser.employeeId) idList.add(workerUser.employeeId);
    if (workerUser._id) {
      idList.add(workerUser._id.toString());
      objectId = workerUser._id;
    }
  } else if (typeof workerUser === 'string') {
    const raw = workerUser.trim();
    idList.add(raw);
    if (/^[0-9a-fA-F]{24}$/.test(raw)) {
      objectId = raw;
    }
  }

  const orConditions = [{ providerId: { $in: Array.from(idList) } }];
  if (objectId) {
    orConditions.push({ worker: objectId });
  }

  return {
    $or: orConditions,
    ...extraConditions,
  };
}

// ── Service-Based Qualification & Eligibility Helpers ─────────────────
function escapeRegex(str) {
  return typeof str === 'string' ? str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
}

const INCOMPATIBLE_ACTIVE_JOB_STATUSES = [
  'TRAVELLING',
  'ARRIVED',
  'ENTERED_HOME',
  'WORK_STARTED',
  'IN_PROGRESS',
  'WORK_FINISHED',
  'Worker on the way',
  'Travelling',
  'Arrived',
  'EnteredHome',
  'Work started',
  'InProgress',
  'In Progress',
];

function normalizeServiceDomain(str) {
  if (!str || typeof str !== 'string') return '';
  const s = str.toLowerCase().trim();
  if (s.includes('pest') || s === 'srv_pest') return 'pest_control';
  if (/\bac\b/.test(s) || s.startsWith('ac') || s.includes('air condition') || s.includes('hvac') || s.includes('climate') || s === 'srv_ac') return 'ac_repair';
  if (s.includes('elec') || s === 'srv_elec') return 'electrical';
  if (s.includes('plumb') || s === 'srv_plumb') return 'plumbing';
  if (s.includes('paint') || s === 'srv_paint') return 'painting';
  if (s.includes('carp') || s.includes('wood') || s === 'srv_carp') return 'carpentry';
  if (s.includes('clean') || s === 'srv_clean') return 'cleaning';
  if (s.includes('appliance') || s === 'srv_app') return 'appliances';
  return s.replace(/[^a-z0-9]/g, '');
}

function getWorkerApprovedQualifications(worker) {
  if (!worker) return [];
  if (Array.isArray(worker.approvedServices) && worker.approvedServices.length > 0) {
    return worker.approvedServices;
  }
  if (worker.kycStatus === 'approved' && Array.isArray(worker.services) && worker.services.length > 0) {
    return worker.services;
  }
  return [];
}

function checkWorkerQualification(qualifications, booking, serviceRecord) {
  if (!Array.isArray(qualifications) || qualifications.length === 0) return null;

  const targets = [
    booking?.service,
    booking?.category,
    serviceRecord?.name,
    serviceRecord?.shortName,
    serviceRecord?.customId,
    serviceRecord?.slug,
    serviceRecord?.category,
  ].filter(Boolean);

  const targetDomains = new Set(targets.map(normalizeServiceDomain).filter(Boolean));

  for (const qual of qualifications) {
    if (!qual || typeof qual !== 'string') continue;
    const qualDomain = normalizeServiceDomain(qual);
    if (qualDomain && targetDomains.has(qualDomain)) {
      return qual;
    }
    const qLower = qual.toLowerCase().trim();
    for (const t of targets) {
      const tLower = t.toLowerCase().trim();
      if (
        qLower === tLower ||
        (qLower.length > 3 && tLower.includes(qLower)) ||
        (tLower.length > 3 && qLower.includes(tLower))
      ) {
        return qual;
      }
    }
  }

  return null;
}

function isWorkerLocationEligible(worker, booking) {
  if (!worker || !worker.serviceArea || typeof worker.serviceArea !== 'string') return true;
  const workerArea = worker.serviceArea.toLowerCase().trim();
  if (workerArea === 'all' || workerArea === 'any' || workerArea === 'pan-india') return true;

  const bookingLocation = [booking?.city, booking?.area, booking?.address]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  if (!bookingLocation) return true;

  if (workerArea.includes('bengaluru') || workerArea.includes('bangalore')) {
    if (bookingLocation.includes('bengaluru') || bookingLocation.includes('bangalore')) {
      return true;
    }
  }

  const knownCities = ['mumbai', 'delhi', 'chennai', 'hyderabad', 'kolkata', 'pune'];
  for (const city of knownCities) {
    if (workerArea.includes(city) && !bookingLocation.includes(city)) {
      return false;
    }
  }

  return true;
}

// ── WebSocket Room & Connection Management ────────────────────────────
const roomSockets = new Map(); // roomName -> Set<WebSocket>

function addSocketToRoom(roomName, ws) {
  if (!roomSockets.has(roomName)) {
    roomSockets.set(roomName, new Set());
  }
  roomSockets.get(roomName).add(ws);
  if (!ws.rooms) ws.rooms = new Set();
  ws.rooms.add(roomName);
}

function removeSocketFromAllRooms(ws) {
  if (ws.rooms) {
    for (const room of ws.rooms) {
      if (roomSockets.has(room)) {
        const set = roomSockets.get(room);
        set.delete(ws);
        if (set.size === 0) roomSockets.delete(room);
      }
    }
    ws.rooms.clear();
  }
}

function broadcastToRoom(roomName, payload, excludeSocket = null, broadcastToCluster = true) {
  const sockets = roomSockets.get(roomName);
  if (sockets) {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const ws of sockets) {
      if (ws !== excludeSocket && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(data);
        } catch (e) {}
      }
    }
  }

  // Cross-worker cluster WebSocket fanout via Node.js IPC + Cross-instance Redis Pub/Sub
  if (broadcastToCluster) {
    if (typeof process.send === 'function') {
      try {
        process.send({
          type: 'CLUSTER_WS_BROADCAST',
          roomName,
          payload,
        });
      } catch (e) {}
    }
    sharedState.publishWsRoomBroadcast(roomName, payload).catch(() => {});
  }
}

/**
 * Deduplicated broadcast directly to target user IDs.
 * Ensures that if a user has multiple aliases (sub, customId, _id) or multiple sockets,
 * each active socket receives the message exactly once, eliminating duplicate WebRTC signaling.
 */
function broadcastToUsers(userIds, payload, excludeSocket = null, broadcastToCluster = true) {
  const rawList = Array.isArray(userIds) ? userIds : [userIds];
  const targetIds = rawList.filter(Boolean).map(String);
  if (targetIds.length === 0) return;

  const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const sentSockets = new Set();

  for (const uid of targetIds) {
    const roomName = `user_${uid}`;
    const sockets = roomSockets.get(roomName);
    if (sockets) {
      for (const ws of sockets) {
        if (ws !== excludeSocket && ws.readyState === WebSocket.OPEN && !sentSockets.has(ws)) {
          sentSockets.add(ws);
          try {
            ws.send(data);
          } catch (e) {}
        }
      }
    }
  }

  if (broadcastToCluster) {
    sharedState.publishWsUsersBroadcast(targetIds, payload).catch(() => {});
  }
}

// Listen for cross-worker WebSocket broadcasts forwarded by primary process
if (typeof process.on === 'function') {
  process.on('message', (msg) => {
    if (msg && msg.type === 'CLUSTER_WS_BROADCAST' && msg.roomName) {
      broadcastToRoom(msg.roomName, msg.payload, null, false);
    }
  });
}

function broadcastToWorkers(payload, excludeSocket = null) {
  broadcastToRoom('workers', payload, excludeSocket);
}

function broadcastToAdmins(payload, excludeSocket = null) {
  broadcastToRoom('admins', payload, excludeSocket);
}

function broadcastToCustomers(payload, excludeSocket = null) {
  broadcastToRoom('customers', payload, excludeSocket);
}

function registerUserSockets(user, ws) {
  if (!user) return;
  const ids = new Set([
    user.sub,
    user.id,
    user.customId,
    user._id ? user._id.toString() : null,
  ].filter(Boolean));

  for (const id of ids) {
    addSocketToRoom(`user_${id}`, ws);
  }

  if (user.role === 'worker') {
    addSocketToRoom('workers', ws);
  } else if (user.role === 'admin') {
    addSocketToRoom('admins', ws);
  } else if (user.role === 'customer') {
    addSocketToRoom('customers', ws);
  }
}

async function deactivateBookingCommunication(targetBooking, reason = 'booking_completed') {
  if (!targetBooking) return;
  const bookingId = targetBooking.customId || targetBooking.id;

  if (!targetBooking.chatLocked) {
    targetBooking.chatLocked = true;
    try {
      await targetBooking.save();
    } catch (e) {
      console.warn('[deactivateBookingCommunication] chatLocked save error:', e);
    }
  }

  const allBookingIds = Array.from(
    new Set([
      bookingId,
      targetBooking.customId,
      targetBooking.id,
      targetBooking._id ? targetBooking._id.toString() : null,
    ].filter(Boolean))
  );

  try {
    const activeCallSessions = await CallSession.find({
      bookingId: { $in: allBookingIds },
      status: { $in: ACTIVE_CALL_STATES },
    });

    if (activeCallSessions.length > 0) {
      await terminateActiveBookingCalls(CallSession, allBookingIds, reason);

      for (const session of activeCallSessions) {
        const callEndedPayload = {
          type: 'call_ended',
          callSessionId: session.callSessionId,
          bookingId,
          status: 'CALL_ENDED',
          reason,
          message: 'Active call ended because booking communication is closed.',
        };
        broadcastToRoom(bookingId, callEndedPayload);
        if (session.callerId) broadcastToRoom(`user_${session.callerId}`, callEndedPayload);
        if (session.receiverId) broadcastToRoom(`user_${session.receiverId}`, callEndedPayload);
      }
    }
  } catch (err) {
    console.warn('[deactivateBookingCommunication] Call session cleanup error:', err);
  }

  const chatDeactivatedPayload = {
    type: 'chat_deactivated',
    bookingId,
    status: 'closed',
    reason,
    message: 'Booking completed. Communication has been deactivated.',
  };
  broadcastToRoom(bookingId, chatDeactivatedPayload);
  if (targetBooking.customerId) broadcastToRoom(`user_${targetBooking.customerId}`, chatDeactivatedPayload);
  if (targetBooking.providerId) broadcastToRoom(`user_${targetBooking.providerId}`, chatDeactivatedPayload);
}

function setupWebSocketServer(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.rooms = new Set();
    ws.user = null;
    const clientIp = req.socket?.remoteAddress || 'unknown';
    console.log(`[WS_CONNECT] ip=${clientIp}`);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const verifyAndRegisterWsUser = async (rawToken) => {
      if (!rawToken) return null;
      let decoded;
      try {
        decoded = jwt.verify(rawToken, JWT_SECRET);
      } catch (err) {
        try {
          decoded = verifyAccess(rawToken);
        } catch (err2) {
          ws.send(JSON.stringify({ type: 'error', code: 'INVALID_TOKEN', message: 'Authentication failed.' }));
          return null;
        }
      }

      const userId = decoded.sub || decoded.id || decoded._id;
      if (!userId) {
        ws.send(JSON.stringify({
          type: 'error',
          code: 'ACCOUNT_NOT_FOUND',
          message: 'Your account no longer exists. Please log in again.',
        }));
        try { ws.close(4001, 'ACCOUNT_NOT_FOUND'); } catch (e) {}
        return null;
      }

      try {
        const conditions = [];
        if (/^[0-9a-fA-F]{24}$/.test(userId)) {
          conditions.push({ _id: userId });
        }
        conditions.push({ customId: userId });
        if (decoded.customId && decoded.customId !== userId) {
          conditions.push({ customId: decoded.customId });
        }

        const dbUser = await User.findOne({ $or: conditions }).select('_id customId role status email');
        if (!dbUser) {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'ACCOUNT_NOT_FOUND',
            message: 'Your account no longer exists. Please log in again.',
          }));
          try { ws.close(4001, 'ACCOUNT_NOT_FOUND'); } catch (e) {}
          return null;
        }

        if (dbUser.status === 'disabled' || dbUser.status === 'suspended') {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'ACCOUNT_BLOCKED',
            message: 'Account has been deactivated or suspended.',
          }));
          try { ws.close(4003, 'ACCOUNT_BLOCKED'); } catch (e) {}
          return null;
        }

        const normalizedRole = String(dbUser.role || decoded.role || '').toLowerCase();
        ws.user = { ...decoded, role: normalizedRole, customId: dbUser.customId, _id: String(dbUser._id) };
        registerUserSockets(ws.user, ws);
        if (dbUser.customId) {
          addSocketToRoom(`user_${dbUser.customId}`, ws);
        }
        addSocketToRoom(`user_${String(dbUser._id)}`, ws);
        if (dbUser && (normalizedRole === 'worker' || normalizedRole === 'partner')) {
          User.updateOne({ _id: dbUser._id }, { $set: { online: true } }).catch(() => {});
        }
        console.log(`[WS_AUTH] userId=${userId} role=${normalizedRole || 'unknown'}`);
        ws.send(JSON.stringify({ type: 'authenticated', user: ws.user }));
        return ws.user;
      } catch (err) {
        const normalizedRole = String(decoded.role || '').toLowerCase();
        ws.user = { ...decoded, role: normalizedRole, _id: String(decoded._id || decoded.sub || '') };
        registerUserSockets(ws.user, ws);
        if (decoded.customId) {
          addSocketToRoom(`user_${decoded.customId}`, ws);
        }
        if (ws.user._id) {
          addSocketToRoom(`user_${ws.user._id}`, ws);
        }
        if (decoded && (normalizedRole === 'worker' || normalizedRole === 'partner')) {
          User.updateOne({ $or: [{ customId: userId }, { _id: userId }] }, { $set: { online: true } }).catch(() => {});
        }
        console.log(`[WS_AUTH] userId=${userId} role=${normalizedRole || 'unknown'} (cache-fallback)`);
        ws.send(JSON.stringify({ type: 'authenticated', user: ws.user }));
        return ws.user;
      }
    };

    try {
      const url = new URL(req.url, 'http://localhost');
      const queryToken = url.searchParams.get('token');
      if (queryToken) {
        verifyAndRegisterWsUser(queryToken).catch(() => {});
      }
    } catch (e) {}

    ws.on('message', async (raw) => {
      try {
        const data = JSON.parse(raw.toString());

        if (data.type === 'ping') {
          ws.isAlive = true;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          }
          return;
        }

        if (data.type === 'auth' || data.type === 'join') {
          await verifyAndRegisterWsUser(data.token);
          return;
        }

        if (data.type === 'join_room') {
          let user = ws.user;
          if (!user && data.token) {
            user = await verifyAndRegisterWsUser(data.token);
          }
          if (!user) {
            ws.send(JSON.stringify({ type: 'error', code: 'UNAUTHORIZED', message: 'Authentication required.' }));
            return;
          }

          if (data.bookingId) {
            const booking = await findBookingById(data.bookingId);
            if (!booking) {
              ws.send(JSON.stringify({ type: 'error', code: 'BOOKING_NOT_FOUND', message: 'Booking not found.' }));
              return;
            }

            const isCustomer =
              booking.customerId === user.sub ||
              booking.customerId === user.id ||
              (user.customId && booking.customerId === user.customId) ||
              (booking.customer && String(booking.customer) === String(user.sub));

            const isWorker =
              booking.providerId === user.sub ||
              booking.providerId === user.id ||
              (user.customId && booking.providerId === user.customId) ||
              (booking.worker && String(booking.worker) === String(user.sub)) ||
              (booking.provider && String(booking.provider) === String(user.sub));

            const isAdmin = user.role === 'admin';

            if (!isCustomer && !isWorker && !isAdmin) {
              ws.send(JSON.stringify({ type: 'error', code: 'FORBIDDEN', message: 'Not authorized for this booking.' }));
              return;
            }

            addSocketToRoom(data.bookingId, ws);
            addSocketToRoom(booking.customId || booking.id, ws);
            ws.send(JSON.stringify({ type: 'room_joined', bookingId: data.bookingId }));
          }
          return;
        }

        if (data.type === 'chat_message') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (!user || !data.bookingId || !data.text) return;

          const booking = await findBookingById(data.bookingId);
          if (!booking) return;

          const isCustomer =
            booking.customerId === user.sub ||
            booking.customerId === user.id ||
            (user.customId && booking.customerId === user.customId) ||
            (booking.customer && String(booking.customer) === String(user.sub));

          const isWorker =
            booking.providerId === user.sub ||
            booking.providerId === user.id ||
            (user.customId && booking.providerId === user.customId) ||
            (booking.worker && String(booking.worker) === String(user.sub)) ||
            (booking.provider && String(booking.provider) === String(user.sub));

          const isAdmin = user.role === 'admin';

          if (!isCustomer && !isWorker && !isAdmin) return;

          if (isCommunicationDisabledForBooking(booking) && !isAdmin) {
            ws.send(
              JSON.stringify({
                type: 'error',
                code: 'COMMUNICATION_DEACTIVATED',
                bookingId: data.bookingId,
                message: 'Communication is closed for this completed booking.',
              })
            );
            return;
          }

          const targetBookingId = booking.customId || booking.id;

          // Deduplication / Idempotency Check by clientMsgId within this booking
          if (data.clientMsgId) {
            const existing = await Message.findOne({
              bookingId: targetBookingId,
              $or: [{ clientMsgId: data.clientMsgId }, { messageId: data.clientMsgId }],
            });
            if (existing) {
              const echoPayload = {
                id: existing.messageId,
                clientMsgId: existing.clientMsgId || existing.messageId,
                bookingId: targetBookingId,
                senderId: existing.senderId,
                senderName: existing.senderName,
                senderRole: existing.senderRole,
                text: existing.text,
                photoUrl: existing.photoUrl,
                timestamp: existing.createdAt ? existing.createdAt.toISOString() : new Date().toISOString(),
                status: existing.status,
              };
              ws.send(JSON.stringify({ type: 'new_message', bookingId: targetBookingId, message: echoPayload }));
              return;
            }
          }

          const serverMsgId = `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
          const effectiveClientMsgId = (data.clientMsgId || serverMsgId).trim();

          const newMsg = await Message.create({
            messageId: serverMsgId,
            clientMsgId: effectiveClientMsgId,
            bookingId: targetBookingId,
            senderId: user.sub,
            senderName: user.name,
            senderRole: user.role,
            text: data.text.trim(),
            photoUrl: data.photoUrl,
            status: 'delivered',
          });

          const receiverId = isCustomer
            ? (booking.providerId || (booking.worker ? String(booking.worker) : ''))
            : (booking.customerId || (booking.customer ? String(booking.customer) : ''));

          const msgPayload = {
            id: newMsg.messageId,
            clientMsgId: newMsg.clientMsgId,
            bookingId: targetBookingId,
            senderId: newMsg.senderId,
            senderName: newMsg.senderName,
            senderRole: newMsg.senderRole,
            text: newMsg.text,
            photoUrl: newMsg.photoUrl,
            timestamp: newMsg.createdAt.toISOString(),
            status: newMsg.status,
          };

          broadcastToRoom(targetBookingId, {
            type: 'new_message',
            bookingId: targetBookingId,
            message: msgPayload,
          });

          if (receiverId && String(receiverId) !== String(newMsg.senderId)) {
            broadcastToRoom(`user_${receiverId}`, {
              type: 'new_message',
              bookingId: targetBookingId,
              message: msgPayload,
            });

            createAndDispatchNotification({
              recipientId: receiverId,
              eventId: newMsg.messageId,
              type: 'CHAT_MESSAGE',
              priority: 'NORMAL',
              title: newMsg.senderName || (isCustomer ? 'Customer' : 'Partner'),
              body: newMsg.text || 'Sent an attachment',
              bookingId: targetBookingId,
              deepLink: `homestepin://bookings/${targetBookingId}/chat`,
              metadata: {
                type: 'chat_message',
                messageId: newMsg.messageId,
                clientMsgId: newMsg.clientMsgId,
                bookingId: targetBookingId,
                senderId: newMsg.senderId,
                receiverId,
                senderName: newMsg.senderName,
                senderRole: newMsg.senderRole,
                message: newMsg.text,
              },
            }).catch(err => console.error('WebSocket chat notification dispatch error:', err));
          }
          return;
        }

        if (data.type === 'typing') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (user && data.bookingId) {
            broadcastToRoom(data.bookingId, {
              type: 'typing',
              bookingId: data.bookingId,
              senderId: user.sub,
              senderName: user.name,
              isTyping: Boolean(data.isTyping),
            }, ws);
          }
          return;
        }

        if (data.type === 'mark_read') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (user && data.bookingId) {
            await Message.updateMany(
              { bookingId: data.bookingId, senderId: { $ne: user.sub }, status: { $ne: 'read' } },
              { status: 'read' }
            );
            broadcastToRoom(data.bookingId, {
              type: 'messages_read',
              bookingId: data.bookingId,
              readBy: user.sub,
            });
          }
          return;
        }

        if (data.type === 'call_initiate') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (!user || !data.bookingId) return;

          const booking = await findBookingById(data.bookingId);
          if (!booking) return;

          const isCustomer =
            booking.customerId === user.sub ||
            booking.customerId === user.id ||
            (user.customId && booking.customerId === user.customId) ||
            (booking.customer && String(booking.customer) === String(user.sub));

          const isWorker =
            booking.providerId === user.sub ||
            booking.providerId === user.id ||
            (user.customId && booking.providerId === user.customId) ||
            (booking.worker && String(booking.worker) === String(user.sub)) ||
            (booking.provider && String(booking.provider) === String(user.sub));

          if (!isCustomer && !isWorker && user.role !== 'admin') {
            ws.send(JSON.stringify({ type: 'error', code: 'FORBIDDEN', message: 'Unauthorized to initiate a call for this booking.' }));
            return;
          }

          if (!booking.providerId && !booking.worker && !booking.provider && user.role !== 'admin') {
            ws.send(JSON.stringify({ type: 'error', code: 'FORBIDDEN', message: 'Calling locked until a professional is assigned.' }));
            return;
          }

          if (isCommunicationDisabledForBooking(booking) && user.role !== 'admin') {
            ws.send(JSON.stringify({
              type: 'error',
              code: 'COMMUNICATION_DEACTIVATED',
              bookingId: data.bookingId,
              message: `Calling is deactivated for this ${booking.status.toLowerCase()} booking.`,
            }));
            return;
          }

          let receiverId;
          let receiverName;
          let receiverRole;

          if (isCustomer) {
            receiverId = booking.providerId || (booking.worker ? String(booking.worker) : null) || (booking.provider ? String(booking.provider) : null);
            receiverName = booking.providerName || 'Service Partner';
            receiverRole = 'worker';
          } else {
            receiverId = booking.customerId || (booking.customer ? String(booking.customer) : null);
            receiverName = booking.customerName || 'Customer';
            receiverRole = 'customer';
          }

          // Ensure only one active call session per booking (clean up any previous ringing/active session)
          await terminateActiveBookingCalls(CallSession, booking.customId || booking.id, 'superseded').catch(() => {});

          const callerUserDoc = await findUserByIdOrIdentifier(user.sub).catch(() => null);
          const resolvedCallerName =
            user.name ||
            callerUserDoc?.name ||
            (isCustomer ? (booking.customerName || 'Customer') : (booking.providerName || 'HomeStepIn Partner'));

          const callSession = await CallSession.create({
            callSessionId: `CALL-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
            bookingId: booking.customId || booking.id,
            callerId: user.sub,
            callerName: resolvedCallerName,
            callerRole: user.role,
            receiverId,
            receiverName,
            receiverRole,
            status: 'CALL_RINGING',
            startedAt: new Date(),
            maskedLine: true,
          });

          console.log(`[CALL_STATE] ts=${new Date().toISOString()} callId=${callSession.callSessionId} event=CALL_CREATED caller=${user.sub} receiver=${receiverId} bookingId=${booking.customId || booking.id}`);
          console.log(`[CALL_STATE] ts=${new Date().toISOString()} callId=${callSession.callSessionId} event=CALL_RINGING prevState=CALL_INITIATED nextState=CALL_RINGING`);

          // Timeout if unanswered after 35s (atomic: never overwrites an answered/connected call)
          setTimeout(async () => {
            try {
              const { transitioned, session: timedOutSession } = await transitionCallSession(
                CallSession,
                callSession.callSessionId,
                CALL_STATES.MISSED,
                {
                  endedAt: new Date(),
                  durationSeconds: 0,
                  endReason: 'missed',
                },
                RINGING_CALL_STATES
              );
              if (transitioned && timedOutSession) {
                console.log(`[CALL_STATE] callId=${timedOutSession.callSessionId} event=ring_timeout prevState=CALL_RINGING nextState=MISSED reason=unanswered_35s`);

                // Suppress any pending ringing push notification
                NotificationOutbox.updateMany(
                  {
                    channel: 'PUSH',
                    $or: [
                      { 'payload.metadata.callSessionId': timedOutSession.callSessionId },
                      { notificationId: `call_init_${timedOutSession.callSessionId}` }
                    ],
                    status: { $in: ['PENDING', 'PROCESSING', 'FAILED'] },
                  },
                  { $set: { status: 'DEAD_LETTER', lastError: 'Call missed / timed out before delivery', nextRetryAt: null } }
                ).catch(() => {});

                const missedPayload = {
                  type: 'call_ended',
                  callSessionId: timedOutSession.callSessionId,
                  bookingId: timedOutSession.bookingId,
                  status: 'MISSED',
                  durationSeconds: 0,
                  reason: 'missed',
                };
                broadcastToRoom(timedOutSession.bookingId, missedPayload);
                broadcastToRoom(`user_${timedOutSession.callerId}`, missedPayload);
                broadcastToRoom(`user_${timedOutSession.receiverId}`, missedPayload);
              }
            } catch (e) {}
          }, 35000);

          const incomingPayload = {
            type: 'incoming_call',
            callSession: {
              callSessionId: callSession.callSessionId,
              bookingId: booking.customId || booking.id,
              callerId: user.sub,
              callerName: user.name,
              callerRole: user.role,
              maskedNumber: callSession.maskedNumber,
            },
          };

          // Broadcast to receiver rooms
          broadcastToRoom(`user_${receiverId}`, incomingPayload);
          if (isCustomer) {
            if (booking.providerId) broadcastToRoom(`user_${booking.providerId}`, incomingPayload);
            if (booking.worker) broadcastToRoom(`user_${booking.worker}`, incomingPayload);
            if (booking.provider) broadcastToRoom(`user_${booking.provider}`, incomingPayload);
          } else {
            if (booking.customerId) broadcastToRoom(`user_${booking.customerId}`, incomingPayload);
            if (booking.customer) broadcastToRoom(`user_${booking.customer}`, incomingPayload);
          }

          // Enqueue exactly ONE durable high-priority push notification for receiver device wakeup
          // Strictly avoid sending incoming-call notification to caller
          if (receiverId && String(receiverId) !== String(user.sub) && String(receiverId) !== String(user.id) && String(receiverId) !== String(user.customId)) {
            try {
              createAndDispatchNotification({
                recipientId: receiverId,
                eventId: `call_init_${callSession.callSessionId}`,
                type: 'INCOMING_CALL',
                priority: 'CRITICAL',
                title: `Incoming call from ${resolvedCallerName}`,
                body: `Calling regarding Booking #${booking.customId || booking.id}`,
                bookingId: booking.customId || booking.id,
                metadata: {
                  callSessionId: callSession.callSessionId,
                  callerId: user.sub,
                  callerName: resolvedCallerName,
                  callerRole: user.role,
                  receiverId: String(receiverId),
                  receiverRole: isCustomer ? 'worker' : 'customer',
                  bookingId: booking.customId || booking.id,
                  type: 'INCOMING_CALL',
                },
              }).catch(err => console.warn('[WS Call Push] Dispatch warning:', err.message));
            } catch (pushErr) {
              console.warn('[WS Call Push] Failed to trigger notification:', pushErr.message);
            }
          }

          broadcastToRoom(booking.customId || booking.id, {
            type: 'call_ringing',
            callSessionId: callSession.callSessionId,
            bookingId: booking.customId || booking.id,
            status: 'Ringing...',
          });
          return;
        }

        if (data.type === 'call_accept') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (!user || !data.callSessionId) return;

          const session = await CallSession.findOne({ callSessionId: data.callSessionId });
          if (!session) return;
          // Idempotency: if already connected or terminated, do not re-broadcast
          if (session.status === CALL_STATES.CALL_CONNECTED || isTerminalCallState(session.status)) {
            return;
          }

          const booking = await findBookingById(session.bookingId);
          const myIds = [user.sub, user.id, user.customId].filter(Boolean).map(String);
          const isReceiver =
            myIds.includes(String(session.receiverId)) ||
            user.role === 'admin' ||
            (booking && (
              (session.receiverRole === 'customer' && (myIds.includes(String(booking.customerId)) || (booking.customer && myIds.includes(String(booking.customer))))) ||
              (session.receiverRole === 'worker' && (myIds.includes(String(booking.providerId)) || (booking.worker && myIds.includes(String(booking.worker)))))
            ));

          if (isReceiver) {
            if (isCommunicationDisabledForBooking(booking) && user.role !== 'admin') {
              await transitionCallSession(
                CallSession,
                session.callSessionId,
                CALL_STATES.CALL_ENDED,
                { endedAt: new Date(), endReason: 'booking_completed' },
                ACTIVE_CALL_STATES
              );
              const endedPayload = {
                type: 'call_ended',
                callSessionId: session.callSessionId,
                bookingId: session.bookingId,
                status: 'CALL_ENDED',
                reason: 'booking_completed',
                message: 'Cannot accept call: Booking has been completed.',
              };
              ws.send(JSON.stringify(endedPayload));
              return;
            }

            const prevState = session.status;
            const { transitioned, session: acceptedSession } = await transitionCallSession(
              CallSession,
              session.callSessionId,
              CALL_STATES.CALL_CONNECTED,
              { answeredAt: new Date(), connectedAt: new Date() },
              RINGING_CALL_STATES
            );
            if (!transitioned || !acceptedSession) {
              return;
            }
            console.log(`[CALL_STATE] callId=${acceptedSession.callSessionId} event=ws_call_accept prevState=${prevState} nextState=CALL_CONNECTED reason=receiver_answered user=${user.sub}`);

            // Suppress any remaining ringing push notification
            NotificationOutbox.updateMany(
              {
                channel: 'PUSH',
                $or: [
                  { 'payload.metadata.callSessionId': session.callSessionId },
                  { notificationId: `call_init_${session.callSessionId}` }
                ],
                status: { $in: ['PENDING', 'PROCESSING', 'FAILED'] },
              },
              { $set: { status: 'DEAD_LETTER', lastError: 'Call already connected/answered', nextRetryAt: null } }
            ).catch(() => {});

            const connectedPayload = {
              type: 'call_connected',
              callSessionId: session.callSessionId,
              bookingId: session.bookingId,
              connectedAt: session.connectedAt.toISOString(),
            };

            // Broadcast to booking room AND all participant user aliases to guarantee delivery
            broadcastToRoom(session.bookingId, connectedPayload);
            const participantIds = [
              session.callerId,
              session.receiverId,
              booking?.customerId,
              booking?.customer,
              booking?.providerId,
              booking?.worker,
              booking?.provider,
            ].filter(Boolean);
            broadcastToUsers(participantIds, connectedPayload);
            sendCallDismissPush(
              session.receiverId,
              session.receiverRole,
              session.callSessionId,
              session.bookingId,
              'accepted'
            );
          }
          return;
        }

        if (data.type === 'call_offer') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (!user || !data.callSessionId || !data.sdp) return;

          const session = await CallSession.findOne({ callSessionId: data.callSessionId });
          const myIds = [user.sub, user.id, user.customId, user._id ? user._id.toString() : null].filter(Boolean).map(String);
          const isParticipant = session && (myIds.includes(String(session.callerId)) || myIds.includes(String(session.receiverId)) || user.role === 'admin');

          if (session && isParticipant) {
            const isCaller = myIds.includes(String(session.callerId));
            const targetId = isCaller ? session.receiverId : session.callerId;
            const offerPayload = {
              type: 'call_offer',
              callSessionId: session.callSessionId,
              bookingId: session.bookingId,
              sdp: data.sdp,
              senderId: user.sub,
            };
            console.log(`[CALL_SIGNALING] callId=${session.callSessionId} action=offer sender=${user.sub} target=${targetId}`);
            const targetUser = await findUserByIdOrIdentifier(targetId);
            const targetAliases = new Set([String(targetId)]);
            if (targetUser) {
              if (targetUser.sub) targetAliases.add(String(targetUser.sub));
              if (targetUser.id) targetAliases.add(String(targetUser.id));
              if (targetUser.customId) targetAliases.add(String(targetUser.customId));
              if (targetUser._id) targetAliases.add(targetUser._id.toString());
            }
            broadcastToUsers(Array.from(targetAliases), offerPayload);
          }
          return;
        }

        if (data.type === 'call_answer') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (!user || !data.callSessionId || !data.sdp) return;

          const session = await CallSession.findOne({ callSessionId: data.callSessionId });
          const myIds = [user.sub, user.id, user.customId, user._id ? user._id.toString() : null].filter(Boolean).map(String);
          const isParticipant = session && (myIds.includes(String(session.callerId)) || myIds.includes(String(session.receiverId)) || user.role === 'admin');

          if (session && isParticipant) {
            const isCaller = myIds.includes(String(session.callerId));
            const targetId = isCaller ? session.receiverId : session.callerId;
            const answerPayload = {
              type: 'call_answer',
              callSessionId: session.callSessionId,
              bookingId: session.bookingId,
              sdp: data.sdp,
              senderId: user.sub,
            };
            console.log(`[CALL_SIGNALING] callId=${session.callSessionId} action=answer sender=${user.sub} target=${targetId}`);
            const targetUser = await findUserByIdOrIdentifier(targetId);
            const targetAliases = new Set([String(targetId)]);
            if (targetUser) {
              if (targetUser.sub) targetAliases.add(String(targetUser.sub));
              if (targetUser.id) targetAliases.add(String(targetUser.id));
              if (targetUser.customId) targetAliases.add(String(targetUser.customId));
              if (targetUser._id) targetAliases.add(targetUser._id.toString());
            }
            broadcastToUsers(Array.from(targetAliases), answerPayload);
          }
          return;
        }

        if (data.type === 'call_ice_candidate') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (!user || !data.callSessionId || !data.candidate) return;

          const session = await CallSession.findOne({ callSessionId: data.callSessionId });
          const myIds = [user.sub, user.id, user.customId, user._id ? user._id.toString() : null].filter(Boolean).map(String);
          const isParticipant = session && (myIds.includes(String(session.callerId)) || myIds.includes(String(session.receiverId)) || user.role === 'admin');

          if (session && isParticipant) {
            const isCaller = myIds.includes(String(session.callerId));
            const targetId = isCaller ? session.receiverId : session.callerId;
            const candidatePayload = {
              type: 'call_ice_candidate',
              callSessionId: session.callSessionId,
              bookingId: session.bookingId,
              candidate: data.candidate,
              senderId: user.sub,
            };
            console.log(`[CALL_SIGNALING] callId=${session.callSessionId} action=ice_candidate sender=${user.sub} target=${targetId}`);
            const targetUser = await findUserByIdOrIdentifier(targetId);
            const targetAliases = new Set([String(targetId)]);
            if (targetUser) {
              if (targetUser.sub) targetAliases.add(String(targetUser.sub));
              if (targetUser.id) targetAliases.add(String(targetUser.id));
              if (targetUser.customId) targetAliases.add(String(targetUser.customId));
              if (targetUser._id) targetAliases.add(targetUser._id.toString());
            }
            broadcastToUsers(Array.from(targetAliases), candidatePayload);
          }
          return;
        }

        if (data.type === 'call_end' || data.type === 'call_reject') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (!user || !data.callSessionId) return;

          const session = await CallSession.findOne({ callSessionId: data.callSessionId });
          if (!session) return;
          // Idempotency: ignore duplicate call_end or call_reject if already terminated
          if (isTerminalCallState(session.status)) {
            return;
          }
          const myIds = [user.sub, user.id, user.customId, user._id ? user._id.toString() : null].filter(Boolean).map(String);
          const isParticipant = session && (myIds.includes(String(session.callerId)) || myIds.includes(String(session.receiverId)) || user.role === 'admin');

          if (session && isParticipant) {
            const endedAt = new Date();
            const duration = session.connectedAt ? Math.max(0, Math.round((endedAt - new Date(session.connectedAt)) / 1000)) : 0;
            const targetStatus = data.type === 'call_reject' && !session.connectedAt ? CALL_STATES.CALL_REJECTED : CALL_STATES.CALL_ENDED;
            const endReason = data.reason || (data.type === 'call_reject' ? 'declined' : 'normal');
            const { transitioned, session: endedSession } = await transitionCallSession(
              CallSession,
              session.callSessionId,
              targetStatus,
              {
                endedAt,
                durationSeconds: duration,
                endReason,
              },
              ACTIVE_CALL_STATES
            );
            if (!transitioned || !endedSession) {
              return;
            }

            NotificationOutbox.updateMany(
              {
                channel: 'PUSH',
                $or: [
                  { 'payload.metadata.callSessionId': endedSession.callSessionId },
                  { notificationId: `call_init_${endedSession.callSessionId}` }
                ],
                status: { $in: ['PENDING', 'PROCESSING', 'FAILED'] },
              },
              { $set: { status: 'DEAD_LETTER', lastError: `Call already ${endedSession.status}`, nextRetryAt: null } }
            ).catch(() => {});

            const endPayload = {
              type: 'call_ended',
              callSessionId: endedSession.callSessionId,
              bookingId: endedSession.bookingId,
              status: endedSession.status,
              durationSeconds: duration,
              reason: endedSession.endReason,
            };

            broadcastToRoom(session.bookingId, endPayload);
            broadcastToRoom(`user_${session.callerId}`, endPayload);
            broadcastToRoom(`user_${session.receiverId}`, endPayload);

            sendCallDismissPush(
              session.receiverId,
              session.receiverRole,
              session.callSessionId,
              session.bookingId,
              session.endReason
            );
            sendCallDismissPush(
              session.callerId,
              session.callerRole,
              session.callSessionId,
              session.bookingId,
              session.endReason
            );
          }
          return;
        }

        if (data.type === 'worker_location') {
          let user = ws.user;
          if (!user && data.token) {
            try { user = jwt.verify(data.token, JWT_SECRET); ws.user = user; } catch (e) {}
          }
          if (!user || user.role !== 'worker' || !data.bookingId) return;

          const lat = Number(data.latitude);
          const lng = Number(data.longitude);
          if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
            return;
          }

          const booking = await findBookingById(data.bookingId);
          if (!booking || String(booking.providerId) !== String(user.sub)) return;

          const trackingAllowedStates = [
            BOOKING_STATES.WORKER_ACCEPTED,
            BOOKING_STATES.TRAVELLING,
            BOOKING_STATES.ARRIVED,
            BOOKING_STATES.ENTERED_HOME,
            BOOKING_STATES.WORK_STARTED,
          ];
          const currentNormStatus = normalizeState(booking.status);
          if (!trackingAllowedStates.includes(currentNormStatus)) return;

          if (typeof booking.latitude === 'number' && typeof booking.longitude === 'number') {
            const distanceKm = calculateHaversineDistanceKm(lat, lng, booking.latitude, booking.longitude);
            const etaMinutes = calculateEtaMinutes(distanceKm);
            booking.distanceKm = distanceKm;
            booking.etaMinutes = etaMinutes;
          }

          booking.workerLatitude = lat;
          booking.workerLongitude = lng;
          booking.workerHeading = typeof data.heading === 'number' ? data.heading : (booking.workerHeading || 0);
          booking.locationLastUpdatedAt = new Date();
          await booking.save();

          // Privacy Rule: Customer MUST NOT receive worker live GPS coordinates.
          // Broadcast location updates strictly to operational admins.
          const adminPayload = {
            type: 'admin_worker_location_update',
            bookingId: booking.customId || booking.id,
            workerId: user.sub,
            latitude: lat,
            longitude: lng,
            heading: booking.workerHeading,
            status: booking.status,
            updatedAt: new Date().toISOString(),
          };
          broadcastToRoom('admins', adminPayload);
          return;
        }
      } catch (e) {
        console.error('[WS ERROR IN ON MESSAGE]:', e);
      }
    });

    ws.on('close', (code) => {
      const uId = ws.user?.sub || ws.user?.id || ws.user?.customId || 'anonymous';
      console.log(`[WS_DISCONNECT] userId=${uId} code=${code}`);
      removeSocketFromAllRooms(ws);
    });
    ws.on('error', (err) => {
      const uId = ws.user?.sub || ws.user?.id || ws.user?.customId || 'anonymous';
      console.log(`[WS_DISCONNECT] userId=${uId} error=${err?.message || 'unknown'}`);
      removeSocketFromAllRooms(ws);
    });
  });

  const pingInterval = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws.isAlive) {
        ws.terminate();
        return;
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);

  wss.on('close', () => clearInterval(pingInterval));

  return wss;
}

// ── Security Headers Middleware ───────────────────────────────────────
app.use(compression());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

  const requestId = req.headers['x-request-id'] || `REQ-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  req.requestId = requestId;
  res.setHeader('X-Request-ID', requestId);
  res.setHeader('X-Cluster-Worker-Pid', String(process.pid));
  if (process.env.CLUSTER_WORKER_INDEX !== undefined) {
    res.setHeader('X-Cluster-Worker-Index', String(process.env.CLUSTER_WORKER_INDEX));
  }
  next();
});

// ── Rate Limiting & Brute-Force Protection ─────────────────────────────

function createRateLimiter(maxRequests = 100, windowMs = 60000) {
  return async (req, res, next) => {
    // SECURITY: Production NEVER permits any rate limit bypass headers under any circumstances
    const isProduction = (process.env.NODE_ENV || '').toLowerCase() === 'production';
    
    if (!isProduction) {
      // Test bypass requires:
      // 1. NODE_ENV strictly 'test' or explicit ENABLE_LOAD_TEST_BYPASS='true'
      // 2. Caller IP must strictly be local loopback
      // 3. Header must match the internal benchmark bypass token
      const isTestMode = process.env.NODE_ENV === 'test' || process.env.ENABLE_LOAD_TEST_BYPASS === 'true';
      const clientIp = req.ip || req.connection?.remoteAddress || '';
      const isLoopback = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === '::ffff:127.0.0.1' || clientIp.includes('127.0.0.1');
      const expectedToken = process.env.BENCHMARK_BYPASS_TOKEN || 'homestepin_benchmark_internal_2026';
      const providedToken = req.headers['x-internal-load-test'];

      if (isTestMode && isLoopback && providedToken && providedToken === expectedToken) {
        return next();
      }
    }

    const trustCf = process.env.TRUST_CLOUDFLARE_HEADERS === 'true' && Boolean(req.headers['cf-ray']);
    const cfIp = trustCf && typeof req.headers['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'].trim() : '';
    const ip = cfIp || req.ip || req.connection?.remoteAddress || '127.0.0.1';
    const key = `${ip}_${req.baseUrl || req.path}`;

    try {
      const result = await sharedState.checkRateLimit(key, maxRequests, windowMs);
      if (!result.allowed) {
        return res.status(429).json({
          error: 'Too many requests. Please slow down.',
          code: 'RATE_LIMIT_EXCEEDED',
          retryAfterMs: result.retryAfterMs,
        });
      }
      return next();
    } catch (err) {
      return next();
    }
  };
}

const authRateLimiter = createRateLimiter(process.env.AUTH_RATE_LIMIT ? parseInt(process.env.AUTH_RATE_LIMIT, 10) : 30, 60000);
const generalRateLimiter = createRateLimiter(1000, 60000);

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});
app.use(generalRateLimiter);
app.use(
  cors({
    origin(origin, callback) {
      // Native mobile clients do not send an Origin header. Browser origins must
      // be explicitly allow-listed in production.
      if (!origin || config.corsOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID', 'X-Idempotency-Key', 'Accept'],
  })
);
app.use(
  express.json({
    limit: '25mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Ensure public uploads directory exists for promotional banner and media uploads
const UPLOADS_DIR = path.join(__dirname, 'public', 'uploads', 'banners');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
const SERVICES_UPLOADS_DIR = path.join(__dirname, 'public', 'uploads', 'services');
if (!fs.existsSync(SERVICES_UPLOADS_DIR)) {
  fs.mkdirSync(SERVICES_UPLOADS_DIR, { recursive: true });
}
const staticUploadsOptions = {
  setHeaders: (res, filePath) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  },
};
app.use('/uploads', express.static(path.join(__dirname, 'public', 'uploads'), staticUploadsOptions));
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), staticUploadsOptions));
app.use('/public/uploads', express.static(path.join(__dirname, 'public', 'uploads'), staticUploadsOptions));

// ── Background Asynchronous Job Queue ─────────────────────────────────
const backgroundQueue = [];
let isProcessingQueue = false;

function enqueueBackgroundJob(jobType, payload, maxRetries = 3) {
  backgroundQueue.push({
    id: `JOB-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
    type: jobType,
    payload,
    retries: 0,
    maxRetries,
    enqueuedAt: new Date().toISOString(),
  });
  processBackgroundJobs();
}

async function processBackgroundJobs() {
  if (isProcessingQueue || backgroundQueue.length === 0) return;
  isProcessingQueue = true;

  while (backgroundQueue.length > 0) {
    const job = backgroundQueue.shift();
    try {
      if (job.type === 'PUSH_NOTIFICATION') {
        // Guarantee durable transaction-safe outbox processing executes real provider request
        await processOutboxQueue();
      } else if (job.type === 'AUDIT_LOG' && job.payload) {
        await AuditLog.create(job.payload).catch(() => {});
      }
    } catch (err) {
      if (job.retries < job.maxRetries) {
        job.retries += 1;
        backgroundQueue.push(job);
      } else {
        console.warn(`[Background Jobs] Job ${job.id} of type ${job.type} exceeded max retries:`, err.message);
      }
    }
  }
  isProcessingQueue = false;
}

// ── Real-Time Notification & Event Dispatch Engine ───────────────────
async function createAndDispatchNotification({
  recipientId,
  eventId,
  type,
  title,
  body,
  bookingId = null,
  deepLink = null,
  priority = 'NORMAL',
  metadata = {},
}) {
  if (!recipientId || !type || !title) return null;

  const resolvedEventId = eventId || `evt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const enrichedMetadata = {
    ...(metadata && typeof metadata === 'object' ? metadata : {}),
    eventId: resolvedEventId,
  };

  // 1. Idempotency Check: Prevent duplicate notifications for same eventId + recipientId + type
  if (eventId) {
    const existing = await Notification.findOne({
      eventId,
      recipientId,
      type,
    });
    if (existing) return existing;
  }

  // 2. Create persistent notification record in MongoDB (concurrency-safe via unique index)
  let notif;
  try {
    notif = await Notification.create({
      notificationId: `notif_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      recipientId,
      eventId: resolvedEventId,
      type,
      priority,
      title,
      body,
      bookingId,
      deepLink: deepLink || (bookingId ? `homestepin://bookings/${bookingId}` : null),
      metadata: enrichedMetadata,
      read: false,
    });
  } catch (createErr) {
    if (createErr && createErr.code === 11000 && eventId) {
      const existing = await Notification.findOne({ eventId, recipientId, type });
      if (existing) return existing;
    }
    throw createErr;
  }

  // 2b. Durable Persisted Outbox for Guaranteed Push/Worker Delivery
  try {
    let isAppSoundsEnabled = true;
    try {
      const recipientUser =
        (await User.findById(recipientId).select('soundPreferences').lean()) ||
        (await User.findOne({ customId: recipientId }).select('soundPreferences').lean());
      if (recipientUser && recipientUser.soundPreferences && recipientUser.soundPreferences.appSounds === false) {
        isAppSoundsEnabled = false;
      }
    } catch (_prefErr) {}

    const pushPayload = {
      title,
      body,
      deepLink: notif.deepLink,
      bookingId,
      metadata: enrichedMetadata,
      sound: isAppSoundsEnabled ? 'homestepin_notification.wav' : null,
      android: {
        channelId:
          type === 'INCOMING_CALL'
            ? 'homestepin_calls_v3'
            : isAppSoundsEnabled
              ? (type === 'CHAT_MESSAGE' ? 'homestepin_messages_v2' : 'homestepin_jobs_v3')
              : (type === 'CHAT_MESSAGE' ? 'homestepin_messages_silent' : 'homestepin_jobs_silent'),
        sound:
          type === 'INCOMING_CALL'
            ? 'homestepin_incoming_call'
            : isAppSoundsEnabled
              ? (type === 'CHAT_MESSAGE' ? 'homestepin_message' : 'homestepin_notification')
              : null,
      },
      apns: {
        payload: {
          aps: {
            sound: isAppSoundsEnabled ? (type === 'CHAT_MESSAGE' ? 'homestepin_message.wav' : 'homestepin_notification.wav') : null,
          },
        },
      },
    };

    await NotificationOutbox.findOneAndUpdate(
      { notificationId: notif.notificationId, channel: 'PUSH' },
      {
        $setOnInsert: {
          outboxId: `ob_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
          notificationId: notif.notificationId,
          eventId: notif.eventId,
          recipientId,
          type,
          channel: 'PUSH',
          payload: pushPayload,
          status: 'PENDING',
        },
      },
      { upsert: true, returnDocument: 'after' }
    );
    setImmediate(processOutboxQueue);
  } catch (outboxErr) {
    console.warn('[Outbox Queue Warning]: Direct outbox creation error, scheduled for reconciler sweep:', outboxErr.message);
  }

  // 3. WebSocket Realtime Push & Unread Count update (non-blocking)
  setImmediate(async () => {
    try {
      const unreadCount = await Notification.countDocuments({ recipientId, read: false });
      const userRoom = `user_${recipientId}`;
      broadcastToRoom(userRoom, {
        type: 'new_notification',
        notification: {
          id: notif.notificationId,
          title: notif.title,
          body: notif.body,
          type: notif.type,
          bookingId: notif.bookingId,
          time: 'Just now',
          read: false,
        },
        unreadCount,
      });

      broadcastToRoom(userRoom, {
        type: 'unread_count_updated',
        unreadCount,
      });
    } catch (e) {
      // non-fatal WebSocket broadcast error
    }
  });

  // 4. Asynchronous Push Notification Dispatch via backgroundQueue
  enqueueBackgroundJob('PUSH_NOTIFICATION', {
    notificationId: notif.notificationId,
    recipientId,
    title,
    body,
    deepLink: notif.deepLink,
    priority,
  });

  return notif;
}

const OUTBOX_WORKER_ID = `worker_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
const OUTBOX_LOCK_TIMEOUT_MS = 60000; // 60s crash recovery timeout
let isProcessingOutbox = false;
let outboxNeedsAnotherPass = false;
let activeProcessingPromise = null;

// Automated reconciliation for notifications that might have diverged from outbox
async function reconcileOutboxDiscrepancies() {
  if (mongoose.connection.readyState !== 1) return;
  try {
    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
    const recentNotifs = await Notification.find({
      createdAt: { $gte: fifteenMinutesAgo },
    }).select('notificationId recipientId type title body bookingId deepLink metadata createdAt').lean();

    if (!recentNotifs || recentNotifs.length === 0) return;

    const notifIds = recentNotifs.map(n => n.notificationId);
    const existingOutbox = await NotificationOutbox.find({
      notificationId: { $in: notifIds },
    }).select('notificationId').lean();

    const existingSet = new Set(existingOutbox.map(o => o.notificationId));
    const missing = recentNotifs.filter(n => !existingSet.has(n.notificationId));

    for (const m of missing) {
      await NotificationOutbox.findOneAndUpdate(
        { notificationId: m.notificationId, channel: 'PUSH' },
        {
          $setOnInsert: {
            outboxId: `ob_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            notificationId: m.notificationId,
            recipientId: m.recipientId,
            type: m.type,
            channel: 'PUSH',
            payload: {
              title: m.title,
              body: m.body,
              deepLink: m.deepLink,
              bookingId: m.bookingId,
              metadata: m.metadata || {},
            },
            status: 'PENDING',
            attempts: 0,
            nextRetryAt: new Date(),
          },
        },
        { upsert: true, new: false }
      ).catch(() => {});
    }
    if (missing.length > 0) {
      console.log(`[Outbox Reconciler] Restored ${missing.length} divergent notifications into outbox.`);
      setImmediate(processOutboxQueue);
    }
  } catch (e) {
    // Non-fatal background reconciliation warning
  }
}

async function processOutboxQueue() {
  if (isProcessingOutbox) {
    outboxNeedsAnotherPass = true;
    return activeProcessingPromise;
  }
  if (mongoose.connection.readyState !== 1) return;
  isProcessingOutbox = true;

  activeProcessingPromise = (async () => {
    try {
      do {
        outboxNeedsAnotherPass = false;
        const staleLockThreshold = new Date(Date.now() - OUTBOX_LOCK_TIMEOUT_MS);

    // 1. Crash Recovery: Release locks for jobs stuck in PROCESSING longer than lock timeout
    await NotificationOutbox.updateMany(
      {
        status: 'PROCESSING',
        lockedAt: { $lt: staleLockThreshold },
        attempts: { $lt: 5 },
      },
      {
        $set: {
          status: 'PENDING',
          lockedBy: null,
          lockedAt: null,
          lastError: 'Recovered from stale lock after processor restart or crash',
        },
      }
    );

    // 2. Multi-Worker Atomic Claiming: Atomically claim up to 50 pending or retryable jobs
    const claimedJobs = [];
    const BATCH_SIZE = 50;

    for (let i = 0; i < BATCH_SIZE; i++) {
      const job = await NotificationOutbox.findOneAndUpdate(
        {
          status: { $in: ['PENDING', 'FAILED'] },
          attempts: { $lt: 5 },
          nextRetryAt: { $lte: new Date() },
        },
        {
          $set: {
            status: 'PROCESSING',
            lockedBy: OUTBOX_WORKER_ID,
            lockedAt: new Date(),
          },
          $inc: { attempts: 1 },
        },
        { returnDocument: 'after', sort: { nextRetryAt: 1, createdAt: 1 } }
      );

      if (!job) break;
      claimedJobs.push(job);
    }

    if (claimedJobs.length === 0) return;

    // 3. Process claimed jobs with consumer idempotency and bounded backoff
    for (const job of claimedJobs) {
      try {
        console.log(`[OUTBOX_ATTEMPT] notificationId=${job.notificationId} recipientId=${job.recipientId} channel=${job.channel} attempts=${job.attempts}`);
        // Consumer Idempotency Check: Verify notification exists
        const persistentNotif = await Notification.findOne({ notificationId: job.notificationId }).lean();
        if (!persistentNotif) {
          console.warn(`[Outbox Warning]: Notification ${job.notificationId} missing from collection.`);
        }

        // Stale call check: do not push for calls that are no longer ringing
        const callSessionId = job.payload?.metadata?.callSessionId;
        if (job.type === 'INCOMING_CALL' || callSessionId) {
          if (callSessionId) {
            const callSession = await CallSession.findOne({ callSessionId }).lean();
            if (!callSession || callSession.status !== 'CALL_RINGING') {
              await NotificationOutbox.updateOne(
                { _id: job._id, lockedBy: OUTBOX_WORKER_ID, status: 'PROCESSING' },
                {
                  $set: {
                    status: 'DEAD_LETTER',
                    lockedBy: null,
                    lockedAt: null,
                    lastError: `Call ${callSessionId} is stale or already ${callSession?.status || 'TERMINATED'}; push suppressed.`,
                    nextRetryAt: null,
                  },
                }
              );
              continue;
            }
          }
        }

        // Provider dispatch exclusively via direct Firebase Cloud Messaging (FCM HTTP v1)
        if (job.channel === 'PUSH') {
          const pushPayload = job.payload || {};
          const recipientId = job.recipientId;
          const notificationData = {
            type: job.type,
            notificationId: job.notificationId,
            eventId: job.eventId || pushPayload.metadata?.eventId || persistentNotif?.eventId || null,
            bookingId: pushPayload.bookingId ? String(pushPayload.bookingId) : null,
            deepLink: pushPayload.deepLink || null,
            ...(pushPayload.metadata || {}),
          };

          // Dynamically route push notification to Customer vs Partner appType based on recipient role
          let appType = 'customer';
          try {
            const recipientUser = await findUserByIdOrIdentifier(recipientId);
            if (recipientUser && (recipientUser.role === 'worker' || recipientUser.role === 'partner')) {
              appType = 'partner';
            }
          } catch (_) {}

          const dispatchPromise = fcmService.sendToUser(recipientId, {
            title: pushPayload.title,
            body: pushPayload.body,
            data: notificationData,
            sound: pushPayload.sound === null ? null : (pushPayload.sound || 'default'),
            android: pushPayload.android || null,
          }, appType);

          const dispatchResult = await Promise.race([
            dispatchPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('FCM provider dispatch timed out (10s)')), 10000)),
          ]);

          // Verification of FCM Provider Acceptance with recipients > 0
          if (!dispatchResult || !dispatchResult.success || !dispatchResult.id || dispatchResult.recipients === 0) {
            const failureReason = dispatchResult?.error || (dispatchResult?.recipients === 0 ? 'FCM provider matched 0 valid device tokens' : (dispatchResult?.reason || 'FCM provider rejected request'));
            const isPermanent = Boolean(dispatchResult?.isPermanent || dispatchResult?.skipped);
            const err = new Error(failureReason);
            err.isPermanent = isPermanent;
            err.dispatchResult = dispatchResult;
            throw err;
          }

          // Record provider acceptance only; device receipt/display is not observable here.
          console.log(`[OUTBOX_RESULT] notificationId=${job.notificationId} status=ACCEPTED provider=fcm providerMessageId=${dispatchResult.id} recipients=${dispatchResult.recipients}`);
          const deliveryResult = await NotificationOutbox.updateOne(
            { _id: job._id, lockedBy: OUTBOX_WORKER_ID, status: 'PROCESSING' },
            {
              $set: {
                status: 'ACCEPTED',
                providerAcceptedAt: new Date(),
                providerMessageId: String(dispatchResult.id),
                providerResponse: {
                  provider: 'fcm',
                  id: dispatchResult.id,
                  recipients: dispatchResult.recipients,
                  prunedTokensCount: dispatchResult.prunedTokensCount || 0,
                },
                lockedBy: null,
                lockedAt: null,
                lastError: null,
              },
            }
          );

          if (deliveryResult.matchedCount === 0) {
            console.warn(`[Outbox Lease Expired]: Worker ${OUTBOX_WORKER_ID} lost lease on job ${job._id} before delivery completion.`);
          }
        }
      } catch (dispatchErr) {
        const attemptsMade = job.attempts;
        const maxAttempts = job.maxAttempts || 5;
        const isPermanent = Boolean(dispatchErr.isPermanent || attemptsMade >= maxAttempts);
        console.log(`[OUTBOX_RESULT] notificationId=${job.notificationId} status=${isPermanent ? 'DEAD_LETTER' : 'RETRY'} error="${dispatchErr.message}" attempts=${attemptsMade}`);

        if (isPermanent) {
          // Terminal failure -> DEAD_LETTER
          await NotificationOutbox.updateOne(
            { _id: job._id, lockedBy: OUTBOX_WORKER_ID },
            {
              $set: {
                status: 'DEAD_LETTER',
                lockedBy: null,
                lockedAt: null,
                lastError: `Terminal dead-letter failure (attempts: ${attemptsMade}): ${dispatchErr.message}`,
                nextRetryAt: null,
              },
            }
          );
        } else {
          // Exponential backoff: 2s, 4s, 8s, 16s... up to 300s
          const backoffSec = Math.min(300, Math.pow(2, attemptsMade) * 2);
          const nextRetry = new Date(Date.now() + backoffSec * 1000);
          await NotificationOutbox.updateOne(
            { _id: job._id, lockedBy: OUTBOX_WORKER_ID },
            {
              $set: {
                status: 'FAILED',
                lockedBy: null,
                lockedAt: null,
                lastError: dispatchErr.message,
                nextRetryAt: nextRetry,
              },
            }
          );
        }
      }
    }
  } while (outboxNeedsAnotherPass);
} catch (err) {
    console.error('[Outbox Queue Fatal Error]:', err.message);
  } finally {
    isProcessingOutbox = false;
    activeProcessingPromise = null;
  }
  })();

  return activeProcessingPromise;
}

// Background poller for durable outbox recovery and periodic discrepancy reconciler
const outboxInterval = setInterval(processOutboxQueue, 15000);
outboxInterval.unref();
const reconcileInterval = setInterval(reconcileOutboxDiscrepancies, 60000);
reconcileInterval.unref();

// ── Financial Audit & Ledger Helpers ─────────────────────────────────
async function logFinancialAudit(event, bookingId, actorId, actorRole, amount, details = {}) {
  const logEntry = await AuditLog.create({
    action: event,
    booking: bookingId ? bookingId : undefined,
    targetId: bookingId,
    actor: actorId ? actorId : undefined,
    role: actorRole,
    meta: { amount, timestamp: new Date().toISOString(), ...details },
  });
  return logEntry;
}

async function calculateAuthoritativePrice(serviceName, addOns = [], couponCode = null, quantity = 1, cartItems = [], customerId = null, selectedPackage = null) {
  let basePrice = 499;
  let itemSubtotal = 0;
  let serviceDisplayName = serviceName;
  let qty = Math.max(1, Math.min(10, parseInt(quantity || '1', 10)));
  let packageSnapshot = {
    id: 'standard',
    name: 'Standard Service',
    basePrice: 499,
    priceExtra: 0,
    totalPrice: 499,
  };

  if (Array.isArray(cartItems) && cartItems.length > 0) {
    let calculatedItemSubtotal = 0;
    const validatedCartItems = [];
    for (const it of cartItems) {
      let itSrv = await getCachedService(it.serviceId || it.serviceName || it.name);
      if (!itSrv) {
        itSrv = await Service.findOne({
          $or: [
            { customId: it.serviceId },
            { name: new RegExp(`^${escapeRegex(String(it.serviceName || it.name || '').trim().slice(0, 100))}$`, 'i') },
            { _id: /^[0-9a-fA-F]{24}$/.test(it.serviceId || '') ? it.serviceId : null },
          ].filter(Boolean),
        });
      }
      const itemBase = itSrv ? (itSrv.finalPrice || itSrv.priceNum || 499) : (Number(it.basePrice || it.price) || 499);
      const isDeep = it.packageId === 'deep_inspection' ||
        (it.packageName && /deep inspection/i.test(it.packageName)) ||
        (it.optionTitle && /deep inspection/i.test(it.optionTitle)) ||
        (selectedPackage && (selectedPackage.id === 'deep_inspection' || /deep inspection/i.test(selectedPackage.name || '')));
      const extra = isDeep
        ? (itSrv && typeof itSrv.deepInspectionExtra === 'number' ? itSrv.deepInspectionExtra : (selectedPackage?.priceExtra || 300))
        : (it.priceExtra !== undefined ? Number(it.priceExtra) : (selectedPackage?.priceExtra ? Number(selectedPackage.priceExtra) : 0));
      const unitTotal = itemBase + extra;
      const itQty = Math.max(1, Math.min(10, Number(it.quantity) || 1));
      calculatedItemSubtotal += unitTotal * itQty;
      validatedCartItems.push({
        ...it,
        basePrice: itemBase,
        priceExtra: extra,
        price: unitTotal,
        packageId: isDeep ? 'deep_inspection' : (it.packageId || selectedPackage?.id || 'standard'),
        packageName: isDeep ? 'Deep Inspection & Repair' : (it.packageName || selectedPackage?.name || 'Standard Service'),
      });
    }
    itemSubtotal = calculatedItemSubtotal;
    basePrice = validatedCartItems[0]?.basePrice || 499;
    serviceDisplayName = validatedCartItems.map(it => it.serviceName || it.name).join(', ');
    qty = validatedCartItems.reduce((acc, it) => acc + (Number(it.quantity) || 1), 0);
    packageSnapshot = {
      id: validatedCartItems[0]?.packageId || (selectedPackage?.id || 'standard'),
      name: validatedCartItems[0]?.packageName || (selectedPackage?.name || 'Standard Service'),
      basePrice: validatedCartItems[0]?.basePrice || 499,
      priceExtra: validatedCartItems[0]?.priceExtra || 0,
      totalPrice: validatedCartItems[0]?.price || 499,
    };
  } else {
    let serviceObj = await getCachedService(serviceName);
    if (!serviceObj) {
      serviceObj = await Service.findOne({
        $or: [{ name: new RegExp(`^${escapeRegex(String(serviceName || '').trim().slice(0, 100))}$`, 'i') }, { customId: serviceName }],
      });
    }

    basePrice = serviceObj ? (serviceObj.finalPrice || serviceObj.priceNum || 499) : 499;
    const isDeep = Boolean(
      (selectedPackage && (selectedPackage.id === 'deep_inspection' || /deep inspection/i.test(selectedPackage.name || ''))) ||
      (/deep inspection/i.test(String(serviceName || '')))
    );
    const extra = isDeep
      ? (serviceObj && typeof serviceObj.deepInspectionExtra === 'number' ? serviceObj.deepInspectionExtra : (selectedPackage?.priceExtra || 300))
      : (selectedPackage?.priceExtra ? Number(selectedPackage.priceExtra) : 0);
    const unitPrice = basePrice + extra;
    itemSubtotal = unitPrice * qty;
    if (serviceObj) serviceDisplayName = serviceObj.name;
    packageSnapshot = {
      id: isDeep ? 'deep_inspection' : (selectedPackage?.id || 'standard'),
      name: isDeep ? 'Deep Inspection & Repair' : (selectedPackage?.name || 'Standard Service'),
      basePrice,
      priceExtra: extra,
      totalPrice: unitPrice,
      description: isDeep
        ? 'Comprehensive multi-point diagnostics, detailed surface & component wear assessment, and precision repairs.'
        : (selectedPackage?.description || 'Basic diagnostic, standard service execution, cleanup, and warranty verification.'),
      inclusions: isDeep
        ? [
            ...(serviceObj?.inclusions || ['Professional diagnostic', 'Standard service & cleanup']),
            'Multi-point deep diagnostic inspection',
            'Wear & component degradation assessment',
            'Precision calibration & repair service',
          ]
        : (serviceObj?.inclusions || ['Professional diagnostic', 'Standard service & cleanup', 'Genuine components warranty']),
      exclusions: serviceObj?.exclusions || ['Major spare parts replacements'],
      duration: serviceObj?.duration || (isDeep ? '75 mins' : '45 mins'),
    };
  }

  let addOnsTotal = 0;
  const validatedAddOns = [];
  if (Array.isArray(addOns)) {
    for (const item of addOns) {
      const itemPrice = parseInt(String(item.price || 0).replace(/[^0-9]/g, '') || '0', 10);
      if (itemPrice > 0) {
        addOnsTotal += itemPrice;
        validatedAddOns.push({ name: item.name || 'Service Add-on', price: itemPrice });
      }
    }
  }

  let convenienceFeeDefault = 49;
  let freeDeliveryThreshold = 2000;

  try {
    const settings = await PlatformSetting.findOne({ key: 'global_config' }).lean();
    if (settings) {
      if (typeof settings.convenienceFee === 'number') convenienceFeeDefault = settings.convenienceFee;
      if (typeof settings.freeDeliveryThreshold === 'number') freeDeliveryThreshold = settings.freeDeliveryThreshold;
    }
  } catch (_) {}

  const subtotal = itemSubtotal + addOnsTotal;
  const convenienceFee = subtotal === 0 ? 0 : (subtotal >= freeDeliveryThreshold ? 0 : convenienceFeeDefault);
  const tax = 0; // Tax/GST removed per customer pricing rule: Final Amount = Service Base Price + Package Extra + Convenience & Safety Fee - Valid Discount

  let discount = 0;
  let appliedCoupon = null;
  if (couponCode) {
    const val = await couponService.validateCouponCode({
      code: couponCode,
      customerId,
      subtotal,
      service: serviceDisplayName || serviceName,
      category: (cartItems && cartItems[0] && cartItems[0].category) || 'all',
    });
    if (val.valid) {
      discount = val.discount;
      appliedCoupon = val.code;
    }
  }

  const totalAmount = Math.max(0, subtotal + convenienceFee - discount);

  const itemizedRows = [
    { key: 'item_total', label: 'Item Total', amount: subtotal, formattedAmount: `₹${subtotal}`, type: 'base' },
  ];
  if (convenienceFee > 0) {
    itemizedRows.push({
      key: 'convenience_fee',
      label: 'Convenience & Safety Fee',
      amount: convenienceFee,
      formattedAmount: `₹${convenienceFee}`,
      type: 'fee',
      tooltip: 'Covers safety equipment, verified partner assurance & platform operations'
    });
  } else if (subtotal >= freeDeliveryThreshold && subtotal > 0) {
    itemizedRows.push({
      key: 'convenience_fee',
      label: 'Convenience & Safety Fee',
      amount: 0,
      formattedAmount: 'FREE',
      type: 'fee',
      tooltip: `Waived for orders of ₹${freeDeliveryThreshold} and above`
    });
  }
  if (discount > 0) {
    itemizedRows.push({
      key: 'discount',
      label: `Coupon Discount (${appliedCoupon || 'PROMO'})`,
      amount: -discount,
      formattedAmount: `-₹${discount}`,
      type: 'discount'
    });
  }
  itemizedRows.push({
    key: 'total',
    label: 'Total Payable',
    amount: totalAmount,
    formattedAmount: `₹${totalAmount}`,
    type: 'total'
  });

  return {
    serviceName: serviceDisplayName || serviceName,
    basePrice,
    packageExtra: packageSnapshot.priceExtra,
    package: packageSnapshot,
    quantity: qty,
    itemSubtotal,
    addOns: validatedAddOns,
    addOnsTotal,
    subtotal,
    convenienceFee,
    convenienceFeeLabel: 'Convenience & Safety Fee',
    isConvenienceFeeWaived: convenienceFee === 0 && subtotal > 0,
    convenienceFeeThreshold: freeDeliveryThreshold,
    taxRatePercent: 0,
    tax: 0,
    taxLabel: 'Taxes & GST (0%)',
    discount,
    couponCode: appliedCoupon,
    additionalApprovedWork: 0,
    totalAmount,
    currency: 'INR',
    itemizedRows,
    calculatedAt: new Date().toISOString(),
  };
}

async function addSystemMessage(bookingId, text) {
  const booking = await findBookingById(bookingId);
  if (!booking) return;

  const msgId = `sys_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const sysMsg = await Message.create({
    messageId: msgId,
    clientMsgId: msgId,
    bookingId: booking.customId || booking.id,
    senderId: 'system',
    senderName: 'HomeStepIn',
    senderRole: 'system',
    text,
    status: 'delivered',
  });

  broadcastToRoom(bookingId, {
    type: 'new_message',
    bookingId,
    message: {
      id: sysMsg.messageId,
      senderId: sysMsg.senderId,
      senderName: sysMsg.senderName,
      senderRole: sysMsg.senderRole,
      text: sysMsg.text,
      timestamp: sysMsg.createdAt.toISOString(),
      status: sysMsg.status,
    },
  });
}

// ── JWT & Auth Middlewares ────────────────────────────────────────────
function generateToken(user) {
  const canonicalId = user._id ? user._id.toString() : (user.customId || user.id);
  const tokenPayload = {
    sub: canonicalId,
    id: canonicalId,
    customId: user.customId || user.id || canonicalId,
    role: user.role,
    name: user.name,
    email: user.email,
  };
  if (user.role === 'admin') {
    tokenPayload.adminRole = user.adminRole || (user.isSystemSuperAdmin ? 'SUPER_ADMIN' : 'BASIC_ADMIN');
    tokenPayload.isSystemSuperAdmin = Boolean(user.isSystemSuperAdmin);
  }
  return jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: '7d' });
}

async function authRequired(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Please log in.', code: 'UNAUTHORIZED' });
  }

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    if (err && err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Session expired. Please log in again.', code: 'TOKEN_EXPIRED' });
    }
    return res.status(401).json({ error: 'Session expired or invalid token.', code: 'INVALID_TOKEN' });
  }

  const userId = payload.sub || payload.id || payload._id;
  if (!userId) {
    return res.status(401).json({
      success: false,
      code: 'ACCOUNT_NOT_FOUND',
      message: 'Your account no longer exists. Please log in again.',
      error: 'Your account no longer exists. Please log in again.',
    });
  }

  try {
    const conditions = [];
    if (/^[0-9a-fA-F]{24}$/.test(userId)) {
      conditions.push({ _id: userId });
    }
    conditions.push({ customId: userId });
    if (payload.customId && payload.customId !== userId) {
      conditions.push({ customId: payload.customId });
    }

    const user = await User.findOne({ $or: conditions }).select('_id customId role status email isSystemSuperAdmin adminRole name tokenVersion').lean();
    if (!user) {
      return res.status(401).json({
        success: false,
        code: 'ACCOUNT_NOT_FOUND',
        message: 'Your account no longer exists. Please log in again.',
        error: 'Your account no longer exists. Please log in again.',
      });
    }

    if (user.status === 'disabled' || user.status === 'suspended') {
      return res.status(401).json({
        success: false,
        code: 'ACCOUNT_BLOCKED',
        message: 'Your account has been deactivated or suspended.',
        error: 'Your account has been deactivated or suspended.',
      });
    }

    const tokenTv = payload.tv !== undefined ? payload.tv : payload.tokenVersion;
    if (typeof user.tokenVersion === 'number' && typeof tokenTv === 'number' && tokenTv !== user.tokenVersion) {
      return res.status(401).json({
        success: false,
        code: 'TOKEN_REVOKED',
        error: 'Session has been invalidated. Please log in again.',
      });
    }

    req.auth = payload;
    req.authUser = user;
    req.user = user;
    next();
  } catch (dbErr) {
    return next(dbErr);
  }
}

async function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return next();
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.auth = payload;
  } catch (_) {}
  next();
}

// Authoritative Price Calculation Endpoint (Public & Authenticated)
app.post(['/api/bookings/calculate-price', '/api/pricing/calculate'], optionalAuth, async (req, res) => {
  try {
    const { service, serviceName, serviceId, quantity = 1, addOns = [], couponCode = null, cartItems = [], selectedPackage = null } = req.body;
    const effectiveService = service || serviceName || serviceId || (cartItems && cartItems[0] ? (cartItems[0].serviceName || cartItems[0].name) : 'AC Service & Repair');
    const customerId = req.auth?.sub || null;

    const priceBreakdown = await calculateAuthoritativePrice(
      effectiveService,
      addOns,
      couponCode,
      quantity,
      cartItems,
      customerId,
      selectedPackage
    );

    return res.status(200).json({
      success: true,
      priceBreakdown,
      ...priceBreakdown,
    });
  } catch (err) {
    console.error('[Calculate Price Error]:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Unable to calculate price breakdown.',
      code: 'PRICE_CALC_FAILED',
    });
  }
});

function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.auth || !allowedRoles.includes(req.auth.role)) {
      return res.status(403).json({
        error: `Forbidden. Requires one of [${allowedRoles.join(', ')}] roles.`,
        code: 'FORBIDDEN_ROLE',
      });
    }
    next();
  };
}

// Super Admin RBAC Middleware (strictly checks database record to prevent token tampering)
async function requireSuperAdmin(req, res, next) {
  if (!req.auth || req.auth.role !== 'admin') {
    return res.status(403).json({ error: 'Access denied: Administrator privileges required.', code: 'FORBIDDEN_ROLE' });
  }

  const adminUser = await User.findOne({
    $or: [
      { _id: /^[0-9a-fA-F]{24}$/.test(req.auth.sub) ? req.auth.sub : null },
      { customId: req.auth.sub },
      { email: req.auth.email ? req.auth.email.trim().toLowerCase() : null },
    ].filter(Boolean),
  });

  if (!adminUser || adminUser.role !== 'admin' || adminUser.status !== 'active') {
    return res.status(403).json({ error: 'Access denied: Active administrator account required.', code: 'FORBIDDEN_ROLE' });
  }

  const isSuper = Boolean(adminUser.isSystemSuperAdmin) ||
                  adminUser.adminRole === 'SUPER_ADMIN' ||
                  adminUser.adminRole === 'Super Admin';

  if (!isSuper) {
    return res.status(403).json({
      error: 'Access denied: Super Admin privileges are required to perform this action.',
      code: 'SUPER_ADMIN_REQUIRED',
    });
  }

  req.adminUser = adminUser;
  next();
}

// ── Geocoding & Coordinate Resolver ───────────────────────────────────
const BANGALORE_LANDMARK_COORDS = {
  'indiranagar': { lat: 12.9784, lng: 77.6408 },
  'whitefield': { lat: 12.9698, lng: 77.7499 },
  'palm meadows': { lat: 12.9654, lng: 77.7410 },
  'palm heights': { lat: 12.9712, lng: 77.7510 },
  'koramangala': { lat: 12.9352, lng: 77.6245 },
  'hsr layout': { lat: 12.9121, lng: 77.6446 },
  'jayanagar': { lat: 12.9308, lng: 77.5838 },
  'jp nagar': { lat: 12.9063, lng: 77.5857 },
  'btm layout': { lat: 12.9166, lng: 77.6101 },
  'mg road': { lat: 12.9756, lng: 77.6066 },
  'brigade road': { lat: 12.9729, lng: 77.6074 },
  'malleshwaram': { lat: 13.0031, lng: 77.5643 },
  'rajajinagar': { lat: 12.9982, lng: 77.5530 },
  'hebbal': { lat: 13.0358, lng: 77.5970 },
  'electronic city': { lat: 12.8399, lng: 77.6770 },
  'marathahalli': { lat: 12.9591, lng: 77.6974 },
  'bellandur': { lat: 12.9260, lng: 77.6762 },
  'sarjapur': { lat: 12.8601, lng: 77.7865 },
  'basavanagudi': { lat: 12.9422, lng: 77.5753 },
  'banashankari': { lat: 12.9255, lng: 77.5468 },
  'yelahanka': { lat: 13.1007, lng: 77.5963 },
  'sadashivanagar': { lat: 13.0068, lng: 77.5813 },
};

function resolveAddressCoordinates(address, userLat, userLng) {
  if (userLat !== undefined && userLng !== undefined && !isNaN(Number(userLat)) && !isNaN(Number(userLng))) {
    const lat = Number(userLat);
    const lng = Number(userLng);
    if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && (lat !== 0 || lng !== 0)) {
      return { latitude: lat, longitude: lng };
    }
  }

  // If address has geocoded coordinates in text, do not substitute arbitrary coordinates
  return { latitude: null, longitude: null };
}

// Haversine Distance Calculation in Kilometers
function calculateHaversineDistanceKm(lat1, lon1, lat2, lon2) {
  if (
    lat1 === undefined || lat1 === null ||
    lon1 === undefined || lon1 === null ||
    lat2 === undefined || lat2 === null ||
    lon2 === undefined || lon2 === null ||
    isNaN(lat1) || isNaN(lon1) || isNaN(lat2) || isNaN(lon2)
  ) {
    return null;
  }
  const R = 6371; // Earth radius in KM
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const d = R * c;
  return Math.round(d * 10) / 10;
}

function calculateEtaMinutes(distanceKm) {
  if (distanceKm === null || distanceKm === undefined || isNaN(distanceKm)) return null;
  // Estimate ~20 km/h urban speed -> 3 minutes per km + 3 min buffer
  const minutes = Math.round(distanceKm * 3) + 3;
  return Math.max(1, Math.min(minutes, 180));
}

function cleanAddressString(rawAddress, serviceAddress = null) {
  if (serviceAddress && typeof serviceAddress === 'object') {
    const house = (serviceAddress.houseNumber || serviceAddress.house || '').trim();
    let street = (serviceAddress.street || '').trim();
    if (street.includes('Pin Location') || street.includes('Location at') || /^[-\d.,\s°NESW]+$/.test(street)) {
      street = '';
    }
    let landmark = (serviceAddress.landmark || '').trim();
    if (landmark) {
      const cleanLm = landmark.replace(/^(near\s+)+/i, '').trim();
      landmark = cleanLm ? `Near ${cleanLm}` : '';
    }
    const area = (serviceAddress.area || serviceAddress.locality || '').trim();
    const city = (serviceAddress.city || '').trim();
    const state = (serviceAddress.state || '').trim();
    const pincode = (serviceAddress.pincode || serviceAddress.postalCode || '').trim();

    const parts = [house, street, landmark, area, city, state, pincode].filter(Boolean);
    if (parts.length > 0) {
      return parts.join(', ');
    }
  }

  if (!rawAddress) return '';
  let cleaned = String(rawAddress)
    .replace(/Pin Location \([^)]+\),?\s*/gi, '')
    .replace(/Location at [^,]+,?\s*/gi, '')
    .replace(/\b(near\s+)+near\b/gi, 'Near')
    .replace(/,\s*,+/g, ', ')
    .replace(/^\s*,\s*|\s*,\s*$/g, '')
    .trim();
  return cleaned || rawAddress;
}

// ── Helper: Format Booking Object for Response ────────────────────────
function formatBooking(b, role = 'customer') {
  if (!b) return null;
  const lat = typeof b.latitude === 'number' ? b.latitude : ((b.serviceAddress && b.serviceAddress.latitude) || null);
  const lng = typeof b.longitude === 'number' ? b.longitude : ((b.serviceAddress && b.serviceAddress.longitude) || null);
  const accuracy = b.locationAccuracy !== undefined ? b.locationAccuracy : ((b.serviceAddress && b.serviceAddress.accuracy) || null);
  const normStatus = normalizeState(b.status);

  const isCustomer = role === 'customer';
  const isWorker = role === 'worker';
  const isAdmin = role === 'admin';

  const cleanAddr = cleanAddressString(b.address, b.serviceAddress);

  const bookingCreatedAt = b.createdAt ? new Date(b.createdAt).getTime() : Date.now();
  const elapsedFromCreationMs = Date.now() - bookingCreatedAt;
  const ONE_HOUR_MS = 60 * 60 * 1000;
  const isWithinOneHour = elapsedFromCreationMs <= ONE_HOUR_MS;
  const cancellationRemainingSeconds = Math.max(0, Math.floor((ONE_HOUR_MS - elapsedFromCreationMs) / 1000));
  const cancellationWindowExpiresAt = new Date(bookingCreatedAt + ONE_HOUR_MS).toISOString();

  const hasWorkerAccepted = Boolean(
    b.firstWorkerAcceptedAt ||
    b.workerAcceptedAt ||
    b.providerId ||
    ['WORKER_ASSIGNED', 'WORKER_ACCEPTED', 'TRAVELLING', 'ARRIVED', 'WORK_STARTED', 'WORK_FINISHED', 'COMPLETED'].includes(normStatus)
  );

  const isTerminal = ['COMPLETED', 'CANCELLED', 'EXPIRED', 'DECLINED'].includes(normStatus);
  const canCancel = isWithinOneHour && !hasWorkerAccepted && !isTerminal && ['PENDING', 'CONFIRMED', 'REQUESTED', 'SEARCHING_WORKER'].includes(normStatus);

  let cancellationBlockedReason = null;
  if (!canCancel) {
    if (isTerminal) {
      cancellationBlockedReason = normStatus === 'CANCELLED' ? 'Booking is already cancelled.' : 'Booking is already completed.';
    } else if (hasWorkerAccepted) {
      cancellationBlockedReason = 'Cancellation is unavailable because a service professional has already accepted your booking.';
    } else if (!isWithinOneHour) {
      cancellationBlockedReason = 'Cancellation is unavailable because the 1-hour cancellation window has expired.';
    }
  }

  const base = {
    id: b.customId || b.id || b._id.toString(),
    customId: b.customId,
    customerId: b.customerId,
    customerName: b.customerName,
    customerPhone: isCustomer || isAdmin ? b.customerPhone : (b.customerPhone ? `${b.customerPhone.slice(0, 3)}****${b.customerPhone.slice(-3)}` : null),
    service: b.service,
    category: b.category,
    providerId: b.providerId,
    providerName: b.providerName,
    providerPhone: b.providerPhone,
    date: b.date,
    time: b.time,
    scheduledAt: b.scheduledAt,
    address: cleanAddr,
    area: (b.serviceAddress && b.serviceAddress.area) || b.area || '',
    city: (b.serviceAddress && b.serviceAddress.city) || b.city || '',
    state: (b.serviceAddress && b.serviceAddress.state) || b.state || '',
    pincode: (b.serviceAddress && b.serviceAddress.postalCode) || b.pincode || '',
    serviceAddress: b.serviceAddress || null,
    location: b.location || {
      address: cleanAddr,
      area: (b.serviceAddress && b.serviceAddress.area) || b.area || '',
      city: (b.serviceAddress && b.serviceAddress.city) || b.city || '',
      state: (b.serviceAddress && b.serviceAddress.state) || b.state || '',
      pincode: (b.serviceAddress && b.serviceAddress.postalCode) || b.pincode || '',
      latitude: lat,
      longitude: lng,
    },
    latitude: lat,
    longitude: lng,
    locationAccuracy: accuracy,
    price: b.price,
    priceNum: b.priceNum,
    originalPriceNum: typeof b.originalPriceNum === 'number' ? b.originalPriceNum : (b.priceNum || 0),
    approvedExtraAmount: typeof b.approvedExtraAmount === 'number' ? b.approvedExtraAmount : 0,
    totalAmount: typeof b.priceNum === 'number' ? b.priceNum : (b.priceBreakdown?.totalAmount || 0),
    priceBreakdown: b.priceBreakdown,
    status: normStatus,
    // Customer owns the start OTP and provides it to worker on arrival
    startOtp: isCustomer || isAdmin ? b.startOtp : undefined,
    enteredHomeAt: b.enteredHomeAt,
    workStartedAt: b.workStartedAt,
    finishedAt: b.finishedAt,
    quote: b.quote,
    extraQuotes: Array.isArray(b.extraQuotes) ? b.extraQuotes : [],
    timeChangeRequest: b.timeChangeRequest || null,
    paymentStatus: b.paymentStatus,
    paymentMethod: b.paymentMethod || (b.paymentStatus && b.paymentStatus.includes('Cash') ? 'Cash on Services' : 'Pay Online'),
    codCollectedAt: b.codCollectedAt || null,
    codCollectedBy: b.codCollectedBy || null,
    codConfirmedAmount: typeof b.codConfirmedAmount === 'number' ? b.codConfirmedAmount : null,
    rating: b.rating,
    review: b.review,
    providerIsVerified: b.providerIsVerified !== undefined ? b.providerIsVerified : Boolean(b.providerId),
    cancellationReason: b.cancellationReason || null,
    refundAmount: typeof b.refundAmount === 'number' ? b.refundAmount : 0,
    refundStatus: b.refundStatus || 'NONE',
    refundMethod: b.refundMethod || null,
    invoiceNumber: b.invoiceNumber || (normStatus === 'COMPLETED' ? `INV-${b.customId || b.id || b._id.toString()}` : null),
    invoiceUrl: b.invoiceUrl || (normStatus === 'COMPLETED' ? `/api/customer/bookings/${b.customId || b.id || b._id.toString()}/receipt` : null),
    history: b.history || [],
    moderationStatus: b.moderationStatus,
    createdAt: b.createdAt ? (b.createdAt.toISOString ? b.createdAt.toISOString() : String(b.createdAt)) : new Date().toISOString(),
    workerAcceptedAt: b.workerAcceptedAt || null,
    firstWorkerAcceptedAt: b.firstWorkerAcceptedAt || null,
    cancelledAt: b.cancelledAt || null,
    cancelledBy: b.cancelledBy || null,
    cancellationRole: b.cancellationRole || null,
    serviceAreaCode: b.serviceAreaCode || 'TRICHY_CENTRAL',
    isServiceAreaVerified: b.isServiceAreaVerified !== false,
    warrantyEnabled: b.warrantyEnabled !== undefined ? b.warrantyEnabled : null,
    warrantyDays: typeof b.guaranteePeriodDays === 'number' ? b.guaranteePeriodDays : (typeof b.warrantyDays === 'number' ? b.warrantyDays : null),
    warrantyEndDate: b.guaranteeExpiresAt || b.warrantyEndDate || null,
    guaranteePeriodDays: typeof b.guaranteePeriodDays === 'number' ? b.guaranteePeriodDays : (typeof b.warrantyDays === 'number' ? b.warrantyDays : null),
    guaranteeStartAt: b.guaranteeStartAt || null,
    guaranteeExpiresAt: b.guaranteeExpiresAt || b.warrantyEndDate || null,
    guaranteeSource: b.guaranteeSource || null,
    guaranteePolicyVersion: b.guaranteePolicyVersion || null,
    guaranteeSnapshotAt: b.guaranteeSnapshotAt || null,
    guaranteeReviewRequired: Boolean(b.guaranteeReviewRequired),
    ...(isAdmin ? { guaranteeOverrideHistory: Array.isArray(b.guaranteeOverrideHistory) ? b.guaranteeOverrideHistory : [] } : {}),
    canCancel,
    cancellationWindowExpiresAt,
    cancellationRemainingSeconds,
    cancellationBlockedReason,
  };

  // PRIVACY: Worker live GPS coordinates & live ETA are strictly stripped for customer.
  if (isAdmin || isWorker) {
    base.workerLatitude = b.workerLatitude;
    base.workerLongitude = b.workerLongitude;
    base.workerHeading = b.workerHeading;
    base.locationLastUpdatedAt = b.locationLastUpdatedAt;
    base.distanceKm = typeof b.distanceKm === 'number' ? b.distanceKm : null;
    base.etaMinutes = b.etaMinutes;
  }

  return base;
}

// Authoritative Customer Address Helpers
function isRealAddress(addr) {
  if (!addr) return false;
  const str = typeof addr === 'string' ? addr : (addr.formattedAddress || addr.address || '');
  if (!str || typeof str !== 'string') return false;
  const s = str.trim().toLowerCase();
  if (s === 'indiranagar, bengaluru' || s === 'bengaluru' || s === 'bengaluru, karnataka') {
    if (!addr.house && !addr.latitude) return false;
  }
  return true;
}

function getCustomerPrimaryAddress(user) {
  if (!user) return null;
  if (Array.isArray(user.addresses) && user.addresses.length > 0) {
    const def = user.addresses.find(a => a.isDefault && isRealAddress(a));
    if (def) return def;

    const realAddr = user.addresses.find(a => isRealAddress(a));
    if (realAddr) return realAddr;

    const defAny = user.addresses.find(a => a.isDefault);
    return defAny || user.addresses[0];
  }
  if (user.address && typeof user.address === 'string' && user.address.trim()) {
    const trimmed = user.address.trim();
    if (trimmed.toLowerCase() !== 'indiranagar, bengaluru') {
      return {
        id: 'addr_legacy',
        label: 'Home',
        address: trimmed,
        formattedAddress: trimmed,
        isDefault: true,
      };
    }
  }
  return null;
}

function formatCustomerAddress(addrObj) {
  if (!addrObj) return null;
  if (typeof addrObj === 'string') {
    let clean = addrObj.trim();
    clean = clean.replace(/Pin Location\s*\([^)]*\),?\s*/gi, '');
    clean = clean.replace(/Near\s+Near\s+/gi, 'Near ');
    clean = clean.replace(/\s*,\s*,+/g, ',').replace(/^,\s*/, '').replace(/,\s*$/, '').trim();
    return clean || null;
  }

  // If structured address has a formattedAddress, clean it
  if (addrObj.formattedAddress && addrObj.formattedAddress.trim()) {
    let clean = addrObj.formattedAddress.trim();
    clean = clean.replace(/Pin Location\s*\([^)]*\),?\s*/gi, '');
    clean = clean.replace(/Near\s+Near\s+/gi, 'Near ');
    clean = clean.replace(/\s*,\s*,+/g, ',').replace(/^,\s*/, '').replace(/,\s*$/, '').trim();
    if (clean && clean.toLowerCase() !== 'indiranagar, bengaluru') {
      return clean;
    }
  }

  const parts = [];
  const house = addrObj.house || addrObj.houseNumber;
  if (house && house.trim()) parts.push(house.trim());

  const street = addrObj.street || addrObj.line1;
  if (street && street.trim() && !street.toLowerCase().includes('pin location')) {
    parts.push(street.trim());
  }

  const area = addrObj.area || addrObj.locality;
  if (area && area.trim()) parts.push(area.trim());

  if (addrObj.landmark && addrObj.landmark.trim()) {
    let cleanLm = addrObj.landmark.trim();
    while (/^Near\s+/i.test(cleanLm)) {
      cleanLm = cleanLm.replace(/^Near\s+/i, '').trim();
    }
    if (cleanLm) parts.push(`Near ${cleanLm}`);
  }

  if (addrObj.city && addrObj.city.trim()) parts.push(addrObj.city.trim());
  if (addrObj.state && addrObj.state.trim()) parts.push(addrObj.state.trim());
  const pin = addrObj.pincode || addrObj.postalCode;
  if (pin && String(pin).trim()) parts.push(String(pin).trim());

  if (parts.length > 0) {
    let result = parts.join(', ');
    result = result.replace(/Near\s+Near\s+/gi, 'Near ');
    result = result.replace(/\s*,\s*,+/g, ',').replace(/^,\s*/, '').replace(/,\s*$/, '').trim();
    return result;
  }

  if (addrObj.address && typeof addrObj.address === 'string') {
    let clean = addrObj.address.trim();
    clean = clean.replace(/Pin Location\s*\([^)]*\),?\s*/gi, '');
    clean = clean.replace(/Near\s+Near\s+/gi, 'Near ');
    clean = clean.replace(/\s*,\s*,+/g, ',').replace(/^,\s*/, '').replace(/,\s*$/, '').trim();
    return clean || null;
  }

  return null;
}


// ── 1. AUTHENTICATION & IDENTITY APIS ─────────────────────────────────

// Single Unified Login Screen (role returned authoritatively from DB)
app.post('/api/auth/login', authRateLimiter, async (req, res) => {
  const identifier = req.body.identifier || req.body.email || req.body.phone;
  const password = req.body.password;
  if (!identifier || !password || typeof identifier !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Valid string identifier (Email/Phone/ID) and password are required.' });
  }

  const rawId = String(identifier).trim();
  const cleanId = rawId.toLowerCase();
  const normalizedPhone = normalizeIndianPhoneNumber(rawId);
  const rawDigits = rawId.replace(/\D/g, '');

  const orQueries = [
    { email: cleanId },
    { username: cleanId },
    { phone: rawId },
    { employeeId: cleanId.toUpperCase() },
    { employeeId: rawId },
    { customId: rawId },
    { customId: cleanId },
  ];

  if (normalizedPhone) {
    orQueries.push({ phone: normalizedPhone });
  }
  if (rawDigits.length === 10) {
    orQueries.push({ phone: `+91${rawDigits}` });
    orQueries.push({ phone: rawDigits });
  }
  if (cleanId.startsWith('emp-')) {
    orQueries.push({ employeeId: cleanId.slice(4).toUpperCase() });
  } else {
    orQueries.push({ employeeId: `EMP-${cleanId.toUpperCase()}` });
  }

  // Admin ID / Username / Name prefix & domain resolution
  if (cleanId.startsWith('adm-') || cleanId.startsWith('adm_')) {
    const bare = cleanId.slice(4);
    orQueries.push({ employeeId: `ADM-${bare.toUpperCase()}` });
    orQueries.push({ employeeId: bare.toUpperCase() });
    orQueries.push({ username: bare });
    orQueries.push({ customId: `usr_adm_${bare}` });
    orQueries.push({ email: `${bare}@homestepin.com` });
    orQueries.push({ email: `${bare}@homestep.in` });
  } else {
    orQueries.push({ employeeId: `ADM-${cleanId.toUpperCase()}` });
    orQueries.push({ customId: `usr_adm_${cleanId}` });
  }

  // If user entered short name/username without @ or +, resolve to platform domain emails and match admin name
  if (!cleanId.includes('@') && !rawId.startsWith('+')) {
    const escaped = rawId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    orQueries.push({ email: `${cleanId}@homestepin.com` });
    orQueries.push({ email: `${cleanId}@homestep.in` });
    // Match admin by name case-insensitively
    orQueries.push({
      role: 'admin',
      name: { $regex: new RegExp(`^${escaped}$`, 'i') },
    });
    // Match admin by username case-insensitively
    orQueries.push({
      role: 'admin',
      username: { $regex: new RegExp(`^${escaped}$`, 'i') },
    });
  }

  const user = await User.findOne({
    $or: orQueries,
  }).select('+passwordHash');

  const userFound = Boolean(user);
  let passwordMatch = false;
  if (user && user.passwordHash && typeof user.passwordHash === 'string') {
    passwordMatch = await bcrypt.compare(password, user.passwordHash);
  }
  const roleValid = user ? (user.role === 'admin' || user.role === 'customer' || user.role === 'worker') : false;

  console.log(
    `[Auth Diagnostic] [${req.requestId || 'NO-REQ-ID'}] DB: "${mongoose.connection.name || 'unknown'}" | Collection: "${User.collection.name}" | User Lookup: ${userFound ? 'found' : 'not_found'} | Has Hash: ${Boolean(user?.passwordHash)} | Password Comparison: ${passwordMatch ? 'passed' : 'failed'} | Role: "${user?.role || 'none'}" | Admin Role: "${user?.adminRole || 'none'}" | Role Validation: ${roleValid ? 'passed' : 'failed'}`
  );

  if (!user || !passwordMatch) {
    return res.status(401).json({ error: 'Invalid credentials. Please check your details.' });
  }

  if (user.status === 'disabled' || user.status === 'suspended') {
    return res.status(403).json({ error: 'Your account has been deactivated. Contact support.' });
  }

  const expectedRole = req.body.expectedRole || req.query.expectedRole || req.headers['x-app-role'];
  if (expectedRole) {
    if (expectedRole === 'customer' && user.role === 'worker') {
      const msg = 'This account is registered as a HomeStepIn Partner. Please use HomeStepIn Partner to continue.';
      return res.status(403).json({
        error: msg,
        message: msg,
        code: 'ROLE_MISMATCH',
        role: user.role,
      });
    }
    if (expectedRole === 'worker' && user.role === 'customer') {
      const msg = 'This account is registered as a HomeStepIn customer. Please use HomeStepIn to continue.';
      return res.status(403).json({
        error: msg,
        message: msg,
        code: 'ROLE_MISMATCH',
        role: user.role,
      });
    }
    if ((expectedRole === 'customer' || expectedRole === 'worker') && user.role === 'admin') {
      const msg = 'Administrator accounts must sign in through the Admin Console.';
      return res.status(403).json({
        error: msg,
        message: msg,
        code: 'ROLE_MISMATCH',
        role: user.role,
      });
    }
  }

  // Server-side Email Verification Gate for Customer Accounts Only (Worker accounts are provisioned by Admin)
  if (user.role === 'customer') {
    if (!user.emailVerified) {
      return res.status(403).json({
        error: 'Please verify your email address before signing in. Check your inbox for the verification code.',
        code: 'EMAIL_NOT_VERIFIED',
        email: user.email,
        role: user.role,
      });
    }
  }

  user.lastLoginAt = new Date();
  await user.save();
  const token = generateToken(user);
  return res.json({
    token,
    user: {
      id: user.customId || user._id.toString(),
      _id: user._id.toString(),
      customId: user.customId || user._id.toString(),
      username: user.username || user.employeeId || '',
      name: user.name,
      email: user.email,
      phone: user.phone,
      employeeId: user.employeeId,
      role: user.role,
      adminRole: user.adminRole || (user.isSystemSuperAdmin ? 'SUPER_ADMIN' : 'BASIC_ADMIN'),
      isSystemSuperAdmin: Boolean(user.isSystemSuperAdmin),
      isProtected: Boolean(user.isProtected),
      status: user.status,
      kycStatus: user.kycStatus,
      emailVerified: Boolean(user.emailVerified),
      mustChangePassword: Boolean(user.mustChangePassword),
    },
  });
});

// Refresh Token Endpoint (Re-validates account active status in MongoDB)
app.post(['/api/auth/refresh', '/api/auth/refresh-token'], async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = req.body?.refreshToken || req.body?.token || (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null);
    if (!token) {
      return res.status(401).json({ error: 'Refresh token is required.', code: 'UNAUTHORIZED' });
    }

    let payload;
    try {
      payload = jwt.verify(token, JWT_SECRET);
    } catch (err) {
      try {
        payload = verifyRefresh(token);
      } catch (err2) {
        if (err && err.name === 'TokenExpiredError') {
          return res.status(401).json({ error: 'Refresh token expired.', code: 'TOKEN_EXPIRED' });
        }
        return res.status(401).json({ error: 'Invalid refresh token.', code: 'INVALID_TOKEN' });
      }
    }

    const userId = payload.sub || payload.id || payload._id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        code: 'ACCOUNT_NOT_FOUND',
        message: 'Your account no longer exists. Please log in again.',
        error: 'Your account no longer exists. Please log in again.',
      });
    }

    const conditions = [];
    if (/^[0-9a-fA-F]{24}$/.test(userId)) {
      conditions.push({ _id: userId });
    }
    conditions.push({ customId: userId });
    if (payload.customId && payload.customId !== userId) {
      conditions.push({ customId: payload.customId });
    }

    const user = await User.findOne({ $or: conditions });
    if (!user) {
      return res.status(401).json({
        success: false,
        code: 'ACCOUNT_NOT_FOUND',
        message: 'Your account no longer exists. Please log in again.',
        error: 'Your account no longer exists. Please log in again.',
      });
    }

    if (user.status === 'disabled' || user.status === 'suspended') {
      return res.status(401).json({
        success: false,
        code: 'ACCOUNT_BLOCKED',
        message: 'Your account has been deactivated or suspended.',
        error: 'Your account has been deactivated or suspended.',
      });
    }

    const tokenTv = payload.tv !== undefined ? payload.tv : payload.tokenVersion;
    if (typeof user.tokenVersion === 'number' && typeof tokenTv === 'number' && tokenTv !== user.tokenVersion) {
      return res.status(401).json({
        success: false,
        code: 'TOKEN_REVOKED',
        error: 'Session has been invalidated. Please log in again.',
      });
    }

    const newToken = generateToken(user);
    return res.json({
      success: true,
      token: newToken,
      user: {
        id: user.customId || user._id.toString(),
        _id: user._id.toString(),
        customId: user.customId || user._id.toString(),
        username: user.username || user.employeeId || '',
        name: user.name,
        email: user.email,
        phone: user.phone,
        employeeId: user.employeeId,
        role: user.role,
        status: user.status,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to refresh authentication token.' });
  }
});

// Verify OTP Challenge (Used for both signup verification and login 2FA)
app.post('/api/auth/verify-otp', authRateLimiter, async (req, res) => {
  try {
    const { challengeId, otp } = req.body;
    if (!challengeId || !otp) {
      return res.status(400).json({ error: 'Challenge ID and 6-digit verification code are required.', code: 'MISSING_FIELDS' });
    }

    const { challenge } = await verifyOtpChallenge({ challengeId, otp });

    if (challenge.purpose === 'signup_verification') {
      const pending = challenge.pendingUserData;
      let user = null;

      if (pending) {
        // Atomic race check
        const existing = await User.findOne({
          $or: [
            { email: challenge.email },
            ...(pending.phone ? [{ phone: pending.phone }] : []),
          ],
        });

        if (existing) {
          existing.status = 'active';
          existing.emailVerified = true;
          existing.lastLoginAt = new Date();
          await existing.save();
          user = existing;
        } else {
          const isWorker = pending.role === 'worker';
          const customId = isWorker ? `usr_work_${Date.now()}` : `usr_cust_${Date.now()}_${Math.floor(100 + Math.random() * 900)}`;
          const employeeId = isWorker ? (pending.employeeId || `EMP-W${Date.now().toString().slice(-6)}`) : undefined;
          const username = (employeeId || customId).toLowerCase().replace(/[^a-z0-9_-]/g, '');
          user = await User.create({
            customId,
            username,
            employeeId,
            name: pending.name,
            email: challenge.email,
            phone: pending.phone,
            passwordHash: pending.passwordHash,
            role: isWorker ? 'worker' : 'customer',
            status: 'active',
            emailVerified: true,
            kycStatus: isWorker ? 'pending' : undefined,
            services: isWorker ? (Array.isArray(pending.services) && pending.services.length ? pending.services : ['AC Service & Repair']) : undefined,
            serviceArea: isWorker ? (pending.serviceArea || 'Indiranagar, Bengaluru') : undefined,
            serviceRadiusKm: isWorker ? (Number(pending.serviceRadiusKm) || 15) : undefined,
            online: isWorker ? true : false,
            address: pending.address || null,
            addresses: pending.address
              ? [
                  {
                    id: `addr_${Date.now()}`,
                    label: 'Home',
                    address: pending.address.trim(),
                    formattedAddress: pending.address.trim(),
                    landmark: '',
                    isDefault: true,
                  },
                ]
              : [],
          });
        }
      } else {
        user = await User.findOne({ email: challenge.email });
        if (user) {
          user.status = 'active';
          user.emailVerified = true;
          user.lastLoginAt = new Date();
          await user.save();
        }
      }

      if (!user) {
        return res.status(400).json({ error: 'Registration user profile could not be completed.', code: 'REGISTRATION_NOT_FOUND' });
      }

      const token = generateToken(user);
      return res.status(200).json({
        success: true,
        message: 'Email verified successfully! Welcome to HomeStepIn.',
        token,
        user: {
          id: user.customId || user._id.toString(),
          _id: user._id.toString(),
          customId: user.customId || user._id.toString(),
          username: user.username || user.employeeId || '',
          name: user.name,
          email: user.email,
          phone: user.phone,
          employeeId: user.employeeId,
          role: user.role,
          adminRole: user.adminRole || (user.isSystemSuperAdmin ? 'SUPER_ADMIN' : 'BASIC_ADMIN'),
          isSystemSuperAdmin: Boolean(user.isSystemSuperAdmin),
          isProtected: Boolean(user.isProtected),
          status: user.status,
          kycStatus: user.kycStatus,
          emailVerified: true,
        },
      });
    }

    if (challenge.purpose === 'login_2fa') {
      const user = await User.findById(challenge.userId);
      if (!user) {
        return res.status(404).json({ error: 'User account not found.', code: 'USER_NOT_FOUND' });
      }
      if (user.status === 'disabled' || user.status === 'suspended') {
        return res.status(403).json({ error: 'Your account has been deactivated. Contact support.', code: 'ACCOUNT_DISABLED' });
      }

      user.lastLoginAt = new Date();
      user.emailVerified = true;
      await user.save();

      const token = generateToken(user);
      return res.status(200).json({
        success: true,
        message: 'Sign-in verified successfully.',
        token,
        user: {
          id: user.customId || user._id.toString(),
          _id: user._id.toString(),
          customId: user.customId || user._id.toString(),
          username: user.username || user.employeeId || '',
          name: user.name,
          email: user.email,
          phone: user.phone,
          employeeId: user.employeeId,
          role: user.role,
          adminRole: user.adminRole || (user.isSystemSuperAdmin ? 'SUPER_ADMIN' : 'BASIC_ADMIN'),
          isSystemSuperAdmin: Boolean(user.isSystemSuperAdmin),
          isProtected: Boolean(user.isProtected),
          status: user.status,
          kycStatus: user.kycStatus,
          emailVerified: true,
          mustChangePassword: Boolean(user.mustChangePassword),
        },
      });
    }

    return res.status(400).json({ error: 'Invalid challenge purpose.', code: 'INVALID_PURPOSE' });
  } catch (err) {
    if (err.code === 11000 || (err.message && err.message.includes('E11000'))) {
      const keyPattern = err.keyPattern || {};
      const msg = err.message || '';
      const isEmail = Boolean(keyPattern.email) || /email/i.test(msg);
      const isPhone = Boolean(keyPattern.phone) || /phone/i.test(msg);

      if (isEmail && isPhone) {
        return res.status(409).json({
          error: 'An account with this email and phone number already exists. Please sign in or recover your account.',
          code: 'DUPLICATE_EMAIL_AND_PHONE',
        });
      }
      if (isEmail) {
        return res.status(409).json({
          error: 'An account with this email already exists. Please sign in or recover your account.',
          code: 'DUPLICATE_EMAIL',
        });
      }
      if (isPhone) {
        return res.status(409).json({
          error: 'An account with this phone number already exists. Please sign in or recover your account.',
          code: 'DUPLICATE_PHONE',
        });
      }
      return res.status(409).json({
        error: 'An account with these details already exists. Please sign in or recover your account.',
        code: 'DUPLICATE_ACCOUNT',
      });
    }
    return res.status(err.status || 500).json({
      error: err.message || 'Verification failed. Please try again.',
      code: err.code || 'VERIFICATION_FAILED',
      remainingAttempts: err.remainingAttempts,
    });
  }
});

// Resend OTP Challenge Endpoint
app.post('/api/auth/resend-otp', authRateLimiter, async (req, res) => {
  try {
    const { challengeId } = req.body;
    if (!challengeId) {
      return res.status(400).json({ error: 'Challenge ID is required.', code: 'MISSING_CHALLENGE' });
    }

    const result = await resendOtpChallenge({ challengeId, ip: req.ip });
    return res.status(200).json({
      success: true,
      message: 'A fresh verification code was requested. Please check your inbox and Spam / Junk folder.',
      challengeId: result.challengeId,
      email: result.email,
      expiresInSeconds: result.expiresInSeconds,
      resendCooldownSeconds: result.resendCooldownSeconds,
      deliveryStatus: result.deliveryStatus || 'accepted',
      deliveryReceiptId: result.deliveryReceiptId || null,
    });
  } catch (err) {
    return res.status(err.status || 500).json({
      error: err.message || 'Failed to resend verification code.',
      code: err.code || 'RESEND_FAILED',
      waitSeconds: err.waitSeconds,
    });
  }
});

const passwordResetOtps = new Map();

function hashOtp(target, otp) {
  return crypto.createHmac('sha256', config.jwtAccessSecret)
    .update(`${target}:${otp}`)
    .digest('hex');
}

function base64Url(value) {
  return Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function deliverPasswordResetOtp(email, otp) {
  if (process.env.NODE_ENV === 'test') {
    return sendPasswordResetEmail({ to: email, otp, expiresInMinutes: 10 });
  }

  const eligibility = getEmailDeliveryEligibility(email);
  if (!eligibility.isConfigured) {
    if (!config.isProduction) {
      console.log(`[Development Mock] Password reset OTP for ${email} is: ${otp}`);
      return;
    }
    const error = new Error(eligibility.reason || 'Email delivery has not been configured.');
    error.code = 'EMAIL_NOT_CONFIGURED';
    throw error;
  }

  return sendPasswordResetEmail({ to: email, otp, expiresInMinutes: 10 });
}

// Helper: Validate and normalize Indian mobile numbers (+91XXXXXXXXXX or 10 digits)
function normalizeIndianPhoneNumber(rawPhone) {
  if (rawPhone === undefined || rawPhone === null) return null;
  const str = String(rawPhone).trim();
  const digitsOnly = str.replace(/\D/g, '');
  if (digitsOnly.length === 10 && /^[6-9]\d{9}$/.test(digitsOnly)) {
    return `+91${digitsOnly}`;
  }
  if (digitsOnly.length === 12 && digitsOnly.startsWith('91') && /^91[6-9]\d{9}$/.test(digitsOnly)) {
    return `+${digitsOnly}`;
  }
  if (digitsOnly.length === 11 && digitsOnly.startsWith('0') && /^0[6-9]\d{9}$/.test(digitsOnly)) {
    return `+91${digitsOnly.slice(1)}`;
  }
  return null;
}

// Helper: Validate email format
function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

// Public Registration & Email Delivery Configuration (Zero secrets exposed)
app.get(['/api/auth/registration-config', '/api/auth/email-eligibility'], (req, res) => {
  const resendStatus = resendService.validateResendConfig();
  return res.json({
    success: true,
    emailDelivery: {
      provider: 'resend',
      configured: resendStatus.configured,
      verifiedDomain: !resendStatus.isPlaceholder,
      senderAddress: resendStatus.senderEmail,
      notice: resendStatus.configured ? null : 'Resend API key is not configured.',
    },
  });
});



// Resend Verification Email or OTP
app.post(['/api/auth/resend-verification-email', '/api/auth/resend-verification-otp'], authRateLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || !isValidEmail(email)) {
      return res.status(200).json({
        success: true,
        message: 'If this email is registered and unverified, a new verification code has been sent.',
      });
    }
    const normalizedEmail = email.trim().toLowerCase();
    const user = await User.findOne({ email: normalizedEmail }).select('+otp.codeHash');

    if (!user) {
      return res.status(200).json({
        success: true,
        message: 'If this email is registered and unverified, a new verification code has been sent.',
      });
    }

    if (user.emailVerified) {
      return res.status(400).json({ error: 'This email address is already verified. You can sign in now.' });
    }

    // Resend 6-Digit Email Verification OTP via Resend
    const resendCheck = canResend(user);
    if (!resendCheck.canResend) {
      return res.status(429).json({
        success: false,
        error: `Please wait ${resendCheck.secondsRemaining} seconds before requesting a new code.`,
        code: 'RESEND_COOLDOWN_ACTIVE',
        resendCooldownSeconds: resendCheck.secondsRemaining,
      });
    }

    const plainOtp = await createOtpForUser(user, 'email_verification');
    try {
      if (user.role === 'worker') {
        await resendService.sendWorkerRegistrationOtp({ to: normalizedEmail, otp: plainOtp });
      } else {
        await resendService.sendCustomerRegistrationOtp({ to: normalizedEmail, otp: plainOtp });
      }
    } catch (emailErr) {
      console.warn('[Resend Verification OTP Email Warning]:', emailErr.message);
    }

    return res.status(200).json({
      success: true,
      requiresOtp: true,
      message: 'A new verification code has been sent to your email address.',
      expiresInSeconds: 300,
      resendCooldownSeconds: 60,
    });
  } catch (err) {
    console.error('[Resend Verification Error]:', err.message);
    return res.status(200).json({
      success: true,
      message: 'If this email is registered and unverified, a new verification code has been sent.',
    });
  }
});

// Legacy Send Registration OTP (Maintained for clean migration notice)
app.post('/api/auth/send-registration-otp', authRateLimiter, async (req, res) => {
  return res.status(200).json({
    success: true,
    message: 'HomeStepIn uses Resend Email Verification OTP.',
    requiresOtp: false,
  });
});

// Customer Public Registration
app.post(['/api/auth/register-customer', '/api/auth/register'], authRateLimiter, async (req, res) => {
  try {
    const { name, email, phone, password, confirmPassword, address } = req.body;

    // 1. Full Name Validation
    if (!name || typeof name !== 'string' || name.trim().length < 2) {
      return res.status(400).json({ error: 'Full Name is required and must be at least 2 characters.' });
    }
    if (name.trim().length > 80) {
      return res.status(400).json({ error: 'Full Name cannot exceed 80 characters.' });
    }

    // 2. Email Validation & Normalization
    if (!email || !isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address (e.g. name@example.com).' });
    }
    const normalizedEmail = email.trim().toLowerCase();

    // 3. Optional Phone Normalization (Contact field only; not required for authentication)
    let normalizedPhone = null;
    if (phone && String(phone).trim().length > 0) {
      normalizedPhone = normalizeIndianPhoneNumber(phone);
      if (!normalizedPhone) {
        return res.status(400).json({
          error: 'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.',
        });
      }
    }

    // 4. Server-Side Duplicate Email & Phone Validation (Parallel Execution)
    const [existingEmail, existingPhone] = await Promise.all([
      User.findOne({ email: normalizedEmail }).select('_id email role status').lean(),
      normalizedPhone ? User.findOne({ phone: normalizedPhone }).select('_id phone role status').lean() : null,
    ]);

    if (existingEmail) {
      if (existingEmail.status === 'disabled' || existingEmail.status === 'suspended') {
        return res.status(403).json({
          error: 'This account has been deactivated. Please contact HomeStepIn support.',
          code: 'ACCOUNT_DISABLED',
          field: 'email',
        });
      }
      if (existingEmail.role === 'worker') {
        return res.status(409).json({
          error: 'This email is already registered as a HomeStepIn Partner. Please sign in using the Partner App or use a different email.',
          code: 'ROLE_CONFLICT',
          field: 'email',
        });
      }
      return res.status(409).json({
        error: 'An account with this email already exists. Please sign in or recover your password.',
        code: 'DUPLICATE_EMAIL',
        field: 'email',
      });
    }

    if (existingPhone) {
      if (existingPhone.status === 'disabled' || existingPhone.status === 'suspended') {
        return res.status(403).json({
          error: 'This phone number is associated with a deactivated account. Please contact support.',
          code: 'ACCOUNT_DISABLED',
          field: 'phone',
        });
      }
      return res.status(409).json({
        error: 'An account with this phone number already exists. Please sign in or use a different phone number.',
        code: 'DUPLICATE_PHONE',
        field: 'phone',
      });
    }

    // 5. Password Validation
    if (!password || typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ error: 'Password is required and must be at least 6 characters long.' });
    }

    // 6. Confirm Password Validation
    if (confirmPassword !== undefined && confirmPassword !== null && password !== confirmPassword) {
      return res.status(400).json({ error: 'Passwords do not match. Please re-enter your password.' });
    }

    // Exclusive HomeStepIn Trichy Service Area Boundary Validation for Customer
    if (address && typeof address === 'string' && address.trim().length > 0) {
      const coverageCheck = await validateServiceLocation({ address: address.trim() });
      if (!coverageCheck.isServiceable) {
        await logOutOfAreaAttempt({
          type: 'REGISTRATION_ATTEMPT',
          userEmail: normalizedEmail,
          userPhone: normalizedPhone,
          userRole: 'customer',
          address: address.trim(),
          reason: OUT_OF_AREA_MESSAGE,
          ip: req.ip || req.headers['x-forwarded-for'],
          source: 'APP',
        });

        return res.status(422).json({
          error: OUT_OF_AREA_MESSAGE,
          message: OUT_OF_AREA_MESSAGE,
          code: 'OUT_OF_SERVICE_AREA',
        });
      }
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const customId = `usr_cust_${Date.now()}_${Math.floor(100 + Math.random() * 900)}`;
    const username = customId.toLowerCase();
    const newUser = await User.create({
      customId,
      username,
      name: name.trim(),
      email: normalizedEmail,
      phone: normalizedPhone || undefined,
      passwordHash,
      role: 'customer',
      status: 'active',
      emailVerified: false,
      authProvider: 'local',
      address: address ? address.trim() : null,
      addresses: address
        ? [
            {
              id: `addr_${Date.now()}`,
              label: 'Home',
              address: address.trim(),
              formattedAddress: address.trim(),
              landmark: '',
              isDefault: true,
            },
          ]
        : [],
    });

    // Generate and dispatch cryptographically secure 6-digit OTP via Resend
    const plainOtp = await createOtpForUser(newUser, 'email_verification');
    try {
      await resendService.sendCustomerRegistrationOtp({ to: normalizedEmail, otp: plainOtp });
    } catch (emailErr) {
      console.warn('[Registration OTP Resend Warning]:', emailErr.message);
    }

    return res.status(201).json({
      success: true,
      requiresVerification: true,
      requiresOtp: true,
      emailVerified: false,
      message: 'Account registered! A 6-digit verification code has been sent to your email. Please enter it to activate your account.',
      email: normalizedEmail,
      expiresInSeconds: 300,
      resendCooldownSeconds: 60,
      user: {
        id: newUser.customId || newUser._id.toString(),
        _id: newUser._id.toString(),
        customId: newUser.customId || newUser._id.toString(),
        username: newUser.username || '',
        name: newUser.name,
        email: newUser.email,
        phone: newUser.phone,
        role: 'customer',
        status: 'active',
        emailVerified: false,
        addresses: newUser.addresses,
      },
    });
  } catch (dbErr) {
    if (dbErr.code === 11000 || (dbErr.message && dbErr.message.includes('E11000'))) {
      const keyPattern = dbErr.keyPattern || {};
      const msg = dbErr.message || '';
      const indexMatch = msg.match(/index:\s+([a-zA-Z0-9_]+)/);
      const indexName = indexMatch ? indexMatch[1] : '';

      if (keyPattern.email || indexName.startsWith('email') || /index:\s*email/i.test(msg)) {
        return res.status(409).json({
          success: false,
          error: 'An account with this email already exists. Please sign in or recover your account.',
          message: 'An account with this email already exists. Please sign in or recover your account.',
          code: 'DUPLICATE_EMAIL',
          field: 'email',
        });
      }
      if (keyPattern.phone || indexName.startsWith('phone') || /index:\s*phone/i.test(msg)) {
        return res.status(409).json({
          success: false,
          error: 'An account with this phone number already exists. Please sign in or use a different phone number.',
          message: 'An account with this phone number already exists. Please sign in or use a different phone number.',
          code: 'DUPLICATE_PHONE',
          field: 'phone',
        });
      }
      if (keyPattern.username || indexName.startsWith('username') || /index:\s*username/i.test(msg)) {
        return res.status(409).json({
          success: false,
          error: 'An account with this username already exists.',
          message: 'An account with this username already exists.',
          code: 'DUPLICATE_USERNAME',
          field: 'username',
        });
      }
      if (keyPattern.employeeId || indexName.startsWith('employeeId') || /index:\s*employeeId/i.test(msg)) {
        return res.status(409).json({
          success: false,
          error: 'A technician or partner with this Employee ID is already registered.',
          message: 'A technician or partner with this Employee ID is already registered.',
          code: 'DUPLICATE_EMPLOYEE_ID',
          field: 'employeeId',
        });
      }
      const collidedField = Object.keys(keyPattern)[0] || 'credentials';
      return res.status(409).json({
        success: false,
        error: `An account with this ${collidedField} already exists.`,
        message: `An account with this ${collidedField} already exists.`,
        code: 'DUPLICATE_ACCOUNT',
        field: collidedField,
      });
    }
    console.error('[Customer Registration Error]:', dbErr.message || dbErr);
    return res.status(dbErr.status || 500).json({
      success: false,
      error: dbErr.message || 'Unable to complete registration. Please try again.',
      message: dbErr.message || 'Unable to complete registration. Please try again.',
      code: dbErr.code || 'REGISTRATION_ERROR',
      field: null,
    });
  }
});

// Customer Email OTP Verification (activates account after registration)
app.post('/api/auth/verify-customer-otp', authRateLimiter, async (req, res) => {
  try {
    const { email, otp } = req.body;

    if (!email || !otp) {
      return res.status(400).json({ error: 'Email and verification code are required.', code: 'MISSING_FIELDS' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const cleanOtp = String(otp).trim().replace(/\D/g, '');

    if (cleanOtp.length !== 6) {
      return res.status(400).json({ error: 'Please enter the complete 6-digit verification code.', code: 'INVALID_OTP_FORMAT' });
    }

    // Load customer user with OTP hash (select: false field)
    const user = await User.findOne({ email: normalizedEmail, role: 'customer' }).select('+otp.codeHash +refreshTokens');

    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired verification code. Please request a new one.', code: 'INVALID_OTP' });
    }

    if (user.emailVerified) {
      return res.status(400).json({ error: 'This email is already verified. You can sign in now.', code: 'ALREADY_VERIFIED' });
    }

    const result = await verifyOtpForUser(user, cleanOtp, 'email_verification');

    if (!result.success) {
      return res.status(400).json({
        error: result.error,
        code: 'INVALID_OTP',
        attemptsRemaining: result.attemptsRemaining,
      });
    }

    // OTP verified — activate account
    user.emailVerified = true;
    user.status = 'active';
    user.lastLoginAt = new Date();
    await user.save();

    const token = generateToken(user);
    return res.status(200).json({
      success: true,
      message: 'Email verified successfully! Welcome to HomeStepIn.',
      token,
      user: {
        id: user.customId || user._id.toString(),
        _id: user._id.toString(),
        customId: user.customId || user._id.toString(),
        username: user.username || '',
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        status: user.status,
        emailVerified: true,
        addresses: user.addresses,
      },
    });
  } catch (err) {
    console.error('[Customer OTP Verification Error]:', err.message);
    return res.status(500).json({ error: 'Verification failed. Please try again.', code: 'VERIFICATION_ERROR' });
  }
});

// Partner / Provider Public Registration Disabled
// Per HomeStepIn business rules, partner accounts are provisioned exclusively by authorized Admin users.
app.post(['/api/auth/register-worker', '/api/auth/register-provider'], authRateLimiter, async (req, res) => {
  return res.status(403).json({
    success: false,
    error: 'Partner self-registration is disabled. Partner accounts are provisioned exclusively by HomeStepIn Administration.',
    code: 'WORKER_REGISTRATION_DISABLED',
  });
});

// Forgot Password Recovery Request (Zero-Knowledge Anti-Enumeration — Customer & Worker supported)
app.post('/api/auth/forgot-password', authRateLimiter, async (req, res) => {
  try {
    const rawIdentifier = req.body.email || req.body.identifier;
    if (!rawIdentifier || typeof rawIdentifier !== 'string' || !rawIdentifier.trim()) {
      return res.status(400).json({ error: 'Please enter your registered email address or Customer ID.' });
    }

    // Zero-Knowledge Uniform Response: identical payload regardless of account existence, status, or role
    const uniformResponse = {
      success: true,
      requiresOtp: true,
      message: 'If an account matching this identifier exists and is verified, a 6-digit password reset code has been sent to the registered email address.',
      expiresInSeconds: 300,
      resendCooldownSeconds: 60,
    };

    const cleanInput = rawIdentifier.trim();
    let query;
    if (cleanInput.includes('@')) {
      query = { email: cleanInput.toLowerCase() };
    } else {
      query = {
        $or: [
          { customId: cleanInput.toUpperCase() },
          { customId: cleanInput },
          { phone: cleanInput },
        ],
      };
    }

    const user = await User.findOne(query).select('+otp.codeHash');

    // Security Gate 1: Non-existent account -> Return uniform response without generating OTP or sending email
    if (!user) {
      return res.status(200).json(uniformResponse);
    }

    // Security Gate 2: Only customer, worker, and admin roles supported
    if (user.role !== 'customer' && user.role !== 'worker' && user.role !== 'admin') {
      return res.status(200).json(uniformResponse);
    }

    // Security Gate 3: Unverified customer/admin accounts cannot reset password (must verify email first)
    if (user.role !== 'worker' && !user.emailVerified) {
      console.log(`[Forgot Password] Refusing reset OTP for unverified account: ${user.email}`);
      return res.status(200).json(uniformResponse);
    }

    // Security Gate 4: Suspended or disabled accounts
    if (user.status === 'disabled' || user.status === 'suspended') {
      return res.status(200).json(uniformResponse);
    }

    // Security Gate 5: Resend cooldown check
    const resendCheck = canResend(user);
    if (!resendCheck.canResend) {
      // Return uniform response with the actual remaining cooldown seconds so the client UI timer stays accurate
      return res.status(200).json({
        ...uniformResponse,
        resendCooldownSeconds: resendCheck.secondsRemaining,
      });
    }

    // Strict Delivery Rule: Send ONLY to email registered in MongoDB
    const targetEmail = user.email.toLowerCase();
    const isWorker = user.role === 'worker';
    const plainOtp = await createOtpForUser(user, isWorker ? 'worker_password_reset' : 'password_reset');

    try {
      if (isWorker) {
        await resendService.sendWorkerPasswordResetOtp({ to: targetEmail, otp: plainOtp });
      } else {
        await resendService.sendCustomerPasswordResetOtp({ to: targetEmail, otp: plainOtp });
      }
    } catch (emailErr) {
      console.error('[Forgot Password Email Delivery Failed]:', emailErr.message);
      try {
        user.otp = undefined;
        await user.save();
      } catch (_) {}
      return res.status(502).json({
        success: false,
        error: 'Unable to deliver verification email at this time. Please try again shortly.',
        code: 'EMAIL_DELIVERY_FAILED',
      });
    }

    return res.status(200).json(uniformResponse);
  } catch (err) {
    console.error('[Forgot Password Error]:', err.message);
    return res.status(500).json({ error: 'Unable to process your request. Please try again.' });
  }
});

// Dedicated Worker Forgot Password Request (Zero-Knowledge Anti-Enumeration — Resend Six-Digit OTP)
app.post('/api/auth/worker/forgot-password', authRateLimiter, async (req, res) => {
  try {
    const identifier = req.body.email || req.body.identifier;
    if (!identifier || typeof identifier !== 'string' || !identifier.trim()) {
      return res.status(400).json({ error: 'Please enter your registered partner email address.' });
    }

    const uniformResponse = {
      success: true,
      requiresOtp: true,
      message: 'If a partner account with this email exists, a password reset code has been sent.',
      expiresInSeconds: 300,
      resendCooldownSeconds: 60,
    };

    const cleanEmail = identifier.trim().toLowerCase();
    const user = await User.findOne({ email: cleanEmail, role: 'worker' }).select('+otp.codeHash');

    // Anti-enumeration: generic success response
    if (!user) {
      return res.status(200).json(uniformResponse);
    }

    if (user.status === 'disabled' || user.status === 'suspended') {
      return res.status(200).json(uniformResponse);
    }

    const resendCheck = canResend(user);
    if (!resendCheck.canResend) {
      return res.status(429).json({
        success: false,
        error: `Please wait ${resendCheck.secondsRemaining} seconds before requesting another reset code.`,
        code: 'RESEND_COOLDOWN_ACTIVE',
        resendCooldownSeconds: resendCheck.secondsRemaining,
      });
    }

    const plainOtp = await createOtpForUser(user, 'worker_password_reset');
    try {
      await resendService.sendWorkerPasswordResetOtp({ to: cleanEmail, otp: plainOtp });
    } catch (emailErr) {
      console.error('[Worker Forgot Password Email Delivery Failed]:', emailErr.message);
      try {
        user.otp = undefined;
        await user.save();
      } catch (_) {}
      return res.status(502).json({
        success: false,
        error: 'Unable to deliver partner verification email at this time. Please try again shortly.',
        code: 'EMAIL_DELIVERY_FAILED',
      });
    }

    return res.status(200).json(uniformResponse);
  } catch (err) {
    console.error('[Worker Forgot Password Error]:', err.message);
    return res.status(500).json({ error: 'Unable to process your request. Please try again.' });
  }
});

// Dedicated Worker Verify Reset OTP & Update Password
app.post(['/api/auth/worker/verify-reset-otp', '/api/auth/worker/reset-password'], authRateLimiter, async (req, res) => {
  try {
    if (req.body.firebaseIdToken || req.body.idToken) {
      return res.status(400).json({
        error: 'Firebase password reset is deprecated and removed. Please use the 6-digit verification code sent to your email.',
        code: 'FIREBASE_RESET_DEPRECATED',
      });
    }

    const { email, identifier, otp, newPassword, confirmPassword } = req.body;
    const targetEmail = email || identifier;

    if (!targetEmail || !otp || !newPassword) {
      return res.status(400).json({ error: 'Email, verification code and new password are required.', code: 'MISSING_FIELDS' });
    }

    const normalizedEmail = String(targetEmail).trim().toLowerCase();
    const cleanOtp = String(otp).trim().replace(/\D/g, '');

    if (cleanOtp.length !== 6) {
      return res.status(400).json({ error: 'Please enter the complete 6-digit verification code.', code: 'INVALID_OTP_FORMAT' });
    }

    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters long.', code: 'WEAK_PASSWORD' });
    }

    if (confirmPassword !== undefined && newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'Passwords do not match.', code: 'PASSWORD_MISMATCH' });
    }

    const user = await User.findOne({ email: normalizedEmail, role: 'worker' }).select('+otp.codeHash +passwordHash +refreshTokens');

    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired verification code. Please request a new one.', code: 'INVALID_OTP' });
    }

    if (user.status === 'disabled' || user.status === 'suspended') {
      return res.status(403).json({ error: 'This partner account is inactive or suspended. Please contact operations support.', code: 'ACCOUNT_DISABLED' });
    }

    const result = await verifyOtpForUser(user, cleanOtp, 'worker_password_reset');

    if (!result.success) {
      return res.status(400).json({
        error: result.error,
        code: 'INVALID_OTP',
        attemptsRemaining: result.attemptsRemaining,
      });
    }

    // Update password and revoke all existing sessions (refreshTokens)
    user.passwordHash = await bcrypt.hash(String(newPassword), 12);
    user.refreshTokens = [];
    user.mustChangePassword = false;
    await user.save();

    if (user.customId) userLookupCache.delete(String(user.customId).toLowerCase());
    if (user.email) userLookupCache.delete(String(user.email).toLowerCase());
    userLookupCache.delete(user._id.toString());

    return res.status(200).json({
      success: true,
      message: 'Partner password updated successfully. You can now sign in with your new password.',
    });
  } catch (err) {
    console.error('[Worker Reset Password Error]:', err.message);
    return res.status(500).json({ error: 'Unable to reset partner password. Please try again.', code: 'RESET_ERROR' });
  }
});

// Verify Password Reset OTP and set new password
app.post(['/api/auth/verify-reset-otp', '/api/auth/reset-password'], authRateLimiter, async (req, res) => {
  try {
    if (req.body.firebaseIdToken || req.body.idToken) {
      return res.status(400).json({
        error: 'Firebase password reset is deprecated and removed. Please use the 6-digit verification code sent to your email.',
        code: 'FIREBASE_RESET_DEPRECATED',
      });
    }

    const { email, identifier, otp, newPassword, confirmPassword } = req.body;
    const targetEmail = email || identifier;

    // OTP-based Password Reset
    if (!targetEmail || !otp || !newPassword) {
      return res.status(400).json({ error: 'Email, verification code and new password are required.', code: 'MISSING_FIELDS' });
    }

    const normalizedEmail = String(targetEmail).trim().toLowerCase();
    const cleanOtp = String(otp).trim().replace(/\D/g, '');

    if (cleanOtp.length !== 6) {
      return res.status(400).json({ error: 'Please enter the complete 6-digit verification code.', code: 'INVALID_OTP_FORMAT' });
    }

    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters long.', code: 'WEAK_PASSWORD' });
    }

    if (confirmPassword !== undefined && newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'Passwords do not match.', code: 'PASSWORD_MISMATCH' });
    }

    let userQuery;
    if (normalizedEmail.includes('@')) {
      userQuery = { email: normalizedEmail, role: { $in: ['customer', 'worker', 'admin'] } };
    } else {
      userQuery = {
        $or: [
          { customId: normalizedEmail.toUpperCase() },
          { customId: normalizedEmail },
          { phone: normalizedEmail },
        ],
        role: { $in: ['customer', 'worker', 'admin'] },
      };
    }

    const user = await User.findOne(userQuery).select('+otp.codeHash +passwordHash +refreshTokens');

    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired verification code. Please request a new one.', code: 'INVALID_OTP' });
    }

    if (user.role !== 'worker' && !user.emailVerified) {
      return res.status(400).json({
        error: 'Password reset is only permitted for verified accounts. Please verify your email first.',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }

    if (user.status === 'disabled' || user.status === 'suspended') {
      return res.status(403).json({ error: 'Your account is deactivated or suspended. Please contact support.', code: 'ACCOUNT_DISABLED' });
    }

    const otpPurpose = user.role === 'worker' ? 'worker_password_reset' : 'password_reset';
    const result = await verifyOtpForUser(user, cleanOtp, otpPurpose);

    if (!result.success) {
      return res.status(400).json({
        error: result.error,
        code: 'INVALID_OTP',
        attemptsRemaining: result.attemptsRemaining,
      });
    }

    // Update password and revoke all existing sessions (refreshTokens)
    user.passwordHash = await bcrypt.hash(String(newPassword), 12);
    user.refreshTokens = [];
    user.mustChangePassword = false;
    await user.save();

    // Invalidate user lookup cache
    if (user.customId) userLookupCache.delete(String(user.customId).toLowerCase());
    if (user.email) userLookupCache.delete(String(user.email).toLowerCase());
    userLookupCache.delete(user._id.toString());

    return res.status(200).json({
      success: true,
      message: 'Password updated successfully. Please sign in with your new password.',
    });
  } catch (err) {
    console.error('[Verify Reset OTP Error]:', err.message);
    return res.status(500).json({ error: 'Failed to reset password. Please try again.', code: 'RESET_ERROR' });
  }
});

// Authenticated Password Change (Used for initial login password change and security updates)
app.post('/api/auth/change-password', authRequired, async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ error: 'New password is required and must be at least 8 characters long.' });
    }
    if (confirmPassword !== undefined && newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'New password and confirmation do not match.' });
    }

    const authIdentifier = req.auth.sub || req.auth.id || req.auth.customId;
    const baseUser = await findUserByIdOrIdentifier(authIdentifier);
    if (!baseUser) {
      return res.status(404).json({ error: 'User account not found.' });
    }

    const user = await User.findById(baseUser._id).select('+passwordHash');
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    // If currentPassword is provided, verify it
    if (currentPassword) {
      const match = await bcrypt.compare(currentPassword, user.passwordHash);
      if (!match) {
        return res.status(401).json({ error: 'Current password does not match.' });
      }
    } else if (!user.mustChangePassword) {
      return res.status(400).json({ error: 'Current password is required.' });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 10);
    user.mustChangePassword = false;
    user.refreshTokens = [];
    await user.save();

    // Invalidate user lookup cache
    if (user.customId) userLookupCache.delete(String(user.customId).toLowerCase());
    if (user.email) userLookupCache.delete(String(user.email).toLowerCase());
    userLookupCache.delete(user._id.toString());

    return res.json({
      success: true,
      message: 'Password changed successfully. You may continue to the platform.',
      mustChangePassword: false,
    });
  } catch (err) {
    console.error('[Change Password Error]:', err.message);
    return res.status(500).json({ error: 'Failed to update password.' });
  }
});

// Current User Profile
app.get('/api/auth/me', authRequired, async (req, res) => {
  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (!user) return res.status(404).json({ error: 'User not found.' });

  const primaryAddress = getCustomerPrimaryAddress(user);

  return res.json({
    user: {
      id: user.customId || user._id.toString(),
      _id: user._id.toString(),
      customId: user.customId || user._id.toString(),
      username: user.username || user.employeeId || '',
      name: user.name,
      email: user.email,
      phone: user.phone,
      employeeId: user.employeeId,
      role: user.role,
      status: user.status,
      kycStatus: user.kycStatus,
      mustChangePassword: Boolean(user.mustChangePassword),
      address: formatCustomerAddress(primaryAddress) || user.address || null,
      primaryAddress,
      addresses: user.addresses || [],
    },
  });
});

// ── 2. SERVICES & CATEGORIES CATALOG WITH PERFORMANCE CACHE ───────────
const catalogCache = {
  services: null,
  servicesExp: 0,
  categories: null,
  categoriesExp: 0,
  banners: null,
  bannersExp: 0,
};

function invalidateCatalogCache(broadcast = true) {
  catalogCache.services = null;
  catalogCache.servicesExp = 0;
  catalogCache.categories = null;
  catalogCache.categoriesExp = 0;
  catalogCache.banners = null;
  catalogCache.bannersExp = 0;
  if (typeof serviceCatalogCache !== 'undefined' && serviceCatalogCache.clear) {
    serviceCatalogCache.clear();
  }
  serviceCatalogLoadedAt = 0;
  if (broadcast) {
    sharedState.publishCacheInvalidation('catalog').catch(() => {});
  }
}

app.get('/api/services', async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60');
  const now = Date.now();
  if (catalogCache.services && now < catalogCache.servicesExp) {
    return res.json(catalogCache.services);
  }

  const services = await Service.find({
    active: { $ne: false },
    is_visible: { $ne: false },
  }).sort({ displayOrder: 1, createdAt: 1 }).lean();

  const ratingsMap = await computeAuthoritativeServiceRatingsMap(services);
  const warrantyCfg = await warrantyService.getOrCreateWarrantyConfig();

  const formatted = {
    services: services.map(s => {
      const stats = ratingsMap.get(s._id.toString()) || { ratingAvg: null, ratingCount: 0 };
      const svcPolicy = warrantyService.resolvePolicyFromConfig(warrantyCfg, s.name, s.category);
      return {
      _id: s._id.toString(),
      id: s.customId || s.slug || s._id.toString(),
      customId: s.customId,
      name: s.name,
      shortName: s.shortName || s.name,
      category: s.category,
      icon: s.icon,
      image: s.image || s.imageUrl || (s.images && s.images[0]) || '',
      imageUrl: s.imageUrl || s.image || (s.images && s.images[0]) || '',
      imagePublicId: s.imagePublicId || s.cloudinaryPublicId || '',
      cloudinaryPublicId: s.cloudinaryPublicId || s.imagePublicId || '',
      images: s.images || [],
      priceStart: s.priceStart || `₹${s.finalPrice || s.priceNum || 0}`,
      priceText: s.priceStart || `₹${s.finalPrice || s.priceNum || 0}`,
      price: s.finalPrice || s.priceNum || 0,
      priceNum: s.priceNum || s.finalPrice || 0,
      discount: s.discount || 0,
      finalPrice: s.finalPrice || s.priceNum || 0,
      deepInspectionExtra: typeof s.deepInspectionExtra === 'number' ? s.deepInspectionExtra : 300,
      packages: Array.isArray(s.packages) ? s.packages : [],
      priceUnit: s.priceUnit || 'per service',
      minCharge: s.minCharge || 0,
      badge: s.badge || (s.popular ? 'POPULAR' : 'PRO'),
      popular: Boolean(s.popular),
      featured: Boolean(s.featured),
      duration: s.duration,
      durationMinutes: s.durationMinutes || 45,
      rating: stats.ratingAvg,
      ratingAvg: stats.ratingAvg,
      ratingCount: stats.ratingCount,
      reviewsCount: stats.ratingCount,
      description: s.description,
      detailedDescription: s.detailedDescription || s.description,
      highlights: s.highlights || [],
      features: s.features || [],
      included: s.inclusions && s.inclusions.length ? s.inclusions : ['Professional diagnostic', 'Standard service & cleanup', 'Genuine components warranty'],
      inclusions: s.inclusions || [],
      excluded: s.exclusions && s.exclusions.length ? s.exclusions : ['Major spare parts replacements', 'Unapproved electrical rewiring'],
      exclusions: s.exclusions || [],
      instructions: s.instructions || '',
      requirements: s.requirements || '',
      displayOrder: s.displayOrder || 0,
      createdAt: s.createdAt || new Date().toISOString(),
      updatedAt: s.updatedAt || s.createdAt || new Date().toISOString(),
      version: typeof s.__v === 'number' ? s.__v : 1,
      warrantyEnabled: Boolean(svcPolicy.enabled),
      warrantyDays: Number(svcPolicy.warrantyDays || 0),
      guaranteePeriodDays: Number(svcPolicy.warrantyDays || 0),
      guaranteeSource: svcPolicy.guaranteeSource || 'GLOBAL',
    };
    }),
  };

  catalogCache.services = formatted;
  catalogCache.servicesExp = now + 60000;
  return res.json(formatted);
});

app.get('/api/categories', async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60');
  const now = Date.now();
  if (catalogCache.categories && now < catalogCache.categoriesExp) {
    return res.json(catalogCache.categories);
  }

  const dbCategories = await Category.find({ active: { $ne: false } }).sort({ sortOrder: 1, name: 1 }).lean();
  const visibleServices = await Service.find({ active: { $ne: false }, is_visible: { $ne: false } }).lean();
  const visibleCatNames = new Set(visibleServices.map(s => s.category).filter(Boolean));

  const catMap = new Map();
  for (const cat of dbCategories) {
    catMap.set(cat.name.toLowerCase(), {
      _id: cat._id?.toString(),
      name: cat.name,
      slug: cat.slug,
      description: cat.description || '',
      sortOrder: cat.sortOrder || 0,
    });
  }
  for (const name of visibleCatNames) {
    if (!catMap.has(name.toLowerCase())) {
      catMap.set(name.toLowerCase(), {
        name,
        slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'category',
        description: '',
        sortOrder: catMap.size + 1,
      });
    }
  }

  const result = {
    categories: Array.from(catMap.values()),
  };

  catalogCache.categories = result;
  catalogCache.categoriesExp = now + 60000;
  return res.json(result);
});

// ── 3. CUSTOMER DOMAIN ────────────────────────────────────────────────

// 1. Customer Home Dashboard
app.get('/api/customer/home', authRequired, requireRoles('customer'), async (req, res) => {
  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (!user) return res.status(404).json({ error: 'User not found.' });

  const customerBookings = await Booking.find({
    $or: [{ customerId: req.auth.sub }, { customer: user._id }],
  }).sort({ createdAt: -1 }).limit(10);

  const activeBookingRaw = customerBookings.find(
    b => !['Completed', 'CANCELLED', 'PAYMENT_SETTLED', 'DISPUTED'].includes(b.status)
  ) || null;

  const activeBooking = activeBookingRaw ? formatBooking(activeBookingRaw) : null;
  const recentBookings = customerBookings.slice(0, 3).map(formatBooking);

  const services = await Service.find({
    active: { $ne: false },
    is_visible: { $ne: false },
  }).sort({ displayOrder: 1, createdAt: 1 }).lean();
  const categories = Array.from(new Set(services.map(s => s.category)));

  const popularServices = services.slice(0, 6).map(s => ({
    id: s.customId || s._id.toString(),
    name: s.name,
    category: s.category,
    price: s.priceStart,
    priceNum: s.priceNum,
    duration: s.duration || '60 mins',
    rating: s.ratingAvg,
    reviewsCount: s.ratingCount,
    description: s.description,
  }));

  const unreadNotificationsCount = await Notification.countDocuments({
    recipientId: req.auth.sub,
    read: false,
  });

  return res.json({
    activeBooking,
    categories,
    popularServices,
    recentBookings,
    savedAddresses: user.addresses || [],
    unreadNotificationsCount,
  });
});

// 2. Saved Addresses (CRUD) & Canonical Location Management
const CITY_REFERENCE_POINTS = [
  { names: ['bengaluru', 'bangalore'], lat: 12.9716, lng: 77.5946, maxRadiusKm: 120 },
  { names: ['tiruchirappalli', 'trichy'], lat: 10.7905, lng: 78.7047, maxRadiusKm: 100 },
  { names: ['chennai', 'madras'], lat: 13.0827, lng: 80.2707, maxRadiusKm: 100 },
  { names: ['hyderabad', 'secunderabad'], lat: 17.3850, lng: 78.4867, maxRadiusKm: 120 },
  { names: ['mumbai', 'navi mumbai', 'thane', 'pune'], lat: 19.0760, lng: 72.8777, maxRadiusKm: 180 },
  { names: ['delhi', 'new delhi', 'noida', 'gurgaon', 'gurugram', 'ghaziabad', 'faridabad'], lat: 28.6139, lng: 77.2090, maxRadiusKm: 120 },
  { names: ['kolkata', 'calcutta'], lat: 22.5726, lng: 88.3639, maxRadiusKm: 100 },
  { names: ['kochi', 'cochin', 'ernakulam'], lat: 9.9312, lng: 76.2673, maxRadiusKm: 100 },
  { names: ['coimbatore'], lat: 11.0168, lng: 76.9558, maxRadiusKm: 100 },
  { names: ['madurai'], lat: 9.9252, lng: 78.1198, maxRadiusKm: 100 },
  { names: ['mysuru', 'mysore'], lat: 12.2958, lng: 76.6394, maxRadiusKm: 100 },
];

function calculateHaversineDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function validateAddressCoordinatesMatch(addressText, cityText, stateText, lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || isNaN(lat) || isNaN(lng)) return true;
  const combinedText = `${addressText || ''} ${cityText || ''} ${stateText || ''}`.toLowerCase();

  for (const ref of CITY_REFERENCE_POINTS) {
    const mentionsCity = ref.names.some(name => combinedText.includes(name));
    if (mentionsCity) {
      const distKm = calculateHaversineDistanceKm(lat, lng, ref.lat, ref.lng);
      if (distKm > ref.maxRadiusKm) {
        return false; // Mismatch detected (e.g. Bengaluru address with Trichy coordinates)
      }
    }
  }
  return true;
}

async function handleGetAddresses(req, res) {
  const user = await findUserByIdOrIdentifier(req.auth.sub);
  const addresses = (user && user.addresses) || [];
  const primaryAddress = getCustomerPrimaryAddress(user);
  return res.json({ addresses, primaryAddress, defaultAddress: primaryAddress });
}

async function handleAddAddress(req, res) {
  const {
    label,
    address,
    line1,
    street,
    house,
    houseNumber,
    floor,
    landmark,
    area,
    city,
    state,
    pincode,
    postalCode,
    lat,
    lng,
    latitude,
    longitude,
    accuracy,
    source,
    mobileNumber,
    isDefault,
  } = req.body;

  const cleanHouse = (houseNumber || house || (address ? address.split(',')[0] : '')).toString().trim();
  if (!cleanHouse) {
    return res.status(400).json({ error: 'House / Door / Flat number is required for service address.', code: 'HOUSE_NUMBER_REQUIRED' });
  }
  const cleanStreet = street || line1 || '';
  const cleanArea = area || '';
  const cleanCity = city || '';
  const cleanState = state || '';
  const cleanPincode = (pincode || postalCode || '').toString().trim();
  const cleanLandmark = landmark ? String(landmark).trim() : '';
  const landmarkStr = cleanLandmark.toLowerCase().startsWith('near ') ? cleanLandmark : (cleanLandmark ? `Near ${cleanLandmark}` : '');
  const fullAddress = address || [cleanHouse, cleanStreet, landmarkStr, cleanArea, cleanCity, cleanState, cleanPincode].filter(Boolean).join(', ');
  if (!fullAddress) return res.status(400).json({ error: 'Address details are required.', code: 'ADDRESS_REQUIRED' });

  const rawLat = latitude !== undefined ? latitude : lat;
  const rawLng = longitude !== undefined ? longitude : lng;

  const finalLat = Number(rawLat);
  const finalLng = Number(rawLng);

  if (
    rawLat === undefined || rawLng === undefined ||
    isNaN(finalLat) || isNaN(finalLng) ||
    finalLat < -90 || finalLat > 90 ||
    finalLng < -180 || finalLng > 180 ||
    (finalLat === 0 && finalLng === 0)
  ) {
    return res.status(400).json({
      error: 'Valid GPS coordinates (latitude and longitude) are required for service address.',
      code: 'INVALID_COORDINATES',
    });
  }

  // Address vs GPS Coordinate Consistency Check (Part K)
  const isConsistent = validateAddressCoordinatesMatch(fullAddress, cleanCity, cleanState, finalLat, finalLng);
  if (!isConsistent) {
    return res.status(400).json({
      error: 'Location details do not match. Please confirm your location again.',
      code: 'LOCATION_MISMATCH',
    });
  }

  // Exclusive HomeStepIn Trichy Service Area Boundary Validation
  const coverageCheck = await validateServiceLocation({
    latitude: finalLat,
    longitude: finalLng,
    address: fullAddress,
    city: cleanCity,
    state: cleanState,
    pincode: cleanPincode,
  });

  if (!coverageCheck.isServiceable) {
    await logOutOfAreaAttempt({
      type: 'ADDRESS_CREATION_ATTEMPT',
      userId: req.auth.sub,
      userRole: req.auth.role || 'customer',
      address: fullAddress,
      city: cleanCity,
      state: cleanState,
      pincode: cleanPincode,
      latitude: finalLat,
      longitude: finalLng,
      reason: OUT_OF_AREA_MESSAGE,
      ip: req.ip || req.headers['x-forwarded-for'],
      source: source || 'APP',
    });

    return res.status(422).json({
      error: OUT_OF_AREA_MESSAGE,
      message: OUT_OF_AREA_MESSAGE,
      code: 'OUT_OF_SERVICE_AREA',
    });
  }

  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (!user.addresses) user.addresses = [];

  if (!cleanPincode) {
    return res.status(400).json({ error: 'Pincode is required.', code: 'PINCODE_REQUIRED' });
  }

  const newAddress = {
    id: `addr_${Date.now()}_${Math.floor(100 + Math.random() * 900)}`,
    label: label || 'Home',
    address: fullAddress.trim(),
    formattedAddress: fullAddress.trim(),
    line1: cleanStreet || fullAddress,
    street: cleanStreet,
    house: cleanHouse,
    houseNumber: cleanHouse,
    floor: floor || '',
    area: cleanArea || (fullAddress.includes(',') ? fullAddress.split(',')[0].trim() : ''),
    locality: cleanArea,
    landmark: cleanLandmark,
    city: cleanCity || (fullAddress.includes(',') ? fullAddress.split(',').slice(-2, -1)[0].trim() : ''),
    state: cleanState,
    pincode: cleanPincode,
    country: 'India',
    mobileNumber: mobileNumber || user.phone || '',
    latitude: finalLat,
    longitude: finalLng,
    accuracy: accuracy !== undefined ? Number(accuracy) : 10,
    source: source || 'GPS',
    confirmedAt: new Date(),
    isDefault: user.addresses.length === 0 ? true : Boolean(isDefault),
  };

  if (newAddress.isDefault) {
    user.addresses.forEach(a => (a.isDefault = false));
  }

  user.addresses.push(newAddress);

  // Sync top-level user.address
  const defaultAddr = user.addresses.find(a => a.isDefault) || user.addresses[0];
  if (defaultAddr) {
    user.address = formatCustomerAddress(defaultAddr) || defaultAddr.address;
  }

  await user.save();

  return res.status(201).json({
    success: true,
    address: newAddress,
    primaryAddress: defaultAddr,
    defaultAddress: defaultAddr,
    addresses: user.addresses,
  });
}

async function handleUpdateAddress(req, res) {
  const { id } = req.params;
  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (!user || !user.addresses) return res.status(404).json({ error: 'Address not found.' });

  const addr = user.addresses.find(a => a.id === id);
  if (!addr) return res.status(404).json({ error: 'Address not found.' });

  if (req.body.label) addr.label = req.body.label;
  if (req.body.address) {
    addr.address = req.body.address;
    addr.formattedAddress = req.body.address;
  }
  if (req.body.formattedAddress) addr.formattedAddress = req.body.formattedAddress;
  if (req.body.house !== undefined) addr.house = req.body.house;
  if (req.body.houseNumber !== undefined) addr.houseNumber = req.body.houseNumber;
  if (req.body.line1 !== undefined) addr.line1 = req.body.line1;
  if (req.body.street !== undefined) addr.street = req.body.street;
  if (req.body.area !== undefined) addr.area = req.body.area;
  if (req.body.city !== undefined) addr.city = req.body.city;
  if (req.body.state !== undefined) addr.state = req.body.state;
  if (req.body.pincode !== undefined) addr.pincode = req.body.pincode;
  if (req.body.mobileNumber !== undefined) addr.mobileNumber = req.body.mobileNumber;
  if (req.body.latitude !== undefined || req.body.lat !== undefined) {
    addr.latitude = Number(req.body.latitude !== undefined ? req.body.latitude : req.body.lat);
  }
  if (req.body.longitude !== undefined || req.body.lng !== undefined) {
    addr.longitude = Number(req.body.longitude !== undefined ? req.body.longitude : req.body.lng);
  }
  if (req.body.landmark !== undefined) addr.landmark = req.body.landmark;
  if (req.body.source !== undefined) addr.source = req.body.source;
  if (req.body.accuracy !== undefined) addr.accuracy = Number(req.body.accuracy);
  addr.confirmedAt = new Date();

  // Validate consistency if coordinates or address were modified
  if (addr.latitude && addr.longitude) {
    const isConsistent = validateAddressCoordinatesMatch(addr.address, addr.city, addr.state, addr.latitude, addr.longitude);
    if (!isConsistent) {
      return res.status(400).json({
        error: 'Location details do not match. Please confirm your location again.',
        code: 'LOCATION_MISMATCH',
      });
    }

    // Exclusive HomeStepIn Trichy Service Area Boundary Validation
    const coverageCheck = await validateServiceLocation({
      latitude: addr.latitude,
      longitude: addr.longitude,
      address: addr.address || addr.formattedAddress,
      city: addr.city,
      state: addr.state,
      pincode: addr.pincode,
    });

    if (!coverageCheck.isServiceable) {
      await logOutOfAreaAttempt({
        type: 'ADDRESS_UPDATE_ATTEMPT',
        userId: req.auth.sub,
        userRole: req.auth.role || 'customer',
        address: addr.address || addr.formattedAddress,
        city: addr.city,
        state: addr.state,
        pincode: addr.pincode,
        latitude: addr.latitude,
        longitude: addr.longitude,
        reason: OUT_OF_AREA_MESSAGE,
        ip: req.ip || req.headers['x-forwarded-for'],
        source: addr.source || 'APP',
      });

      return res.status(422).json({
        error: OUT_OF_AREA_MESSAGE,
        message: OUT_OF_AREA_MESSAGE,
        code: 'OUT_OF_SERVICE_AREA',
      });
    }
  }

  if (req.body.isDefault !== undefined) {
    if (req.body.isDefault) {
      user.addresses.forEach(a => (a.isDefault = false));
    }
    addr.isDefault = Boolean(req.body.isDefault);
  }

  // Sync top-level user.address
  const defaultAddr = user.addresses.find(a => a.isDefault) || user.addresses[0];
  if (defaultAddr) {
    user.address = formatCustomerAddress(defaultAddr) || defaultAddr.address;
  }

  await user.save();
  return res.json({
    success: true,
    address: addr,
    primaryAddress: defaultAddr,
    defaultAddress: defaultAddr,
    addresses: user.addresses,
  });
}

async function handleSetDefaultAddress(req, res) {
  const { id } = req.params;
  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (!user || !user.addresses) return res.status(404).json({ error: 'Address not found.' });

  const addr = user.addresses.find(a => a.id === id);
  if (!addr) return res.status(404).json({ error: 'Address not found.' });

  user.addresses.forEach(a => {
    a.isDefault = a.id === id;
  });

  const defaultAddr = user.addresses.find(a => a.isDefault) || addr;
  user.address = formatCustomerAddress(defaultAddr) || defaultAddr.address;

  await user.save();
  return res.json({
    success: true,
    defaultAddress: defaultAddr,
    primaryAddress: defaultAddr,
    addresses: user.addresses,
  });
}

async function handleDeleteAddress(req, res) {
  const { id } = req.params;
  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (!user || !user.addresses) return res.status(404).json({ error: 'Address not found.' });

  const existingIndex = user.addresses.findIndex(a => a.id === id || a._id?.toString() === id);
  if (existingIndex === -1) {
    return res.status(404).json({ error: 'Address not found.' });
  }

  user.addresses.splice(existingIndex, 1);
  if (user.addresses.length > 0 && !user.addresses.some(a => a.isDefault)) {
    user.addresses[0].isDefault = true;
  }

  const defaultAddr = getCustomerPrimaryAddress(user);
  if (defaultAddr) {
    user.address = formatCustomerAddress(defaultAddr) || defaultAddr.address;
  } else {
    user.address = null;
  }

  await user.save();
  return res.json({
    success: true,
    message: 'Address removed.',
    primaryAddress: defaultAddr,
    defaultAddress: defaultAddr,
    addresses: user.addresses,
  });
}

async function handleGetAddressById(req, res) {
  const { id } = req.params;
  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (!user || !user.addresses) return res.status(404).json({ error: 'Address not found.' });

  const addr = user.addresses.find(a => a.id === id || a._id?.toString() === id);
  if (!addr) return res.status(404).json({ error: 'Address not found.' });

  return res.json({ success: true, address: addr });
}

// ── Standard Customer Address REST APIs ────────────────────────────────
app.get('/api/addresses', authRequired, requireRoles('customer'), handleGetAddresses);
app.get('/api/addresses/:id', authRequired, requireRoles('customer'), handleGetAddressById);
app.post('/api/addresses', authRequired, requireRoles('customer'), handleAddAddress);
app.put('/api/addresses/:id', authRequired, requireRoles('customer'), handleUpdateAddress);
app.delete('/api/addresses/:id', authRequired, requireRoles('customer'), handleDeleteAddress);
app.patch('/api/addresses/:id/default', authRequired, requireRoles('customer'), handleSetDefaultAddress);
app.put('/api/addresses/:id/default', authRequired, requireRoles('customer'), handleSetDefaultAddress);

// Legacy/Compatibility route aliases
app.get('/api/customer/addresses', authRequired, requireRoles('customer'), handleGetAddresses);
app.get('/api/customer/addresses/:id', authRequired, requireRoles('customer'), handleGetAddressById);
app.get('/api/user/addresses', authRequired, requireRoles('customer'), handleGetAddresses);
app.post('/api/customer/addresses', authRequired, requireRoles('customer'), handleAddAddress);
app.post('/api/user/addresses', authRequired, requireRoles('customer'), handleAddAddress);
app.put('/api/customer/addresses/:id', authRequired, requireRoles('customer'), handleUpdateAddress);
app.put('/api/user/addresses/:id', authRequired, requireRoles('customer'), handleUpdateAddress);
app.put('/api/customer/addresses/:id/default', authRequired, requireRoles('customer'), handleSetDefaultAddress);
app.patch('/api/customer/addresses/:id/default', authRequired, requireRoles('customer'), handleSetDefaultAddress);
app.delete('/api/customer/addresses/:id', authRequired, requireRoles('customer'), handleDeleteAddress);
app.delete('/api/user/addresses/:id', authRequired, requireRoles('customer'), handleDeleteAddress);

// ── Geolocation & Reverse-Geocoding APIs ──────────────────────────────
async function handleReverseGeocodeRequest(req, res) {
  try {
    const lat = req.body?.latitude ?? req.body?.lat ?? req.query?.latitude ?? req.query?.lat;
    const lng = req.body?.longitude ?? req.body?.lng ?? req.query?.longitude ?? req.query?.lng;
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: 'Latitude and longitude are required.' });
    }
    const finalLat = Number(lat);
    const finalLng = Number(lng);
    if (isNaN(finalLat) || isNaN(finalLng) || finalLat < -90 || finalLat > 90 || finalLng < -180 || finalLng > 180) {
      return res.status(400).json({ error: 'Invalid numeric coordinate values.' });
    }
    const result = await reverseGeocode(finalLat, finalLng);
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Reverse geocoding failed.' });
  }
}

async function handleSearchPlacesRequest(req, res) {
  try {
    const query = req.body?.query ?? req.body?.q ?? req.query?.q ?? req.query?.query;
    if (!query || typeof query !== 'string' || query.trim().length < 2) {
      return res.json({ results: [] });
    }
    const results = await searchPlaces(query);
    return res.json({ results });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Places search failed.' });
  }
}

async function handleValidateLocationRequest(req, res) {
  try {
    const { address, city, state, pincode, latitude, longitude, lat, lng } = req.body || {};
    const finalLat = Number(latitude !== undefined ? latitude : lat);
    const finalLng = Number(longitude !== undefined ? longitude : lng);

    if (isNaN(finalLat) || isNaN(finalLng) || finalLat < -90 || finalLat > 90 || finalLng < -180 || finalLng > 180 || (finalLat === 0 && finalLng === 0)) {
      return res.status(400).json({ success: false, valid: false, error: 'Valid GPS coordinates required.' });
    }

    const isMatch = validateAddressCoordinatesMatch(address, city, state, finalLat, finalLng);
    if (!isMatch) {
      return res.json({
        success: true,
        valid: false,
        code: 'LOCATION_MISMATCH',
        message: 'Location details do not match the selected area.',
      });
    }

    return res.json({ success: true, valid: true });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Location validation failed.' });
  }
}

async function handleGetEtaRequest(req, res) {
  try {
    const originLat = req.query?.originLat ?? req.query?.originLatitude ?? req.body?.originLat ?? req.body?.originLatitude;
    const originLng = req.query?.originLng ?? req.query?.originLongitude ?? req.body?.originLng ?? req.body?.originLongitude;
    const destLat = req.query?.destLat ?? req.query?.destLatitude ?? req.body?.destLat ?? req.body?.destLatitude;
    const destLng = req.query?.destLng ?? req.query?.destLongitude ?? req.body?.destLng ?? req.body?.destLongitude;

    if (originLat === undefined || originLng === undefined || destLat === undefined || destLng === undefined) {
      return res.status(400).json({ error: 'Origin and destination coordinates are required.' });
    }

    const result = await calculateRouteAndETA(originLat, originLng, destLat, destLng);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Route calculation failed.' });
  }
}

async function handleNearbySearchRequest(req, res) {
  try {
    const lat = req.query?.lat ?? req.query?.latitude ?? req.body?.lat ?? req.body?.latitude;
    const lng = req.query?.lng ?? req.query?.longitude ?? req.body?.lng ?? req.body?.longitude;
    const keywords = req.query?.keywords ?? req.query?.keyword ?? req.body?.keywords ?? req.body?.keyword ?? 'all';
    const radius = Number(req.query?.radius ?? req.query?.radiusMeters ?? req.body?.radius ?? req.body?.radiusMeters ?? 5000);

    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: 'Latitude and longitude are required.' });
    }

    const results = await searchNearby(Number(lat), Number(lng), keywords, radius);
    return res.json({ results });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Nearby search failed.' });
  }
}

async function handleGeocodeAddressRequest(req, res) {
  try {
    const address = req.query?.address ?? req.query?.q ?? req.body?.address ?? req.body?.q;
    if (!address || typeof address !== 'string' || !address.trim()) {
      return res.status(400).json({ error: 'Address query parameter is required.' });
    }
    const result = await geocodeAddress(address);
    if (!result) {
      return res.status(404).json({ error: 'Coordinates not found for given address.' });
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Geocoding failed.' });
  }
}

async function handleValidateCoverageRequest(req, res) {
  try {
    const { address, city, state, pincode, latitude, longitude, lat, lng } = req.body || {};
    const finalLat = latitude !== undefined ? Number(latitude) : (lat !== undefined ? Number(lat) : undefined);
    const finalLng = longitude !== undefined ? Number(longitude) : (lng !== undefined ? Number(lng) : undefined);

    const result = await validateServiceLocation({
      latitude: finalLat,
      longitude: finalLng,
      address,
      city,
      state,
      pincode,
    });

    if (!result.isServiceable && req.body?.logAttempt !== false) {
      await logOutOfAreaAttempt({
        type: 'COVERAGE_CHECK',
        userId: req.auth?.sub || null,
        userRole: req.auth?.role || 'guest',
        address,
        city,
        state,
        pincode,
        latitude: finalLat,
        longitude: finalLng,
        reason: OUT_OF_AREA_MESSAGE,
        ip: req.ip || req.headers['x-forwarded-for'],
        source: req.body?.source || 'APP',
      });
    }

    return res.json({
      success: true,
      serviceable: result.isServiceable,
      serviceAreaCode: result.serviceAreaCode,
      serviceAreaName: result.serviceAreaName,
      message: result.message,
      validationMethod: result.validationMethod,
      city: result.city,
      state: result.state,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Coverage validation failed.' });
  }
}

async function handleGetServiceAreasRequest(req, res) {
  try {
    const areas = await getActiveServiceAreas();
    return res.json({ success: true, serviceAreas: areas });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to retrieve service areas.' });
  }
}

// Location endpoints
app.post(['/api/location/validate-coverage', '/api/geo/validate-coverage'], handleValidateCoverageRequest);
app.get(['/api/location/service-areas', '/api/geo/service-areas'], handleGetServiceAreasRequest);
app.post('/api/location/reverse-geocode', handleReverseGeocodeRequest);
app.get('/api/location/reverse-geocode', handleReverseGeocodeRequest);
app.post('/api/location/geocode', handleGeocodeAddressRequest);
app.get('/api/location/geocode', handleGeocodeAddressRequest);
app.post('/api/location/search', handleSearchPlacesRequest);
app.get('/api/location/search', handleSearchPlacesRequest);
app.post('/api/location/nearby', handleNearbySearchRequest);
app.get('/api/location/nearby', handleNearbySearchRequest);
app.post('/api/location/validate', handleValidateLocationRequest);
app.get('/api/location/eta', handleGetEtaRequest);
app.post('/api/location/eta', handleGetEtaRequest);

// Geo route aliases
app.post('/api/geo/reverse-geocode', handleReverseGeocodeRequest);
app.get('/api/geo/reverse-geocode', handleReverseGeocodeRequest);
app.get('/api/geo/reverse', handleReverseGeocodeRequest);
app.post('/api/geo/geocode', handleGeocodeAddressRequest);
app.get('/api/geo/geocode', handleGeocodeAddressRequest);
app.post('/api/geo/search-places', handleSearchPlacesRequest);
app.get('/api/geo/search-places', handleSearchPlacesRequest);
app.get('/api/geo/search', handleSearchPlacesRequest);
app.get('/api/geo/nearby', handleNearbySearchRequest);
app.post('/api/geo/nearby', handleNearbySearchRequest);
app.get('/api/geo/eta', handleGetEtaRequest);
app.post('/api/geo/eta', handleGetEtaRequest);

const DEFAULT_INITIAL_BANNERS = [
  {
    customId: 'banner_ac_summer',
    title: 'AC Service & Jet Deep Cleaning',
    badge_text: '30-MIN ARRIVAL',
    tag: '30-MIN ARRIVAL',
    description: 'Pre-season power jet wash & refrigerant check',
    subtitle: 'Pre-season power jet wash & refrigerant check',
    price_text: 'FLAT ₹150 OFF',
    discountBadge: 'FLAT ₹150 OFF',
    couponCode: 'STEPIN50',
    targetServiceId: 'srv_ac',
    cta_text: 'Book AC Service',
    buttonText: 'Book AC Service',
    background_type: 'color',
    background_color: '#0F172A',
    containerBg: '#0F172A',
    background_image: '',
    bgImageUrl: '',
    background_overlay_color: 'rgba(15, 23, 42, 0.7)',
    background_overlay_opacity: 0.7,
    title_color: '#FFFFFF',
    description_color: '#94A3B8',
    badge_background_color: '#06B6D4',
    badge_text_color: '#FFFFFF',
    price_background_color: 'rgba(6, 182, 212, 0.18)',
    price_text_color: '#22D3EE',
    cta_color: '#06B6D4',
    promotional_image: '',
    imageUrl: '',
    image_position: 'right',
    display_order: 1,
    is_active: true,
    active: true,
  },
  {
    customId: 'banner_clean_festive',
    title: 'Full Home Deep Cleaning',
    badge_text: 'HYGIENE GUARANTEE',
    tag: 'HYGIENE GUARANTEE',
    description: 'Eco-safe hospital grade sanitization & deep scrub',
    subtitle: 'Eco-safe hospital grade sanitization & deep scrub',
    price_text: '20% INSTANT OFF',
    discountBadge: '20% INSTANT OFF',
    couponCode: 'CLEAN20',
    targetServiceId: 'srv_clean',
    cta_text: 'Clean My Home',
    buttonText: 'Clean My Home',
    background_type: 'color',
    background_color: '#14281D',
    containerBg: '#14281D',
    background_image: '',
    bgImageUrl: '',
    background_overlay_color: 'rgba(15, 23, 42, 0.7)',
    background_overlay_opacity: 0.7,
    title_color: '#FFFFFF',
    description_color: '#A7F3D0',
    badge_background_color: '#22C55E',
    badge_text_color: '#FFFFFF',
    price_background_color: 'rgba(34, 197, 94, 0.18)',
    price_text_color: '#4ADE80',
    cta_color: '#22C55E',
    promotional_image: '',
    imageUrl: '',
    image_position: 'right',
    display_order: 2,
    is_active: true,
    active: true,
  },
  {
    customId: 'banner_elec_safety',
    title: 'Electrical Safety Audit & Repair',
    badge_text: 'VERIFIED EXPERTS',
    tag: 'VERIFIED EXPERTS',
    description: 'Short circuit check, heavy appliance sockets & wiring',
    subtitle: 'Short circuit check, heavy appliance sockets & wiring',
    price_text: 'STARTS AT ₹199',
    discountBadge: 'STARTS AT ₹199',
    couponCode: 'VOLT100',
    targetServiceId: 'srv_elec',
    cta_text: 'Inspect Wiring',
    buttonText: 'Inspect Wiring',
    background_type: 'color',
    background_color: '#2D1F08',
    containerBg: '#2D1F08',
    background_image: '',
    bgImageUrl: '',
    background_overlay_color: 'rgba(15, 23, 42, 0.7)',
    background_overlay_opacity: 0.7,
    title_color: '#FFFFFF',
    description_color: '#FDE68A',
    badge_background_color: '#FACC15',
    badge_text_color: '#000000',
    price_background_color: 'rgba(250, 204, 21, 0.18)',
    price_text_color: '#FDE047',
    cta_color: '#FACC15',
    promotional_image: '',
    imageUrl: '',
    image_position: 'right',
    display_order: 3,
    is_active: true,
    active: true,
  },
  {
    customId: 'banner_plumb_express',
    title: 'Plumbing Works & Tap Fix',
    badge_text: 'ZERO LEAK PROMISE',
    tag: 'ZERO LEAK PROMISE',
    description: 'Pressure testing, pipe leak repairs & fittings',
    subtitle: 'Pressure testing, pipe leak repairs & fittings',
    price_text: 'STARTS AT ₹249',
    discountBadge: 'STARTS AT ₹249',
    couponCode: null,
    targetServiceId: 'srv_plumb',
    cta_text: 'Fix Leaks',
    buttonText: 'Fix Leaks',
    background_type: 'color',
    background_color: '#0B1E3B',
    containerBg: '#0B1E3B',
    background_image: '',
    bgImageUrl: '',
    background_overlay_color: 'rgba(15, 23, 42, 0.7)',
    background_overlay_opacity: 0.7,
    title_color: '#FFFFFF',
    description_color: '#BFDBFE',
    badge_background_color: '#3B82F6',
    badge_text_color: '#FFFFFF',
    price_background_color: 'rgba(59, 130, 246, 0.18)',
    price_text_color: '#60A5FA',
    cta_color: '#3B82F6',
    promotional_image: '',
    imageUrl: '',
    image_position: 'right',
    display_order: 4,
    is_active: true,
    active: true,
  },
];

let inMemoryBanners = [];

function formatBannerResponse(b) {
  const customId = b.customId || b._id || b.id;
  const isAct = b.is_active !== undefined ? Boolean(b.is_active) : (b.active !== undefined ? Boolean(b.active) : true);
  const badge = b.badge_text || b.tag || 'PROMOTIONAL';
  const desc = b.description !== undefined ? b.description : (b.subtitle || '');
  const price = b.price_text !== undefined ? b.price_text : (b.discountBadge || '');
  const cta = b.cta_text !== undefined ? b.cta_text : (b.buttonText || 'Book Now');
  const bgType = b.background_type || (b.background_image || b.bgImageUrl ? 'image' : 'color');
  const bgColor = b.background_color || b.containerBg || '#1E1B4B';
  const normalizePath = (p) => {
    if (!p || typeof p !== 'string') return '';
    const clean = p.trim();
    if (!clean) return '';
    if (clean.startsWith('http://') || clean.startsWith('https://') || clean.startsWith('data:') || clean.startsWith('blob:')) return clean;
    return clean.startsWith('/') ? clean : `/${clean}`;
  };
  const bgImg = normalizePath(b.background_image || b.bgImageUrl || '');
  const promoImg = normalizePath(b.promotional_image || b.imageUrl || '');
  const badgeBg = b.badge_background_color || b.primaryColor || '#06B6D4';

  return {
    id: customId,
    _id: b._id || customId,
    customId,
    title: b.title || 'Special Promotion',
    badge_text: badge,
    tag: badge,
    description: desc,
    subtitle: desc,
    price_text: price,
    discountBadge: price,
    cta_text: cta,
    buttonText: cta,
    targetServiceId: b.targetServiceId || 'srv_ac',
    couponCode: b.couponCode || null,

    background_type: bgType,
    background_color: bgColor,
    containerBg: bgColor,
    background_image: bgImg,
    bgImageUrl: bgImg,
    background_overlay_color: b.background_overlay_color || 'rgba(15, 23, 42, 0.65)',
    background_overlay_opacity: typeof b.background_overlay_opacity === 'number' ? b.background_overlay_opacity : 0.65,

    title_color: b.title_color || '#FFFFFF',
    description_color: b.description_color || '#CBD5E1',
    badge_background_color: badgeBg,
    badge_text_color: b.badge_text_color || '#FFFFFF',
    price_background_color: b.price_background_color || 'rgba(34, 197, 94, 0.2)',
    price_text_color: b.price_text_color || '#4ADE80',
    cta_color: b.cta_color || badgeBg,
    primaryColor: badgeBg,

    promotional_image: promoImg,
    imageUrl: promoImg,
    image_position: b.image_position || 'right',

    display_order: typeof b.display_order === 'number' ? b.display_order : 0,
    is_active: isAct,
    active: isAct,
    createdAt: b.createdAt || new Date().toISOString(),
    updatedAt: b.updatedAt || new Date().toISOString(),
  };
}

// 2.5 Promotional Banners Public Mobile Endpoint (active only, sorted by display_order)
app.get('/api/banners', async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60');
  const now = Date.now();
  if (catalogCache.banners && now < catalogCache.bannersExp) {
    return res.json(catalogCache.banners);
  }

  try {
    let dbBanners = await Banner.find({
      $or: [{ is_active: true }, { active: true }, { is_active: { $exists: false }, active: { $ne: false } }],
    })
      .sort({ display_order: 1, createdAt: -1 })
      .lean();

    if (!dbBanners || dbBanners.length === 0) {
      if (process.env.SEED_DEFAULT_BANNERS === 'true') {
        const count = await Banner.countDocuments();
        if (count === 0) {
          await Banner.insertMany(DEFAULT_INITIAL_BANNERS);
          dbBanners = await Banner.find({
            $or: [{ is_active: true }, { active: true }],
          })
            .sort({ display_order: 1, createdAt: -1 })
            .lean();
        }
      } else {
        dbBanners = [];
      }
    }

    const source = dbBanners || [];
    const sorted = [...source].sort((a, b) => (Number(a.display_order || 0) - Number(b.display_order || 0)));
    const responsePayload = { banners: sorted.map(formatBannerResponse) };
    catalogCache.banners = responsePayload;
    catalogCache.bannersExp = now + 60000;
    return res.json(responsePayload);
  } catch (err) {
    return res.json({ banners: [] });
  }
});

// Strict Binary Magic Byte Validation Helper for Raster Images
function detectAndValidateRasterImage(buffer) {
  if (!buffer || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    return 'jpg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47 &&
    buffer[4] === 0x0D && buffer[5] === 0x0A && buffer[6] === 0x1A && buffer[7] === 0x0A
  ) {
    return 'png';
  }
  // GIF: GIF87a (47 49 46 38 37 61) or GIF89a (47 49 46 38 39 61)
  if (
    buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 &&
    buffer[3] === 0x38 && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61
  ) {
    return 'gif';
  }
  // WEBP: RIFF....WEBP (52 49 46 46 .... 57 45 42 50)
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

// Admin Image Upload Endpoint for Banners (Secured with RBAC and Magic-Byte Verification)
app.post('/api/admin/banners/upload', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { image, base64Data } = req.body;
    const rawData = image || base64Data;
    if (!rawData) {
      return res.status(400).json({ error: 'Image data is required (base64 string).' });
    }

    const cleanBase64 = rawData.replace(/^data:[a-zA-Z0-9+/.-]+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    if (buffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'Image file size exceeds maximum 10MB limit.' });
    }

    const verifiedExt = detectAndValidateRasterImage(buffer);
    if (!verifiedExt) {
      return res.status(400).json({
        error: 'Invalid image format: Only authentic JPEG, PNG, WEBP, or GIF raster images are permitted. SVG, executable, and script files are strictly rejected.',
        code: 'INVALID_IMAGE_TYPE',
      });
    }

    const safeName = `banner_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${verifiedExt}`;
    const filePath = path.join(UPLOADS_DIR, safeName);
    fs.writeFileSync(filePath, buffer);

    const publicUrl = `/uploads/banners/${safeName}`;
    return res.json({ success: true, url: publicUrl, filename: safeName });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to upload banner image: ' + err.message });
  }
});

// Admin Banners CRUD Endpoints (Protected with RBAC)
app.get('/api/admin/banners', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    let dbBanners = await Banner.find().sort({ display_order: 1, createdAt: -1 }).lean();
    if (!dbBanners || dbBanners.length === 0) {
      const count = await Banner.countDocuments();
      if (count === 0) {
        await Banner.insertMany(DEFAULT_INITIAL_BANNERS);
        dbBanners = await Banner.find().sort({ display_order: 1, createdAt: -1 }).lean();
      }
    }
    const source = dbBanners && dbBanners.length > 0 ? dbBanners : inMemoryBanners;
    const sorted = [...source].sort((a, b) => (Number(a.display_order || 0) - Number(b.display_order || 0)));
    return res.json({ banners: sorted.map(formatBannerResponse) });
  } catch (err) {
    const sorted = [...inMemoryBanners].sort((a, b) => (Number(a.display_order || 0) - Number(b.display_order || 0)));
    return res.json({ banners: sorted.map(formatBannerResponse) });
  }
});

app.get('/api/admin/banners/:id', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const bannerId = req.params.id;
    let banner = await Banner.findOne({
      $or: [{ customId: bannerId }, { _id: /^[0-9a-fA-F]{24}$/.test(bannerId) ? bannerId : null }],
    }).lean();

    if (!banner) {
      banner = inMemoryBanners.find(b => (b.customId || b._id || b.id) === bannerId);
    }

    if (!banner) {
      return res.status(404).json({ error: 'Banner not found' });
    }

    return res.json({ banner: formatBannerResponse(banner) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch banner' });
  }
});

app.post('/api/admin/banners', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const {
      title,
      badge_text,
      tag,
      description,
      subtitle,
      price_text,
      discountBadge,
      cta_text,
      buttonText,
      targetServiceId,
      couponCode,
      background_type,
      background_color,
      containerBg,
      background_image,
      bgImageUrl,
      background_overlay_color,
      background_overlay_opacity,
      title_color,
      description_color,
      badge_background_color,
      badge_text_color,
      price_background_color,
      price_text_color,
      cta_color,
      promotional_image,
      imageUrl,
      image_position,
      display_order,
      is_active,
      active,
    } = req.body;

    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: 'Banner Title is required.' });
    }

    const customId = `banner_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const effectiveTag = (badge_text || tag || 'VERIFIED EXPERTS').trim();
    const effectiveDesc = (description !== undefined ? description : (subtitle || '')).trim();
    const effectivePrice = (price_text !== undefined ? price_text : (discountBadge || '')).trim();
    const effectiveCta = (cta_text !== undefined ? cta_text : (buttonText || 'Book Now')).trim();
    const effectiveBgColor = background_color || containerBg || '#1E1B4B';
    const effectiveBgImg = background_image || bgImageUrl || '';
    const effectivePromoImg = promotional_image || imageUrl || '';
    const effectiveBadgeBg = badge_background_color || '#06B6D4';
    const effectiveIsActive = is_active !== undefined ? Boolean(is_active) : (active !== undefined ? Boolean(active) : true);

    const newBannerData = {
      customId,
      title: title.trim(),
      badge_text: effectiveTag,
      tag: effectiveTag,
      description: effectiveDesc,
      subtitle: effectiveDesc,
      price_text: effectivePrice,
      discountBadge: effectivePrice,
      cta_text: effectiveCta,
      buttonText: effectiveCta,
      targetServiceId: (targetServiceId || 'srv_ac').trim(),
      couponCode: couponCode ? couponCode.trim().toUpperCase() : null,

      background_type: background_type || (effectiveBgImg ? 'image' : 'color'),
      background_color: effectiveBgColor,
      containerBg: effectiveBgColor,
      background_image: effectiveBgImg,
      bgImageUrl: effectiveBgImg,
      background_overlay_color: background_overlay_color || 'rgba(15, 23, 42, 0.65)',
      background_overlay_opacity: typeof background_overlay_opacity === 'number' ? background_overlay_opacity : 0.65,

      title_color: title_color || '#FFFFFF',
      description_color: description_color || '#CBD5E1',
      badge_background_color: effectiveBadgeBg,
      primaryColor: effectiveBadgeBg,
      badge_text_color: badge_text_color || '#FFFFFF',
      price_background_color: price_background_color || 'rgba(34, 197, 94, 0.2)',
      price_text_color: price_text_color || '#4ADE80',
      cta_color: cta_color || effectiveBadgeBg,

      promotional_image: effectivePromoImg,
      imageUrl: effectivePromoImg,
      image_position: image_position || 'right',

      display_order: typeof display_order === 'number' ? display_order : (inMemoryBanners.length + 1),
      is_active: effectiveIsActive,
      active: effectiveIsActive,
    };

    let createdBanner;
    try {
      createdBanner = await Banner.create(newBannerData);
    } catch (dbErr) {
      createdBanner = { id: customId, _id: customId, ...newBannerData };
    }

    inMemoryBanners.unshift(createdBanner);
    catalogCache.banners = null;
    catalogCache.bannersExp = 0;
    return res.status(201).json({ success: true, banner: formatBannerResponse(createdBanner) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create banner: ' + err.message });
  }
});

app.put('/api/admin/banners/:id', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const bannerId = req.params.id;
    const u = req.body;

    let bannerDoc = await Banner.findOne({
      $or: [{ customId: bannerId }, { _id: /^[0-9a-fA-F]{24}$/.test(bannerId) ? bannerId : null }],
    });

    if (bannerDoc) {
      if (u.title !== undefined) bannerDoc.title = String(u.title).trim();
      if (u.badge_text !== undefined || u.tag !== undefined) {
        const val = (u.badge_text !== undefined ? u.badge_text : u.tag).trim();
        bannerDoc.badge_text = val;
        bannerDoc.tag = val;
      }
      if (u.description !== undefined || u.subtitle !== undefined) {
        const val = (u.description !== undefined ? u.description : u.subtitle).trim();
        bannerDoc.description = val;
        bannerDoc.subtitle = val;
      }
      if (u.price_text !== undefined || u.discountBadge !== undefined) {
        const val = (u.price_text !== undefined ? u.price_text : u.discountBadge).trim();
        bannerDoc.price_text = val;
        bannerDoc.discountBadge = val;
      }
      if (u.cta_text !== undefined || u.buttonText !== undefined) {
        const val = (u.cta_text !== undefined ? u.cta_text : u.buttonText).trim();
        bannerDoc.cta_text = val;
        bannerDoc.buttonText = val;
      }
      if (u.targetServiceId !== undefined) bannerDoc.targetServiceId = String(u.targetServiceId).trim();
      if (u.couponCode !== undefined) bannerDoc.couponCode = u.couponCode ? String(u.couponCode).trim().toUpperCase() : null;

      if (u.background_type !== undefined) bannerDoc.background_type = u.background_type;
      if (u.background_color !== undefined || u.containerBg !== undefined) {
        const val = u.background_color !== undefined ? u.background_color : u.containerBg;
        bannerDoc.background_color = val;
        bannerDoc.containerBg = val;
      }
      if (u.background_image !== undefined || u.bgImageUrl !== undefined) {
        const val = u.background_image !== undefined ? u.background_image : u.bgImageUrl;
        bannerDoc.background_image = val;
        bannerDoc.bgImageUrl = val;
      }
      if (u.background_overlay_color !== undefined) bannerDoc.background_overlay_color = u.background_overlay_color;
      if (u.background_overlay_opacity !== undefined) bannerDoc.background_overlay_opacity = Number(u.background_overlay_opacity);

      if (u.title_color !== undefined) bannerDoc.title_color = u.title_color;
      if (u.description_color !== undefined) bannerDoc.description_color = u.description_color;
      if (u.badge_background_color !== undefined || u.primaryColor !== undefined) {
        const val = u.badge_background_color !== undefined ? u.badge_background_color : u.primaryColor;
        bannerDoc.badge_background_color = val;
        bannerDoc.primaryColor = val;
      }
      if (u.badge_text_color !== undefined) bannerDoc.badge_text_color = u.badge_text_color;
      if (u.price_background_color !== undefined) bannerDoc.price_background_color = u.price_background_color;
      if (u.price_text_color !== undefined) bannerDoc.price_text_color = u.price_text_color;
      if (u.cta_color !== undefined) bannerDoc.cta_color = u.cta_color;

      if (u.promotional_image !== undefined || u.imageUrl !== undefined) {
        const val = u.promotional_image !== undefined ? u.promotional_image : u.imageUrl;
        bannerDoc.promotional_image = val;
        bannerDoc.imageUrl = val;
      }
      if (u.image_position !== undefined) bannerDoc.image_position = u.image_position;
      if (u.display_order !== undefined) bannerDoc.display_order = Number(u.display_order);

      if (u.is_active !== undefined || u.active !== undefined) {
        const val = Boolean(u.is_active !== undefined ? u.is_active : u.active);
        bannerDoc.is_active = val;
        bannerDoc.active = val;
      }

      await bannerDoc.save();
    }

    const memIdx = inMemoryBanners.findIndex(b => (b.customId || b._id || b.id) === bannerId);
    if (memIdx !== -1) {
      inMemoryBanners[memIdx] = { ...inMemoryBanners[memIdx], ...u };
    }

    const result = bannerDoc ? bannerDoc.toObject() : (inMemoryBanners[memIdx] || u);
    catalogCache.banners = null;
    catalogCache.bannersExp = 0;
    return res.json({ success: true, banner: formatBannerResponse(result) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update banner: ' + err.message });
  }
});

// Toggle active status endpoint
app.patch('/api/admin/banners/:id/toggle', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const bannerId = req.params.id;
    let bannerDoc = await Banner.findOne({
      $or: [{ customId: bannerId }, { _id: /^[0-9a-fA-F]{24}$/.test(bannerId) ? bannerId : null }],
    });

    let newStatus = true;
    if (bannerDoc) {
      newStatus = req.body.is_active !== undefined ? Boolean(req.body.is_active) : !bannerDoc.is_active;
      bannerDoc.is_active = newStatus;
      bannerDoc.active = newStatus;
      await bannerDoc.save();
    }

    const memIdx = inMemoryBanners.findIndex(b => (b.customId || b._id || b.id) === bannerId);
    if (memIdx !== -1) {
      if (!bannerDoc) {
        newStatus = req.body.is_active !== undefined ? Boolean(req.body.is_active) : !inMemoryBanners[memIdx].is_active;
      }
      inMemoryBanners[memIdx].is_active = newStatus;
      inMemoryBanners[memIdx].active = newStatus;
    }

    catalogCache.banners = null;
    catalogCache.bannersExp = 0;

    const updatedResult = bannerDoc ? bannerDoc.toObject() : (inMemoryBanners[memIdx] || {});
    return res.json({
      success: true,
      is_active: newStatus,
      active: newStatus,
      banner: formatBannerResponse(updatedResult),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to toggle banner status: ' + err.message });
  }
});

// Reorder banners endpoint
app.patch('/api/admin/banners/reorder', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { orders } = req.body; // Array of { id, display_order }
    if (!Array.isArray(orders)) {
      return res.status(400).json({ error: 'orders array is required.' });
    }

    for (const item of orders) {
      if (item.id && typeof item.display_order === 'number') {
        await Banner.updateOne(
          { $or: [{ customId: item.id }, { _id: /^[0-9a-fA-F]{24}$/.test(item.id) ? item.id : null }] },
          { $set: { display_order: item.display_order } }
        );

        const memIdx = inMemoryBanners.findIndex(b => (b.customId || b._id || b.id) === item.id);
        if (memIdx !== -1) {
          inMemoryBanners[memIdx].display_order = item.display_order;
        }
      }
    }

    catalogCache.banners = null;
    catalogCache.bannersExp = 0;

    return res.json({ success: true, message: 'Banners reordered successfully.' });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to reorder banners: ' + err.message });
  }
});

app.delete('/api/admin/banners/:id', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const bannerId = req.params.id;
    await Banner.deleteOne({
      $or: [{ customId: bannerId }, { _id: /^[0-9a-fA-F]{24}$/.test(bannerId) ? bannerId : null }],
    });

    inMemoryBanners = inMemoryBanners.filter(b => (b.customId || b._id || b.id) !== bannerId);
    catalogCache.banners = null;
    catalogCache.bannersExp = 0;
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete banner' });
  }
});

// 3. Coupons & Promotions Engine
app.get(['/api/coupons', '/api/coupons/available'], async (req, res) => {
  let requestingCustomerId = null;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const payload = jwt.verify(authHeader.slice(7), JWT_SECRET);
      requestingCustomerId = payload.sub || payload.id;
    } catch {}
  }
  if (!requestingCustomerId && (req.query.customerId || req.query.userId)) {
    requestingCustomerId = req.query.customerId || req.query.userId;
  }

  const subtotal = parseInt(String(req.query.subtotal || req.query.amount || 0).replace(/[^0-9]/g, ''), 10) || 0;
  const service = req.query.service || 'all';
  const category = req.query.category || 'all';

  const result = await couponService.getAvailableCouponsForCustomer({
    customerId: requestingCustomerId,
    subtotal,
    service,
    category,
  });

  return res.json(result);
});

const couponRateLimiter = createRateLimiter(process.env.COUPON_RATE_LIMIT ? parseInt(process.env.COUPON_RATE_LIMIT, 10) : 40, 60000);

app.post('/api/coupons/validate', couponRateLimiter, optionalAuth, async (req, res) => {
  const { code, service, category, amount, orderAmount, paymentMethod, existingAppliedCodes } = req.body;
  if (!code) return res.status(400).json({ valid: false, error: 'Coupon code is required.', message: 'Coupon code is required.' });

  const requestingCustomerId = req.auth?.sub || null;
  const subtotal = parseInt(String(orderAmount || amount || 0).replace(/[^0-9]/g, ''), 10) || 0;

  const result = await couponService.validateCouponCode({
    code,
    customerId: requestingCustomerId,
    subtotal,
    service: service || 'all',
    category: category || 'all',
    paymentMethod: paymentMethod || null,
    existingAppliedCodes: Array.isArray(existingAppliedCodes) ? existingAppliedCodes : [],
  });

  if (!result.valid) {
    return res.status(400).json({ ...result, message: result.error });
  }

  return res.json(result);
});

app.post(['/api/coupons/apply', '/api/coupons/reserve'], couponRateLimiter, authRequired, async (req, res) => {
  const { code, service, category, amount, orderAmount, paymentMethod, existingAppliedCodes, reservationTtlMinutes } = req.body;
  if (!code) return res.status(400).json({ error: 'Coupon code is required.', message: 'Coupon code is required.' });

  const requestingCustomerId = req.auth.sub;
  const subtotal = parseInt(String(orderAmount || amount || 0).replace(/[^0-9]/g, ''), 10) || 0;

  try {
    const reservation = await couponService.reserveCoupon({
      code,
      customerId: requestingCustomerId,
      subtotal,
      service: service || 'all',
      category: category || 'all',
      paymentMethod: paymentMethod || null,
      existingAppliedCodes: Array.isArray(existingAppliedCodes) ? existingAppliedCodes : [],
      reservationTtlMinutes: reservationTtlMinutes || 10,
    });
    return res.json(reservation);
  } catch (err) {
    return res.status(err.status || 400).json({
      error: err.message || 'Unable to apply coupon.',
      message: err.message || 'Unable to apply coupon.',
      code: err.code || 'COUPON_APPLY_FAILED',
    });
  }
});

app.post('/api/coupons/remove', authRequired, async (req, res) => {
  const { reservationId, code } = req.body;
  const requestingCustomerId = req.auth.sub;

  try {
    const result = await couponService.releaseCouponReservation({
      reservationId,
      customerId: requestingCustomerId,
      code,
    });
    return res.json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      error: err.message || 'Failed to remove coupon.',
      message: err.message || 'Failed to remove coupon.',
    });
  }
});

app.get('/api/coupons/my-redemptions', authRequired, async (req, res) => {
  const requestingCustomerId = req.auth.sub;
  const redemptions = await couponService.getCustomerRedemptions(requestingCustomerId);
  return res.json({ success: true, redemptions });
});

// 4. Availability & Scheduling Slots Engine
app.get('/api/availability/slots', async (req, res) => {
  const { service = 'AC Service & Repair', date } = req.query;
  const targetDateStr = date || new Date().toISOString().split('T')[0];

  const standardSlots = [
    { id: 'slot_08_10', slot: '08:00 AM - 10:00 AM', time: '08:00 AM', startHour: 8 },
    { id: 'slot_10_12', slot: '10:00 AM - 12:00 PM', time: '10:00 AM', startHour: 10 },
    { id: 'slot_12_14', slot: '12:00 PM - 02:00 PM', time: '12:00 PM', startHour: 12 },
    { id: 'slot_14_16', slot: '02:00 PM - 04:00 PM', time: '02:00 PM', startHour: 14 },
    { id: 'slot_16_18', slot: '04:00 PM - 06:00 PM', time: '04:00 PM', startHour: 16 },
    { id: 'slot_18_20', slot: '06:00 PM - 08:00 PM', time: '06:00 PM', startHour: 18 },
  ];

  // Count active specialist workers
  const eligibleWorkers = await User.countDocuments({
    role: 'worker',
    status: 'active',
    services: { $in: [service] },
  });

  const workerCapacity = Math.max(1, eligibleWorkers || 3);

  // Check booked counts on this date
  const bookedSlots = await Booking.find({
    service,
    date: { $regex: new RegExp(escapeRegex(String(targetDateStr).trim().slice(0, 32)), 'i') },
    status: { $nin: ['CANCELLED', 'REJECTED'] },
  }).lean();

  const now = new Date();
  const isToday = targetDateStr === now.toISOString().split('T')[0];
  const currentHour = now.getHours();

  const computedSlots = standardSlots.map(s => {
    const bookedCount = bookedSlots.filter(b => b.time && (b.time.includes(s.time) || b.time.includes(s.slot))).length;
    const isPast = isToday && currentHour >= s.startHour;
    const isFull = bookedCount >= workerCapacity * 2;

    let available = true;
    let reason = '';

    if (isPast) {
      available = false;
      reason = 'Time slot passed';
    } else if (isFull) {
      available = false;
      reason = 'Fully booked';
    }

    return {
      id: s.id,
      slot: s.slot,
      time: s.time,
      available,
      remainingCapacity: Math.max(0, workerCapacity * 2 - bookedCount),
      reason,
    };
  });

  return res.json({
    date: targetDateStr,
    service,
    slots: computedSlots,
    allAvailable: computedSlots.some(s => s.available),
  });
});

app.get('/api/customer/slots', (req, res) => app._router.handle({ ...req, url: '/api/availability/slots' }, res));

// 5. Payment Gateway Configuration, Order Creation, Verification, Status, Webhooks & Refunds
app.get('/api/payments/config', (req, res) => {
  return res.json({
    paymentMode: 'CASH_ON_DELIVERY',
    onlinePaymentsEnabled: false,
    codEnabled: true,
    currency: 'INR',
  });
});

app.post('/api/payments/create-order', authRequired, requireRoles('customer'), (req, res) => {
  return res.status(410).json({
    error: 'Online payments via Razorpay have been permanently removed. Please use Cash on Delivery (COD).',
    code: 'PAYMENT_GATEWAY_REMOVED',
  });
});

app.post('/api/payments/verify', authRequired, requireRoles('customer', 'admin'), (req, res) => {
  return res.status(410).json({
    error: 'Online payment verification via Razorpay has been permanently removed.',
    code: 'PAYMENT_GATEWAY_REMOVED',
  });
});

app.get('/api/payments/:paymentId/status', authRequired, async (req, res) => {
  try {
    const id = req.params.paymentId;
    const payment = await Payment.findOne({
      $or: [
        { customId: id },
        { razorpayPaymentId: id },
        { paymentId: id },
        { razorpayOrderId: id },
        { orderId: id },
        { bookingId: id },
      ],
    }).sort({ createdAt: -1 });

    if (!payment) {
      return res.status(404).json({ error: 'Payment record not found.', code: 'PAYMENT_NOT_FOUND' });
    }

    // Role check: customer must own it, assigned worker, or admin
    const isOwner = String(payment.customerId) === String(req.auth.sub);
    const isAdmin = req.auth.role === 'admin';
    let isWorker = false;
    if (payment.workerId && String(payment.workerId) === String(req.auth.sub)) {
      isWorker = true;
    } else {
      const booking = await findBookingById(payment.bookingId);
      if (booking && String(booking.providerId) === String(req.auth.sub)) {
        isWorker = true;
      }
    }

    if (!isOwner && !isAdmin && !isWorker) {
      return res.status(403).json({ error: 'Unauthorized to view this payment status.', code: 'PAYMENT_FORBIDDEN' });
    }

    return res.json({
      paymentId: payment.customId,
      bookingId: payment.bookingId,
      orderId: payment.orderId,
      razorpayOrderId: payment.razorpayOrderId,
      razorpayPaymentId: payment.razorpayPaymentId,
      amount: payment.amount,
      currency: payment.currency,
      status: payment.status,
      method: payment.method,
      paidAt: payment.paidAt,
      refundStatus: payment.refundStatus,
      refundAmount: payment.refundAmount,
      refundId: payment.refundId,
      failureReason: payment.failureReason,
      createdAt: payment.createdAt,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve payment status.' });
  }
});

// Legacy Razorpay Webhook Endpoint (permanently disabled)
app.post('/api/payments/webhook', (req, res) => {
  return res.status(410).json({
    error: 'Razorpay webhook endpoint has been permanently removed.',
    code: 'PAYMENT_GATEWAY_REMOVED',
  });
});

app.post('/api/payments/refund', authRequired, async (req, res) => {
  try {
    const { paymentId, bookingId, amount, reason } = req.body;
    if (!paymentId && !bookingId) {
      return res.status(400).json({ error: 'Payment ID or Booking ID is required.', code: 'ID_REQUIRED' });
    }

    let payment = null;
    if (paymentId) {
      payment = await Payment.findOne({
        $or: [
          { customId: paymentId },
          { razorpayPaymentId: paymentId },
          { paymentId: paymentId },
          { orderId: paymentId },
        ],
      }).sort({ createdAt: -1 });
    }

    if (!payment && bookingId) {
      payment = await Payment.findOne({
        bookingId,
        status: { $in: ['PAID', 'CAPTURED', 'Settled', 'PARTIALLY_REFUNDED', 'REFUNDED'] },
      }).sort({ createdAt: -1 });

      if (!payment) {
        payment = await Payment.findOne({ bookingId }).sort({ createdAt: -1 });
      }
    }

    if (!payment) {
      return res.status(404).json({ error: 'Payment not found.', code: 'PAYMENT_NOT_FOUND' });
    }

    // Auth check: customer must own it or user must be admin
    const isOwner = String(payment.customerId) === String(req.auth.sub);
    const isAdmin = req.auth.role === 'admin';
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'Unauthorized to request refund for this payment.', code: 'FORBIDDEN' });
    }

    const remainingRefundable = Math.max(0, (payment.amount || 0) - (payment.refundAmount || 0));
    if (payment.status === 'REFUNDED' || remainingRefundable <= 0) {
      return res.status(400).json({ error: 'This payment has already been fully refunded.', code: 'ALREADY_REFUNDED' });
    }

    if (!['PAID', 'CAPTURED', 'Settled', 'PARTIALLY_REFUNDED'].includes(payment.status)) {
      return res.status(400).json({ error: `Cannot refund payment in ${payment.status} status. Only captured or partially refunded payments are eligible.`, code: 'INELIGIBLE_FOR_REFUND' });
    }

    const refundAmount = amount !== undefined && amount !== null ? Number(amount) : remainingRefundable;
    if (isNaN(refundAmount) || refundAmount <= 0) {
      return res.status(400).json({ error: 'Refund amount must be a positive number greater than zero.', code: 'INVALID_REFUND_AMOUNT' });
    }

    if (refundAmount > remainingRefundable) {
      return res.status(400).json({
        error: `Requested refund (₹${refundAmount}) exceeds the remaining refundable balance (₹${remainingRefundable}).`,
        code: 'EXCESSIVE_REFUND_AMOUNT',
        remainingRefundable,
      });
    }

    // Atomic concurrency lock: Transition status to REFUND_IN_FLIGHT to prevent race conditions
    const lockedPayment = await Payment.findOneAndUpdate(
      {
        _id: payment._id,
        status: { $in: ['PAID', 'CAPTURED', 'Settled', 'PARTIALLY_REFUNDED'] },
      },
      {
        $set: { status: 'REFUND_IN_FLIGHT' },
      },
      { new: true }
    );

    if (!lockedPayment) {
      return res.status(409).json({
        error: 'A refund operation is already in progress for this payment or its status has changed.',
        code: 'REFUND_CONFLICT',
      });
    }

    const totalRefunded = (lockedPayment.refundAmount || 0) + refundAmount;
    const isFullyRefunded = totalRefunded >= lockedPayment.amount;
    const finalPaymentStatus = isFullyRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
    const finalRefundStatus = isFullyRefunded ? 'REFUNDED' : 'PARTIAL';

    lockedPayment.status = finalPaymentStatus;
    lockedPayment.refundAmount = totalRefunded;
    lockedPayment.refundReason = reason || 'Customer dispute / policy refund';
    lockedPayment.refundedAt = new Date();
    lockedPayment.refundStatus = finalRefundStatus;
    await lockedPayment.save();

    const booking = await findBookingById(lockedPayment.bookingId);
    if (booking) {
      booking.paymentStatus = finalPaymentStatus;
      booking.refundStatus = finalRefundStatus;
      booking.refundAmount = totalRefunded;
      if (Array.isArray(booking.history)) {
        booking.history.push({
          from: booking.paymentStatus,
          to: finalPaymentStatus,
          by: req.auth.sub,
          role: req.auth.role,
          action: isFullyRefunded ? 'PAYMENT_REFUNDED' : 'PAYMENT_PARTIALLY_REFUNDED',
          note: `Refund of ₹${refundAmount} processed (${reason || 'Customer request'}). Total refunded: ₹${totalRefunded}`,
          at: new Date(),
        });
      }
      await booking.save();
    }

    await logFinancialAudit(isFullyRefunded ? 'PAYMENT_REFUNDED' : 'PAYMENT_PARTIALLY_REFUNDED', lockedPayment.customId, req.auth.sub, req.auth.role, refundAmount, {
      bookingId: lockedPayment.bookingId,
      reason,
      refundId: lockedPayment.refundId,
      totalRefunded,
    });

    return res.json({
      success: true,
      message: `${isFullyRefunded ? 'Full' : 'Partial'} refund successfully processed and recorded.`,
      refundId: lockedPayment.refundId,
      refundAmount,
      totalRefunded,
      remainingRefundable: Math.max(0, lockedPayment.amount - totalRefunded),
      status: lockedPayment.status,
    });
  } catch (err) {
    console.error('[REFUND] Error in refund endpoint:', err.message);
    return res.status(500).json({ error: err.message || 'Refund processing failed.' });
  }
});

// 6. Create Booking (Both /api/bookings and /api/customer/bookings)
const recentBookingKeys = new Map();

async function handleCreateBooking(req, res) {
  const {
    service,
    category,
    date,
    time,
    slot,
    address,
    addressDetails,
    quantity,
    addOns,
    cartItems,
    couponCode,
    paymentMethod,
    clientBookingKey,
    selectedPackage,
  } = req.body;

  if (!service && (!Array.isArray(cartItems) || cartItems.length === 0)) {
    return res.status(400).json({ error: 'Service is required.' });
  }

  // Validate that requested service or cart items are active and visible
  if (service || req.body.serviceId) {
    let srvRecord = await getCachedService(service || req.body.serviceId);
    if (!srvRecord) {
      srvRecord = await Service.findOne({
        $or: [
          { name: new RegExp(`^${escapeRegex(String(service || '').trim().slice(0, 100))}$`, 'i') },
          { customId: service },
          { customId: req.body.serviceId },
          { _id: /^[0-9a-fA-F]{24}$/.test(req.body.serviceId || '') ? req.body.serviceId : null },
        ],
      });
    }
    if (srvRecord && (srvRecord.is_visible === false || srvRecord.active === false)) {
      const errMsg = `The service "${srvRecord.name}" is currently unavailable or inactive.`;
      return res.status(400).json({
        error: errMsg,
        message: errMsg,
        code: 'SERVICE_UNAVAILABLE',
      });
    }
  }
  if (Array.isArray(cartItems) && cartItems.length > 0) {
    const itemIds = [];
    const itemNames = [];
    for (const item of cartItems) {
      if (item.serviceId || item.id) itemIds.push(item.serviceId || item.id);
      if (item.serviceName || item.name) itemNames.push(item.serviceName || item.name);
    }
    const orConditions = [];
    if (itemIds.length > 0) {
      const validObjIds = itemIds.filter(id => /^[0-9a-fA-F]{24}$/.test(id));
      orConditions.push({ customId: { $in: itemIds } });
      if (validObjIds.length > 0) orConditions.push({ _id: { $in: validObjIds } });
    }
    if (itemNames.length > 0) {
      orConditions.push({ name: { $in: itemNames } });
    }
    if (orConditions.length > 0) {
      const srvRecords = await Service.find({ $or: orConditions }).select('name active is_visible').lean();
      for (const srvRecord of srvRecords) {
        if (srvRecord && (srvRecord.is_visible === false || srvRecord.active === false)) {
          const errMsg = `The service "${srvRecord.name}" in your cart is currently unavailable or inactive.`;
          return res.status(400).json({
            error: errMsg,
            message: errMsg,
            code: 'SERVICE_UNAVAILABLE',
          });
        }
      }
    }
  }

  // Persistent MongoDB Idempotency Check & Atomic Concurrency Guard
  const idempotencyKey = req.headers['x-idempotency-key'] || clientBookingKey;
  let isIdempotencyLeader = false;
  if (idempotencyKey) {
    const existingRecord = await IdempotencyKey.findOne({ customerId: req.auth.sub, idempotencyKey });
    if (existingRecord && existingRecord.response) {
      return res.status(existingRecord.statusCode || 200).json(existingRecord.response);
    }

    try {
      await IdempotencyKey.create({
        customerId: req.auth.sub,
        idempotencyKey,
        requestHash: crypto.createHash('sha256').update(JSON.stringify(req.body)).digest('hex'),
        status: 'IN_FLIGHT',
        response: null,
        statusCode: 200,
      });
      isIdempotencyLeader = true;
    } catch (dupErr) {
      if (dupErr.code === 11000) {
        // Concurrent duplicate request arrived! Wait for leader to complete with adaptive backoff
        for (let attempt = 0; attempt < 40; attempt++) {
          const delay = Math.min(20 + attempt * 10, 150);
          await new Promise((r) => setTimeout(r, delay));
          const completed = await IdempotencyKey.findOne({ customerId: req.auth.sub, idempotencyKey });
          if (completed && completed.response) {
            return res.status(completed.statusCode || 200).json(completed.response);
          }
        }
        const fallback = await IdempotencyKey.findOne({ customerId: req.auth.sub, idempotencyKey });
        if (fallback && fallback.response) {
          return res.status(fallback.statusCode || 200).json(fallback.response);
        }
        return res.status(409).json({
          error: 'A booking with this idempotency key is already being processed.',
          code: 'IDEMPOTENCY_IN_FLIGHT',
        });
      }
    }
  }

  // Validate coupon prior usage before calculating authoritative price
  if (couponCode) {
    const cleanCouponCode = String(couponCode).trim().toUpperCase();
    const candidateSubtotal = (Array.isArray(cartItems) && cartItems.length > 0)
      ? cartItems.reduce((acc, it) => acc + (Number(it.price) || 499) * (Number(it.quantity) || 1), 0)
      : 499;
    const val = await couponService.validateCouponCode({
      code: cleanCouponCode,
      customerId: req.auth.sub,
      subtotal: candidateSubtotal,
      service: service || 'all',
      category: category || (cartItems && cartItems[0] && cartItems[0].category) || 'all',
    });
    if (!val.valid) {
      return res.status(400).json({
        error: val.error,
        message: val.error,
        code: val.code || 'COUPON_INVALID',
      });
    }
  }

  const effectiveServiceName = service || (cartItems && cartItems[0] ? (cartItems[0].serviceName || cartItems[0].name) : 'Home Service');
  const priceBreakdown = await calculateAuthoritativePrice(effectiveServiceName, addOns, couponCode, quantity, cartItems, req.auth.sub, selectedPackage);
  const authoritativePrice = `₹${priceBreakdown.totalAmount}`;
  const generatedOtp = String(Math.floor(1000 + Math.random() * 9000));
  const bookingId = `BK-${Date.now().toString().slice(-6)}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  const user = await findUserByIdOrIdentifier(req.auth.sub);
  const locInput = req.body.serviceAddress || req.body.location || req.body.serviceLocation || {};
  const finalAddress =
    (locInput && (locInput.formattedAddress || locInput.address)) ||
    address ||
    (addressDetails && (addressDetails.formattedAddress || addressDetails.address)) ||
    (user && user.address) ||
    '';

  if (!finalAddress || finalAddress.trim().length === 0) {
    return res.status(400).json({ error: 'Service address is required.', code: 'LOCATION_REQUIRED' });
  }

  const rawLat =
    req.body.latitude !== undefined
      ? req.body.latitude
      : (req.body.lat !== undefined
          ? req.body.lat
          : (locInput.latitude !== undefined
              ? locInput.latitude
              : (locInput.lat !== undefined
                  ? locInput.lat
                  : (addressDetails && (addressDetails.latitude !== undefined ? addressDetails.latitude : addressDetails.lat)))));
  const rawLng =
    req.body.longitude !== undefined
      ? req.body.longitude
      : (req.body.lng !== undefined
          ? req.body.lng
          : (locInput.longitude !== undefined
              ? locInput.longitude
              : (locInput.lng !== undefined
                  ? locInput.lng
                  : (addressDetails && (addressDetails.longitude !== undefined ? addressDetails.longitude : addressDetails.lng)))));

  const parsedLat = Number(rawLat);
  const parsedLng = Number(rawLng);

  if (
    rawLat === undefined || rawLng === undefined ||
    isNaN(parsedLat) || isNaN(parsedLng) ||
    parsedLat < -90 || parsedLat > 90 ||
    parsedLng < -180 || parsedLng > 180 ||
    (parsedLat === 0 && parsedLng === 0)
  ) {
    return res.status(400).json({
      error: 'Valid GPS latitude and longitude coordinates are required for service dispatch.',
      code: 'INVALID_COORDINATES',
    });
  }

  // Address ownership validation if saved addressId was supplied
  const targetAddressId = req.body.addressId || (addressDetails && addressDetails.id) || (locInput && locInput.addressId);
  if (targetAddressId && user && user.addresses && user.addresses.length > 0) {
    const isOwned = user.addresses.some(a => a.id === targetAddressId);
    if (!isOwned) {
      return res.status(403).json({ error: 'Unauthorized access to address record.', code: 'UNAUTHORIZED_ADDRESS' });
    }
  }

  const finalHouse = (
    locInput.house ||
    locInput.houseNumber ||
    (addressDetails && (addressDetails.house || addressDetails.houseNumber)) ||
    req.body.house ||
    req.body.houseNumber ||
    (finalAddress ? finalAddress.split(',')[0] : '') ||
    ''
  ).toString().trim();
  if (!finalHouse) {
    return res.status(400).json({
      error: 'House / Door / Flat number is mandatory for service booking.',
      code: 'HOUSE_NUMBER_REQUIRED',
    });
  }
  const finalStreet = locInput.street || locInput.line1 || (addressDetails && addressDetails.line1) || req.body.street || req.body.line1 || '';
  const finalArea = locInput.area || locInput.locality || (addressDetails && addressDetails.area) || req.body.area || req.body.locality || '';
  const finalCity = locInput.city || (addressDetails && addressDetails.city) || req.body.city || (finalAddress.includes(',') ? finalAddress.split(',').slice(-2, -1)[0].trim() : '');
  const finalDistrict = locInput.district || (addressDetails && addressDetails.district) || req.body.district || '';
  const finalState = locInput.state || (addressDetails && addressDetails.state) || req.body.state || '';
  const finalPincode = locInput.pincode || locInput.postalCode || (addressDetails && addressDetails.pincode) || req.body.pincode || req.body.postalCode || '';
  const finalLandmark = locInput.landmark || (addressDetails && addressDetails.landmark) || req.body.landmark || '';
  const isConsistent = validateAddressCoordinatesMatch(finalAddress, finalCity, finalState, parsedLat, parsedLng);
  if (!isConsistent) {
    return res.status(400).json({
      error: 'Location details do not match. Please confirm your location again.',
      code: 'LOCATION_MISMATCH',
    });
  }

  // Exclusive HomeStepIn Trichy Service Area Boundary Validation
  const coverageCheck = await validateServiceLocation({
    latitude: parsedLat,
    longitude: parsedLng,
    address: finalAddress,
    city: finalCity,
    state: finalState,
    pincode: finalPincode,
  });

  if (!coverageCheck.isServiceable) {
    await logOutOfAreaAttempt({
      type: 'BOOKING_ATTEMPT',
      userId: req.auth.sub,
      userRole: req.auth.role || 'customer',
      userEmail: user ? user.email : null,
      userPhone: user ? user.phone : null,
      address: finalAddress,
      city: finalCity,
      state: finalState,
      pincode: finalPincode,
      latitude: parsedLat,
      longitude: parsedLng,
      reason: OUT_OF_AREA_MESSAGE,
      ip: req.ip || req.headers['x-forwarded-for'],
      source: req.body.source || locInput.source || 'GPS',
    });

    return res.status(422).json({
      error: OUT_OF_AREA_MESSAGE,
      message: OUT_OF_AREA_MESSAGE,
      code: 'OUT_OF_SERVICE_AREA',
    });
  }

  const finalMobile = (user && user.phone) || req.body.mobileNumber || req.body.customerPhone || '+919876543210';
  const finalAccuracy = locInput.accuracy !== undefined ? Number(locInput.accuracy) : (req.body.accuracy !== undefined ? Number(req.body.accuracy) : (addressDetails && addressDetails.accuracy !== undefined ? Number(addressDetails.accuracy) : 10));
  const finalSource = locInput.source || req.body.source || (addressDetails && addressDetails.source) || 'GPS';

  const serviceAddressSnapshot = {
    formattedAddress: finalAddress.trim(),
    houseNumber: finalHouse,
    street: finalStreet,
    area: finalArea,
    locality: finalArea,
    city: finalCity,
    district: finalDistrict,
    state: finalState,
    pincode: finalPincode,
    postalCode: finalPincode,
    country: 'India',
    landmark: finalLandmark,
    mobileNumber: finalMobile,
    latitude: parsedLat,
    longitude: parsedLng,
    accuracy: finalAccuracy,
    addressId: targetAddressId || null,
    source: finalSource,
    confirmedAt: new Date(),
  };

  const structuredLocation = {
    address: finalAddress.trim(),
    area: finalArea,
    city: finalCity,
    state: finalState,
    pincode: finalPincode,
    latitude: parsedLat,
    longitude: parsedLng,
  };

  const paymentStatus = 'PENDING';

  // Canonical scheduling ISO date computation
  const bookingDateStr = date || new Date(Date.now() + 86400000).toISOString().split('T')[0];
  const bookingTimeStr = slot || time || '10:00 AM';
  const effectiveCategoryName = category || (cartItems && cartItems[0] && cartItems[0].category) || 'Home Service';

  // Authoritative booking-level guarantee snapshot at creation time (never trust client-supplied duration)
  const guaranteePolicy = await warrantyService.resolveApplicableWarrantyPolicy(
    effectiveServiceName,
    effectiveCategoryName
  );
  const guaranteeSnapshotAt = new Date();

  const newBooking = await Booking.create({
    customId: bookingId,
    customerId: req.auth.sub,
    customer: user ? user._id : undefined,
    customerName: req.auth.name || (user ? user.name : 'Customer'),
    customerPhone: (user && user.phone) || '+919876543210',
    service: effectiveServiceName,
    category: effectiveCategoryName,
    warrantyEnabled: Boolean(guaranteePolicy.enabled),
    warrantyDays: Number(guaranteePolicy.warrantyDays || 0),
    warrantyEndDate: null,
    guaranteePeriodDays: Number(guaranteePolicy.warrantyDays || 0),
    guaranteeStartAt: null,
    guaranteeExpiresAt: null,
    guaranteeSource: guaranteePolicy.guaranteeSource || 'GLOBAL',
    guaranteePolicyVersion: guaranteePolicy.policyVersion || 1,
    guaranteeSnapshotAt,
    providerId: null,
    providerName: null,
    providerPhone: null,
    date: bookingDateStr,
    time: bookingTimeStr,
    scheduledAt: new Date(),
    address: finalAddress.trim(),
    area: finalArea,
    city: finalCity,
    state: finalState,
    pincode: finalPincode,
    serviceAddress: serviceAddressSnapshot,
    location: structuredLocation,
    latitude: parsedLat,
    longitude: parsedLng,
    locationAccuracy: finalAccuracy,
    price: authoritativePrice,
    priceNum: priceBreakdown.totalAmount,
    priceBreakdown,
    selectedPackage: priceBreakdown.package || selectedPackage || {
      id: 'standard',
      name: 'Standard Service',
      basePrice: priceBreakdown.basePrice || 499,
      priceExtra: priceBreakdown.packageExtra || 0,
      totalPrice: (priceBreakdown.basePrice || 499) + (priceBreakdown.packageExtra || 0),
    },
    cartItems: Array.isArray(cartItems) ? cartItems : [],
    status: BOOKING_STATES.CONFIRMED,
    startOtp: generatedOtp,
    paymentStatus,
    paymentMethod: paymentMethod || 'Pay Online',
    serviceAreaCode: coverageCheck.serviceAreaCode || 'TRICHY_CENTRAL',
    isServiceAreaVerified: true,
  });

  // Atomically record coupon usage and finalize redemption
  if (priceBreakdown.couponCode && priceBreakdown.discount > 0) {
    try {
      await couponService.finalizeCouponRedemption({
        reservationId: req.body.reservationId || null,
        couponCode: priceBreakdown.couponCode,
        customerId: req.auth.sub,
        bookingId: newBooking.customId,
        discountAmount: priceBreakdown.discount,
        originalAmount: priceBreakdown.subtotal,
        finalAmount: priceBreakdown.totalAmount,
      });
    } catch (couponErr) {
      await Booking.deleteOne({ _id: newBooking._id });
      return res.status(couponErr.status || 400).json({
        error: couponErr.message || `Coupon ${priceBreakdown.couponCode} could not be applied.`,
        message: couponErr.message || `Coupon ${priceBreakdown.couponCode} could not be applied.`,
        code: couponErr.code || 'COUPON_REDEMPTION_FAILED',
      });
    }
  }

  // ── Parallel Operations: Audit, Customer Notification & Targeted Worker Discovery ──
  const [auditLog, custNotif, potentialWorkers, busyWorkerBookings] = await Promise.all([
    logFinancialAudit('BOOKING_PRICED', newBooking.customId, req.auth.sub, 'customer', priceBreakdown.totalAmount, priceBreakdown),
    createAndDispatchNotification({
      recipientId: newBooking.customerId,
      eventId: `evt_bk_create_${newBooking.customId}`,
      type: 'BOOKING_CONFIRMED',
      priority: 'IMPORTANT',
      title: 'Booking Confirmed',
      body: `Your service booking for ${newBooking.service} (#${newBooking.customId}) is confirmed for ${newBooking.date} at ${newBooking.time}.`,
      bookingId: newBooking.customId,
      deepLink: `homestepin://bookings/${newBooking.customId}`,
    }).catch((e) => console.warn('[Customer Booking Notification Error]:', e.message)),
    getEligibleWorkerCandidates(newBooking.service, newBooking.category),
    getBusyWorkerBookings(),
  ]);

  const busyWorkerIds = new Set(busyWorkerBookings.map(b => String(b.providerId)));

  // 2. Filter workers by busy status and service radius
  const bookingLat = typeof newBooking.latitude === 'number' && !isNaN(newBooking.latitude) ? newBooking.latitude : null;
  const bookingLng = typeof newBooking.longitude === 'number' && !isNaN(newBooking.longitude) ? newBooking.longitude : null;
  const payoutAmount = Math.round((newBooking.priceNum || 500) * 0.8);
  const payoutFormatted = `₹${payoutAmount}`;

  console.log(`[BOOKING_DISPATCH_START] bookingId=${newBooking.customId} service="${newBooking.service}" category="${newBooking.category}" customerId=${newBooking.customerId} potentialWorkersFound=${potentialWorkers.length}`);

  const eligibleWorkers = [];

  for (const worker of potentialWorkers) {
    const workerIdStr = worker._id ? worker._id.toString() : (worker.customId || worker.id);
    if (!workerIdStr) continue;

    if (busyWorkerIds.has(workerIdStr) || (worker.customId && busyWorkerIds.has(worker.customId))) {
      console.log(`[WORKER_BUSY_SKIP] workerId=${workerIdStr} is currently assigned to active job`);
      continue;
    }

    // Distance calculation only if BOTH worker AND booking have valid non-zero coordinates
    let distKm = 0;
    if (
      typeof worker.latitude === 'number' && typeof worker.longitude === 'number' &&
      worker.latitude !== 0 && worker.longitude !== 0 &&
      bookingLat !== null && bookingLng !== null &&
      bookingLat !== 0 && bookingLng !== 0
    ) {
      distKm = calculateHaversineDistanceKm(worker.latitude, worker.longitude, bookingLat, bookingLng);
      const maxRadius = worker.serviceRadiusKm || 25;
      if (distKm > maxRadius) {
        console.log(`[WORKER_DISTANCE_SKIP] workerId=${workerIdStr} distKm=${distKm.toFixed(1)} > maxRadius=${maxRadius}`);
        continue;
      }
    }

    eligibleWorkers.push({
      worker,
      distanceKm: distKm,
    });
  }

  // Safety Net: If distance filter excluded all workers (e.g. mobile GPS variance in Trichy),
  // retain candidate workers in the service area so the dispatch is not left with 0 workers
  if (eligibleWorkers.length === 0 && potentialWorkers.length > 0) {
    console.log(`[WORKER_DISTANCE_SAFETY_NET] Retaining all ${potentialWorkers.length} candidate workers in area`);
    for (const worker of potentialWorkers) {
      const workerIdStr = worker._id ? worker._id.toString() : (worker.customId || worker.id);
      if (!workerIdStr || busyWorkerIds.has(workerIdStr)) continue;
      eligibleWorkers.push({ worker, distanceKm: 0 });
    }
  }

  // 3. Dispatch targeted notifications, durable outbox jobs, immediate push, and WebSocket alerts
  const candidateBatch = eligibleWorkers;
  const eligibleWorkerIds = candidateBatch.map(item => {
    const wDoc = item.worker || item;
    return wDoc._id ? wDoc._id.toString() : (wDoc.customId || wDoc.id);
  }).filter(Boolean);

  console.log(`[BOOKING_DISPATCH_ELIGIBLE] bookingId=${newBooking.customId} eligibleCount=${candidateBatch.length} workerIds=${eligibleWorkerIds.join(',')}`);

  if (candidateBatch.length > 0) {
    const notifBatch = [];
    const outboxBatch = [];

    for (const item of candidateBatch) {
      const workerDoc = item.worker || item;
      const distanceKm = typeof item.distanceKm === 'number' ? item.distanceKm : 0;
      const workerIdStr = workerDoc._id ? workerDoc._id.toString() : (workerDoc.customId || workerDoc.id);

      if (!workerIdStr) {
        console.warn('[Dispatch Warning] Skipping eligible worker candidate: missing valid worker ID');
        continue;
      }

      const formattedDistance = distanceKm > 0 ? `${distanceKm} km` : 'Near you';
      const notificationId = `notif_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const eventId = `evt_offer_${newBooking.customId}_${workerIdStr}`;
      const title = 'New Service Request Available! ⚡';
      const body = `New ${newBooking.service} job in ${newBooking.area || newBooking.city || 'Trichy'} (${formattedDistance}). Payout: ${payoutFormatted}`;
      const deepLink = `homestepin://bookings/${newBooking.customId}`;

      notifBatch.push({
        notificationId,
        recipientId: workerIdStr,
        eventId,
        type: 'NEW_JOB_OFFER',
        priority: 'CRITICAL',
        title,
        body,
        bookingId: newBooking.customId,
        deepLink,
        read: false,
      });

      outboxBatch.push({
        outboxId: `ob_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
        notificationId,
        recipientId: workerIdStr,
        type: 'NEW_JOB_OFFER',
        channel: 'PUSH',
        payload: {
          title,
          body,
          deepLink,
          bookingId: newBooking.customId,
          metadata: {
            type: 'NEW_JOB_OFFER',
            service: newBooking.service,
            category: newBooking.category,
            bookingId: newBooking.customId,
            distance: formattedDistance,
            payout: payoutFormatted,
            workerCustomId: workerDoc.customId || null,
            workerMongoId: workerDoc._id ? workerDoc._id.toString() : null,
          },
          sound: 'homestepin_notification.wav',
          android: {
            channelId: 'homestepin_jobs_v2',
            sound: 'homestepin_notification',
          },
        },
        status: 'PENDING',
        priority: 10,
        attempts: 0,
      });
    }

    if (notifBatch.length > 0) {
      await Notification.insertMany(notifBatch, { ordered: false }).catch(() => {});
    }

    if (outboxBatch.length > 0) {
      // Idempotent insertion of durable FCM outbox records (dispatched once via processOutboxQueue)
      for (const ob of outboxBatch) {
        try {
          await NotificationOutbox.findOneAndUpdate(
            { notificationId: ob.notificationId, channel: ob.channel || 'PUSH' },
            {
              $setOnInsert: {
                ...ob,
                eventId: ob.eventId || `evt_job_offer_${newBooking.customId}_${ob.recipientId}`,
              },
            },
            { upsert: true, returnDocument: 'after' }
          );
        } catch (e) {
          console.warn('[Outbox Create Warning] Could not insert outbox record for worker:', e.message);
        }
      }
      setImmediate(processOutboxQueue);
    }

    // Offload real-time socket broadcasting to next event tick
    setImmediate(() => {
      for (const item of candidateBatch) {
        const worker = item.worker || item;
        const distanceKm = typeof item.distanceKm === 'number' ? item.distanceKm : 0;
        const workerIdStr = worker._id ? worker._id.toString() : (worker.customId || worker.id);
        if (!workerIdStr) continue;

        const workerRoom = `user_${workerIdStr}`;
        const formattedDistance = distanceKm > 0 ? `${distanceKm} km` : 'Near you';

        const jobOfferPayload = {
          id: `JOB-${newBooking.customId.replace('BK-', '')}`,
          bookingId: newBooking.customId,
          service: newBooking.service,
          category: newBooking.category,
          date: newBooking.date,
          time: newBooking.time,
          address: newBooking.address,
          area: newBooking.area || newBooking.city,
          city: newBooking.city,
          pincode: newBooking.pincode,
          serviceAddress: newBooking.serviceAddress,
          latitude: newBooking.latitude,
          longitude: newBooking.longitude,
          distance: formattedDistance,
          distanceKm: distanceKm > 0 ? distanceKm : null,
          payout: payoutFormatted,
          status: 'Requested',
          offeredAt: new Date().toISOString(),
        };

        broadcastToRoom(workerRoom, {
          type: 'NEW_JOB_OFFER',
          job: jobOfferPayload,
        });
        broadcastToRoom(workerRoom, {
          type: 'NEW_JOB_AVAILABLE',
          booking: jobOfferPayload,
        });
      }
      processOutboxQueue();
    });
  } else {
    // No eligible partner exists for this category/area -> mark awaiting assignment & notify Admin
    await Booking.updateOne(
      { _id: newBooking._id },
      {
        $push: {
          history: {
            from: newBooking.status,
            to: newBooking.status,
            by: 'SYSTEM',
            role: 'system',
            at: new Date(),
            action: 'AWAITING_ASSIGNMENT',
            note: `No active approved partner found for category "${newBooking.category || newBooking.service}".`,
          },
        },
      }
    ).catch(() => {});

    try {
      const admins = await User.find({ role: 'admin', status: 'active' }).select('_id customId').lean();
      for (const adm of admins) {
        await createAndDispatchNotification({
          recipientId: adm._id ? adm._id.toString() : adm.customId,
          eventId: `evt_awaiting_assign_${newBooking.customId}_${adm._id}`,
          type: 'BOOKING_AWAITING_ASSIGNMENT',
          priority: 'HIGH',
          title: 'Booking Awaiting Partner Assignment',
          body: `No eligible partner in "${newBooking.category || newBooking.service}" for booking #${newBooking.customId}.`,
          bookingId: newBooking.customId,
        });
      }
    } catch (_) {}

    broadcastToAdmins({
      type: 'BOOKING_AWAITING_ASSIGNMENT',
      bookingId: newBooking.customId,
      service: newBooking.service,
      category: newBooking.category,
    });
  }

  const responseData = {
    booking: formatBooking(newBooking, 'customer'),
    dispatch: {
      status: eligibleWorkers.length > 0 ? 'DISPATCHED' : 'AWAITING_ASSIGNMENT',
      eligibleWorkersCount: eligibleWorkers.length,
    },
    priceBreakdown: newBooking.priceBreakdown,
  };

  if (idempotencyKey) {
    try {
      await IdempotencyKey.findOneAndUpdate(
        { customerId: req.auth.sub, idempotencyKey },
        {
          $set: {
            status: 'COMPLETED',
            bookingId: newBooking.customId,
            response: responseData,
            statusCode: 201,
          },
        },
        { upsert: true }
      );
    } catch (e) {}
  }

  broadcastToAdmins({
    type: 'NEW_BOOKING_CREATED',
    booking: responseData.booking,
  });

  return res.status(201).json(responseData);
}

app.post('/api/bookings', authRequired, requireRoles('customer'), handleCreateBooking);
app.post('/api/customer/bookings', authRequired, requireRoles('customer'), handleCreateBooking);

// 4. Get Customer Bookings (Both /api/bookings and /api/customer/bookings)
async function handleGetCustomerBookings(req, res) {
  const { statusFilter = 'all', page = 1, limit = 50 } = req.query;
  const pageNum = Math.max(1, parseInt(page));
  const limitNum = Math.max(1, parseInt(limit));

  let query = { customerId: req.auth.sub };

  if (statusFilter === 'upcoming') {
    query.status = {
      $in: [
        BOOKING_STATES.PENDING,
        BOOKING_STATES.CONFIRMED,
        BOOKING_STATES.WORKER_ASSIGNED,
        BOOKING_STATES.WORKER_ACCEPTED,
        'Pending',
        'Confirmed',
        'Accepted',
        'Requested',
        'SEARCHING_WORKER',
      ],
    };
  } else if (statusFilter === 'active') {
    query.status = {
      $in: [
        BOOKING_STATES.TRAVELLING,
        BOOKING_STATES.ARRIVED,
        BOOKING_STATES.ENTERED_HOME,
        BOOKING_STATES.WORK_STARTED,
        BOOKING_STATES.WORK_FINISHED,
        'Travelling',
        'Worker on the way',
        'Arrived',
        'EnteredHome',
        'Work started',
        'InProgress',
      ],
    };
  } else if (statusFilter === 'completed') {
    query.status = {
      $in: [
        BOOKING_STATES.COMPLETED,
        BOOKING_STATES.CUSTOMER_CONFIRMED,
        BOOKING_STATES.PAYMENT_COMPLETED,
        'Completed',
      ],
    };
  } else if (statusFilter === 'cancelled') {
    query.status = {
      $in: [
        BOOKING_STATES.CANCELLED,
        BOOKING_STATES.EXPIRED,
        BOOKING_STATES.DECLINED,
        'Cancelled',
        'CANCELLED',
      ],
    };
  }

  const [total, bookings] = await Promise.all([
    Booking.countDocuments(query),
    Booking.find(query)
      .sort({ createdAt: -1 })
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .lean(),
  ]);

  const formatted = bookings.map(b => formatBooking(b, 'customer'));

  return res.json({
    bookings: formatted,
    pagination: {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum) || 1,
    },
  });
}

app.get('/api/bookings', authRequired, handleGetCustomerBookings);
app.get('/api/customer/bookings', authRequired, requireRoles('customer'), handleGetCustomerBookings);

// 5. Customer Booking Details
async function handleGetBookingDetails(req, res) {
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });

  const isCustomer = booking.customerId === req.auth.sub;
  const isWorker = booking.providerId === req.auth.sub;
  const isAdmin = req.auth.role === 'admin';

  if (!isCustomer && !isWorker && !isAdmin) {
    return res.status(403).json({ error: 'Unauthorized.' });
  }

  const formatted = formatBooking(booking);
  return res.json({
    booking: formatted,
    payment: { status: booking.paymentStatus, amount: booking.priceNum },
    quotes: booking.quote ? [booking.quote] : [],
  });
}

app.get('/api/bookings/:id', authRequired, handleGetBookingDetails);
app.get('/api/customer/bookings/:id', authRequired, requireRoles('customer'), handleGetBookingDetails);

// ── Centralized Authoritative Booking State Machine ───────────────────
const STATE_TRANSITION_RULES = {
  ACCEPT_JOB: {
    roles: ['worker'],
    from: [BOOKING_STATES.PENDING, BOOKING_STATES.CONFIRMED, BOOKING_STATES.WORKER_ASSIGNED, BOOKING_STATES.DECLINED],
    to: BOOKING_STATES.WORKER_ACCEPTED,
  },
  START_JOURNEY: {
    roles: ['worker', 'admin'],
    from: [BOOKING_STATES.WORKER_ACCEPTED],
    to: BOOKING_STATES.TRAVELLING,
  },
  ARRIVE: {
    roles: ['worker', 'admin'],
    from: [BOOKING_STATES.TRAVELLING],
    to: BOOKING_STATES.ARRIVED,
  },
  ENTER_HOME: {
    roles: ['worker', 'admin'],
    from: [BOOKING_STATES.ARRIVED],
    to: BOOKING_STATES.ENTERED_HOME,
  },
  VERIFY_OTP_START: {
    roles: ['worker', 'admin'],
    from: [BOOKING_STATES.ARRIVED, BOOKING_STATES.ENTERED_HOME],
    to: BOOKING_STATES.WORK_STARTED,
  },
  START_JOB: {
    roles: ['worker', 'admin'],
    from: [BOOKING_STATES.ARRIVED, BOOKING_STATES.ENTERED_HOME],
    to: BOOKING_STATES.WORK_STARTED,
  },
  SUBMIT_QUOTE: {
    roles: ['worker', 'admin'],
    from: [BOOKING_STATES.ARRIVED, BOOKING_STATES.ENTERED_HOME, BOOKING_STATES.WORK_STARTED],
    to: null,
  },
  APPROVE_QUOTE: {
    roles: ['customer', 'admin'],
    from: [BOOKING_STATES.ARRIVED, BOOKING_STATES.ENTERED_HOME, BOOKING_STATES.WORK_STARTED],
    to: null,
  },
  REJECT_QUOTE: {
    roles: ['customer', 'admin'],
    from: [BOOKING_STATES.ARRIVED, BOOKING_STATES.ENTERED_HOME, BOOKING_STATES.WORK_STARTED],
    to: null,
  },
  FINISH_WORK: {
    roles: ['worker', 'admin'],
    from: [BOOKING_STATES.WORK_STARTED],
    to: BOOKING_STATES.COMPLETED,
  },
  CONFIRM_COMPLETION: {
    roles: ['customer', 'admin'],
    from: [BOOKING_STATES.WORK_FINISHED, BOOKING_STATES.COMPLETED],
    to: BOOKING_STATES.COMPLETED,
  },
  CANCEL_BOOKING: {
    roles: ['customer', 'admin'],
    from: [
      BOOKING_STATES.PENDING,
      BOOKING_STATES.CONFIRMED,
      BOOKING_STATES.WORKER_ASSIGNED,
      BOOKING_STATES.WORKER_ACCEPTED,
      BOOKING_STATES.TRAVELLING,
      BOOKING_STATES.ARRIVED,
    ],
    to: BOOKING_STATES.CANCELLED,
  },
  ADMIN_OVERRIDE: {
    roles: ['admin'],
    from: null,
    to: null,
  },
};

async function transitionBooking(bookingId, action, actor, payload = {}) {
  const rule = STATE_TRANSITION_RULES[action];
  if (!rule) {
    throw { status: 400, message: `Unknown state action: ${action}` };
  }

  // Role authorization check
  if (!rule.roles.includes(actor.role)) {
    throw { status: 403, message: `Role '${actor.role}' is not authorized to execute action '${action}'.` };
  }

  const booking = await findBookingById(bookingId);
  if (!booking) {
    throw { status: 404, message: 'Booking not found.' };
  }

  // Party Authorization check
  const actorUser = await findUserByIdOrIdentifier(actor.sub);
  const actorMongoId = actorUser && actorUser._id ? actorUser._id.toString() : null;
  const actorCustomId = actorUser && (actorUser.customId || actorUser.id) ? (actorUser.customId || actorUser.id) : null;

  const isCustomer = String(booking.customerId) === String(actor.sub) ||
    (actorMongoId && String(booking.customerId) === actorMongoId) ||
    (actorCustomId && String(booking.customerId) === actorCustomId);

  const isAssignedWorker = (booking.providerId && (
      String(booking.providerId) === String(actor.sub) ||
      (actorMongoId && String(booking.providerId) === actorMongoId) ||
      (actorCustomId && String(booking.providerId) === actorCustomId)
    )) ||
    (booking.worker && (
      String(booking.worker) === String(actor.sub) ||
      (actorMongoId && String(booking.worker) === actorMongoId) ||
      (actorCustomId && String(booking.worker) === actorCustomId)
    ));
  const isAdmin = actor.role === 'admin';

  const prevStatus = normalizeState(booking.status);
  const targetStatus = action === 'ADMIN_OVERRIDE' ? (payload.targetStatus ? normalizeState(payload.targetStatus) : prevStatus) : rule.to;

  if (action === 'ACCEPT_JOB') {
    // Unassigned worker must be active, specialized, and verified for Trichy service area
    const worker = actorUser || await findUserByIdOrIdentifier(actor.sub);
    if (!worker || worker.status !== 'active') {
      throw { status: 403, message: 'Account is inactive or suspended.' };
    }
    if (!isWorkerServiceAreaValid(worker)) {
      throw {
        status: 403,
        message: 'Worker is not authorized for HomeStepIn Trichy service area.',
        code: 'WORKER_SERVICE_AREA_UNAUTHORIZED',
      };
    }
    await getCachedService(booking.service).catch(() => null);
    const catalogList = Array.from(serviceCatalogCache.values());
    if (!categoryEligibility.isWorkerEligibleForBookingCategory(worker, booking, catalogList)) {
      throw {
        status: 403,
        code: 'CATEGORY_NOT_APPROVED',
        message: `You are not approved or qualified for '${booking.service}' (${booking.category || 'Uncategorized'}).`,
      };
    }
    if (String(booking.providerId) === String(worker._id) || String(booking.providerId) === String(actor.sub)) {
      return booking; // Idempotent duplicate accept by same worker
    }
    if (booking.providerId) {
      throw { status: 409, message: 'This job has already been accepted by another professional.' };
    }

    // Atomic update to guarantee single winner in race conditions
    const canonicalFromStates = rule.from.concat(['Pending', 'Confirmed', 'Requested', 'SEARCHING_WORKER']);
    const updatedBooking = await Booking.findOneAndUpdate(
      {
        $or: [
          { customId: booking.customId },
          { _id: booking._id },
        ],
        providerId: null,
        status: { $in: canonicalFromStates },
      },
      {
        providerId: worker._id.toString(),
        worker: worker._id,
        providerName: worker.name,
        providerPhone: worker.phone || '+919876543211',
        status: targetStatus,
        acceptedAt: new Date(),
        workerAcceptedAt: new Date(),
        firstWorkerAcceptedAt: booking.firstWorkerAcceptedAt || new Date(),
        $push: {
          history: {
            from: prevStatus,
            to: targetStatus,
            by: actor.sub,
            role: actor.role,
            at: new Date(),
            action,
            note: payload.note || payload.reason || '',
          },
        },
      },
      { new: true }
    );

    if (!updatedBooking) {
      throw { status: 409, message: 'This job has already been accepted by another professional.' };
    }

    await addSystemMessage(updatedBooking.customId || updatedBooking.id, `${updatedBooking.providerName} has accepted your booking.`);

    await createAndDispatchNotification({
      recipientId: updatedBooking.customerId,
      eventId: `evt_accept_${updatedBooking.customId || updatedBooking.id}`,
      type: 'WORKER_ASSIGNED',
      priority: 'IMPORTANT',
      title: 'Professional Assigned',
      body: `${updatedBooking.providerName} is confirmed for your booking #${updatedBooking.customId || updatedBooking.id}.`,
      bookingId: updatedBooking.customId || updatedBooking.id,
    });

    broadcastToRoom(updatedBooking.customId || updatedBooking.id, {
      type: 'booking_status_updated',
      bookingId: updatedBooking.customId || updatedBooking.id,
      status: updatedBooking.status,
      action,
      providerId: updatedBooking.providerId,
      providerName: updatedBooking.providerName,
    });

    broadcastToRoom(`user_${updatedBooking.customerId}`, {
      type: 'booking_status_updated',
      bookingId: updatedBooking.customId || updatedBooking.id,
      status: updatedBooking.status,
      action,
      providerId: updatedBooking.providerId,
      providerName: updatedBooking.providerName,
    });

    // Notify ALL worker apps in real-time to remove the card from available pool
    broadcastToWorkers({
      type: 'BOOKING_ASSIGNED',
      bookingId: updatedBooking.customId || updatedBooking.id,
      assignedWorkerId: worker._id.toString(),
      status: updatedBooking.status,
    });

    broadcastToAdmins({
      type: 'BOOKING_ASSIGNED',
      bookingId: updatedBooking.customId || updatedBooking.id,
      assignedWorkerId: worker._id.toString(),
      status: updatedBooking.status,
    });

    return updatedBooking;
  }

  // Non-ACCEPT_JOB authorization checks
  if (rule.roles.includes('worker') && !isAdmin && !isAssignedWorker) {
    throw { status: 403, message: 'Unauthorized. You are not the assigned professional for this booking.' };
  }
  if (rule.roles.includes('customer') && !isAdmin && !isCustomer) {
    throw { status: 403, message: 'Unauthorized. You are not the customer for this booking.' };
  }

  // Idempotency: If already in target status
  if (!['SUBMIT_QUOTE', 'APPROVE_QUOTE', 'REJECT_QUOTE', 'CONFIRM_COMPLETION', 'ADMIN_OVERRIDE'].includes(action) && rule.to && prevStatus === rule.to) {
    return booking;
  }

  // Validate from status
  if (rule.from && !rule.from.includes(prevStatus)) {
    throw {
      status: 400,
      message: `Invalid state transition: Cannot perform action '${action}' when booking is in status '${prevStatus}'.`,
    };
  }

  // Action mutations
  if (action === 'START_JOURNEY') {
    booking.status = targetStatus;
    await addSystemMessage(booking.customId || booking.id, `Worker is on the way.`);
    await createAndDispatchNotification({
      recipientId: booking.customerId,
      eventId: `evt_travel_${booking.customId || booking.id}`,
      type: 'WORKER_TRAVELLING',
      priority: 'IMPORTANT',
      title: 'Professional On The Way',
      body: `${booking.providerName} is on the way to your address.`,
      bookingId: booking.customId || booking.id,
    });
  } else if (action === 'ARRIVE') {
    booking.status = targetStatus;
    await addSystemMessage(booking.customId || booking.id, `Worker has arrived at your doorstep.`);
    await createAndDispatchNotification({
      recipientId: booking.customerId,
      eventId: `evt_arrive_${booking.customId || booking.id}`,
      type: 'WORKER_ARRIVED',
      priority: 'IMPORTANT',
      title: 'Professional Arrived',
      body: `${booking.providerName} has arrived at your doorstep.`,
      bookingId: booking.customId || booking.id,
    });
  } else if (action === 'ENTER_HOME') {
    booking.status = targetStatus;
    booking.enteredHomeAt = new Date();
  } else if (action === 'VERIFY_OTP_START' || action === 'START_JOB') {
    const { otp } = payload;
    if (!otp || String(otp).trim().length === 0) {
      throw { status: 400, message: '4-digit Start OTP is mandatory to start the job. Please obtain it from the customer.', code: 'OTP_REQUIRED' };
    }
    if (!booking.startOtp || String(booking.startOtp).trim() !== String(otp).trim()) {
      throw { status: 400, message: 'Incorrect Start OTP. Please check the 4-digit code provided by the customer.', code: 'INVALID_OTP' };
    }
    booking.status = targetStatus;
    booking.workStartedAt = new Date();
    await addSystemMessage(booking.customId || booking.id, `Service officially commenced.`);
    await createAndDispatchNotification({
      recipientId: booking.customerId,
      eventId: `evt_start_${booking.customId || booking.id}`,
      type: 'WORK_STARTED',
      priority: 'IMPORTANT',
      title: 'Service Started',
      body: `${booking.providerName} has commenced the service.`,
      bookingId: booking.customId || booking.id,
    });
  } else if (action === 'SUBMIT_QUOTE') {
    const rawItems = Array.isArray(payload.items) ? payload.items : null;
    const labourCharge = Math.max(0, Math.round(Number(payload.labourCharge || 0) || 0));
    let sanitizedItems = [];

    if (rawItems && rawItems.length > 0) {
      sanitizedItems = rawItems
        .filter(it => it && String(it.name || '').trim())
        .map(it => {
          const qty = Math.max(1, Math.round(Number(it.quantity || 1)));
          const unitPrice = Math.max(0, Math.round(Number(it.unitPrice || 0)));
          return {
            name: String(it.name).trim(),
            description: String(it.description || '').trim(),
            category: String(it.category || 'Extra Work').trim(),
            quantity: qty,
            unitPrice,
            total: qty * unitPrice,
          };
        });
    } else if (payload.description || payload.amount !== undefined) {
      const legacyAmt = Math.max(0, Math.round(Number(String(payload.amount || '0').replace(/[^0-9.]/g, '')) || 0));
      sanitizedItems = [
        {
          name: String(payload.description || 'Additional parts / repair').trim(),
          description: String(payload.description || '').trim(),
          category: 'Extra Work',
          quantity: 1,
          unitPrice: legacyAmt,
          total: legacyAmt,
        },
      ];
    }

    if (sanitizedItems.length === 0 && labourCharge <= 0) {
      throw { status: 400, message: 'At least one extra work item or labour charge is required.' };
    }

    const itemsTotal = sanitizedItems.reduce((sum, it) => sum + it.total, 0);
    const totalAmount = itemsTotal + labourCharge;
    if (totalAmount <= 0) {
      throw { status: 400, message: 'Extra quotation total must be greater than ₹0.' };
    }

    if (!Array.isArray(booking.extraQuotes)) booking.extraQuotes = [];
    const quoteId = `QT-${Date.now().toString().slice(-6)}-${booking.extraQuotes.length + 1}`;
    const nextStatus = payload.isDraft ? 'DRAFT' : 'SUBMITTED';

    const newQuote = {
      quoteId,
      version: booking.extraQuotes.length + 1,
      items: sanitizedItems,
      labourCharge,
      itemsTotal,
      totalAmount,
      reason: String(payload.reason || payload.description || 'On-site inspection extra work').trim(),
      attachments: Array.isArray(payload.attachments) ? payload.attachments.filter(Boolean).slice(0, 5) : [],
      status: nextStatus,
      submittedBy: actor.sub,
      submittedByName: actor.name || booking.providerName || 'Partner',
      submittedAt: new Date(),
    };

    booking.extraQuotes.push(newQuote);
    booking.quote = {
      quoteId,
      description: sanitizedItems.map(i => `${i.name} (x${i.quantity})`).join(', ') || newQuote.reason,
      items: sanitizedItems,
      labourCharge,
      totalAmount,
      amount: `₹${totalAmount}`,
      reason: newQuote.reason,
      status: nextStatus === 'DRAFT' ? 'DRAFT' : 'Pending',
      createdAt: new Date().toISOString(),
    };
    booking.markModified('extraQuotes');
    booking.markModified('quote');

    if (nextStatus === 'SUBMITTED') {
      await createAndDispatchNotification({
        recipientId: booking.customerId,
        eventId: `evt_quote_${booking.customId || booking.id}_${quoteId}`,
        type: 'QUOTE_SUBMITTED',
        priority: 'IMPORTANT',
        title: 'Extra Work Quotation Received',
        body: `${booking.providerName || 'Your partner'} submitted an extra work quote of ₹${totalAmount}. Review and approve or decline.`,
        bookingId: booking.customId || booking.id,
        data: { quoteId, totalAmount: String(totalAmount) },
      });
    }
  } else if (action === 'APPROVE_QUOTE') {
    if (!Array.isArray(booking.extraQuotes)) booking.extraQuotes = [];
    const targetQuoteId = payload?.quoteId ? String(payload.quoteId) : null;

    let targetQuote = targetQuoteId
      ? booking.extraQuotes.find(q => q.quoteId === targetQuoteId)
      : [...booking.extraQuotes].reverse().find(q => q.status === 'SUBMITTED');

    if (targetQuote) {
      if (targetQuote.status === 'CUSTOMER_APPROVED') {
        throw { status: 409, message: 'This extra work quotation has already been approved.' };
      }
      if (targetQuote.status !== 'SUBMITTED') {
        throw { status: 400, message: `Cannot approve quotation in status '${targetQuote.status}'.` };
      }

      const quoteAmount = Math.max(0, Math.round(Number(targetQuote.totalAmount || 0)));
      if (typeof booking.originalPriceNum !== 'number') {
        booking.originalPriceNum = Number(booking.priceNum || 0);
      }

      targetQuote.status = 'CUSTOMER_APPROVED';
      targetQuote.approvedAt = new Date();
      targetQuote.approvedBy = actor.sub;

      booking.approvedExtraAmount = Number(booking.approvedExtraAmount || 0) + quoteAmount;
      booking.priceNum = Number(booking.priceNum || 0) + quoteAmount;
      booking.price = `₹${booking.priceNum}`;
      if (booking.priceBreakdown && typeof booking.priceBreakdown === 'object') {
        booking.priceBreakdown.approvedExtraAmount = booking.approvedExtraAmount;
        booking.priceBreakdown.totalAmount = booking.priceNum;
        booking.markModified('priceBreakdown');
      }

      booking.quote = {
        ...(booking.quote || {}),
        quoteId: targetQuote.quoteId,
        status: 'Approved',
        totalAmount: quoteAmount,
        amount: `₹${quoteAmount}`,
        approvedAt: targetQuote.approvedAt.toISOString(),
      };
      booking.markModified('extraQuotes');
      booking.markModified('quote');

      await logFinancialAudit(
        'QUOTE_APPROVED',
        booking.customId || booking.id,
        actor.sub,
        actor.role || 'customer',
        quoteAmount,
        { quoteId: targetQuote.quoteId, newTotal: booking.priceNum }
      );

      if (booking.providerId) {
        await createAndDispatchNotification({
          recipientId: booking.providerId,
          eventId: `evt_quote_approved_${booking.customId || booking.id}_${targetQuote.quoteId}`,
          type: 'QUOTE_APPROVED',
          priority: 'IMPORTANT',
          title: 'Extra Work Quote Approved',
          body: `Customer approved extra work of ₹${quoteAmount}. Updated booking total: ₹${booking.priceNum}.`,
          bookingId: booking.customId || booking.id,
          data: { quoteId: targetQuote.quoteId, approvedAmount: String(quoteAmount) },
        });
      }
    } else if (booking.quote) {
      if (booking.quote.status === 'Approved' || booking.quote.status === 'CUSTOMER_APPROVED') {
        throw { status: 409, message: 'This quotation has already been approved.' };
      }
      booking.quote.status = 'Approved';
      const quoteAmount = parseInt(String(booking.quote.amount).replace(/[^0-9]/g, '') || '0', 10);
      if (typeof booking.originalPriceNum !== 'number') {
        booking.originalPriceNum = Number(booking.priceNum || 0);
      }
      booking.approvedExtraAmount = Number(booking.approvedExtraAmount || 0) + quoteAmount;
      booking.priceNum = (booking.priceNum || 0) + quoteAmount;
      booking.price = `₹${booking.priceNum}`;
      booking.markModified('quote');

      if (booking.providerId) {
        await createAndDispatchNotification({
          recipientId: booking.providerId,
          eventId: `evt_quote_approved_${booking.customId || booking.id}`,
          type: 'QUOTE_APPROVED',
          priority: 'IMPORTANT',
          title: 'Quote Approved',
          body: `Customer approved the additional quote of ${booking.quote.amount}.`,
          bookingId: booking.customId || booking.id,
        });
      }
    } else {
      throw { status: 404, message: 'No pending quotation found for this booking.' };
    }
  } else if (action === 'REJECT_QUOTE') {
    if (!Array.isArray(booking.extraQuotes)) booking.extraQuotes = [];
    const targetQuoteId = payload?.quoteId ? String(payload.quoteId) : null;
    const rejectReason = String(payload?.reason || 'Customer declined extra work').trim();

    let targetQuote = targetQuoteId
      ? booking.extraQuotes.find(q => q.quoteId === targetQuoteId)
      : [...booking.extraQuotes].reverse().find(q => q.status === 'SUBMITTED');

    if (targetQuote) {
      if (targetQuote.status === 'CUSTOMER_APPROVED') {
        throw { status: 409, message: 'Cannot reject an already approved quotation.' };
      }
      targetQuote.status = 'CUSTOMER_REJECTED';
      targetQuote.rejectedAt = new Date();
      targetQuote.rejectedBy = actor.sub;
      targetQuote.rejectionReason = rejectReason;

      booking.quote = {
        ...(booking.quote || {}),
        quoteId: targetQuote.quoteId,
        status: 'Rejected',
      };
      booking.markModified('extraQuotes');
      booking.markModified('quote');

      if (booking.providerId) {
        await createAndDispatchNotification({
          recipientId: booking.providerId,
          eventId: `evt_quote_rejected_${booking.customId || booking.id}_${targetQuote.quoteId}`,
          type: 'QUOTE_REJECTED',
          priority: 'NORMAL',
          title: 'Extra Work Quote Declined',
          body: `Customer declined extra work quote of ₹${targetQuote.totalAmount}. Continue with original booking scope.`,
          bookingId: booking.customId || booking.id,
          data: { quoteId: targetQuote.quoteId },
        });
      }
    } else if (booking.quote) {
      booking.quote.status = 'Rejected';
      booking.markModified('quote');

      if (booking.providerId) {
        await createAndDispatchNotification({
          recipientId: booking.providerId,
          eventId: `evt_quote_rejected_${booking.customId || booking.id}`,
          type: 'QUOTE_REJECTED',
          priority: 'NORMAL',
          title: 'Quote Declined',
          body: `Customer declined additional quote. Continue with original service scope.`,
          bookingId: booking.customId || booking.id,
        });
      }
    } else {
      throw { status: 404, message: 'No pending quotation found for this booking.' };
    }
  } else if (action === 'FINISH_WORK') {
    booking.status = targetStatus;
    booking.finishedAt = new Date();

    // COD: Do NOT mark as paid merely because work is completed
    const isCodBooking =
      !booking.paymentMethod ||
      /cash|cod/i.test(String(booking.paymentMethod)) ||
      /cash|cod/i.test(String(booking.paymentStatus || ''));
    if (isCodBooking && !booking.codCollectedAt && !['COD_COLLECTED', 'COLLECTED', 'PAID', 'Settled', 'SETTLED'].includes(booking.paymentStatus)) {
      booking.paymentStatus = 'COD_DUE';
    }

    const payoutAmount = Math.round((booking.priceNum || 500) * 0.8);
    await User.updateOne(
      { _id: booking.worker || booking.providerId },
      { $inc: { todayEarnings: payoutAmount, walletBalance: payoutAmount } }
    );
    try {
      await createOrUpdatePassportAndGuarantee(booking);
    } catch (e) {}

    await addSystemMessage(booking.customId || booking.id, `Service marked as finished. Please review & rate your professional.`);
    await createAndDispatchNotification({
      recipientId: booking.customerId,
      eventId: `evt_finish_${booking.customId || booking.id}`,
      type: 'WORK_COMPLETED',
      priority: 'IMPORTANT',
      title: 'Service Completed',
      body: `Work completed by ${booking.providerName}. Please inspect and confirm completion.`,
      bookingId: booking.customId || booking.id,
    });
  } else if (action === 'CONFIRM_COMPLETION') {
    booking.status = targetStatus;
    const isCodBooking =
      !booking.paymentMethod ||
      /cash|cod/i.test(String(booking.paymentMethod)) ||
      /cash|cod/i.test(String(booking.paymentStatus || ''));
    if (!isCodBooking || booking.codCollectedAt || ['COD_COLLECTED', 'COLLECTED', 'PAID'].includes(booking.paymentStatus)) {
      booking.paymentStatus = booking.codCollectedAt ? 'COD_COLLECTED' : 'Settled';
    } else {
      booking.paymentStatus = 'COD_DUE';
    }
    try {
      await createOrUpdatePassportAndGuarantee(booking);
    } catch (e) {}

    if (booking.providerId) {
      await createAndDispatchNotification({
        recipientId: booking.providerId,
        eventId: `evt_confirm_completion_${booking.customId || booking.id}`,
        type: 'COMPLETION_CONFIRMED',
        priority: 'IMPORTANT',
        title: 'Completion Confirmed',
        body: `Customer confirmed completion for #${booking.customId || booking.id}. Payment credited.`,
        bookingId: booking.customId || booking.id,
      });
    }
  } else if (action === 'CANCEL_BOOKING') {
    const cancelReason = (payload.reason || payload.cancellationReason || 'Customer requested cancellation').trim();

    if (actor.role === 'customer') {
      // 1. Worker Acceptance Check: Block cancellation if worker has ever accepted
      if (
        booking.firstWorkerAcceptedAt ||
        booking.workerAcceptedAt ||
        booking.providerId ||
        ['WORKER_ASSIGNED', 'WORKER_ACCEPTED', 'TRAVELLING', 'ARRIVED', 'WORK_STARTED', 'WORK_FINISHED', 'COMPLETED'].includes(prevStatus)
      ) {
        throw {
          status: 400,
          message: 'Cancellation is unavailable because a service professional has already accepted your booking.',
          code: 'WORKER_ALREADY_ACCEPTED',
        };
      }

      // 2. 1-Hour Window Check: Block cancellation if > 1 hour elapsed since creation
      const bookingCreatedAtMs = booking.createdAt ? new Date(booking.createdAt).getTime() : Date.now();
      const elapsedMs = Date.now() - bookingCreatedAtMs;
      const ONE_HOUR_MS = 60 * 60 * 1000;
      if (elapsedMs > ONE_HOUR_MS) {
        throw {
          status: 400,
          message: 'Cancellation is unavailable because the 1-hour cancellation window has expired.',
          code: 'CANCELLATION_WINDOW_EXPIRED',
        };
      }

      // 3. Concurrency Protection: Atomic condition prevents race conditions with concurrent worker acceptance
      const atomicCancelled = await Booking.findOneAndUpdate(
        {
          $or: [{ customId: booking.customId }, { _id: booking._id }],
          providerId: null,
          workerAcceptedAt: null,
          firstWorkerAcceptedAt: null,
          createdAt: { $gte: new Date(Date.now() - ONE_HOUR_MS) },
          status: { $in: ['Pending', 'Confirmed', 'Requested', 'SEARCHING_WORKER', 'PENDING', 'CONFIRMED'] },
        },
        {
          status: BOOKING_STATES.CANCELLED,
          cancelledAt: new Date(),
          cancelledBy: actor.sub,
          cancellationRole: 'customer',
          cancellationReason: cancelReason,
        },
        { new: true }
      );

      if (!atomicCancelled) {
        const fresh = await findBookingById(bookingId);
        if (fresh && (fresh.firstWorkerAcceptedAt || fresh.workerAcceptedAt || fresh.providerId)) {
          throw {
            status: 400,
            message: 'Cancellation is unavailable because a service professional has already accepted your booking.',
            code: 'WORKER_ALREADY_ACCEPTED',
          };
        }
        if (fresh && Date.now() - new Date(fresh.createdAt).getTime() > ONE_HOUR_MS) {
          throw {
            status: 400,
            message: 'Cancellation is unavailable because the 1-hour cancellation window has expired.',
            code: 'CANCELLATION_WINDOW_EXPIRED',
          };
        }
        throw {
          status: 400,
          message: 'Unable to cancel booking in its current state.',
          code: 'CANNOT_CANCEL',
        };
      }

      booking.status = atomicCancelled.status;
      booking.cancelledAt = atomicCancelled.cancelledAt;
      booking.cancelledBy = atomicCancelled.cancelledBy;
      booking.cancellationRole = atomicCancelled.cancellationRole;
      booking.cancellationReason = atomicCancelled.cancellationReason;
    } else {
      // Admin cancellation override
      booking.status = targetStatus;
      booking.cancelledAt = new Date();
      booking.cancelledBy = actor.sub;
      booking.cancellationRole = actor.role || 'admin';
      booking.cancellationReason = cancelReason;
    }

    // Authoritative Refund Calculation
    const isPaid = ['PAID', 'Settled', 'Paid Online', 'Paid'].includes(booking.paymentStatus);
    if (isPaid) {
      const baseAmt = booking.priceNum || 499;
      let calculatedRefund = baseAmt;
      if (['TRAVELLING', 'ARRIVED', 'Travelling', 'Arrived'].includes(prevStatus)) {
        calculatedRefund = Math.max(0, baseAmt - 149);
      }
      booking.refundAmount = calculatedRefund;
      booking.refundStatus = calculatedRefund > 0 ? 'INITIATED' : 'NOT_APPLICABLE';
      booking.refundMethod = booking.paymentMethod || 'Original Payment Source';

      await logFinancialAudit('REFUND_INITIATED', booking.customId || booking.id, actor.sub, actor.role, calculatedRefund, {
        reason: cancelReason,
        originalPrice: baseAmt,
        previousState: prevStatus,
        paymentStatus: booking.paymentStatus,
      });
    } else {
      booking.refundAmount = 0;
      booking.refundStatus = 'NOT_APPLICABLE';
      booking.refundMethod = 'None (Payment not captured)';
    }

    if (isCustomer && booking.providerId) {
      await createAndDispatchNotification({
        recipientId: booking.providerId,
        eventId: `evt_cancel_w_${booking.customId || booking.id}`,
        type: 'BOOKING_CANCELLED',
        priority: 'IMPORTANT',
        title: 'Booking Cancelled',
        body: `Customer cancelled booking #${booking.customId || booking.id}.${cancelReason ? ` Reason: ${cancelReason}` : ''}`,
        bookingId: booking.customId || booking.id,
      });
    } else if (isAdmin) {
      await createAndDispatchNotification({
        recipientId: booking.customerId,
        eventId: `evt_cancel_c_${booking.customId || booking.id}`,
        type: 'BOOKING_CANCELLED',
        priority: 'IMPORTANT',
        title: 'Booking Cancelled',
        body: `Booking #${booking.customId || booking.id} was cancelled by support.`,
        bookingId: booking.customId || booking.id,
      });
      if (booking.providerId) {
        await createAndDispatchNotification({
          recipientId: booking.providerId,
          eventId: `evt_cancel_w_${booking.customId || booking.id}`,
          type: 'BOOKING_CANCELLED',
          priority: 'IMPORTANT',
          title: 'Booking Cancelled',
          body: `Booking #${booking.customId || booking.id} was cancelled by support.`,
          bookingId: booking.customId || booking.id,
        });
      }
    }

    // Roll back any redeemed coupon on cancellation
    try {
      await couponService.rollbackCouponRedemption({
        bookingId: booking.customId || booking.id,
        customerId: booking.customerId,
        couponCode: booking.priceBreakdown && booking.priceBreakdown.couponCode,
      });
    } catch (couponRollbackErr) {
      console.warn('[CouponRollback Warning]:', couponRollbackErr.message);
    }
  } else if (action === 'ADMIN_OVERRIDE') {
    booking.status = targetStatus;
  }

  // Record in audit history
  if (!booking.history) booking.history = [];
  booking.history.push({
    from: prevStatus,
    to: booking.status,
    by: actor.sub,
    role: actor.role,
    at: new Date(),
    action,
    note: payload.note || payload.reason || '',
  });

  const isTerminalState =
    isCanonicalCompletedStatus(booking.status) ||
    ['CANCELLED', 'Cancelled', 'DECLINED', 'EXPIRED'].includes(booking.status);
  if (isTerminalState) {
    booking.chatLocked = true;
  }

  await booking.save();

  // Broadcast realtime event to booking room
  const statusUpdatePayload = {
    type: 'booking_status_updated',
    bookingId: booking.customId || booking.id,
    status: booking.status,
    action,
    providerId: booking.providerId,
    providerName: booking.providerName,
  };

  broadcastToRoom(booking.customId || booking.id, statusUpdatePayload);
  broadcastToRoom(`user_${booking.customerId}`, statusUpdatePayload);
  if (booking.providerId) {
    broadcastToRoom(`user_${booking.providerId}`, statusUpdatePayload);
  }
  broadcastToAdmins(statusUpdatePayload);

  if (isTerminalState) {
    const termReason = ['CANCELLED', 'Cancelled'].includes(booking.status)
      ? 'booking_cancelled'
      : 'booking_completed';
    await deactivateBookingCommunication(booking, termReason);
  }

  if (['CANCELLED', 'Cancelled'].includes(booking.status)) {
    broadcastToWorkers({
      type: 'BOOKING_CANCELLED',
      bookingId: booking.customId || booking.id,
    });
  }

  // Automatic Home Service Passport & 7-Day Guarantee Activation upon completion
  if (['Completed', 'COMPLETED', 'Finished', 'Settled'].includes(booking.status)) {
    try {
      const passportRes = await createOrUpdatePassportAndGuarantee(booking);
      if (passportRes && passportRes.guarantee && passportRes.guarantee.status === 'ACTIVE') {
        const gDays = Number(
          passportRes.guarantee.guaranteePeriodDays ?? passportRes.guarantee.warrantyDays ?? 0
        );
        const endDateStr = passportRes.guarantee.endDate
          ? new Date(passportRes.guarantee.endDate).toLocaleDateString('en-IN', {
              day: 'numeric',
              month: 'short',
              year: 'numeric',
            })
          : `${gDays} day${gDays === 1 ? '' : 's'}`;

        await createAndDispatchNotification({
          recipientId: booking.customerId,
          eventId: `evt_guarantee_${booking.customId || booking.id}`,
          type: 'GUARANTEE_ACTIVATED',
          priority: 'IMPORTANT',
          title: `${gDays}-Day Service Guarantee Activated`,
          body: `Your ${gDays}-day guarantee for ${booking.service} is active until ${endDateStr}. If the same issue returns, request a free revisit anytime.`,
          bookingId: booking.customId || booking.id,
          deepLink: `homestepin://passport/${booking.customId || booking.id}`,
        });
      }
    } catch (err) {
      console.warn('[PassportAndGuarantee] Completion trigger error:', err);
    }
  }

  return booking;
}

// Pre-confirmation address update (preserves location after confirmation)
app.patch(['/api/bookings/:id/address', '/api/customer/bookings/:id/address'], authRequired, requireRoles('customer', 'admin'), async (req, res) => {
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });

  if (booking.customerId !== req.auth.sub && req.auth.role !== 'admin') {
    return res.status(403).json({ error: 'Unauthorized.' });
  }

  // Only allowed if booking is in Pending or Requested state before worker assignment/confirmation
  if (!['Pending', 'PENDING', 'Requested', 'SEARCHING_WORKER'].includes(booking.status)) {
    return res.status(400).json({ error: 'Address cannot be modified after booking is confirmed and in progress.' });
  }

  const { address, location, latitude, longitude, area, city, state, pincode } = req.body;
  const newAddress = address || (location && location.address) || booking.address;
  const newLat = latitude !== undefined ? Number(latitude) : (location && location.latitude !== undefined ? Number(location.latitude) : booking.latitude);
  const newLng = longitude !== undefined ? Number(longitude) : (location && location.longitude !== undefined ? Number(location.longitude) : booking.longitude);
  const newArea = area || (location && location.area) || booking.area;
  const newCity = city || (location && location.city) || booking.city;
  const newState = state || (location && location.state) || booking.state;
  const newPincode = pincode || (location && location.pincode) || booking.pincode;

  // Exclusive HomeStepIn Trichy Service Area Boundary Validation
  const coverageCheck = await validateServiceLocation({
    latitude: newLat,
    longitude: newLng,
    address: newAddress,
    city: newCity,
    state: newState,
    pincode: newPincode,
  });

  if (!coverageCheck.isServiceable) {
    await logOutOfAreaAttempt({
      type: 'BOOKING_ADDRESS_UPDATE_ATTEMPT',
      userId: req.auth.sub,
      userRole: req.auth.role || 'customer',
      address: newAddress,
      city: newCity,
      state: newState,
      pincode: newPincode,
      latitude: newLat,
      longitude: newLng,
      reason: OUT_OF_AREA_MESSAGE,
      ip: req.ip || req.headers['x-forwarded-for'],
      source: 'APP',
    });

    return res.status(422).json({
      error: OUT_OF_AREA_MESSAGE,
      message: OUT_OF_AREA_MESSAGE,
      code: 'OUT_OF_SERVICE_AREA',
    });
  }

  booking.serviceAreaCode = coverageCheck.serviceAreaCode || 'TRICHY_CENTRAL';
  booking.isServiceAreaVerified = true;
  booking.address = newAddress;
  booking.latitude = newLat;
  booking.longitude = newLng;
  booking.area = newArea;
  booking.city = newCity;
  booking.state = newState;
  booking.pincode = newPincode;
  booking.location = {
    address: newAddress,
    area: newArea,
    city: newCity,
    state: newState,
    pincode: newPincode,
    latitude: newLat,
    longitude: newLng,
  };

  await booking.save();
  return res.json({ success: true, booking: formatBooking(booking) });
});

// 6. Customer Approve In-Flight Additional Quote
app.post('/api/bookings/:id/approve-quote', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'APPROVE_QUOTE', req.auth, {
      quoteId: req.body?.quoteId,
    });
    return res.json({ success: true, booking: formatBooking(booking) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to approve quote.' });
  }
});

// 7. Customer Reject In-Flight Additional Quote
app.post('/api/bookings/:id/reject-quote', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'REJECT_QUOTE', req.auth, {
      quoteId: req.body?.quoteId,
      reason: req.body?.reason,
    });
    return res.json({ success: true, booking: formatBooking(booking) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to reject quote.' });
  }
});

// ── Authoritative Real-Time Service Rating Aggregator ─────────────────
async function computeAuthoritativeServiceRatingsMap(services = []) {
  const resultMap = new Map();
  if (!Array.isArray(services) || services.length === 0) return resultMap;

  const [eligibleBookings, eligibleReviews] = await Promise.all([
    Booking.find({
      rating: { $gte: 1, $lte: 5 },
      status: { $in: ['Completed', 'COMPLETED', 'Finished', 'Settled', 'PAYMENT_SETTLED'] },
      moderationStatus: { $nin: ['Rejected', 'rejected', 'Spam', 'spam'] },
    })
      .select('customId id service cartItems rating')
      .lean(),
    Review.find({
      rating: { $gte: 1, $lte: 5 },
      isDeleted: { $ne: true },
      moderationStatus: { $nin: ['Rejected', 'rejected', 'Spam', 'spam'] },
    })
      .select('booking service serviceId rating')
      .lean(),
  ]);

  const norm = v => String(v || '').trim().toLowerCase();

  for (const s of services) {
    const svcMongoId = s._id ? s._id.toString() : '';
    const identifiers = new Set([norm(s.customId), norm(s.name), norm(s.slug), norm(svcMongoId)].filter(Boolean));
    const perBookingRatings = new Map();

    for (const b of eligibleBookings) {
      const matchesPrimary = identifiers.has(norm(b.service));
      const matchesCart =
        Array.isArray(b.cartItems) &&
        b.cartItems.some(it => identifiers.has(norm(it?.serviceId)) || identifiers.has(norm(it?.serviceName)));
      if (!matchesPrimary && !matchesCart) continue;

      const key = b.customId || b.id || b._id?.toString();
      if (key && typeof b.rating === 'number') {
        perBookingRatings.set(String(key), b.rating);
      }
    }

    for (const r of eligibleReviews) {
      const matchesReview =
        identifiers.has(norm(r.serviceId)) || identifiers.has(norm(r.service));
      if (!matchesReview) continue;

      if (r.booking && typeof r.rating === 'number' && !perBookingRatings.has(String(r.booking))) {
        perBookingRatings.set(String(r.booking), r.rating);
      }
    }

    const ratingsList = Array.from(perBookingRatings.values());
    const ratingCount = ratingsList.length;
    const ratingAvg =
      ratingCount > 0
        ? Number((ratingsList.reduce((acc, cur) => acc + cur, 0) / ratingCount).toFixed(1))
        : null;

    if (svcMongoId) {
      resultMap.set(svcMongoId, { ratingAvg, ratingCount });
    }
  }

  return resultMap;
}

async function recalculateServiceRating(serviceIdentifier) {
  if (!serviceIdentifier) return null;
  try {
    const service = await Service.findOne({
      $or: [
        { customId: serviceIdentifier },
        { name: new RegExp(`^${String(serviceIdentifier).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        { slug: serviceIdentifier },
        { _id: /^[0-9a-fA-F]{24}$/.test(serviceIdentifier) ? serviceIdentifier : null },
      ].filter(Boolean),
    });

    if (!service) return null;

    // Eligible bookings: Completed/Settled, valid 1-5 rating, not rejected or spam
    const eligibleBookings = await Booking.find({
      $or: [
        { service: service.name },
        { service: service.customId },
        { 'cartItems.serviceId': service.customId },
        { 'cartItems.serviceName': service.name },
      ],
      rating: { $gte: 1, $lte: 5 },
      status: { $in: ['Completed', 'COMPLETED', 'Finished', 'Settled', 'PAYMENT_SETTLED'] },
      moderationStatus: { $nin: ['Rejected', 'rejected', 'Spam', 'spam'] },
    }).select('customId id rating moderationStatus').lean();

    const eligibleReviews = await Review.find({
      $or: [
        { service: service.name },
        { service: service.customId },
        { serviceId: service.customId },
      ],
      rating: { $gte: 1, $lte: 5 },
      isDeleted: { $ne: true },
      moderationStatus: { $nin: ['Rejected', 'rejected', 'Spam', 'spam'] },
    }).select('booking rating').lean();

    // Deduplicate by booking key (one review per booking)
    const ratingsMap = new Map();
    for (const b of eligibleBookings) {
      const key = b.customId || b.id || b._id?.toString();
      if (key && typeof b.rating === 'number') {
        ratingsMap.set(key, b.rating);
      }
    }
    for (const r of eligibleReviews) {
      if (r.booking && typeof r.rating === 'number' && !ratingsMap.has(r.booking)) {
        ratingsMap.set(r.booking, r.rating);
      }
    }

    const ratingsList = Array.from(ratingsMap.values());
    const reviewCount = ratingsList.length;
    let ratingAvg = null;

    if (reviewCount > 0) {
      const sum = ratingsList.reduce((acc, cur) => acc + cur, 0);
      ratingAvg = Number((sum / reviewCount).toFixed(1));
    }

    service.ratingAvg = ratingAvg;
    service.ratingCount = reviewCount;
    await service.save();

    invalidateCatalogCache();

    return {
      serviceId: service.customId || service._id.toString(),
      name: service.name,
      averageRating: ratingAvg,
      reviewCount,
    };
  } catch (err) {
    console.error(`[recalculateServiceRating] Error for ${serviceIdentifier}:`, err);
    return null;
  }
}

async function recalculateAllServiceRatings() {
  try {
    const allServices = await Service.find();
    const results = [];
    for (const s of allServices) {
      const res = await recalculateServiceRating(s.customId || s._id.toString());
      if (res) results.push(res);
    }
    return results;
  } catch (err) {
    console.error('[recalculateAllServiceRatings] Error:', err);
    return [];
  }
}

// Public Service Rating API
app.get('/api/services/:id/ratings', async (req, res) => {
  const service = await Service.findOne({
    $or: [
      { customId: req.params.id },
      { name: new RegExp(`^${String(req.params.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
      { slug: req.params.id },
      { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
    ].filter(Boolean),
  }).select('_id customId name slug ratingAvg ratingCount').lean();

  if (!service) return res.status(404).json({ error: 'Service not found.' });

  const ratingsMap = await computeAuthoritativeServiceRatingsMap([service]);
  const stats = ratingsMap.get(service._id.toString()) || { ratingAvg: null, ratingCount: 0 };

  return res.json({
    serviceId: service.customId || service._id.toString(),
    serviceName: service.name,
    averageRating: stats.ratingAvg,
    reviewCount: stats.ratingCount,
  });
});

// 8. Customer Rate & Review Service (Production-grade validation, duplicate prevention & worker aggregation)
app.post(
  [
    '/api/customer/bookings/:id/rate',
    '/api/bookings/:id/rate',
    '/api/bookings/:id/rating',
    '/api/bookings/:id/review',
    '/api/customer/bookings/:id/review',
  ],
  authRequired,
  requireRoles('customer', 'admin'),
  async (req, res) => {
    try {
      const { rating, review, reviewText, comment, serviceQuality, professionalBehaviour, workQuality } = req.body;
      const booking = await findBookingById(req.params.id);

      // 1. Booking Existence Validation
      if (!booking) {
        return res.status(404).json({
          error: 'This booking could not be found.',
          code: 'BOOKING_NOT_FOUND',
        });
      }

      // 2. Ownership Validation (match both _id and customId)
      const { ids: callerIds } = await getCallerUserIds(req);
      const ownerIds = [
        booking.customerId ? String(booking.customerId) : null,
        booking.customer ? String(booking.customer) : null,
      ].filter(Boolean);
      const isBookingOwner = ownerIds.some(oid => callerIds.includes(oid));
      if (!isBookingOwner && req.auth.role !== 'admin') {
        return res.status(403).json({
          error: 'You cannot rate this booking.',
          code: 'FORBIDDEN',
        });
      }

      // 3. Completed Status Validation
      const completedStates = ['Completed', 'COMPLETED', 'Finished', 'Settled'];
      if (!completedStates.includes(booking.status)) {
        return res.status(400).json({
          error: 'Only completed bookings can be rated.',
          code: 'BOOKING_NOT_COMPLETED',
        });
      }

      // 4. Assigned Professional Validation
      if (!booking.providerId) {
        return res.status(400).json({
          error: 'No service professional is assigned to this booking.',
          code: 'NO_ASSIGNED_PROVIDER',
        });
      }

      // 5. Duplicate Rating Check
      const existingReview = await Review.findOne({
        booking: booking.customId || booking.id,
      });
      if (booking.rating || existingReview) {
        return res.status(409).json({
          error: 'This booking has already been rated.',
          code: 'ALREADY_RATED',
          rating: booking.rating || (existingReview ? existingReview.rating : 5),
          booking: formatBooking(booking),
        });
      }

      // 6. Rating Value Range Validation (1 to 5)
      const parsedRating = parseInt(rating, 10);
      if (isNaN(parsedRating) || parsedRating < 1 || parsedRating > 5) {
        return res.status(400).json({
          error: 'Rating is required and must be an integer between 1 and 5 stars.',
          code: 'INVALID_RATING',
        });
      }

      const reviewString = String(review || reviewText || comment || '').trim().slice(0, 1000);
      const parseSubScore = v => {
        const n = parseInt(v, 10);
        return !isNaN(n) && n >= 1 && n <= 5 ? n : parsedRating;
      };
      const svcQuality = parseSubScore(serviceQuality);
      const profBehaviour = parseSubScore(professionalBehaviour);
      const wrkQuality = parseSubScore(workQuality);

      // 7. Lookup canonical serviceId if available
      const bookingKey = booking.customId || booking.id;
      const matchedSvc = booking.service
        ? await Service.findOne({
            $or: [{ customId: booking.service }, { name: booking.service }],
          })
            .select('customId')
            .lean()
        : null;

      // 8. Create Review Record atomically (unique index on booking prevents concurrent duplicates)
      let savedReview;
      try {
        savedReview = await Review.create({
          booking: bookingKey,
          customer: booking.customerId,
          worker: booking.providerId,
          service: booking.service,
          serviceId: matchedSvc?.customId || null,
          rating: parsedRating,
          serviceQuality: svcQuality,
          professionalBehaviour: profBehaviour,
          workQuality: wrkQuality,
          comment: reviewString,
          moderationStatus: 'Approved',
          isDeleted: false,
        });
      } catch (reviewErr) {
        if (reviewErr && reviewErr.code === 11000) {
          const dupReview = await Review.findOne({ booking: bookingKey }).lean();
          return res.status(409).json({
            error: 'This booking has already been rated.',
            code: 'ALREADY_RATED',
            rating: booking.rating || dupReview?.rating || parsedRating,
            booking: formatBooking(booking),
          });
        }
        throw reviewErr;
      }

      // Save Rating to Booking
      booking.rating = parsedRating;
      booking.review = reviewString;
      await booking.save();

      // 9. Recalculate Professional's Aggregate Rating & Review Count
      if (booking.providerId) {
        const worker = await findUserByIdOrIdentifier(booking.providerId);
        if (worker) {
          const allReviews = await Review.find({
            $or: [
              { worker: worker.customId },
              { worker: worker._id.toString() },
              { worker: booking.providerId },
            ],
            isDeleted: { $ne: true },
            moderationStatus: { $nin: ['Rejected', 'rejected', 'Spam', 'spam'] },
          });

          const totalCount = allReviews.length;
          const totalSum = allReviews.reduce((sum, r) => sum + (r.rating || 0), 0);
          const avgRating = totalCount > 0 ? Number((totalSum / totalCount).toFixed(2)) : null;

          worker.ratingAvg = avgRating;
          worker.ratingCount = totalCount;
          await worker.save();
        }

        // 9b. Recalculate Service's Aggregate Rating & Review Count
        if (booking.service) await recalculateServiceRating(booking.service);
        if (Array.isArray(booking.cartItems)) {
          for (const it of booking.cartItems) {
            if (it.serviceId) await recalculateServiceRating(it.serviceId);
          }
        }
        invalidateCatalogCache();

        // 10. Dispatch Real-Time Notification to Worker
        await createAndDispatchNotification({
          recipientId: booking.providerId,
          eventId: `evt_rate_${booking.customId || booking.id}`,
          type: 'NEW_RATING',
          title: 'New Customer Rating ⭐',
          body: `${booking.customerName || 'Customer'} rated your service ${parsedRating}/5 stars${reviewString ? `: "${reviewString}"` : '.'}`,
          bookingId: booking.customId || booking.id,
        }).catch(() => {});
      }

      return res.status(200).json({
        success: true,
        message: 'Rating submitted successfully!',
        rating: parsedRating,
        review: savedReview,
        booking: formatBooking(booking),
      });
    } catch (err) {
      console.error('[Rating Error]:', err);
      return res.status(500).json({ error: 'Failed to submit rating. Please try again.' });
    }
  }
);

// 9. Customer Confirm Completion
app.post('/api/bookings/:id/confirm-completion', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'CONFIRM_COMPLETION', req.auth);
    return res.json({ success: true, booking: formatBooking(booking) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to confirm completion.' });
  }
});

// 10. Customer Cancel Booking
app.post('/api/bookings/:id/cancel', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'CANCEL_BOOKING', req.auth, {
      reason: req.body?.reason || req.body?.cancellationReason,
    });
    return res.json({ success: true, booking: formatBooking(booking) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to cancel booking.' });
  }
});

// 11. Authoritative Customer & Admin Receipt / Tax Invoice Generation
async function handleGetBookingReceipt(req, res) {
  try {
    const booking = await findBookingById(req.params.id);
    if (!booking) return res.status(404).json({ error: 'Booking not found.' });

    const isCustomer =
      booking.customerId === req.auth.sub ||
      (req.auth.customId && booking.customerId === req.auth.customId);
    const isWorker =
      booking.providerId === req.auth.sub ||
      (req.auth.customId && booking.providerId === req.auth.customId);
    const isAdmin = req.auth.role === 'admin';

    if (!isCustomer && !isWorker && !isAdmin) {
      return res.status(403).json({ error: 'Unauthorized to view this receipt.' });
    }

    const bookingId = booking.customId || booking.id || booking._id.toString();
    const invoiceNum = booking.invoiceNumber || `INV-${bookingId}`;
    const issuedAt = booking.finishedAt || booking.updatedAt || booking.createdAt || new Date();

    const pb = booking.priceBreakdown || {};
    const basePrice = pb.basePrice || booking.priceNum || 499;
    const quantity = pb.quantity || 1;
    const itemSubtotal = pb.itemSubtotal || basePrice * quantity;
    const addOns = pb.addOns || [];
    const subtotal = pb.subtotal || itemSubtotal;
    const convenienceFee = pb.convenienceFee !== undefined ? pb.convenienceFee : subtotal >= 2000 ? 0 : 49;
    const tax = pb.tax !== undefined ? pb.tax : Math.round(subtotal * 0.05);
    const discount = pb.discount || 0;
    const couponCode = pb.couponCode || null;
    const totalAmount = pb.totalAmount || booking.priceNum || Math.max(0, subtotal + convenienceFee + tax - discount);

    const receipt = {
      receiptNumber: `RCP-${bookingId}`,
      invoiceNumber: invoiceNum,
      issuedAt: new Date(issuedAt).toISOString(),
      bookingId,
      service: booking.service,
      category: booking.category,
      customer: {
        id: booking.customerId,
        name: booking.customerName,
        phone: isCustomer || isAdmin ? booking.customerPhone : booking.customerPhone ? `${booking.customerPhone.slice(0, 3)}****${booking.customerPhone.slice(-3)}` : null,
      },
      worker: {
        id: booking.providerId || null,
        name: booking.providerName || 'HomeStepIn Professional',
        phone: booking.providerPhone || null,
        isVerified: booking.providerIsVerified || Boolean(booking.providerId),
      },
      serviceAddress: booking.serviceAddress || {
        formattedAddress: booking.address,
        area: booking.area,
        city: booking.city,
        state: booking.state,
        pincode: booking.pincode,
      },
      scheduledDate: booking.date,
      scheduledTime: booking.time,
      status: booking.status,
      pricing: {
        basePrice,
        quantity,
        itemSubtotal,
        addOns,
        subtotal,
        convenienceFee,
        tax,
        discount,
        couponCode,
        totalAmount,
        currency: 'INR',
      },
      payment: {
        status: booking.paymentStatus,
        method: booking.paymentMethod || 'Pay Online',
        transactionId: `TXN-${bookingId}`,
        paidAt: ['PAID', 'Settled', 'Paid Online', 'Paid'].includes(booking.paymentStatus) ? new Date(issuedAt).toISOString() : null,
      },
      company: {
        name: 'HomeStepIn Technologies Pvt Ltd',
        address: '7th Cross, Koramangala 4th Block, Bengaluru, Karnataka 560034',
        gstin: '29AABCH1234F1Z8',
        supportEmail: 'support@homestepin.com',
        supportPhone: '+91 800 123 4567',
      },
    };

    if (req.path.endsWith('/html')) {
      const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Tax Invoice - ${invoiceNum}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; margin: 0; padding: 32px; color: #1e293b; background: #fff; }
    .header { display: flex; justify-content: space-between; border-bottom: 2px solid #e2e8f0; padding-bottom: 20px; }
    .logo { font-size: 24px; font-weight: 800; color: #6366f1; }
    .inv-title { font-size: 20px; font-weight: 700; color: #0f172a; }
    .inv-meta { margin-top: 4px; font-size: 13px; color: #64748b; }
    .parties { display: flex; justify-content: space-between; margin-top: 24px; padding: 16px; background: #f8fafc; border-radius: 8px; }
    .party { max-width: 45%; font-size: 14px; }
    .party-title { font-size: 11px; text-transform: uppercase; font-weight: 700; color: #94a3b8; letter-spacing: 0.5px; }
    .party-name { font-weight: 700; font-size: 15px; margin: 4px 0; color: #0f172a; }
    .table { width: 100%; border-collapse: collapse; margin-top: 24px; font-size: 14px; }
    .table th { background: #f1f5f9; padding: 10px 12px; text-align: left; font-weight: 600; color: #475569; }
    .table td { padding: 12px; border-bottom: 1px solid #e2e8f0; }
    .totals { width: 320px; margin-left: auto; margin-top: 24px; font-size: 14px; }
    .totals-row { display: flex; justify-content: space-between; padding: 6px 0; }
    .grand-total { font-size: 18px; font-weight: 800; color: #0f172a; border-top: 2px solid #0f172a; padding-top: 10px; margin-top: 6px; }
    .footer { margin-top: 48px; padding-top: 20px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; text-align: center; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="logo">HomeStepIn</div>
      <div class="inv-meta">HomeStepIn Technologies Pvt Ltd<br/>GSTIN: 29AABCH1234F1Z8</div>
    </div>
    <div style="text-align: right;">
      <div class="inv-title">TAX INVOICE / RECEIPT</div>
      <div class="inv-meta">Invoice #: <strong>${invoiceNum}</strong><br/>Booking ID: <strong>#${bookingId}</strong><br/>Date: ${new Date(issuedAt).toLocaleDateString('en-IN', { year: 'numeric', month: 'short', day: 'numeric' })}</div>
    </div>
  </div>
  <div class="parties">
    <div class="party">
      <div class="party-title">Billed To</div>
      <div class="party-name">${receipt.customer.name}</div>
      <div>${receipt.serviceAddress.formattedAddress || 'Service Address'}</div>
      <div>Phone: ${receipt.customer.phone || 'N/A'}</div>
    </div>
    <div class="party" style="text-align: right;">
      <div class="party-title">Service Professional</div>
      <div class="party-name">${receipt.worker.name}</div>
      <div>Status: ${receipt.worker.isVerified ? '✓ Verified Professional' : 'Assigned Professional'}</div>
      <div>Payment Status: <strong>${receipt.payment.status}</strong> (${receipt.payment.method})</div>
    </div>
  </div>
  <table class="table">
    <thead>
      <tr>
        <th>Service Description</th>
        <th style="text-align: center;">Qty</th>
        <th style="text-align: right;">Rate</th>
        <th style="text-align: right;">Amount</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><strong>${receipt.service}</strong><br/><span style="color: #64748b; font-size: 12px;">Category: ${receipt.category}</span></td>
        <td style="text-align: center;">${quantity}</td>
        <td style="text-align: right;">₹${basePrice}</td>
        <td style="text-align: right;">₹${itemSubtotal}</td>
      </tr>
      ${addOns.map((a) => `
      <tr>
        <td>${a.name} (Add-on)</td>
        <td style="text-align: center;">1</td>
        <td style="text-align: right;">₹${a.price}</td>
        <td style="text-align: right;">₹${a.price}</td>
      </tr>`).join('')}
    </tbody>
  </table>
  <div class="totals">
    <div class="totals-row"><span>Subtotal:</span><span>₹${subtotal}</span></div>
    <div class="totals-row"><span>Convenience Fee:</span><span>₹${convenienceFee}</span></div>
    <div class="totals-row"><span>Taxes & GST (5%):</span><span>₹${tax}</span></div>
    ${discount > 0 ? `<div class="totals-row" style="color: #16a34a;"><span>Promo Discount (${couponCode || 'APPLIED'}):</span><span>-₹${discount}</span></div>` : ''}
    <div class="totals-row grand-total"><span>Total Paid:</span><span>₹${totalAmount}</span></div>
  </div>
  <div class="footer">
    Thank you for choosing HomeStepIn! For queries, reach us at support@homestepin.com or +91 800 123 4567.<br/>
    This is a computer-generated tax invoice and requires no physical signature.
  </div>
</body>
</html>`;
      res.setHeader('Content-Type', 'text/html');
      return res.send(html);
    }

    return res.json({ success: true, receipt });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to generate receipt.' });
  }
}

app.get(['/api/bookings/:id/receipt', '/api/customer/bookings/:id/receipt'], authRequired, handleGetBookingReceipt);
app.get(['/api/bookings/:id/receipt/html', '/api/customer/bookings/:id/receipt/html'], authRequired, handleGetBookingReceipt);

// ── HOME SERVICE PASSPORT & 7-DAY GUARANTEE APIS ─────────────────────

// 1. Customer Home Service Passport (Overview, Categories & Timeline)
app.get(['/api/customer/service-passport', '/api/passport', '/api/customer/passport'], authRequired, requireRoles('customer', 'admin'), async (req, res) => {
  try {
    const requestingUser = await findUserByIdOrIdentifier(req.auth.sub);
    const userIds = [req.auth.sub, requestingUser?._id?.toString(), requestingUser?.customId].filter(Boolean);

    const query = req.auth.role === 'admin' ? {} : { customerId: { $in: userIds } };
    const rawRecords = await HomeServiceRecord.find(query).sort({ completionDate: -1 }).lean();

    // Deduplicate by bookingId to ensure strict uniqueness in timeline
    const seenBookings = new Set();
    const records = [];
    for (const r of rawRecords) {
      const bId = r.bookingId || r.customId || String(r._id);
      if (!seenBookings.has(bId)) {
        seenBookings.add(bId);
        records.push(r);
      }
    }

    const now = new Date();

    // Auto-expire active guarantees past endDate
    await ServiceGuarantee.updateMany(
      { customerId: { $in: userIds }, status: 'ACTIVE', endDate: { $lt: now } },
      { status: 'EXPIRED' }
    );

    const activeGuaranteesCount = await ServiceGuarantee.countDocuments({
      customerId: { $in: userIds },
      status: 'ACTIVE',
      endDate: { $gte: now },
    });

    // Real categories breakdown
    const categoryMap = new Map();
    for (const r of records) {
      const cat = r.category || 'Home Service';
      if (!categoryMap.has(cat)) {
        categoryMap.set(cat, {
          category: cat,
          serviceCount: 0,
          lastServicedAt: r.completionDate,
          recentService: r.service,
        });
      }
      const existing = categoryMap.get(cat);
      existing.serviceCount += 1;
      if (new Date(r.completionDate) > new Date(existing.lastServicedAt)) {
        existing.lastServicedAt = r.completionDate;
        existing.recentService = r.service;
      }
    }

    const categories = Array.from(categoryMap.values());

    // Upcoming recommended maintenance from records
    let nextMaintenance = null;
    const upcomingRecords = records
      .filter(r => r.nextRecommendedServiceDate && new Date(r.nextRecommendedServiceDate) > now)
      .sort((a, b) => new Date(a.nextRecommendedServiceDate).getTime() - new Date(b.nextRecommendedServiceDate).getTime());

    if (upcomingRecords.length > 0) {
      nextMaintenance = {
        date: upcomingRecords[0].nextRecommendedServiceDate,
        service: upcomingRecords[0].service,
        category: upcomingRecords[0].category,
        reason: upcomingRecords[0].nextRecommendedServiceReason,
      };
    }

    const overview = {
      totalCompletedServices: records.length,
      lastServiceDate: records.length > 0 ? records[0].completionDate : null,
      activeGuaranteesCount,
      nextRecommendedMaintenance: nextMaintenance,
      homeAddress: records.length > 0 ? records[0].address : null,
    };

    const warrantyCfg = await warrantyService.getOrCreateWarrantyConfig();

    return res.json({
      overview,
      categories,
      timeline: records,
      warrantyConfig: {
        enabled: Boolean(warrantyCfg.enabled),
        defaultWarrantyDays: Number(warrantyCfg.defaultWarrantyDays ?? 0),
        policyVersion: Number(warrantyCfg.policyVersion || 1),
        updatedAt: warrantyCfg.updatedAt || null,
      },
    });
  } catch (err) {
    console.error('[Passport Fetch Error]:', err);
    return res.status(500).json({ error: 'Failed to retrieve Home Service Passport.' });
  }
});

// 2. Customer Home Service Passport Record Details
app.get(['/api/customer/service-passport/:id', '/api/passport/:id', '/api/customer/passport/:id', '/api/bookings/:id/passport'], authRequired, requireRoles('customer', 'admin'), async (req, res) => {
  try {
    const requestingUser = await findUserByIdOrIdentifier(req.auth.sub);
    const userIds = [req.auth.sub, requestingUser?._id?.toString(), requestingUser?.customId].filter(Boolean);

    let record = await HomeServiceRecord.findOne({
      $or: [
        { customId: req.params.id },
        { bookingId: req.params.id },
        { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
      ],
    }).lean();

    // If record not in HomeServiceRecord table directly, check if it's a completed booking
    let booking = null;
    if (record) {
      booking = await Booking.findOne({
        $or: [
          { customId: record.bookingId },
          { id: record.bookingId },
          { _id: /^[0-9a-fA-F]{24}$/.test(record.bookingId) ? record.bookingId : (record.booking || null) },
        ],
      }).lean();
    } else {
      booking = await Booking.findOne({
        $or: [
          { customId: req.params.id },
          { id: req.params.id },
          { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
        ],
      }).lean();

      if (booking && ['Completed', 'COMPLETED', 'Finished', 'Settled'].includes(booking.status)) {
        const result = await createOrUpdatePassportAndGuarantee(booking);
        if (result && result.record) {
          record = result.record.toObject ? result.record.toObject() : result.record;
        }
      }
    }

    if (!record && !booking) {
      return res.status(404).json({ error: 'Service passport record not found.', code: 'RECORD_NOT_FOUND' });
    }

    const recordCustomerId = record ? record.customerId : booking.customerId;
    if (!userIds.includes(recordCustomerId) && req.auth.role !== 'admin') {
      return res.status(403).json({ error: 'Unauthorized to view this record.', code: 'FORBIDDEN' });
    }

    const bookingId = record ? record.bookingId : (booking.customId || booking.id || String(booking._id));

    const guarantee = await ServiceGuarantee.findOne({
      $or: [{ originalBookingId: bookingId }, { guaranteeId: record?.guarantee?.guaranteeId }],
    }).lean();

    // Fetch worker details & rating if workerId exists
    const workerId = record?.workerId || booking?.providerId;
    let workerRating = record?.workerRating || booking?.rating || null;
    let workerRatingAvg = record?.workerRatingAvg || null;
    if (workerId && workerId !== 'UNASSIGNED') {
      const workerUser = await User.findOne({
        $or: [
          { customId: workerId },
          { _id: /^[0-9a-fA-F]{24}$/.test(workerId) ? workerId : null },
        ],
      }).lean();
      if (workerUser && workerUser.ratingAvg !== undefined && workerUser.ratingAvg !== null) {
        workerRatingAvg = workerUser.ratingAvg;
      }
    }

    // Build the consolidated authoritative passport detail record
    const serviceAddress = record?.serviceAddress?.formattedAddress ? record.serviceAddress : (booking?.serviceAddress || {
      formattedAddress: record?.address || booking?.address || '',
      houseNumber: '',
      street: '',
      area: record?.area || booking?.area || '',
      locality: '',
      city: record?.city || booking?.city || 'Bengaluru',
      district: '',
      state: record?.state || booking?.state || 'Karnataka',
      postalCode: record?.pincode || booking?.pincode || '',
      country: 'India',
      landmark: '',
      latitude: record?.latitude || booking?.latitude || null,
      longitude: record?.longitude || booking?.longitude || null,
    });

    const detailedRecord = {
      ...record,
      bookingId,
      workerName: record?.workerName || booking?.providerName || 'HomeStepIn Professional',
      workerPhone: record?.workerPhone || booking?.providerPhone || '',
      workerRating,
      workerRatingAvg,
      serviceAddress,
      latitude: serviceAddress.latitude || record?.latitude || booking?.latitude || null,
      longitude: serviceAddress.longitude || record?.longitude || booking?.longitude || null,
      scheduledDate: record?.scheduledDate || booking?.date || null,
      scheduledTime: record?.scheduledTime || booking?.time || null,
      scheduledAt: record?.scheduledAt || booking?.scheduledAt || null,
      enteredHomeAt: booking?.enteredHomeAt || null,
      workStartedAt: booking?.workStartedAt || null,
      finishedAt: booking?.finishedAt || record?.completionDate || null,
      priceBreakdown: record?.priceBreakdown || booking?.priceBreakdown || null,
      paymentMethod: record?.paymentMethod || booking?.paymentMethod || 'Pay Online',
      paymentStatus: record?.paymentStatus || booking?.paymentStatus || 'Settled',
      paymentId: record?.paymentId || booking?.customId || null,
      issueDescription: record?.issueDescription || booking?.issueDescription || booking?.problemDescription || booking?.revisitOriginalIssue || null,
      diagnosis: record?.diagnosis || booking?.diagnosis || (booking?.quote ? booking.quote.description : null),
      workPerformed: record?.workPerformed || booking?.workPerformed || null,
      partsUsed: (record?.partsUsed && record.partsUsed.length > 0) ? record.partsUsed : (booking?.partsUsed || []),
      beforePhotos: (record?.beforePhotos && record.beforePhotos.length > 0) ? record.beforePhotos : (booking?.beforePhotos || []),
      afterPhotos: (record?.afterPhotos && record.afterPhotos.length > 0) ? record.afterPhotos : (booking?.afterPhotos || []),
      invoiceUrl: record?.invoiceUrl || null,
      invoiceAvailable: Boolean(record?.invoiceUrl),
    };

    return res.json({ record: detailedRecord, booking: booking || null, guarantee: guarantee || null });
  } catch (err) {
    console.error('[Passport Detail Error]:', err);
    return res.status(500).json({ error: 'Failed to fetch passport record details.' });
  }
});

// 3. Customer Active Guarantees List
app.get(['/api/customer/guarantees', '/api/guarantees'], authRequired, requireRoles('customer', 'admin'), async (req, res) => {
  try {
    const requestingUser = await findUserByIdOrIdentifier(req.auth.sub);
    const userIds = [req.auth.sub, requestingUser?._id?.toString(), requestingUser?.customId].filter(Boolean);
    const now = new Date();

    // Auto-expire
    await ServiceGuarantee.updateMany(
      { customerId: { $in: userIds }, status: 'ACTIVE', endDate: { $lt: now } },
      { status: 'EXPIRED' }
    );

    const query = req.auth.role === 'admin' ? {} : { customerId: { $in: userIds } };
    const guarantees = await ServiceGuarantee.find(query).sort({ completionDate: -1 });
    return res.json({ guarantees });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve service guarantees.' });
  }
});

// 4. Single Guarantee Details
app.get('/api/guarantees/:id', authRequired, async (req, res) => {
  try {
    const guarantee = await ServiceGuarantee.findOne({
      $or: [
        { guaranteeId: req.params.id },
        { originalBookingId: req.params.id },
        { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
      ],
    });

    if (!guarantee) {
      return res.status(404).json({ error: 'Guarantee not found.', code: 'GUARANTEE_NOT_FOUND' });
    }

    const requestingUser = await findUserByIdOrIdentifier(req.auth.sub);
    const userIds = [req.auth.sub, requestingUser?._id?.toString(), requestingUser?.customId].filter(Boolean);

    const isOwner = userIds.includes(guarantee.customerId);
    const isWorker = userIds.includes(guarantee.workerId);
    const isAdmin = req.auth.role === 'admin';

    if (!isOwner && !isWorker && !isAdmin) {
      return res.status(403).json({ error: 'Unauthorized.', code: 'FORBIDDEN' });
    }

    // Auto-expire check
    if (guarantee.status === 'ACTIVE' && Date.now() > guarantee.endDate.getTime()) {
      guarantee.status = 'EXPIRED';
      await guarantee.save();
    }

    return res.json({ guarantee });
  } catch (err) {
    console.error('[Guarantee Detail Error]', err);
    return res.status(500).json({ error: 'Failed to retrieve guarantee record.' });
  }
});

// 5. Request 7-Day Guarantee Free Revisit
app.post('/api/guarantees/:id/revisit', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const { issueDescription, customerNotes, photos } = req.body;
    const explanation = issueDescription || customerNotes || '';

    if (!explanation.trim()) {
      return res.status(400).json({
        error: 'Please describe the recurring or unresolved issue.',
        code: 'MISSING_EXPLANATION',
      });
    }

    const guarantee = await ServiceGuarantee.findOne({
      $or: [
        { guaranteeId: req.params.id },
        { originalBookingId: req.params.id },
        { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
      ],
    });

    if (!guarantee) {
      return res.status(404).json({ error: 'Service guarantee not found.', code: 'GUARANTEE_NOT_FOUND' });
    }

    // 1. Ownership validation
    const custUser = await findUserByIdOrIdentifier(req.auth.sub);
    const customerIds = [req.auth.sub, custUser?._id?.toString(), custUser?.customId].filter(Boolean);
    if (!customerIds.includes(guarantee.customerId) && req.auth.role !== 'admin') {
      return res.status(403).json({ error: 'Unauthorized.', code: 'FORBIDDEN' });
    }

    // 2. Expiry validation using original booking's stored guarantee snapshot
    const originalBookingPre = await Booking.findOne({
      $or: [{ customId: guarantee.originalBookingId }, { _id: guarantee.originalBooking }],
    });
    const effectiveExpiresAt =
      originalBookingPre?.guaranteeExpiresAt || originalBookingPre?.warrantyEndDate || guarantee.endDate;
    const effectiveDays =
      typeof originalBookingPre?.guaranteePeriodDays === 'number'
        ? originalBookingPre.guaranteePeriodDays
        : (typeof originalBookingPre?.warrantyDays === 'number'
            ? originalBookingPre.warrantyDays
            : guarantee.warrantyDays);

    if (!warrantyService.isWithinGuaranteePeriod(effectiveExpiresAt)) {
      guarantee.status = 'EXPIRED';
      await guarantee.save();
      return res.status(400).json({
        error: `The ${effectiveDays}-day guarantee window for this booking has expired.`,
        code: 'GUARANTEE_EXPIRED',
      });
    }

    // 3. Status validation
    if (['USED', 'RESOLVED'].includes(guarantee.status)) {
      return res.status(400).json({
        error: 'This 7-day service guarantee revisit has already been used.',
        code: 'GUARANTEE_ALREADY_USED',
      });
    }

    if (guarantee.status === 'CLAIM_REQUESTED' || guarantee.revisitBookingId) {
      return res.status(400).json({
        error: 'A free revisit request is already pending or active for this booking.',
        code: 'REVISIT_ALREADY_REQUESTED',
      });
    }

    // 4. Verify original booking is genuinely completed
    const originalBooking = await Booking.findOne({
      $or: [{ customId: guarantee.originalBookingId }, { _id: guarantee.originalBooking }],
    });

    if (!originalBooking || !['Completed', 'COMPLETED', 'Finished', 'Settled'].includes(originalBooking.status)) {
      return res.status(400).json({
        error: 'Original booking must be completed before requesting a guarantee revisit.',
        code: 'BOOKING_NOT_COMPLETED',
      });
    }

    // 5. Create genuine Revisit Booking in database
    const revisitBookingId = `BK-REV-${Date.now().toString().slice(-6)}`;
    const revisitBooking = await Booking.create({
      customId: revisitBookingId,
      customerId: guarantee.customerId,
      customerName: guarantee.customerName,
      customerPhone: guarantee.customerPhone,
      providerId: guarantee.workerId !== 'UNASSIGNED' ? guarantee.workerId : null,
      providerName: guarantee.workerName || null,
      providerPhone: guarantee.workerPhone || null,
      service: guarantee.service,
      category: guarantee.category,
      date: 'Today',
      time: 'Priority Revisit',
      address: guarantee.address,
      latitude: originalBooking.latitude,
      longitude: originalBooking.longitude,
      price: '₹0 (Free Guarantee Revisit)',
      priceNum: 0,
      isGuaranteeRevisit: true,
      originalBookingId: guarantee.originalBookingId,
      guaranteeId: guarantee.guaranteeId,
      revisitReason: explanation,
      revisitOriginalIssue: originalBooking.service,
      status: 'PENDING',
      paymentStatus: 'PAID',
      startOtp: Math.floor(1000 + Math.random() * 9000).toString(),
      beforePhotos: Array.isArray(photos) ? photos : [],
    });

    // 6. Update Guarantee Status & Claim details
    guarantee.status = 'CLAIM_REQUESTED';
    guarantee.claim = {
      requestedAt: new Date(),
      reason: explanation,
      customerNotes: explanation,
      photos: Array.isArray(photos) ? photos : [],
    };
    guarantee.revisitBookingId = revisitBooking.customId;
    guarantee.revisitBooking = revisitBooking._id;
    await guarantee.save();

    // 7. Update HomeServiceRecord
    await HomeServiceRecord.updateOne(
      { bookingId: guarantee.originalBookingId },
      {
        'guarantee.status': 'CLAIM_REQUESTED',
        'guarantee.revisitBookingId': revisitBooking.customId,
      }
    );

    // 8. Notifications
    await createAndDispatchNotification({
      recipientId: guarantee.customerId,
      eventId: `evt_revisit_req_${revisitBooking.customId}`,
      type: 'REVISIT_SUBMITTED',
      priority: 'IMPORTANT',
      title: 'Free Revisit Requested',
      body: `Your free revisit request for ${guarantee.service} (#${revisitBooking.customId}) has been submitted. A professional will be assigned promptly.`,
      bookingId: revisitBooking.customId,
    });

    if (guarantee.workerId && guarantee.workerId !== 'UNASSIGNED') {
      await createAndDispatchNotification({
        recipientId: guarantee.workerId,
        eventId: `evt_revisit_wkr_${revisitBooking.customId}`,
        type: 'GUARANTEE_REVISIT_ASSIGNED',
        priority: 'IMPORTANT',
        title: 'Service Guarantee Revisit',
        body: `Customer reported recurring issue for #${guarantee.originalBookingId} (${guarantee.service}): "${explanation}". Priority revisit assigned.`,
        bookingId: revisitBooking.customId,
      });

      broadcastToRoom(`user_${guarantee.workerId}`, {
        type: 'new_job_offer',
        job: formatWorkerJob(revisitBooking, guarantee.workerId),
      });
    }

    broadcastToAdmins({
      type: 'NEW_GUARANTEE_CLAIM',
      guaranteeId: guarantee.guaranteeId,
      bookingId: revisitBooking.customId,
    });

    return res.status(201).json({
      success: true,
      message: 'Free revisit requested successfully.',
      revisitBooking: formatBooking(revisitBooking),
      guarantee,
    });
  } catch (err) {
    console.error('[Revisit Request Error]:', err);
    return res.status(500).json({ error: 'Failed to submit free revisit request.' });
  }
});

// 6. Worker Performance Endpoint (Calculated from authenticated DB records)
app.get(['/api/worker/performance', '/api/worker/:workerId/performance'], authRequired, async (req, res) => {
  try {
    const targetWorkerId = req.params.workerId || req.auth.sub;
    const performance = await calculateWorkerPerformance(targetWorkerId);
    return res.json(performance);
  } catch (err) {
    console.error('[Worker Performance Error]:', err);
    return res.status(500).json({ error: 'Failed to calculate worker performance metrics.' });
  }
});

// Public / Customer-facing Active Guarantee Policy Configuration
app.get(['/api/warranty-config', '/api/customer/warranty-config'], async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const config = await warrantyService.getOrCreateWarrantyConfig();
    return res.json({
      enabled: Boolean(config.enabled),
      defaultWarrantyDays: Number(config.defaultWarrantyDays ?? 0),
      policyVersion: Number(config.policyVersion || 1),
      categoryOverrides: Array.isArray(config.categoryOverrides) ? config.categoryOverrides : [],
      serviceOverrides: Array.isArray(config.serviceOverrides) ? config.serviceOverrides : [],
      updatedAt: config.updatedAt || null,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to load guarantee configuration.' });
  }
});

// 6B. Admin Warranty Policy Configuration (GET & UPDATE)
app.get('/api/admin/warranty', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const config = await warrantyService.getOrCreateWarrantyConfig();
    return res.json({
      config,
      auditHistory: Array.isArray(config.auditHistory) ? config.auditHistory : [],
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to load warranty policy.' });
  }
});

async function handleAdminWarrantyUpdate(req, res) {
  try {
    const {
      enabled,
      defaultWarrantyDays,
      categoryOverrides,
      serviceOverrides,
      effectiveFrom,
      reason,
    } = req.body || {};

    const updated = await warrantyService.updateWarrantyConfig({
      enabled,
      defaultWarrantyDays,
      categoryOverrides,
      serviceOverrides,
      effectiveFrom,
      reason,
      adminId: req.auth.sub,
      adminName: req.auth.name || 'Admin',
    });

    await logFinancialAudit('ADMIN_WARRANTY_POLICY_UPDATE', 'GLOBAL_WARRANTY', req.auth.sub, 'admin', 0, {
      enabled: updated.enabled,
      defaultWarrantyDays: updated.defaultWarrantyDays,
      reason: reason || '',
    });

    catalogCache.services = null;
    catalogCache.servicesExp = 0;

    return res.json({
      success: true,
      config: updated,
      auditHistory: Array.isArray(updated.auditHistory) ? updated.auditHistory : [],
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to update warranty policy.' });
  }
}

app.put('/api/admin/warranty', authRequired, requireRoles('admin'), handleAdminWarrantyUpdate);
app.patch('/api/admin/warranty', authRequired, requireRoles('admin'), handleAdminWarrantyUpdate);

app.post('/api/admin/bookings/:id/guarantee-override', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const newDays = req.body?.guaranteePeriodDays ?? req.body?.warrantyDays;
    const reason = req.body?.reason;
    const result = await warrantyService.overrideBookingGuarantee({
      bookingId: req.params.id,
      newGuaranteePeriodDays: newDays,
      reason,
      adminId: req.auth.sub,
      adminName: req.auth.name || 'Admin',
    });

    await logFinancialAudit(
      'ADMIN_BOOKING_GUARANTEE_OVERRIDE',
      result.booking.customId || String(result.booking._id),
      req.auth.sub,
      'admin',
      0,
      result.overrideEntry
    );

    return res.json({
      success: true,
      booking: formatBooking(result.booking, 'admin'),
      overrideEntry: result.overrideEntry,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to override booking guarantee.' });
  }
});

app.get('/api/admin/warranty/historical-review', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const missing = await Booking.find({
      guaranteePeriodDays: null,
      warrantyDays: null,
    })
      .select('customId customerName service category status createdAt finishedAt guaranteeReviewRequired')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return res.json({
      count: missing.length,
      bookings: missing.map(b => ({
        id: b.customId || String(b._id),
        customerName: b.customerName,
        service: b.service,
        category: b.category,
        status: b.status,
        createdAt: b.createdAt,
        finishedAt: b.finishedAt || null,
        guaranteeReviewRequired: true,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to inspect historical guarantee records.' });
  }
});

// 7. Admin Guarantees Management
app.get('/api/admin/guarantees', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const now = new Date();
    // Auto-expire ACTIVE guarantees whose endDate has passed, preserving any active/resolved claims
    await ServiceGuarantee.updateMany(
      { status: 'ACTIVE', endDate: { $lt: now } },
      { $set: { status: 'EXPIRED' } }
    );
    await HomeServiceRecord.updateMany(
      { 'guarantee.status': 'ACTIVE', 'guarantee.endDate': { $lt: now } },
      { $set: { 'guarantee.status': 'EXPIRED' } }
    );

    const { status, search } = req.query;
    const query = {};

    if (status && status !== 'ALL' && status !== 'all') {
      query.status = status;
    }

    if (search) {
      const safeSearch = escapeRegex(String(search).slice(0, 100));
      query.$or = [
        { guaranteeId: new RegExp(safeSearch, 'i') },
        { originalBookingId: new RegExp(safeSearch, 'i') },
        { customerName: new RegExp(safeSearch, 'i') },
        { workerName: new RegExp(safeSearch, 'i') },
        { service: new RegExp(safeSearch, 'i') },
      ];
    }

    const rawGuarantees = await ServiceGuarantee.find(query).sort({ createdAt: -1 }).lean();
    const guarantees = rawGuarantees.map(g => {
      if (g.status === 'ACTIVE' && g.endDate && new Date(g.endDate).getTime() < now.getTime()) {
        return { ...g, status: 'EXPIRED' };
      }
      return g;
    });
    return res.json({ guarantees, totalCount: guarantees.length });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve admin guarantee records.' });
  }
});

// 8. Admin Guarantee Details
app.get('/api/admin/guarantees/:id', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const now = new Date();
    await ServiceGuarantee.updateMany(
      { status: 'ACTIVE', endDate: { $lt: now } },
      { $set: { status: 'EXPIRED' } }
    );

    const guarantee = await ServiceGuarantee.findOne({
      $or: [
        { guaranteeId: req.params.id },
        { originalBookingId: req.params.id },
        { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
      ],
    }).populate('originalBooking');

    if (!guarantee) {
      return res.status(404).json({ error: 'Guarantee record not found.' });
    }

    let revisitBooking = null;
    if (guarantee.revisitBookingId) {
      revisitBooking = await Booking.findOne({
        $or: [{ customId: guarantee.revisitBookingId }, { _id: guarantee.revisitBooking }],
      });
    }

    return res.json({ guarantee, revisitBooking });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve guarantee details.' });
  }
});

// 9. Admin Approve Guarantee Revisit
app.patch('/api/admin/guarantees/:id/approve', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const guarantee = await ServiceGuarantee.findOne({
      $or: [{ guaranteeId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
    });

    if (!guarantee) return res.status(404).json({ error: 'Guarantee not found.' });

    guarantee.status = 'APPROVED';
    if (!guarantee.claim) guarantee.claim = {};
    guarantee.claim.reviewedBy = req.auth.sub;
    guarantee.claim.reviewedAt = new Date();
    await guarantee.save();

    // If revisit booking exists, advance it
    if (guarantee.revisitBookingId) {
      await Booking.updateOne(
        { customId: guarantee.revisitBookingId },
        { status: 'Confirmed' }
      );
    }

    // Notify customer
    await createAndDispatchNotification({
      recipientId: guarantee.customerId,
      eventId: `evt_rev_app_${guarantee.guaranteeId}`,
      type: 'REVISIT_APPROVED',
      priority: 'IMPORTANT',
      title: 'Free Revisit Approved',
      body: `Your guarantee revisit for ${guarantee.service} has been approved by support. A technician will arrive shortly.`,
      bookingId: guarantee.revisitBookingId || guarantee.originalBookingId,
    });

    return res.json({ success: true, guarantee });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to approve revisit claim.' });
  }
});

// 10. Admin Reject Guarantee Revisit
app.patch('/api/admin/guarantees/:id/reject', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { rejectionReason } = req.body;
    const reasonText = rejectionReason || 'Claim does not meet free guarantee coverage criteria.';

    const guarantee = await ServiceGuarantee.findOne({
      $or: [{ guaranteeId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
    });

    if (!guarantee) return res.status(404).json({ error: 'Guarantee not found.' });

    guarantee.status = 'REJECTED';
    if (!guarantee.claim) guarantee.claim = {};
    guarantee.claim.rejectionReason = reasonText;
    guarantee.claim.reviewedBy = req.auth.sub;
    guarantee.claim.reviewedAt = new Date();
    await guarantee.save();

    if (guarantee.revisitBookingId) {
      await Booking.updateOne(
        { customId: guarantee.revisitBookingId },
        { status: 'CANCELLED' }
      );
    }

    // Notify customer
    await createAndDispatchNotification({
      recipientId: guarantee.customerId,
      eventId: `evt_rev_rej_${guarantee.guaranteeId}`,
      type: 'REVISIT_REJECTED',
      priority: 'IMPORTANT',
      title: 'Revisit Request Update',
      body: `Your revisit request for ${guarantee.service} was declined: ${reasonText}`,
      bookingId: guarantee.originalBookingId,
    });

    return res.json({ success: true, guarantee });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to reject revisit claim.' });
  }
});

// 11. Real-Time Tracking & Route Context
app.get('/api/bookings/:id/tracking', authRequired, async (req, res) => {
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });

  const isCustomer = String(booking.customerId) === String(req.auth.sub);
  const isWorker = String(booking.providerId) === String(req.auth.sub);
  const isAdmin = req.auth.role === 'admin';

  if (!isCustomer && !isWorker && !isAdmin) {
    return res.status(403).json({ error: 'Unauthorized to track this booking.' });
  }

  const normStatus = normalizeState(booking.status);
  const trackingAllowedStates = [
    BOOKING_STATES.WORKER_ACCEPTED,
    BOOKING_STATES.TRAVELLING,
    BOOKING_STATES.ARRIVED,
    BOOKING_STATES.ENTERED_HOME,
    BOOKING_STATES.WORK_STARTED,
  ];
  const isTrackingActive = trackingAllowedStates.includes(normStatus);

  // PRIVACY: Customer receives only status checkpoints, not live worker coordinates or moving markers
  if (isCustomer) {
    return res.json({
      bookingId: booking.customId || booking.id,
      service: booking.service,
      status: normStatus,
      isTrackingActive,
      destination: {
        address: booking.address,
        area: (booking.serviceAddress && booking.serviceAddress.area) || booking.area,
        city: (booking.serviceAddress && booking.serviceAddress.city) || booking.city,
      },
      worker: {
        id: booking.providerId,
        name: booking.providerName || 'Service Professional',
        phone: booking.providerPhone,
      },
      startOtp: booking.startOtp,
      updatedAt: booking.updatedAt || new Date().toISOString(),
    });
  }

  // Worker and Admin receive full route details (including destination coordinates for worker navigation)
  let workerLoc = null;
  let distanceKm = booking.distanceKm || null;
  let etaMinutes = booking.etaMinutes || null;

  if (isTrackingActive && typeof booking.workerLatitude === 'number' && typeof booking.workerLongitude === 'number') {
    workerLoc = {
      latitude: booking.workerLatitude,
      longitude: booking.workerLongitude,
      heading: booking.workerHeading || 0,
      updatedAt: booking.locationLastUpdatedAt,
    };
    if (typeof booking.latitude === 'number' && typeof booking.longitude === 'number') {
      distanceKm = calculateHaversineDistanceKm(booking.workerLatitude, booking.workerLongitude, booking.latitude, booking.longitude);
      etaMinutes = calculateEtaMinutes(distanceKm);
    }
  }

  return res.json({
    bookingId: booking.customId || booking.id,
    service: booking.service,
    status: normStatus,
    isTrackingActive,
    destination: {
      address: booking.address,
      latitude: booking.latitude,
      longitude: booking.longitude,
      accuracy: booking.locationAccuracy,
      area: (booking.serviceAddress && booking.serviceAddress.area) || booking.area,
      city: (booking.serviceAddress && booking.serviceAddress.city) || booking.city,
    },
    worker: {
      id: booking.providerId,
      name: booking.providerName || 'Service Professional',
      phone: booking.providerPhone,
      location: workerLoc,
    },
    etaMinutes: isTrackingActive ? etaMinutes : null,
    distanceKm: isTrackingActive ? distanceKm : null,
    updatedAt: booking.locationLastUpdatedAt || booking.updatedAt,
  });
});

// ── 4. WORKER DOMAIN ──────────────────────────────────────────────────

// ── Helper: Format Worker Job Object for Response ──────────────────
function formatWorkerJob(b, workerIdOrUser) {
  const matchIds = new Set();
  if (workerIdOrUser && typeof workerIdOrUser === 'object') {
    if (workerIdOrUser._id) matchIds.add(String(workerIdOrUser._id));
    if (workerIdOrUser.customId) matchIds.add(String(workerIdOrUser.customId));
    if (workerIdOrUser.id) matchIds.add(String(workerIdOrUser.id));
    if (workerIdOrUser.employeeId) matchIds.add(String(workerIdOrUser.employeeId));
  } else if (workerIdOrUser) {
    matchIds.add(String(workerIdOrUser));
  }

  const isAssigned = Boolean(
    (b.providerId && matchIds.has(String(b.providerId))) ||
    (b.worker && matchIds.has(String(b.worker))) ||
    (workerIdOrUser && b.providerId && String(b.providerId) === String(workerIdOrUser)) ||
    (workerIdOrUser && b.worker && String(b.worker) === String(workerIdOrUser))
  );
  let jobStatus = isAssigned ? (normalizeState(b.status) || b.status) : 'Requested';
  if (isAssigned) {
    const s = normalizeState(b.status);
    if (['PENDING', 'CONFIRMED', 'WORKER_ACCEPTED'].includes(s)) {
      jobStatus = 'Accepted';
    } else if (['TRAVELLING'].includes(s)) {
      jobStatus = 'Travelling';
    } else if (['ARRIVED'].includes(s)) {
      jobStatus = 'Arrived';
    } else if (['ENTERED_HOME'].includes(s)) {
      jobStatus = 'EnteredHome';
    } else if (['WORK_STARTED', 'WORK_IN_PROGRESS', 'IN_PROGRESS'].includes(s)) {
      jobStatus = 'InProgress';
    } else if (['COMPLETED', 'PAYMENT_SETTLED', 'WORK_FINISHED'].includes(s)) {
      jobStatus = 'Completed';
    } else if (['CANCELLED'].includes(s)) {
      jobStatus = 'CANCELLED';
    }
  }

  // Before assignment, only general area/landmark is visible to unassigned worker (Customer Privacy)
  const displayAddress = isAssigned
    ? b.address
    : ((b.serviceAddress && b.serviceAddress.area) || b.area || (b.address ? b.address.split(',')[0].trim() : 'Service Location'));
  const customerName = isAssigned ? b.customerName : (b.customerName ? b.customerName.split(' ')[0] + ' (Customer)' : 'Customer');
  const customerPhone = isAssigned ? (b.customerPhone || '') : 'Masked until accepted';

  const destinationLat = isAssigned
    ? (typeof b.latitude === 'number' ? b.latitude : ((b.serviceAddress && b.serviceAddress.latitude) || null))
    : null;
  const destinationLng = isAssigned
    ? (typeof b.longitude === 'number' ? b.longitude : ((b.serviceAddress && b.serviceAddress.longitude) || null))
    : null;
  const locationAccuracy = isAssigned
    ? (b.locationAccuracy !== undefined ? b.locationAccuracy : ((b.serviceAddress && b.serviceAddress.accuracy) || null))
    : null;

  const canonicalDate = b.date || (b.scheduledAt ? new Date(b.scheduledAt).toISOString().split('T')[0] : '');
  const canonicalSlot = b.time || '';
  const formattedTime = (canonicalDate && canonicalSlot)
    ? `${canonicalDate} • ${canonicalSlot}`
    : (canonicalSlot || canonicalDate || 'Scheduled');

  let formattedDistance = null;
  if (typeof b.distanceKm === 'number' && !isNaN(b.distanceKm) && b.distanceKm > 0) {
    if (b.distanceKm < 1) {
      formattedDistance = `${Math.round(b.distanceKm * 1000)} m`;
    } else {
      formattedDistance = `${Number(b.distanceKm.toFixed(1))} km`;
    }
  }

  return {
    id: b.customId || b._id.toString(),
    bookingId: b.customId || b._id.toString(),
    customerId: b.customerId,
    customerName,
    customerPhone,
    service: b.service,
    category: b.category,
    address: displayAddress,
    area: (b.serviceAddress && b.serviceAddress.area) || b.area || '',
    city: (b.serviceAddress && b.serviceAddress.city) || b.city || '',
    state: (b.serviceAddress && b.serviceAddress.state) || b.state || '',
    pincode: (b.serviceAddress && b.serviceAddress.postalCode) || b.pincode || '',
    serviceAddress: isAssigned ? (b.serviceAddress || null) : null,
    latitude: destinationLat,
    longitude: destinationLng,
    locationAccuracy,
    destination: {
      latitude: destinationLat,
      longitude: destinationLng,
      address: displayAddress,
      accuracy: locationAccuracy,
    },
    location: isAssigned ? (b.location || {
      address: b.address,
      area: (b.serviceAddress && b.serviceAddress.area) || b.area || '',
      city: (b.serviceAddress && b.serviceAddress.city) || b.city || '',
      state: (b.serviceAddress && b.serviceAddress.state) || b.state || '',
      pincode: (b.serviceAddress && b.serviceAddress.postalCode) || b.pincode || '',
      latitude: destinationLat,
      longitude: destinationLng,
    }) : null,
    workerLatitude: isAssigned ? b.workerLatitude : null,
    workerLongitude: isAssigned ? b.workerLongitude : null,
    workerHeading: isAssigned ? b.workerHeading : null,
    date: canonicalDate,
    slot: canonicalSlot,
    time: formattedTime,
    distance: formattedDistance,
    distanceKm: typeof b.distanceKm === 'number' ? b.distanceKm : null,
    price: b.price || (b.priceNum ? `₹${b.priceNum}` : '₹499'),
    priceNum: b.priceNum || 499,
    originalPriceNum: typeof b.originalPriceNum === 'number' ? b.originalPriceNum : (b.priceNum || 499),
    approvedExtraAmount: typeof b.approvedExtraAmount === 'number' ? b.approvedExtraAmount : 0,
    priceBreakdown: b.priceBreakdown || null,
    totalAmount: b.priceNum || b.priceBreakdown?.totalAmount || 499,
    basePrice: b.priceBreakdown?.basePrice || b.priceBreakdown?.itemSubtotal || b.priceNum || 499,
    payout: b.isGuaranteeRevisit ? '₹0 (Free Guarantee Revisit)' : `₹${Math.round((b.priceNum || 500) * 0.8)}`,
    payoutNum: b.isGuaranteeRevisit ? 0 : Math.round((b.priceNum || 500) * 0.8),
    platformCommission: b.isGuaranteeRevisit ? '₹0' : `₹${(b.priceNum || 500) - Math.round((b.priceNum || 500) * 0.8)}`,
    paymentMethod: b.paymentMethod || (b.paymentStatus && b.paymentStatus.includes('Cash') ? 'Cash on Services' : 'Pay Online'),
    paymentStatus: b.paymentStatus || 'PENDING',
    codCollectedAt: b.codCollectedAt || null,
    codCollectedBy: b.codCollectedBy || null,
    codConfirmedAmount: typeof b.codConfirmedAmount === 'number' ? b.codConfirmedAmount : null,
    status: jobStatus,
    rawStatus: b.status,
    providerId: b.providerId,
    startOtp: null, // SECURITY: Never expose customer's physical presence start OTP to worker API responses
    etaMinutes: isAssigned ? b.etaMinutes : null,
    workStartedAt: isAssigned ? (b.workStartedAt || b.startedAt) : null,
    arrivedAt: isAssigned ? (b.arrivedAt || b.enteredHomeAt || null) : null,
    completedAt: isAssigned ? (b.completedAt || b.finishedAt || null) : null,
    quote: b.quote,
    extraQuotes: Array.isArray(b.extraQuotes) ? b.extraQuotes : [],
    timeChangeRequest: b.timeChangeRequest || null,
    journeyStartedAt: isAssigned ? b.journeyStartedAt : null,
    createdAt: b.createdAt ? (b.createdAt.toISOString ? b.createdAt.toISOString() : String(b.createdAt)) : null,
    updatedAt: b.updatedAt || b.createdAt,
    isGuaranteeRevisit: Boolean(b.isGuaranteeRevisit),
    originalBookingId: b.originalBookingId || null,
    guaranteeId: b.guaranteeId || null,
    revisitReason: b.revisitReason || null,
    guaranteePeriodDays: typeof b.guaranteePeriodDays === 'number' ? b.guaranteePeriodDays : (typeof b.warrantyDays === 'number' ? b.warrantyDays : null),
    warrantyDays: typeof b.guaranteePeriodDays === 'number' ? b.guaranteePeriodDays : (typeof b.warrantyDays === 'number' ? b.warrantyDays : null),
    guaranteeStartAt: b.guaranteeStartAt || null,
    guaranteeExpiresAt: b.guaranteeExpiresAt || b.warrantyEndDate || null,
    warrantyEndDate: b.guaranteeExpiresAt || b.warrantyEndDate || null,
    guaranteeSource: b.guaranteeSource || null,
    revisitOriginalIssue: b.revisitOriginalIssue || null,
    isAssigned,
  };
}

// 1. Worker Availability Toggle
app.patch('/api/worker/availability', authRequired, requireRoles('worker'), async (req, res) => {
  const { online } = req.body || {};
  const worker = await findUserByIdOrIdentifier(req.auth.sub);
  if (!worker) return res.status(404).json({ error: 'Worker not found.' });

  worker.online = Boolean(online);
  await worker.save();
  return res.json({ success: true, online: worker.online });
});

// 1.1 Worker Push Token Registration (delegated to unified multi-device FCM handler)
app.post(['/api/worker/push-token', '/api/notifications/register-token'], authRequired, handleRegisterPushToken);

// 1.2 Worker Push Token Unregistration (Logout / Disable)
app.delete('/api/worker/push-token', authRequired, handleDeregisterPushToken);

// 1.3 User Logout with Device Cleanup
app.post('/api/auth/logout', authRequired, async (req, res) => {
  const { token } = req.body || {};
  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (user && user.fcmTokens && token) {
    user.fcmTokens = user.fcmTokens.filter(t => t.token !== token.trim());
    await user.save();
  }
  return res.json({ success: true, message: 'Successfully signed out and cleaned up device session.' });
});

// 1.3b Sound Preferences API
app.get('/api/user/sound-settings', authRequired, async (req, res) => {
  try {
    const user = await findUserByIdOrIdentifier(req.auth.sub);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    return res.json({
      success: true,
      soundPreferences: user.soundPreferences || {
        appSounds: true,
        incomingCallSound: true,
        outgoingCallSound: true,
        chatMessageSound: true,
        bookingNotificationSound: true,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/user/sound-settings', authRequired, async (req, res) => {
  try {
    const user = await findUserByIdOrIdentifier(req.auth.sub);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    if (!user.soundPreferences) {
      user.soundPreferences = {
        appSounds: true,
        incomingCallSound: true,
        outgoingCallSound: true,
        chatMessageSound: true,
        bookingNotificationSound: true,
      };
    }
    const { appSounds, incomingCallSound, outgoingCallSound, chatMessageSound, bookingNotificationSound } = req.body || {};
    if (appSounds !== undefined) user.soundPreferences.appSounds = Boolean(appSounds);
    if (incomingCallSound !== undefined) user.soundPreferences.incomingCallSound = Boolean(incomingCallSound);
    if (outgoingCallSound !== undefined) user.soundPreferences.outgoingCallSound = Boolean(outgoingCallSound);
    if (chatMessageSound !== undefined) user.soundPreferences.chatMessageSound = Boolean(chatMessageSound);
    if (bookingNotificationSound !== undefined) user.soundPreferences.bookingNotificationSound = Boolean(bookingNotificationSound);

    user.markModified('soundPreferences');
    await user.save();
    return res.json({ success: true, soundPreferences: user.soundPreferences });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 1.4 Dedicated Worker Profile (Authenticated & Fully Isolated)
async function computeWorkerPeriodEarningsWithFinance(workerUser, completedBookings = []) {
  try {
    await connectFinanceDb();
    const candidates = [workerUser.customId, workerUser._id?.toString()].filter(Boolean);
    const { getFinanceConnection } = require('./src/financeDb');
    const { getFinanceModels } = require('./src/models/financeModels');
    const { PartnerFinancialAccount } = getFinanceModels(getFinanceConnection());
    const acc = await PartnerFinancialAccount.findOne({ partnerId: { $in: candidates } })
      .select('partnerId')
      .lean();
    const partnerFinanceId = acc?.partnerId || workerUser.customId || workerUser._id?.toString();
    const period = await financeService.getPartnerPeriodEarnings(partnerFinanceId);
    if (period.completedCount > 0 || completedBookings.length === 0) {
      return period;
    }
  } catch (err) {
    console.warn('[Worker Period Earnings] Finance DB lookup fallback:', err.message);
  }

  // Fallback using IST boundaries + active commission rate (never hardcoded 0.8!)
  const { startOfToday, startOfWeek, startOfMonth } = financeService.getIstDateBoundaries();
  let ratePercent = 0;
  try {
    const policy = await financeService.getActiveCommissionConfig();
    ratePercent = Number(policy?.ratePercent || 0);
  } catch {}

  let todayPaise = 0;
  let weekPaise = 0;
  let monthPaise = 0;
  let totalNetPaise = 0;
  let totalGrossPaise = 0;
  let totalCommPaise = 0;
  let todayCompletedCount = 0;

  for (const b of completedBookings) {
    const gross = Number(b.codConfirmedAmount || b.priceNum || 0);
    const grossP = financeService.toPaise(gross);
    const commP = Math.round((grossP * ratePercent) / 100);
    const netP = Math.max(0, grossP - commP);
    totalGrossPaise += grossP;
    totalCommPaise += commP;
    totalNetPaise += netP;

    const dateToCheck = b.finishedAt ? new Date(b.finishedAt) : (b.codCollectedAt ? new Date(b.codCollectedAt) : (b.updatedAt ? new Date(b.updatedAt) : new Date(b.createdAt)));
    if (dateToCheck >= startOfToday) {
      todayPaise += netP;
      todayCompletedCount++;
    }
    if (dateToCheck >= startOfWeek) weekPaise += netP;
    if (dateToCheck >= startOfMonth) monthPaise += netP;
  }

  return {
    todayEarnings: financeService.fromPaise(todayPaise),
    weekEarnings: financeService.fromPaise(weekPaise),
    monthEarnings: financeService.fromPaise(monthPaise),
    totalEarnings: financeService.fromPaise(totalNetPaise),
    totalGrossEarnings: financeService.fromPaise(totalGrossPaise),
    totalCommissionGenerated: financeService.fromPaise(totalCommPaise),
    todayCompletedCount,
    completedCount: completedBookings.length,
  };
}

app.get('/api/worker/profile', authRequired, requireRoles('worker', 'admin'), async (req, res) => {
  try {
    const workerUser = await findUserByIdOrIdentifier(req.auth.sub);
    if (!workerUser) return res.status(404).json({ error: 'Worker account not found.' });

    const workerQuery = buildWorkerBookingQuery(workerUser, {
      status: { $nin: ['CANCELLED', 'Cancelled'] },
    });
    const assignedBookings = await Booking.find(workerQuery).sort({ createdAt: -1 });

    const completedBookings = assignedBookings.filter(b => isCanonicalCompletedStatus(b.status));
    const {
      todayEarnings,
      weekEarnings,
      monthEarnings,
      totalEarnings,
      todayCompletedCount,
    } = await computeWorkerPeriodEarningsWithFinance(workerUser, completedBookings);

    const ratedBookings = assignedBookings.filter(b => b.rating && Number(b.rating) > 0);
    const ratingCount = ratedBookings.length;
    const ratingAvg = ratingCount > 0
      ? Number((ratedBookings.reduce((sum, b) => sum + Number(b.rating), 0) / ratingCount).toFixed(1))
      : (workerUser.ratingCount > 0 ? Number(workerUser.ratingAvg).toFixed(1) : null);

    const performance = await calculateWorkerPerformance(req.auth.sub);
    const isVerified = (workerUser.kycStatus === 'approved' || !workerUser.kycStatus) && workerUser.status === 'active';

    return res.json({
      profile: {
        id: workerUser.customId || workerUser._id.toString(),
        name: workerUser.name,
        employeeId: workerUser.employeeId || 'EMP-' + (workerUser.customId || workerUser._id.toString()).slice(-4).toUpperCase(),
        email: workerUser.email || '',
        phone: workerUser.phone || '',
        avatarUrl: workerUser.avatarUrl || null,
        role: workerUser.role,
        status: workerUser.status,
        online: workerUser.online !== false,
        verificationStatus: isVerified ? 'approved' : (workerUser.kycStatus || 'pending'),
        isVerifiedPro: isVerified,
        kycStatus: workerUser.kycStatus || 'approved',
        services: workerUser.services && workerUser.services.length ? workerUser.services : ['AC Service & Repair'],
        serviceArea: workerUser.serviceArea || 'Bengaluru',
        serviceRadiusKm: workerUser.serviceRadiusKm || 15,
        memberSince: workerUser.createdAt ? new Date(workerUser.createdAt).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }) : 'Jan 2026',
        walletBalance: workerUser.walletBalance || 0,
        todayEarnings,
        weekEarnings,
        monthEarnings,
        totalEarnings,
        completedJobsCount: completedBookings.length,
        todayCompletedCount,
        ratingAvg: ratingAvg ? Number(ratingAvg) : null,
        ratingCount: ratingCount || workerUser.ratingCount || 0,
        firstVisitResolutionRate: performance.firstVisitResolutionRate,
        firstVisitResolutionText: performance.firstVisitResolutionText,
        isBuildingHistory: performance.isBuildingHistory,
        onTimeArrivalRate: performance.onTimeArrivalRate,
        activeGuaranteesCount: performance.activeGuaranteesCount,
        revisitJobsCount: performance.revisitJobsCount,
      },
      performance,
    });
  } catch (err) {
    console.error('[Worker Profile Fetch Error]:', err);
    return res.status(500).json({ error: 'Failed to load worker profile.' });
  }
});

app.patch('/api/worker/profile', authRequired, requireRoles('worker'), async (req, res) => {
  try {
    const workerUser = await findUserByIdOrIdentifier(req.auth.sub);
    if (!workerUser) return res.status(404).json({ error: 'Worker account not found.' });

    const { name, phone, email, serviceArea, serviceRadiusKm, avatarUrl } = req.body;

    if (name && typeof name === 'string') workerUser.name = name.trim().slice(0, 80);
    if (phone && typeof phone === 'string') workerUser.phone = phone.trim();
    if (email && typeof email === 'string') workerUser.email = email.trim().toLowerCase();
    if (serviceArea && typeof serviceArea === 'string') workerUser.serviceArea = serviceArea.trim();
    if (serviceRadiusKm && typeof serviceRadiusKm === 'number') {
      workerUser.serviceRadiusKm = Math.min(Math.max(1, serviceRadiusKm), 50);
    }
    if (avatarUrl && typeof avatarUrl === 'string') workerUser.avatarUrl = avatarUrl.trim();

    await workerUser.save();
    return res.json({ success: true, message: 'Profile updated successfully.', profile: workerUser });
  } catch (err) {
    console.error('[Worker Profile Update Error]:', err);
    return res.status(500).json({ error: 'Failed to update profile.' });
  }
});

// 2. Worker Dashboard (Strict Server-Side Specialization & Status Authorization)
app.get('/api/worker/dashboard', authRequired, requireRoles('worker'), async (req, res) => {
  const workerUser = await findUserByIdOrIdentifier(req.auth.sub);
  if (!workerUser) return res.status(404).json({ error: 'Worker not found.' });

  if (workerUser.status !== 'active') {
    return res.status(403).json({ error: 'Your account is deactivated or suspended. Contact support.' });
  }

  const workerSpecializations = workerUser.services && workerUser.services.length ? workerUser.services : ['AC Service & Repair'];
  const workerIds = [req.auth.sub, workerUser.customId, workerUser.employeeId, workerUser._id.toString()].filter(Boolean);

  // 1. Find jobs already assigned to this worker (exclude cancelled) in parallel with unassigned offers
  const [assignedBookings, unassignedOffers] = await Promise.all([
    Booking.find(
      buildWorkerBookingQuery(workerUser, { status: { $nin: ['CANCELLED', 'Cancelled'] } })
    )
      .sort({ createdAt: -1 })
      .lean(),
    workerUser.online !== false
      ? Booking.find({
          providerId: null,
          service: { $in: workerSpecializations },
          status: { $in: ['Pending', 'PENDING', 'Requested', 'SEARCHING_WORKER', 'CONFIRMED', 'Confirmed'] },
          declinedByWorkers: { $nin: workerIds },
        })
          .sort({ createdAt: -1 })
          .limit(30)
          .lean()
      : Promise.resolve([]),
  ]);

  // Strict deduplication by real booking ID
  const seenIds = new Set();
  const allBookings = [];
  for (const b of [...assignedBookings, ...unassignedOffers]) {
    const key = b.customId || b._id.toString();
    if (!seenIds.has(key)) {
      seenIds.add(key);
      allBookings.push(b);
    }
  }

  const jobs = allBookings.map(b => formatWorkerJob(b, workerUser));

  const activeJob = jobs.find(j =>
    j.isAssigned && ['Accepted', 'Travelling', 'Arrived', 'InProgress'].includes(j.status)
  ) || null;

  const newRequests = jobs.filter(j => !j.isAssigned && j.status === 'Requested');
  const activeJobs = jobs.filter(j => j.isAssigned && !['Completed', 'CANCELLED'].includes(j.status));
  const completedJobs = jobs.filter(j => j.isAssigned && j.status === 'Completed');

  // Dynamic metrics calculation from authoritative Finance DB / completed bookings (IST)
  const completedBookings = assignedBookings.filter(b => isCanonicalCompletedStatus(b.status));
  const {
    todayEarnings,
    weekEarnings,
    monthEarnings,
    totalEarnings,
    todayCompletedCount,
  } = await computeWorkerPeriodEarningsWithFinance(workerUser, completedBookings);

  // Real ratings from database reviews/bookings
  const ratedBookings = assignedBookings.filter(b => b.rating && Number(b.rating) > 0);
  const ratingCount = ratedBookings.length;
  const ratingAvg = ratingCount > 0
    ? Number((ratedBookings.reduce((sum, b) => sum + Number(b.rating), 0) / ratingCount).toFixed(1))
    : (workerUser.ratingCount > 0 ? Number(workerUser.ratingAvg).toFixed(1) : null);

  // Authenticated real worker performance (First-Visit Resolution, Active Guarantees, etc.)
  const performance = await calculateWorkerPerformance(req.auth.sub);

  return res.json({
    profile: {
      id: workerUser.customId || workerUser._id.toString(),
      name: workerUser.name,
      employeeId: workerUser.employeeId || 'EMP-' + (workerUser.customId || workerUser._id.toString()).slice(-4).toUpperCase(),
      services: workerSpecializations,
      serviceArea: workerUser.serviceArea || 'Bengaluru',
      serviceRadiusKm: workerUser.serviceRadiusKm || 15,
      ratingAvg: ratingAvg ? Number(ratingAvg) : null,
      ratingCount: ratingCount || workerUser.ratingCount || 0,
      todayEarnings: todayEarnings,
      weekEarnings: weekEarnings,
      monthEarnings: monthEarnings,
      totalEarnings: totalEarnings,
      completedJobsCount: completedBookings.length,
      todayCompletedCount,
      firstVisitResolutionRate: performance.firstVisitResolutionRate,
      firstVisitResolutionText: performance.firstVisitResolutionText,
      isBuildingHistory: performance.isBuildingHistory,
      onTimeArrivalRate: performance.onTimeArrivalRate,
      activeGuaranteesCount: performance.activeGuaranteesCount,
      revisitJobsCount: performance.revisitJobsCount,
      walletBalance: workerUser.walletBalance || 0,
      online: workerUser.online,
      kycStatus: workerUser.kycStatus || 'approved',
    },
    jobs,
    activeJob,
    newRequests,
    activeJobs,
    completedJobs,
    performance,
  });
});

// 3. Worker Earnings Endpoint
app.get('/api/worker/earnings', authRequired, requireRoles('worker'), async (req, res) => {
  const workerUser = await findUserByIdOrIdentifier(req.auth.sub);
  if (!workerUser) return res.status(404).json({ error: 'Worker not found.' });

  const assignedBookings = await Booking.find(
    buildWorkerBookingQuery(workerUser, { status: { $nin: ['CANCELLED', 'Cancelled'] } })
  ).sort({ createdAt: -1 });

  const completedBookings = assignedBookings.filter(b => isCanonicalCompletedStatus(b.status));

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayOfWeek = now.getDay() || 7;
  const startOfWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayOfWeek + 1);
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  let todayEarnings = 0;
  let weekEarnings = 0;
  let monthEarnings = 0;
  let todayCompletedCount = 0;

  for (const b of completedBookings) {
    const payout = Math.round((b.priceNum || 500) * 0.8);
    const dateToCheck = b.finishedAt ? new Date(b.finishedAt) : (b.updatedAt ? new Date(b.updatedAt) : new Date(b.createdAt));
    if (dateToCheck >= startOfToday) {
      todayEarnings += payout;
      todayCompletedCount++;
    }
    if (dateToCheck >= startOfWeek) weekEarnings += payout;
    if (dateToCheck >= startOfMonth) monthEarnings += payout;
  }

  const ratedBookings = assignedBookings.filter(b => b.rating && Number(b.rating) > 0);
  const ratingCount = ratedBookings.length;
  const ratingAvg = ratingCount > 0
    ? Number((ratedBookings.reduce((sum, b) => sum + Number(b.rating), 0) / ratingCount).toFixed(1))
    : (workerUser.ratingCount > 0 ? Number(workerUser.ratingAvg).toFixed(1) : null);

  return res.json({
    todayEarnings,
    weekEarnings,
    monthEarnings,
    completedJobsCount: completedBookings.length,
    todayCompletedCount,
    walletBalance: workerUser.walletBalance || 0,
    ratingAvg: ratingAvg ? Number(ratingAvg) : null,
    ratingCount: ratingCount || workerUser.ratingCount || 0,
  });
});

// 3. Worker Jobs List (Strict Server-Side Specialization & Authorization Filter)
app.get('/api/worker/jobs', authRequired, requireRoles('worker'), async (req, res) => {
  const workerUser = await findUserByIdOrIdentifier(req.auth.sub);
  if (!workerUser) return res.status(404).json({ error: 'Worker not found.' });

  if (workerUser.status !== 'active') {
    return res.status(403).json({ error: 'Your account is deactivated or suspended.' });
  }

  const workerIds = [req.auth.sub, workerUser.customId, workerUser.employeeId, workerUser._id.toString()].filter(Boolean);

  const assignedPromise = Booking.find(
    buildWorkerBookingQuery(workerUser, { status: { $nin: ['CANCELLED', 'Cancelled'] } })
  ).sort({ createdAt: -1 }).lean();

  const { approvedTokens } = categoryEligibility.getWorkerApprovedQualifications(workerUser);
  const areaValid = isWorkerServiceAreaValid(workerUser);

  const unassignedPromise = workerUser.online !== false && approvedTokens.size > 0 && areaValid
    ? Booking.find({
        providerId: null,
        status: { $in: ['Pending', 'PENDING', 'Requested', 'SEARCHING_WORKER', 'CONFIRMED', 'Confirmed'] },
        declinedByWorkers: { $nin: workerIds },
      }).sort({ createdAt: -1 }).lean()
    : Promise.resolve([]);

  await getCachedService(null).catch(() => null);
  const catalogList = Array.from(serviceCatalogCache.values());

  const [assignedBookings, rawUnassigned] = await Promise.all([assignedPromise, unassignedPromise]);
  const unassignedOffers = rawUnassigned.filter(b =>
    categoryEligibility.isWorkerEligibleForBookingCategory(workerUser, b, catalogList)
  );

  const allBookings = [...assignedBookings, ...unassignedOffers];
  const jobs = allBookings.map(b => formatWorkerJob(b, workerUser));

  return res.json({ jobs });
});

// 4. Single Worker Job Details (Strict Authorization)
app.get('/api/worker/jobs/:id', authRequired, requireRoles('worker'), async (req, res) => {
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Job not found.' });

  const workerUser = await findUserByIdOrIdentifier(req.auth.sub);
  if (!workerUser || workerUser.status !== 'active') {
    return res.status(403).json({ error: 'Unauthorized.' });
  }

  await getCachedService(booking.service).catch(() => null);
  const catalogList = Array.from(serviceCatalogCache.values());
  const isAssigned = booking.providerId === req.auth.sub || booking.providerId === workerUser._id.toString();
  const isEligibleOffer = !booking.providerId &&
    isWorkerServiceAreaValid(workerUser) &&
    categoryEligibility.isWorkerEligibleForBookingCategory(workerUser, booking, catalogList);

  if (!isAssigned && !isEligibleOffer) {
    return res.status(403).json({ error: 'Unauthorized to view this job.' });
  }

  return res.json({ job: formatWorkerJob(booking, req.auth.sub) });
});

// 5. Worker Accept Job (Atomic Concurrency Protection via transitionBooking)
app.post('/api/worker/jobs/:id/accept', authRequired, requireRoles('worker'), async (req, res) => {
  try {
    const workerUser = await findUserByIdOrIdentifier(req.auth.sub).catch(() => null);
    if (workerUser && workerUser.status === 'banned') {
      return res.status(403).json({
        error: workerUser.banReason || 'Your account has been banned from accepting new jobs.',
        code: 'ACCOUNT_BANNED',
        banReason: workerUser.banReason || null,
      });
    }
    try {
      await connectFinanceDb();
      const partnerId = await resolveAuthenticatedPartnerFinanceId(req);
      const restriction = await financeService.getPartnerRestrictionState(partnerId);
      if (restriction.restrictionStatus === 'COMMISSION_PAYMENT_HOLD') {
        return res.status(403).json({
          error: restriction.restrictionReason || 'Your account is temporarily restricted from accepting new jobs due to overdue commission.',
          code: 'COMMISSION_PAYMENT_HOLD',
          outstandingCommission: restriction.outstandingCommission,
          overdueCommission: restriction.overdueCommission,
        });
      }
    } catch (finErr) {
      // Do not crash job acceptance if finance restriction lookup is unavailable unless explicitly held
      console.warn('[Worker Accept] Finance restriction check skipped:', finErr.message);
    }
    const booking = await transitionBooking(req.params.id, 'ACCEPT_JOB', req.auth);
    return res.json({ success: true, job: formatWorkerJob(booking, req.auth.sub) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to accept job.' });
  }
});

// 6. Worker Mark Busy / Decline Job Offer
app.post('/api/worker/jobs/:id/busy', authRequired, requireRoles('worker'), async (req, res) => {
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Job not found.' });

  if (!booking.declinedByWorkers) booking.declinedByWorkers = [];
  if (!booking.declinedByWorkers.includes(req.auth.sub)) {
    booking.declinedByWorkers.push(req.auth.sub);
    await booking.save();
  }

  return res.json({ success: true, message: 'Job offer declined and rerouted.' });
});

// 7. Worker Request Time Change
app.post('/api/worker/jobs/:id/time-change', authRequired, requireRoles('worker'), async (req, res) => {
  const { suggestedTime, reason } = req.body;
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Job not found.' });

  const worker = await findUserByIdOrIdentifier(req.auth.sub);

  booking.timeChangeRequest = {
    requestedTime: suggestedTime || 'Proposed +1 Hour',
    reason: reason || 'Schedule adjustment requested by professional',
    status: 'Pending',
    requestedBy: (worker && worker.name) || req.auth.name,
    requestedAt: new Date(),
  };
  booking.markModified('timeChangeRequest');
  await booking.save();

  await createAndDispatchNotification({
    recipientId: booking.customerId,
    eventId: `evt_timechange_${booking.customId || booking.id}`,
    type: 'TIME_CHANGE_REQUESTED',
    priority: 'IMPORTANT',
    title: 'Schedule Change Proposed',
    body: `Professional proposed a new schedule: ${booking.timeChangeRequest.requestedTime}.`,
    bookingId: booking.customId || booking.id,
  });

  return res.json({ success: true, job: formatWorkerJob(booking, req.auth.sub) });
});

// 8. Worker Start Journey (Travelling)
app.post('/api/worker/jobs/:id/start-journey', authRequired, requireRoles('worker'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'START_JOURNEY', req.auth);
    return res.json({ success: true, job: formatWorkerJob(booking, req.auth.sub) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to start journey.' });
  }
});

// 9. Worker Arrive at Doorstep
app.post('/api/worker/jobs/:id/arrive', authRequired, requireRoles('worker'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'ARRIVE', req.auth);
    return res.json({ success: true, job: formatWorkerJob(booking, req.auth.sub) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to confirm arrival.' });
  }
});

// 10. Worker Enter Home
app.post('/api/worker/jobs/:id/enter-home', authRequired, requireRoles('worker'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'ENTER_HOME', req.auth);
    return res.json({ success: true, job: formatWorkerJob(booking, req.auth.sub) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to enter home.' });
  }
});

// 11. Worker Start Job & Verify OTP
app.post(['/api/worker/jobs/:id/start-job', '/api/worker/jobs/:id/start', '/api/worker/jobs/:id/start-work'], authRequired, requireRoles('worker'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'START_JOB', req.auth, { otp: req.body.otp });
    return res.json({ success: true, job: formatWorkerJob(booking, req.auth.sub) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to start job.', code: err.code });
  }
});

app.post(['/api/worker/jobs/:id/verify-otp-start', '/api/worker/jobs/:id/verify-otp'], authRequired, requireRoles('worker'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'VERIFY_OTP_START', req.auth, { otp: req.body.otp });
    return res.json({ success: true, job: formatWorkerJob(booking, req.auth.sub) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to verify start OTP.', code: err.code });
  }
});

// 12. Worker Submit In-Flight Extra Work Quotation
app.post(['/api/worker/jobs/:id/quote', '/api/worker/jobs/:id/extra-quotes'], authRequired, requireRoles('worker'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'SUBMIT_QUOTE', req.auth, {
      description: req.body?.description,
      amount: req.body?.amount,
      items: req.body?.items,
      labourCharge: req.body?.labourCharge,
      reason: req.body?.reason,
      attachments: req.body?.attachments,
      isDraft: Boolean(req.body?.isDraft),
    });
    return res.json({
      success: true,
      quote: booking.quote,
      extraQuotes: booking.extraQuotes || [],
      job: formatWorkerJob(booking, req.auth.sub),
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to submit quote.' });
  }
});

// 13. Worker Finish Work
app.post(['/api/worker/jobs/:id/finish-work', '/api/worker/jobs/:id/complete'], authRequired, requireRoles('worker'), async (req, res) => {
  try {
    const booking = await transitionBooking(req.params.id, 'FINISH_WORK', req.auth);
    return res.json({ success: true, job: formatWorkerJob(booking, req.auth.sub) });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || 'Failed to finish work.' });
  }
});

// 13B. Partner Confirm COD Cash Collection
app.post(
  [
    '/api/worker/jobs/:id/collect-cash',
    '/api/worker/jobs/:id/confirm-cod',
    '/api/bookings/:id/cod/collect',
  ],
  authRequired,
  requireRoles('worker', 'admin'),
  async (req, res) => {
  try {
    const booking = await findBookingById(req.params.id);
    if (!booking) return res.status(404).json({ error: 'Booking not found.' });

    const isAdmin = req.auth.role === 'admin';
    const workerMatch =
      String(booking.providerId || '') === String(req.auth.sub) ||
      String(booking.worker || '') === String(req.auth.sub);
    if (!isAdmin && !workerMatch) {
      return res.status(403).json({ error: 'Unauthorized. You are not assigned to this booking.' });
    }

    const normStatus = normalizeState(booking.status);
    if (![BOOKING_STATES.WORK_FINISHED, BOOKING_STATES.COMPLETED, BOOKING_STATES.CUSTOMER_CONFIRMED].includes(normStatus)) {
      return res.status(400).json({ error: 'Cash collection can only be confirmed after work is completed.' });
    }

    const isCodBooking =
      !booking.paymentMethod ||
      /cash|cod/i.test(String(booking.paymentMethod)) ||
      /cash|cod/i.test(String(booking.paymentStatus || ''));
    if (!isCodBooking) {
      return res.status(400).json({ error: 'This booking is not a Cash on Services booking.' });
    }

    if (
      booking.codCollectedAt ||
      ['COD_COLLECTED', 'COLLECTED', 'PAID', 'Settled', 'SETTLED'].includes(booking.paymentStatus)
    ) {
      return res.status(409).json({
        error: 'Cash collection has already been confirmed for this booking.',
        code: 'DUPLICATE_COD_COLLECTION',
        job: formatWorkerJob(booking, req.auth.sub),
      });
    }

    const expectedAmount = Math.max(0, Math.round(Number(booking.priceNum || booking.priceBreakdown?.totalAmount || 0)));
    if (req.body?.amount !== undefined) {
      const providedAmount = Math.round(Number(req.body.amount));
      if (isNaN(providedAmount) || Math.abs(providedAmount - expectedAmount) > 1) {
        return res.status(400).json({
          error: `Collected amount must match the booking balance due (₹${expectedAmount}).`,
        });
      }
    }

    const collectedAt = new Date();
    const bookingId = booking.customId || booking.id || String(booking._id);

    // Atomic update to prevent concurrent duplicate cash confirmation
    const updatedBooking = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        codCollectedAt: null,
        paymentStatus: { $nin: ['COD_COLLECTED', 'COLLECTED', 'PAID', 'Settled', 'SETTLED'] },
      },
      {
        $set: {
          paymentStatus: 'COD_COLLECTED',
          codCollectedAt: collectedAt,
          codCollectedBy: String(req.auth.sub),
          codConfirmedAmount: expectedAmount,
        },
        $push: {
          history: {
            status: booking.status,
            action: 'COD_CASH_COLLECTED',
            at: collectedAt,
            by: String(req.auth.sub),
            note: `Partner confirmed ₹${expectedAmount} cash collected.`,
          },
        },
      },
      { new: true }
    );

    if (!updatedBooking) {
      return res.status(409).json({
        error: 'Cash collection has already been confirmed for this booking.',
        code: 'DUPLICATE_COD_COLLECTION',
      });
    }

    const paymentDoc = await Payment.findOneAndUpdate(
      { bookingId },
      {
        $set: {
          status: 'COD_COLLECTED',
          amount: expectedAmount,
          workerId: updatedBooking.providerId || String(req.auth.sub),
          collectedBy: String(req.auth.sub),
          collectedAt,
          paidAt: collectedAt,
          method: 'CASH_ON_DELIVERY',
          provider: 'Cash on Services',
        },
        $setOnInsert: {
          customId: `PAY-COD-${bookingId.replace(/^BK-/, '')}`,
          bookingId,
          customerId: updatedBooking.customerId,
          currency: 'INR',
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    await logFinancialAudit('COD_CASH_COLLECTED', bookingId, req.auth.sub, req.auth.role, expectedAmount, {
      collectedAt: collectedAt.toISOString(),
      paymentId: paymentDoc?.customId || null,
    });

    financeService.enqueueCodCollectionEvent({
      booking: updatedBooking,
      payment: paymentDoc,
      collectedBy: req.auth.sub,
      collectedAt,
    }).catch(() => {});

    const wsPayload = {
      type: 'booking_status_updated',
      bookingId,
      status: updatedBooking.status,
      paymentStatus: 'COD_COLLECTED',
      codCollectedAt: collectedAt.toISOString(),
      codConfirmedAmount: expectedAmount,
      booking: formatBooking(updatedBooking),
    };
    broadcastToRoom(bookingId, wsPayload);
    if (updatedBooking.customerId) broadcastToRoom(`user_${updatedBooking.customerId}`, wsPayload);
    if (updatedBooking.providerId) broadcastToRoom(`user_${updatedBooking.providerId}`, wsPayload);
    broadcastToAdmins(wsPayload);

    if (updatedBooking.customerId) {
      await createAndDispatchNotification({
        recipientId: updatedBooking.customerId,
        eventId: `evt_cod_collected_${bookingId}`,
        type: 'PAYMENT_CONFIRMED',
        title: 'Cash Payment Confirmed',
        body: `Partner confirmed receipt of ₹${expectedAmount} cash for booking #${bookingId}.`,
        bookingId,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: `Cash collection of ₹${expectedAmount} confirmed.`,
      payment: paymentDoc,
      job: formatWorkerJob(updatedBooking, req.auth.sub),
      booking: formatBooking(updatedBooking),
    });
  } catch (err) {
    console.error('[COD Collection Error]:', err);
    return res.status(500).json({ error: err.message || 'Failed to confirm cash collection.' });
  }
});

// 14. Worker Submit GPS Live Location Update (REST Fallback / Redundancy)
async function handleWorkerLocationUpdate(req, res) {
  const { latitude, longitude, heading } = req.body;
  const lat = Number(latitude);
  const lng = Number(longitude);

  if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
    return res.status(400).json({ error: 'Invalid latitude or longitude coordinates.' });
  }

  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Job not found.' });

  if (booking.providerId !== req.auth.sub && req.auth.role !== 'admin') {
    return res.status(403).json({ error: 'Unauthorized. You are not assigned to this booking.' });
  }

  const normStatus = normalizeState(booking.status);
  const trackingAllowedStates = [
    BOOKING_STATES.WORKER_ACCEPTED,
    BOOKING_STATES.TRAVELLING,
    BOOKING_STATES.ARRIVED,
    BOOKING_STATES.ENTERED_HOME,
    BOOKING_STATES.WORK_STARTED,
  ];
  if (!trackingAllowedStates.includes(normStatus)) {
    return res.status(400).json({ error: `Location tracking is inactive for booking in status '${normStatus}'.` });
  }

  let distanceKm = null;
  let etaMinutes = null;
  if (typeof booking.latitude === 'number' && typeof booking.longitude === 'number') {
    distanceKm = calculateHaversineDistanceKm(lat, lng, booking.latitude, booking.longitude);
    etaMinutes = calculateEtaMinutes(distanceKm);
    booking.distanceKm = distanceKm;
    booking.etaMinutes = etaMinutes;
  }

  booking.workerLatitude = lat;
  booking.workerLongitude = lng;
  booking.workerHeading = typeof heading === 'number' ? heading : (booking.workerHeading || 0);
  booking.locationLastUpdatedAt = new Date();
  await booking.save();

  // PRIVACY: Worker live GPS coordinates are sent strictly to operation admins, never to customer
  const adminPayload = {
    type: 'admin_worker_location_update',
    bookingId: booking.customId || booking.id,
    workerId: req.auth.sub,
    latitude: lat,
    longitude: lng,
    heading: booking.workerHeading,
    status: normStatus,
    updatedAt: new Date().toISOString(),
  };

  broadcastToRoom('admins', adminPayload);

  return res.json({
    success: true,
    distanceKm,
    etaMinutes,
    status: normStatus,
    updatedAt: booking.locationLastUpdatedAt,
  });
}

app.post('/api/worker/jobs/:id/location', authRequired, requireRoles('worker'), handleWorkerLocationUpdate);
app.post('/api/worker/bookings/:id/location', authRequired, requireRoles('worker'), handleWorkerLocationUpdate);

// ── 5. REAL-TIME CHAT & CALLING DOMAIN ────────────────────────────────

// 1. Get Chat History for Booking
app.get('/api/bookings/:id/chat', authRequired, async (req, res) => {
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });

  const authUserIds = [req.auth.sub, req.auth.id, req.auth.customId, req.auth._id].filter(Boolean).map(String);
  const isCustomer = authUserIds.includes(String(booking.customerId)) ||
                     (booking.customer && authUserIds.includes(String(booking.customer)));

  const isWorker = authUserIds.includes(String(booking.providerId)) ||
                   (booking.worker && authUserIds.includes(String(booking.worker)));

  const isAdmin = req.auth.role === 'admin';

  if (!isCustomer && !isWorker && !isAdmin) {
    return res.status(403).json({ error: 'Unauthorized to view this conversation.' });
  }

  // Pre-assignment communication lock
  if (!booking.providerId && !booking.worker && !isAdmin) {
    return res.status(403).json({ error: 'Communication locked until a professional is assigned.', code: 'COMMUNICATION_LOCKED' });
  }

  const bookingIds = Array.from(new Set([
    booking.customId,
    booking.id,
    booking._id ? booking._id.toString() : null,
    req.params.id,
  ].filter(Boolean)));

  const messages = await Message.find({ bookingId: { $in: bookingIds } })
    .sort({ createdAt: 1 })
    .lean();

  const isDeactivated = isCommunicationDisabledForBooking(booking);

  return res.json({
    conversation: {
      id: `CHAT-${(booking.customId || booking.id).replace('BK-', '')}`,
      bookingId: booking.customId || booking.id,
      customerId: booking.customerId,
      workerId: booking.providerId,
      status: isDeactivated ? 'inactive' : 'active',
      isLocked: isDeactivated,
      lockedReason: isDeactivated ? 'booking_completed' : null,
      messages: messages.map(m => ({
        id: m.messageId || m._id.toString(),
        clientMsgId: m.clientMsgId || m.messageId || m._id.toString(),
        senderId: m.senderId,
        senderName: m.senderName,
        senderRole: m.senderRole,
        text: m.text,
        photoUrl: m.photoUrl,
        timestamp: m.createdAt ? m.createdAt.toISOString() : (m.timestamp ? new Date(m.timestamp).toISOString() : new Date().toISOString()),
        status: m.status,
      })),
    },
    isLocked: isDeactivated,
    bookingStatus: booking.status,
  });
});

// 2. Post Chat Message (With clientMsgId Deduplication & Canonical Server ID)
app.post('/api/bookings/:id/chat/messages', authRequired, async (req, res) => {
  const { text, clientMsgId, photoUrl } = req.body;
  if (!text && !photoUrl) return res.status(400).json({ error: 'Message text or photo is required.' });

  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });

  const authUserIds = [req.auth.sub, req.auth.id, req.auth.customId, req.auth._id].filter(Boolean).map(String);
  const isCustomer = authUserIds.includes(String(booking.customerId)) ||
                     (booking.customer && authUserIds.includes(String(booking.customer)));

  const isWorker = authUserIds.includes(String(booking.providerId)) ||
                   (booking.worker && authUserIds.includes(String(booking.worker)));

  const isAdmin = req.auth.role === 'admin';

  if (!isCustomer && !isWorker && !isAdmin) {
    return res.status(403).json({ error: 'Unauthorized to participate in this conversation.' });
  }

  if (!booking.providerId && !booking.worker && !isAdmin) {
    return res.status(403).json({ error: 'Communication locked until a professional is assigned.', code: 'COMMUNICATION_LOCKED' });
  }

  if (isCommunicationDisabledForBooking(booking) && !isAdmin) {
    return res.status(403).json({
      error: 'Communication is closed for this completed booking.',
      code: 'COMMUNICATION_DEACTIVATED',
      bookingStatus: booking.status,
    });
  }

  const targetBookingId = booking.customId || booking.id;

  // Deduplication check: If clientMsgId already exists, return existing message
  if (clientMsgId) {
    const existing = await Message.findOne({
      bookingId: targetBookingId,
      $or: [{ clientMsgId }, { messageId: clientMsgId }],
    });
    if (existing) {
      const echoPayload = {
        id: existing.messageId,
        clientMsgId: existing.clientMsgId || existing.messageId,
        bookingId: targetBookingId,
        senderId: existing.senderId,
        senderName: existing.senderName,
        senderRole: existing.senderRole,
        text: existing.text,
        photoUrl: existing.photoUrl,
        timestamp: existing.createdAt ? existing.createdAt.toISOString() : new Date().toISOString(),
        status: existing.status,
      };
      return res.json({
        success: true,
        message: echoPayload,
      });
    }
  }

  const serverMsgId = `msg_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  const effectiveClientMsgId = (clientMsgId || serverMsgId).trim();

  const newMsg = await Message.create({
    messageId: serverMsgId,
    clientMsgId: effectiveClientMsgId,
    bookingId: targetBookingId,
    senderId: req.auth.sub,
    senderName: req.auth.name,
    senderRole: req.auth.role,
    text: (text || '').trim(),
    photoUrl: photoUrl || undefined,
    status: 'delivered',
  });

  const receiverId = isCustomer
    ? (booking.providerId || (booking.worker ? String(booking.worker) : ''))
    : (booking.customerId || (booking.customer ? String(booking.customer) : ''));

  const msgPayload = {
    id: newMsg.messageId,
    clientMsgId: newMsg.clientMsgId,
    bookingId: targetBookingId,
    senderId: newMsg.senderId,
    senderName: newMsg.senderName,
    senderRole: newMsg.senderRole,
    text: newMsg.text,
    photoUrl: newMsg.photoUrl,
    timestamp: newMsg.createdAt.toISOString(),
    status: newMsg.status,
  };

  broadcastToRoom(targetBookingId, {
    type: 'new_message',
    bookingId: targetBookingId,
    message: msgPayload,
  });

  if (receiverId && String(receiverId) !== String(newMsg.senderId)) {
    broadcastToRoom(`user_${receiverId}`, {
      type: 'new_message',
      bookingId: targetBookingId,
      message: msgPayload,
    });

    createAndDispatchNotification({
      recipientId: receiverId,
      eventId: newMsg.messageId,
      type: 'CHAT_MESSAGE',
      priority: 'NORMAL',
      title: newMsg.senderName || (isCustomer ? 'Customer' : 'Partner'),
      body: newMsg.text || 'Sent an attachment',
      bookingId: targetBookingId,
      deepLink: `homestepin://bookings/${targetBookingId}/chat`,
      metadata: {
        type: 'chat_message',
        messageId: newMsg.messageId,
        clientMsgId: newMsg.clientMsgId,
        bookingId: targetBookingId,
        senderId: newMsg.senderId,
        receiverId,
        senderName: newMsg.senderName,
        senderRole: newMsg.senderRole,
        message: newMsg.text,
      },
    }).catch(err => console.error('REST chat notification dispatch error:', err));
  }

  return res.status(201).json({
    success: true,
    message: msgPayload,
  });
});

// Mark Chat Messages Read for Booking
app.post('/api/bookings/:id/chat/read', authRequired, async (req, res) => {
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });

  const authUserIds = [req.auth.sub, req.auth.id, req.auth.customId, req.auth._id].filter(Boolean).map(String);
  const isCustomer = authUserIds.includes(String(booking.customerId)) ||
                     (booking.customer && authUserIds.includes(String(booking.customer)));
  const isWorker = authUserIds.includes(String(booking.providerId)) ||
                   (booking.worker && authUserIds.includes(String(booking.worker)));
  const isAdmin = req.auth.role === 'admin';

  if (!isCustomer && !isWorker && !isAdmin) {
    return res.status(403).json({ error: 'Unauthorized.' });
  }

  const targetBookingId = booking.customId || booking.id;
  await Message.updateMany(
    { bookingId: targetBookingId, senderId: { $nin: authUserIds } },
    { $set: { status: 'read' } }
  );

  return res.json({ success: true, message: 'Messages marked as read.' });
});

// WebRTC ICE / STUN / TURN Configuration Resolver
function resolveWebRtcIceServers(user) {
  const iceServers = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun2.l.google.com:19302'] },
  ];

  const turnUrls = process.env.TURN_SERVER_URLS
    ? process.env.TURN_SERVER_URLS.split(',').map(s => s.trim()).filter(Boolean)
    : [];

  if (turnUrls.length > 0) {
    if (process.env.TURN_SECRET) {
      // Ephemeral time-limited credentials (standard Coturn / WebRTC REST API)
      const ttl = 24 * 3600; // 24 hours
      const timestamp = Math.floor(Date.now() / 1000) + ttl;
      const username = `${timestamp}:${user?.sub || user?.id || 'homestepin_client'}`;
      const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
      iceServers.push({
        urls: turnUrls,
        username,
        credential,
      });
    } else if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
      iceServers.push({
        urls: turnUrls,
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL,
      });
    }
  }

  return iceServers;
}

// 3. Initiate In-App Call
app.post(['/api/bookings/:id/call', '/api/bookings/:id/call/initiate'], authRequired, async (req, res) => {
  try {
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });

  const callerUserDoc = await findUserByIdOrIdentifier(req.auth.sub).catch(() => null);
  const authUserIds = [
    req.auth.sub,
    req.auth.id,
    req.auth.customId,
    req.auth._id,
    callerUserDoc?._id ? String(callerUserDoc._id) : null,
    callerUserDoc?.customId ? String(callerUserDoc.customId) : null,
    callerUserDoc?.employeeId ? String(callerUserDoc.employeeId) : null,
  ].filter(Boolean).map(String);

  const isCustomer = authUserIds.includes(String(booking.customerId)) ||
                     (booking.customer && authUserIds.includes(String(booking.customer)));
  const isWorker = authUserIds.includes(String(booking.providerId)) ||
                   (booking.worker && authUserIds.includes(String(booking.worker)));
  const isAdmin = req.auth.role === 'admin';

  if (!isCustomer && !isWorker && !isAdmin) {
    return res.status(403).json({ error: 'Unauthorized to initiate a call for this booking.' });
  }

  if (!booking.providerId && !isAdmin) {
    return res.status(403).json({ error: 'Communication locked until a professional is assigned.' });
  }

  if (isCommunicationDisabledForBooking(booking) && !isAdmin) {
    return res.status(403).json({
      error: 'Calling is deactivated for this completed booking.',
      code: 'COMMUNICATION_DEACTIVATED',
      bookingStatus: booking.status,
    });
  }

  const receiverId = isCustomer
    ? (booking.providerId || (booking.worker ? String(booking.worker) : ''))
    : (booking.customerId || (booking.customer ? String(booking.customer) : ''));
  const receiverAltId = isCustomer
    ? (booking.worker ? String(booking.worker) : '')
    : (booking.customer ? String(booking.customer) : '');
  const receiverName = isCustomer
    ? (booking.providerName || 'Partner')
    : (booking.customerName || 'Customer');
  const resolvedCallerName =
    req.auth.name ||
    callerUserDoc?.name ||
    (isCustomer ? (booking.customerName || 'Customer') : (booking.providerName || 'HomeStepIn Partner'));

  if (!receiverId) {
    return res.status(400).json({ error: 'Call recipient could not be resolved for this booking.' });
  }

  // Supersede any stale ringing/active call sessions on this booking
  await terminateActiveBookingCalls(CallSession, booking.customId || booking.id, 'superseded').catch(() => {});

  const callSession = await CallSession.create({
    callSessionId: `CALL-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
    bookingId: booking.customId || booking.id,
    callerId: req.auth.sub,
    callerName: resolvedCallerName,
    callerRole: req.auth.role,
    receiverId,
    receiverName,
    receiverRole: isCustomer ? 'worker' : 'customer',
    status: 'CALL_RINGING',
    startedAt: new Date(),
    maskedLine: true,
  });

  console.log(`[CALL_STATE] ts=${new Date().toISOString()} callId=${callSession.callSessionId} event=CALL_CREATED prevState=NONE nextState=CALL_INITIATED caller=${req.auth.sub} receiver=${receiverId} bookingId=${booking.customId || booking.id}`);
  console.log(`[CALL_STATE] ts=${new Date().toISOString()} callId=${callSession.callSessionId} event=CALL_RINGING prevState=CALL_INITIATED nextState=CALL_RINGING reason=caller_initiated`);

  const activeIceServers = resolveWebRtcIceServers(req.auth);

  const incomingPayload = {
    type: 'incoming_call',
    callSession: {
      callSessionId: callSession.callSessionId,
      bookingId: booking.customId || booking.id,
      callerId: req.auth.sub,
      callerName: resolvedCallerName,
      callerRole: req.auth.role,
      receiverId,
      receiverName,
      receiverRole: callSession.receiverRole,
      maskedNumber: callSession.maskedNumber,
      iceServers: activeIceServers,
    },
  };

  broadcastToUsers([receiverId, receiverAltId].filter(Boolean), incomingPayload);

  createAndDispatchNotification({
    recipientId: receiverId,
    eventId: `call_init_${callSession.callSessionId}`,
    type: 'INCOMING_CALL',
    priority: 'CRITICAL',
    title: `Incoming call from ${resolvedCallerName}`,
    body: `Calling regarding Booking #${booking.customId || booking.id}`,
    bookingId: booking.customId || booking.id,
    metadata: {
      callSessionId: callSession.callSessionId,
      callerId: req.auth.sub,
      callerName: resolvedCallerName,
      callerRole: req.auth.role,
      receiverId: String(receiverId),
      receiverRole: callSession.receiverRole,
      bookingId: booking.customId || booking.id,
      type: 'INCOMING_CALL',
    },
  }).catch(err => console.warn('[REST Call Push] Dispatch warning:', err.message));

  // Guarded 35s ring timeout (atomic: never terminates an answered/connected call)
  setTimeout(async () => {
    try {
      const { transitioned, session: timedOutSession } = await transitionCallSession(
        CallSession,
        callSession.callSessionId,
        CALL_STATES.MISSED,
        {
          endedAt: new Date(),
          durationSeconds: 0,
          endReason: 'missed',
        },
        RINGING_CALL_STATES
      );
      if (transitioned && timedOutSession) {
        console.log(`[CALL_STATE] ts=${new Date().toISOString()} callId=${timedOutSession.callSessionId} event=CALL_ENDED prevState=CALL_RINGING nextState=MISSED reason=unanswered_35s`);
        NotificationOutbox.updateMany(
          {
            channel: 'PUSH',
            $or: [
              { 'payload.metadata.callSessionId': timedOutSession.callSessionId },
              { notificationId: `call_init_${timedOutSession.callSessionId}` }
            ],
            status: { $in: ['PENDING', 'PROCESSING', 'FAILED'] },
          },
          { $set: { status: 'DEAD_LETTER', lastError: 'Call missed / timed out before delivery', nextRetryAt: null } }
        ).catch(() => {});
        const missedPayload = {
          type: 'call_ended',
          callSessionId: timedOutSession.callSessionId,
          bookingId: timedOutSession.bookingId,
          status: 'MISSED',
          durationSeconds: 0,
          reason: 'missed',
        };
        broadcastToRoom(timedOutSession.bookingId, missedPayload);
        broadcastToRoom(`user_${timedOutSession.callerId}`, missedPayload);
        broadcastToRoom(`user_${timedOutSession.receiverId}`, missedPayload);
        sendCallDismissPush(timedOutSession.receiverId, timedOutSession.receiverRole, timedOutSession.callSessionId, timedOutSession.bookingId, 'missed');
      }
    } catch (_) {}
  }, CALL_RING_TIMEOUT_MS);

  broadcastToRoom(booking.customId || booking.id, {
    type: 'call_ringing',
    callSessionId: callSession.callSessionId,
    bookingId: booking.customId || booking.id,
    status: 'Ringing...',
  });

  return res.json({
    success: true,
    iceServers: activeIceServers,
    callSession: {
      callSessionId: callSession.callSessionId,
      bookingId: callSession.bookingId,
      maskedNumber: callSession.maskedNumber,
      caller: callSession.callerName,
      callee: callSession.receiverName,
      calleeName: callSession.receiverName,
      calleeRole: callSession.receiverRole,
      status: callSession.status,
      iceServers: activeIceServers,
    },
  });
  } catch (err) {
    console.error('[Call Initiate Error]:', err);
    return res.status(500).json({ error: err.message || 'Failed to initiate call.', code: 'CALL_INITIATE_ERROR' });
  }
});

const CALL_RING_TIMEOUT_MS = Math.max(10000, Number(process.env.CALL_RING_TIMEOUT_MS || 35000));

function sendCallDismissPush(receiverId, receiverRole, callSessionId, bookingId, reason = 'ended') {
  if (!receiverId || !callSessionId) return;
  const appType = (receiverRole === 'worker' || receiverRole === 'partner') ? 'partner' : 'customer';
  fcmService.sendToUser(
    receiverId,
    {
      title: 'Call Ended',
      body: '',
      data: {
        type: 'CALL_DISMISS',
        silent: true,
        eventId: `call_dismiss_${callSessionId}_${reason}`,
        callSessionId: String(callSessionId),
        callId: String(callSessionId),
        bookingId: bookingId ? String(bookingId) : '',
        reason: String(reason),
      },
    },
    appType
  ).catch(() => {});
}

// 4. Accept In-App Call
app.post('/api/bookings/:id/call/:callSessionId/accept', authRequired, async (req, res) => {
  const session = await CallSession.findOne({ callSessionId: req.params.callSessionId });
  if (!session) return res.status(404).json({ error: 'Call session not found.' });

  const authUserIds = [req.auth.sub, req.auth.id, req.auth.customId, req.auth._id].filter(Boolean).map(String);
  const isAuthorized = authUserIds.includes(String(session.receiverId)) || req.auth.role === 'admin';

  if (!isAuthorized) {
    return res.status(403).json({ error: 'Unauthorized to accept this call.' });
  }

  const booking = await findBookingById(session.bookingId);
  if (isCommunicationDisabledForBooking(booking) && req.auth.role !== 'admin') {
    await transitionCallSession(
      CallSession,
      session.callSessionId,
      CALL_STATES.CALL_ENDED,
      { endedAt: new Date(), endReason: 'booking_completed' },
      ACTIVE_CALL_STATES
    );
    return res.status(403).json({
      error: 'Cannot accept call: Booking has been completed.',
      code: 'COMMUNICATION_DEACTIVATED',
    });
  }

  const prevState = session.status;
  if (isTerminalCallState(prevState)) {
    return res.status(409).json({
      error: `Cannot accept call in terminal state: ${prevState}`,
      code: 'CALL_ALREADY_TERMINATED',
      status: prevState,
    });
  }

  let acceptedSession = prevState === CALL_STATES.CALL_CONNECTED ? session : null;
  if (!acceptedSession) {
    const resTransition = await transitionCallSession(
      CallSession,
      session.callSessionId,
      CALL_STATES.CALL_CONNECTED,
      { answeredAt: new Date(), connectedAt: new Date() },
      RINGING_CALL_STATES
    );
    if (resTransition.transitioned) {
      acceptedSession = resTransition.session;
    } else if (resTransition.alreadyInTarget) {
      acceptedSession = resTransition.session;
    }
  }

  if (!acceptedSession) {
    const latest = await CallSession.findOne({ callSessionId: session.callSessionId }).lean();
    return res.status(409).json({
      error: `Call is no longer ringing (state: ${latest?.status || 'UNKNOWN'}).`,
      code: 'CALL_ALREADY_TERMINATED',
      status: latest?.status || 'UNKNOWN',
    });
  }

  console.log(`[CALL_STATE] callId=${acceptedSession.callSessionId} event=rest_call_accept prevState=${prevState} nextState=CALL_CONNECTED reason=receiver_answered user=${req.auth.sub}`);

  const connectedPayload = {
    type: 'call_connected',
    callSessionId: acceptedSession.callSessionId,
    bookingId: acceptedSession.bookingId,
    connectedAt: acceptedSession.connectedAt.toISOString(),
  };

  broadcastToRoom(acceptedSession.bookingId, connectedPayload);
  broadcastToRoom(`user_${acceptedSession.callerId}`, connectedPayload);
  broadcastToRoom(`user_${acceptedSession.receiverId}`, connectedPayload);

  sendCallDismissPush(acceptedSession.receiverId, acceptedSession.receiverRole, acceptedSession.callSessionId, acceptedSession.bookingId, 'accepted');

  const activeIceServers = resolveWebRtcIceServers(req.auth);

  return res.json({
    success: true,
    status: 'CALL_CONNECTED',
    connectedAt: acceptedSession.connectedAt,
    iceServers: activeIceServers,
  });
});

// 5. End / Reject In-App Call (Authenticated & Participant-Authorized)
app.post(['/api/bookings/:id/call/:callSessionId/end', '/api/bookings/:id/call/:callSessionId/decline'], authRequired, async (req, res) => {
  const session = await CallSession.findOne({ callSessionId: req.params.callSessionId });
  if (!session) return res.status(404).json({ error: 'Call session not found.' });

  // Idempotency: if already in any terminal state, return current state without overwriting
  if (isTerminalCallState(session.status)) {
    return res.json({ success: true, status: session.status, durationSeconds: session.durationSeconds || 0, endReason: session.endReason });
  }

  const authUserIds = [req.auth.sub, req.auth.id, req.auth.customId, req.auth._id].filter(Boolean).map(String);
  const isAuthorized =
    authUserIds.includes(String(session.callerId)) ||
    authUserIds.includes(String(session.receiverId)) ||
    req.auth.role === 'admin';
  if (!isAuthorized) {
    return res.status(403).json({ error: 'Unauthorized to terminate this call session.' });
  }

  const { reason } = req.body;
  const isReject = reason === 'declined' || RINGING_CALL_STATES.includes(session.status);
  const endedAt = new Date();
  const duration = session.connectedAt ? Math.max(0, Math.round((endedAt - new Date(session.connectedAt)) / 1000)) : 0;
  const targetStatus = isReject && !session.connectedAt ? CALL_STATES.CALL_REJECTED : CALL_STATES.CALL_ENDED;
  const resolvedReason = reason || (isReject ? 'declined' : 'normal');

  const { transitioned, session: updatedSession } = await transitionCallSession(
    CallSession,
    session.callSessionId,
    targetStatus,
    {
      endedAt,
      durationSeconds: duration,
      endReason: resolvedReason,
    },
    ACTIVE_CALL_STATES
  );
  if (!transitioned || !updatedSession) {
    const latest = await CallSession.findOne({ callSessionId: session.callSessionId }).lean();
    return res.json({
      success: true,
      status: latest?.status || session.status,
      durationSeconds: latest?.durationSeconds || 0,
      endReason: latest?.endReason || resolvedReason,
    });
  }
  const finalSession = updatedSession;

  // Suppress any remaining ringing push notification for this call
  NotificationOutbox.updateMany(
    {
      channel: 'PUSH',
      $or: [
        { 'payload.metadata.callSessionId': finalSession.callSessionId },
        { notificationId: `call_init_${finalSession.callSessionId}` }
      ],
      status: { $in: ['PENDING', 'PROCESSING', 'FAILED'] },
    },
    { $set: { status: 'DEAD_LETTER', lastError: `Call already ${finalSession.status}`, nextRetryAt: null } }
  ).catch(() => {});

  const endPayload = {
    type: 'call_ended',
    callSessionId: finalSession.callSessionId,
    bookingId: finalSession.bookingId,
    status: finalSession.status,
    durationSeconds: duration,
    reason: finalSession.endReason,
  };

  broadcastToRoom(finalSession.bookingId, endPayload);
  broadcastToRoom(`user_${finalSession.callerId}`, endPayload);
  broadcastToRoom(`user_${finalSession.receiverId}`, endPayload);

  sendCallDismissPush(finalSession.receiverId, finalSession.receiverRole, finalSession.callSessionId, finalSession.bookingId, finalSession.endReason || 'ended');
  sendCallDismissPush(finalSession.callerId, finalSession.callerRole, finalSession.callSessionId, finalSession.bookingId, finalSession.endReason || 'ended');

  return res.json({ success: true, status: finalSession.status, durationSeconds: duration, endReason: finalSession.endReason });
});

// 6. Call History for Booking
app.get('/api/bookings/:id/call/history', authRequired, async (req, res) => {
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });

  const authUserIds = [req.auth.sub, req.auth.id, req.auth.customId, req.auth._id].filter(Boolean).map(String);
  const isCustomer = authUserIds.includes(String(booking.customerId)) ||
                     (booking.customer && authUserIds.includes(String(booking.customer)));
  const isWorker = authUserIds.includes(String(booking.providerId)) ||
                   (booking.worker && authUserIds.includes(String(booking.worker)));
  const isAdmin = req.auth.role === 'admin';

  if (!isCustomer && !isWorker && !isAdmin) {
    return res.status(403).json({ error: 'Unauthorized to view call history for this booking.' });
  }

  const calls = await CallSession.find({ bookingId: booking.customId || booking.id })
    .sort({ createdAt: -1 })
    .lean();

  return res.json({
    calls: calls.map(c => ({
      callSessionId: c.callSessionId,
      callerName: c.callerName,
      receiverName: c.receiverName,
      status: c.status,
      durationSeconds: c.durationSeconds,
      startedAt: c.startedAt,
      connectedAt: c.connectedAt,
      endedAt: c.endedAt,
    })),
  });
});

// 7. Dynamic WebRTC STUN/TURN ICE Servers Endpoint
app.get('/api/webrtc/ice-servers', authRequired, (req, res) => {
  const iceServers = resolveWebRtcIceServers(req.auth);
  return res.json({
    success: true,
    iceServers,
  });
});

// ── 6. NOTIFICATIONS DOMAIN ───────────────────────────────────────────

// Register Device FCM Push Token (Multi-Device Safe & JWT-Authenticated)
async function handleRegisterPushToken(req, res) {
  const token = req.body.fcmToken || req.body.token || req.body.pushToken;
  const { deviceId, platform, appType: bodyAppType } = req.body;
  if (!token) return res.status(400).json({ error: 'FCM token string is required.' });

  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (!user) return res.status(404).json({ error: 'User not found.' });

  const cleanFcm = String(token).trim();
  const cleanPlatform = ['android', 'ios', 'web'].includes(platform) ? platform : 'android';
  const cleanDeviceId = deviceId || `dev_${Date.now()}_${Math.floor(100 + Math.random() * 900)}`;
  const normalizedAppType = user.role === 'worker' || user.role === 'partner' ? 'partner' : 'customer';
  const requestedAppType = bodyAppType === 'worker' ? 'partner' : bodyAppType;
  if (requestedAppType && requestedAppType !== normalizedAppType) {
    return res.status(403).json({ error: 'Push token appType does not match the authenticated account.' });
  }

  if (!user.fcmTokens) user.fcmTokens = [];
  if (!cleanFcm.startsWith('dev_')) {
    // Account-switching safety: detach this device token from any other user account
    await User.updateMany(
      { _id: { $ne: user._id }, 'fcmTokens.token': cleanFcm },
      { $pull: { fcmTokens: { token: cleanFcm } } }
    );

    const existingFcmIdx = user.fcmTokens.findIndex(
      t => t.token === cleanFcm || (deviceId && t.deviceId === deviceId && (!t.appType || t.appType === normalizedAppType))
    );
    if (existingFcmIdx !== -1) {
      user.fcmTokens[existingFcmIdx].token = cleanFcm;
      user.fcmTokens[existingFcmIdx].deviceId = cleanDeviceId;
      user.fcmTokens[existingFcmIdx].platform = cleanPlatform;
      user.fcmTokens[existingFcmIdx].appType = normalizedAppType;
      user.fcmTokens[existingFcmIdx].lastSeenAt = new Date();
    } else {
      user.fcmTokens.push({
        token: cleanFcm,
        deviceId: cleanDeviceId,
        platform: cleanPlatform,
        appType: normalizedAppType,
        lastSeenAt: new Date(),
      });
    }
    if (user.fcmTokens.length > 10) {
      user.fcmTokens = user.fcmTokens.slice(-10);
    }
  }

  // Mark worker as online upon active push registration
  if (user.role === 'worker' || user.role === 'partner') {
    user.online = true;
  }

  await user.save();

  return res.json({
    success: true,
    message: 'FCM push token registered successfully.',
    devicesCount: user.fcmTokens.length,
  });
}

app.post('/api/notifications/push-token', authRequired, handleRegisterPushToken);
app.post('/api/notifications/register-token', authRequired, handleRegisterPushToken);
app.post('/api/notifications/register-device', authRequired, handleRegisterPushToken);
app.post('/api/notifications/fcm-token', authRequired, handleRegisterPushToken);
app.post('/api/auth/fcm-token', authRequired, handleRegisterPushToken);

// Deregister Device Push Token (Logout & Account Switching Safety)
async function handleDeregisterPushToken(req, res) {
  const token = req.body.subscriptionId || req.body.token || req.body.pushToken || req.body.fcmToken || req.query.token;
  const deviceId = req.body.deviceId || req.query.deviceId;

  const user = await findUserByIdOrIdentifier(req.auth.sub);
  if (user) {
    if (user.pushSubscriptions) {
      user.pushSubscriptions = user.pushSubscriptions.filter(
        s => (token ? s.subscriptionId !== String(token).trim() : true) && (deviceId ? s.deviceId !== deviceId : true)
      );
    }
    if (user.fcmTokens) {
      user.fcmTokens = user.fcmTokens.filter(
        t => (token ? t.token !== String(token).trim() : true) && (deviceId ? t.deviceId !== deviceId : true)
      );
    }
    await user.save();
  }

  return res.json({ success: true, message: 'Push subscription device removed.' });
}

app.delete('/api/notifications/push-token', authRequired, handleDeregisterPushToken);
app.delete('/api/worker/push-token', authRequired, handleDeregisterPushToken);
app.delete('/api/notifications/deregister-token', authRequired, handleDeregisterPushToken);
app.delete('/api/notifications/fcm-token', authRequired, handleDeregisterPushToken);
app.post('/api/notifications/fcm-token/deregister', authRequired, handleDeregisterPushToken);
app.delete('/api/auth/fcm-token', authRequired, handleDeregisterPushToken);
app.post('/api/notifications/unregister-device', authRequired, handleDeregisterPushToken);

// Public notification configuration & safe diagnostic endpoint
app.get('/api/notifications/public-config', async (req, res) => {
  const fcmStatus = fcmService.getFcmStatus();

  const baseResponse = {
    provider: 'fcm',
    fcm: {
      configured: Boolean(fcmStatus.configured),
      initialized: Boolean(fcmStatus.initialized),
      expectedProjectId: fcmStatus.expectedProjectId,
      appName: fcmStatus.appName,
      error: fcmStatus.error || null,
    },
  };

  // Safe read-only diagnostics for troubleshooting production booking dispatches
  if (req.query.diagnostics === '1' || req.query.debug === '1') {
    try {
      const [recentBookings, recentOutbox, activeWorkers] = await Promise.all([
        Booking.find({}).sort({ createdAt: -1 }).limit(3).select('customId service category date time status createdAt').lean(),
        NotificationOutbox.find({}).sort({ createdAt: -1 }).limit(5).select('notificationId type channel status attempts lastError providerMessageId createdAt providerAcceptedAt deliveredAt').lean(),
        User.find({ role: { $in: ['worker', 'partner'] }, status: { $in: ['active', 'approved'] } })
          .select('customId role status online services approvedServices pushSubscriptions')
          .lean(),
      ]);

      return res.json({
        ...baseResponse,
        diagnostics: {
          activePartnerCount: activeWorkers.length,
          activePartners: activeWorkers.map(w => ({
            id: w.customId || (w._id ? String(w._id).slice(-6) : 'unknown'),
            role: w.role,
            online: w.online,
            services: w.services || [],
    approvedServices: w.approvedServices || [],
    approvedCategories: w.approvedCategories || [],
    categorySkills: w.categorySkills || [],
    skillsManaged: Boolean(w.skillsManaged),
            approvedServices: w.approvedServices || [],
            fcmTokensCount: Array.isArray(w.fcmTokens) ? w.fcmTokens.length : 0,
          })),
          recentBookings: recentBookings.map(b => ({
            bookingId: b.customId,
            service: b.service,
            category: b.category,
            status: b.status,
            createdAt: b.createdAt,
          })),
          recentOutbox: recentOutbox.map(o => ({
            type: o.type,
            status: o.status,
            channel: o.channel,
            attempts: o.attempts,
            lastError: o.lastError,
            providerAcceptedAt: o.providerAcceptedAt,
            deliveredAt: o.deliveredAt,
            createdAt: o.createdAt,
          })),
        },
      });
    } catch (e) {
      return res.json({ ...baseResponse, diagnosticError: e.message });
    }
  }

  return res.json(baseResponse);
});

// Get User Notifications (Paginated, Filterable & Strict User Scoped)
app.get('/api/notifications', authRequired, async (req, res) => {
  const userId = req.auth.sub;
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '20', 10)));
  const filter = req.query.filter;

  const query = { recipientId: userId };
  if (filter === 'unread') {
    query.read = false;
  }

  const [total, unreadCount, notifications] = await Promise.all([
    Notification.countDocuments(query),
    Notification.countDocuments({ recipientId: userId, read: false }),
    Notification.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
  ]);

  return res.json({
    notifications: notifications.map(n => ({
      id: n.notificationId || n._id.toString(),
      eventId: n.eventId,
      title: n.title,
      body: n.body,
      type: n.type,
      priority: n.priority,
      bookingId: n.bookingId,
      deepLink: n.deepLink,
      read: n.read,
      createdAt: n.createdAt.toISOString(),
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
      unreadCount,
    },
    unreadCount,
  });
});

app.get('/api/notifications/unread-count', authRequired, async (req, res) => {
  const unreadCount = await Notification.countDocuments({ recipientId: req.auth.sub, read: false });
  return res.json({ unreadCount });
});

app.get('/api/notifications/outbox/status', authRequired, async (req, res) => {
  if (req.auth.role !== 'admin') {
    return res.status(403).json({ error: 'Access denied. Administrative privileges required to monitor outbox health.' });
  }
  const [pending, processing, acceptedByProvider, legacyDelivered, failed, deadLetter] = await Promise.all([
    NotificationOutbox.countDocuments({ status: 'PENDING' }),
    NotificationOutbox.countDocuments({ status: 'PROCESSING' }),
    NotificationOutbox.countDocuments({ status: 'ACCEPTED' }),
    NotificationOutbox.countDocuments({ status: 'DELIVERED' }),
    NotificationOutbox.countDocuments({ status: 'FAILED' }),
    NotificationOutbox.countDocuments({ status: 'DEAD_LETTER' }),
  ]);
  return res.json({
    status: 'OK',
    outbox: { pending, processing, acceptedByProvider, legacyDelivered, failed, deadLetter },
  });
});


// Mark Single Notification as Read
async function handleMarkNotificationRead(req, res) {
  const notif = await Notification.findOne({
    $or: [{ notificationId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
  });
  if (!notif) return res.status(404).json({ error: 'Notification not found.' });

  if (notif.recipientId !== req.auth.sub && req.auth.role !== 'admin') {
    return res.status(403).json({ error: 'Unauthorized to access this notification.' });
  }

  notif.read = true;
  notif.readAt = new Date();
  await notif.save();

  const unreadCount = await Notification.countDocuments({ recipientId: req.auth.sub, read: false });
  broadcastToRoom(`user_${req.auth.sub}`, { type: 'unread_count_updated', unreadCount });

  return res.json({ success: true, notification: notif, unreadCount });
}

app.patch('/api/notifications/:id/read', authRequired, handleMarkNotificationRead);
app.post('/api/notifications/:id/read', authRequired, handleMarkNotificationRead);

// Mark All Notifications as Read
async function handleMarkAllNotificationsRead(req, res) {
  await Notification.updateMany({ recipientId: req.auth.sub, read: false }, { read: true, readAt: new Date() });
  broadcastToRoom(`user_${req.auth.sub}`, { type: 'unread_count_updated', unreadCount: 0 });
  return res.json({ success: true, unreadCount: 0 });
}

app.post('/api/notifications/mark-all-read', authRequired, handleMarkAllNotificationsRead);
app.post('/api/notifications/read-all', authRequired, handleMarkAllNotificationsRead);

// Delete Notification
app.delete('/api/notifications/:id', authRequired, async (req, res) => {
  const notif = await Notification.findOne({
    $or: [{ notificationId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
  });
  if (!notif) return res.status(404).json({ error: 'Notification not found.' });

  if (notif.recipientId !== req.auth.sub && req.auth.role !== 'admin') {
    return res.status(403).json({ error: 'Unauthorized to delete this notification.' });
  }

  await Notification.deleteOne({ _id: notif._id });
  const unreadCount = await Notification.countDocuments({ recipientId: req.auth.sub, read: false });

  return res.json({ success: true, message: 'Notification deleted.', unreadCount });
});

// ── CUSTOMER COMPLAINTS & DISPUTES APIS ─────────────────────────────
async function getCallerUserIds(req) {
  const ids = [String(req.auth.sub)];
  const caller = await User.findOne({
    $or: [{ customId: req.auth.sub }, { _id: /^[0-9a-fA-F]{24}$/.test(req.auth.sub) ? req.auth.sub : null }],
  }).select('_id customId name phone email').lean();
  if (caller) {
    if (caller._id) ids.push(String(caller._id));
    if (caller.customId) ids.push(String(caller.customId));
  }
  return { ids: Array.from(new Set(ids)), caller };
}

async function notifyAdminsOfNewComplaint(serializedComplaint) {
  try {
    const admins = await User.find({ role: 'admin' }).select('_id customId').lean();
    const seenAdminIds = new Set();
    for (const adm of admins) {
      const targetId = adm.customId || String(adm._id);
      if (!targetId || seenAdminIds.has(targetId)) continue;
      seenAdminIds.add(targetId);
      await createAndDispatchNotification({
        recipientId: targetId,
        eventId: `evt_complaint_new_${serializedComplaint.complaintId}_${targetId}`,
        type: 'NEW_COMPLAINT',
        title: `New Complaint: ${serializedComplaint.category}`,
        body: `${serializedComplaint.customerName}: ${serializedComplaint.subject}`,
        bookingId: serializedComplaint.bookingId || undefined,
        data: {
          complaintId: serializedComplaint.complaintId,
          category: serializedComplaint.category,
          customerId: serializedComplaint.customerId,
        },
      });
    }
  } catch (err) {
    console.warn('[Complaint Admin Notify Warning]:', err.message);
  }
}

app.post(['/api/customer/complaints', '/api/complaints'], authRequired, async (req, res) => {
  try {
    const { subject, description, bookingId, category, attachments } = req.body || {};
    const cleanSubject = String(subject || '').trim();
    const cleanDescription = String(description || '').trim();

    if (!cleanSubject || cleanSubject.length < 3) {
      return res.status(400).json({ error: 'Complaint subject must be at least 3 characters.' });
    }
    if (!cleanDescription || cleanDescription.length < 5) {
      return res.status(400).json({ error: 'Complaint description must be at least 5 characters.' });
    }

    const { ids: callerIds, caller } = await getCallerUserIds(req);
    const canonicalCategory = complaintService.normalizeComplaintCategory(category);
    const cleanBookingId = bookingId ? String(bookingId).trim() : null;

    let linkedBooking = null;
    let bookingSummary = null;
    let workerId = null;

    if (cleanBookingId) {
      linkedBooking = await Booking.findOne({
        $or: [
          { customId: cleanBookingId },
          { _id: /^[0-9a-fA-F]{24}$/.test(cleanBookingId) ? cleanBookingId : null },
        ],
      }).lean();

      if (!linkedBooking) {
        return res.status(404).json({ error: 'Selected booking was not found.' });
      }

      const bookingOwnerIds = [
        linkedBooking.customerId ? String(linkedBooking.customerId) : null,
        linkedBooking.customer ? String(linkedBooking.customer) : null,
      ].filter(Boolean);

      const isOwner = bookingOwnerIds.some(ownerId => callerIds.includes(ownerId));
      if (!isOwner && req.auth.role !== 'admin') {
        return res.status(403).json({ error: 'You cannot submit a complaint for another customer\'s booking.' });
      }

      workerId = linkedBooking.providerId || (linkedBooking.worker ? String(linkedBooking.worker) : null);
      bookingSummary = {
        service: linkedBooking.service || '',
        category: linkedBooking.category || '',
        status: linkedBooking.status || '',
        scheduledDate: linkedBooking.scheduledDate || '',
        scheduledSlot: linkedBooking.scheduledSlot || '',
        totalAmount: Number(linkedBooking.totalAmount || 0),
        providerName: linkedBooking.providerName || '',
      };
    }

    // Prevent duplicate submissions within a 60-second window for the same customer, subject, and bookingId
    const dedupeSince = new Date(Date.now() - 60 * 1000);
    const duplicate = await Complaint.findOne({
      customerId: { $in: callerIds },
      bookingId: linkedBooking ? (linkedBooking.customId || String(linkedBooking._id)) : null,
      subject: cleanSubject,
      createdAt: { $gte: dedupeSince },
    }).lean();

    if (duplicate) {
      return res.status(409).json({
        error: 'This complaint was already submitted moments ago.',
        complaint: complaintService.serializeComplaint(duplicate),
      });
    }

    const complaintCode = `CMP-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
    const customerName = caller?.name || req.auth.name || 'Customer';
    const customerPhone = caller?.phone || '';
    const customerEmail = caller?.email || req.auth.email || '';
    const cleanAttachments = Array.isArray(attachments)
      ? attachments.filter(a => typeof a === 'string' && a.trim().length > 0).slice(0, 5)
      : [];

    const now = new Date();
    const created = await Complaint.create({
      complaintId: complaintCode,
      customId: complaintCode,
      customerId: caller?.customId || String(req.auth.sub),
      customer: caller?._id || undefined,
      customerName,
      customerPhone,
      customerEmail,
      bookingId: linkedBooking ? (linkedBooking.customId || String(linkedBooking._id)) : null,
      booking: linkedBooking?._id || undefined,
      bookingSummary,
      workerId,
      category: canonicalCategory,
      subject: cleanSubject,
      description: cleanDescription,
      attachments: cleanAttachments,
      status: 'SUBMITTED',
      statusHistory: [
        {
          status: 'SUBMITTED',
          at: now,
          by: caller?.customId || String(req.auth.sub),
          byName: customerName,
          byRole: 'customer',
          note: 'Complaint submitted by customer.',
        },
      ],
      history: [{ status: 'SUBMITTED', at: now, by: customerName, note: 'Complaint submitted.' }],
    });

    const serialized = complaintService.serializeComplaint(created);
    const counts = await complaintService.getComplaintCountsFromDb();

    // Real-time WebSocket broadcast to Admin dashboard
    broadcastToAdmins({
      type: 'COMPLAINT_CREATED',
      complaint: serialized,
      counts,
    });

    // Notify Admins via FCM / persistent notification
    notifyAdminsOfNewComplaint(serialized);

    return res.status(201).json({ success: true, complaint: serialized });
  } catch (err) {
    console.error('[Create Complaint Error]:', err);
    return res.status(500).json({ error: 'Failed to submit complaint.' });
  }
});

app.get(['/api/customer/complaints', '/api/complaints'], authRequired, async (req, res) => {
  try {
    let query = {};
    if (req.auth.role !== 'admin') {
      const { ids: callerIds } = await getCallerUserIds(req);
      query = { customerId: { $in: callerIds } };
    }
    const docs = await Complaint.find(query).sort({ createdAt: -1 }).lean();
    const complaints = docs.map(complaintService.serializeComplaint);
    return res.json({ complaints });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load complaints.' });
  }
});

app.get('/api/customer/complaints/:id', authRequired, async (req, res) => {
  try {
    const { ids: callerIds } = await getCallerUserIds(req);
    const doc = await Complaint.findOne({
      $or: [
        { complaintId: req.params.id },
        { customId: req.params.id },
        { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
      ],
    }).lean();

    if (!doc) return res.status(404).json({ error: 'Complaint not found.' });
    if (req.auth.role !== 'admin' && !callerIds.includes(String(doc.customerId))) {
      return res.status(403).json({ error: 'You are not authorized to view this complaint.' });
    }
    return res.json({ complaint: complaintService.serializeComplaint(doc) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load complaint details.' });
  }
});

app.post(['/api/customer/complaints/:id/messages', '/api/complaints/:id/messages'], authRequired, async (req, res) => {
  try {
    const messageText = String(req.body?.message || '').trim();
    if (!messageText) {
      return res.status(400).json({ error: 'Follow-up message cannot be empty.' });
    }

    const { ids: callerIds, caller } = await getCallerUserIds(req);
    const complaint = await Complaint.findOne({
      $or: [
        { complaintId: req.params.id },
        { customId: req.params.id },
        { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
      ],
    });

    if (!complaint) return res.status(404).json({ error: 'Complaint not found.' });
    if (req.auth.role !== 'admin' && !callerIds.includes(String(complaint.customerId))) {
      return res.status(403).json({ error: 'You are not authorized to update this complaint.' });
    }

    const currentStatus = complaintService.normalizeComplaintStatus(complaint.status);
    if (['RESOLVED', 'REJECTED', 'CLOSED'].includes(currentStatus) && req.auth.role !== 'admin') {
      return res.status(400).json({ error: `Cannot add follow-up messages when complaint is ${currentStatus}.` });
    }

    const senderRole = req.auth.role === 'admin' ? 'admin' : 'customer';
    const senderName = caller?.name || req.auth.name || (senderRole === 'admin' ? 'Admin' : 'Customer');

    if (!Array.isArray(complaint.followUpMessages)) complaint.followUpMessages = [];
    complaint.followUpMessages.push({
      senderId: caller?.customId || String(req.auth.sub),
      senderName,
      senderRole,
      message: messageText,
      createdAt: new Date(),
    });

    // If customer replies while WAITING_FOR_CUSTOMER, move back to UNDER_REVIEW
    if (senderRole === 'customer' && currentStatus === 'WAITING_FOR_CUSTOMER') {
      complaint.status = 'UNDER_REVIEW';
      if (!Array.isArray(complaint.statusHistory)) complaint.statusHistory = [];
      complaint.statusHistory.push({
        status: 'UNDER_REVIEW',
        at: new Date(),
        by: caller?.customId || String(req.auth.sub),
        byName: senderName,
        byRole: 'customer',
        note: 'Customer replied to follow-up request.',
      });
    }

    await complaint.save();
    const serialized = complaintService.serializeComplaint(complaint);
    const counts = await complaintService.getComplaintCountsFromDb();

    broadcastToAdmins({ type: 'COMPLAINT_UPDATED', complaint: serialized, counts });
    if (complaint.customerId) {
      broadcastToRoom(`user_${complaint.customerId}`, { type: 'COMPLAINT_UPDATED', complaint: serialized });
    }

    return res.json({ success: true, complaint: serialized });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to post follow-up message.' });
  }
});

// ── 7. ADMIN OPERATIONS CONTROL CENTER DOMAIN ────────────────────────

// Canonical Case-Insensitive Status Variant Arrays for Resilient Aggregations
const CANONICAL_ACTIVE_STATUS_VARIANTS = [
  'PENDING', 'pending', 'Pending',
  'CONFIRMED', 'confirmed', 'Confirmed',
  'WORKER_ASSIGNED', 'worker_assigned', 'Worker_Assigned', 'ASSIGNED', 'assigned',
  'WORKER_ACCEPTED', 'worker_accepted', 'Worker_Accepted', 'ACCEPTED', 'accepted', 'Accepted',
  'TRAVELLING', 'travelling', 'Travelling', 'ON_THE_WAY', 'on_the_way', 'Worker on the way',
  'ARRIVED', 'arrived', 'Arrived',
  'ENTERED_HOME', 'entered_home', 'enteredhome', 'EnteredHome',
  'WORK_STARTED', 'work_started', 'Work started', 'INPROGRESS', 'inprogress', 'in_progress', 'InProgress',
  'SEARCHING_WORKER', 'searching_worker', 'REQUESTED', 'requested', 'Requested', 'Created', 'created',
];

const CANONICAL_PENDING_STATUS_VARIANTS = [
  'PENDING', 'pending', 'Pending',
  'CONFIRMED', 'confirmed', 'Confirmed',
  'REQUESTED', 'requested', 'Requested',
  'SEARCHING_WORKER', 'searching_worker',
  'CREATED', 'created', 'Created',
  'OPEN', 'open', 'Open',
];

const CANONICAL_ASSIGNED_STATUS_VARIANTS = [
  'WORKER_ASSIGNED', 'worker_assigned', 'ASSIGNED', 'assigned',
  'WORKER_ACCEPTED', 'worker_accepted', 'Worker_Accepted', 'ACCEPTED', 'accepted', 'Accepted',
  'TRAVELLING', 'travelling', 'Travelling', 'ON_THE_WAY', 'on_the_way', 'Worker on the way',
  'ARRIVED', 'arrived', 'Arrived',
  'ENTERED_HOME', 'entered_home', 'enteredhome', 'EnteredHome',
  'WORK_STARTED', 'work_started', 'Work started', 'INPROGRESS', 'inprogress', 'in_progress', 'InProgress',
];

const CANONICAL_COMPLETED_STATUS_VARIANTS = [
  'COMPLETED', 'completed', 'Completed',
  'WORK_FINISHED', 'work_finished', 'Work finished', 'Finished', 'finished',
  'CUSTOMER_CONFIRMED', 'customer_confirmed',
  'PAYMENT_COMPLETED', 'payment_completed', 'PAYMENT_SETTLED', 'payment_settled', 'Settled', 'settled',
  'RESOLVED', 'resolved',
];

const CANONICAL_CANCELLED_STATUS_VARIANTS = [
  'CANCELLED', 'cancelled', 'Cancelled',
  'DECLINED', 'declined', 'Declined',
  'EXPIRED', 'expired', 'Expired',
  'REJECTED', 'rejected', 'Rejected',
];

// 1. Comprehensive Admin Dashboard Metrics
async function handleGetAdminMetrics(req, res) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  // Execute all independent metric queries concurrently via Promise.all to prevent sequential DB round-trip latency
  const [
    totalBookings,
    todayBookings,
    activeBookings,
    completedBookings,
    cancelledBookings,
    pendingBookings,
    assignedBookings,
    pendingPayments,
    totalCustomers,
    activeCustomers,
    totalWorkers,
    onlineWorkers,
    pendingKyc,
    totalComplaints,
    openComplaints,
    payments,
    completedBookingsList,
    allWorkers,
  ] = await Promise.all([
    Booking.countDocuments(),
    Booking.countDocuments({ createdAt: { $gte: startOfToday } }),
    Booking.countDocuments({ status: { $in: CANONICAL_ACTIVE_STATUS_VARIANTS } }),
    Booking.countDocuments({ status: { $in: CANONICAL_COMPLETED_STATUS_VARIANTS } }),
    Booking.countDocuments({ status: { $in: CANONICAL_CANCELLED_STATUS_VARIANTS } }),
    Booking.countDocuments({ status: { $in: CANONICAL_PENDING_STATUS_VARIANTS } }),
    Booking.countDocuments({ status: { $in: CANONICAL_ASSIGNED_STATUS_VARIANTS } }),
    Booking.countDocuments({
      status: { $nin: CANONICAL_COMPLETED_STATUS_VARIANTS.concat(CANONICAL_CANCELLED_STATUS_VARIANTS) },
      paymentStatus: { $regex: /pending|cash/i },
    }),
    User.countDocuments({ role: 'customer' }),
    User.countDocuments({ role: 'customer', status: 'active' }),
    User.countDocuments({ role: { $in: CANONICAL_WORKER_ROLES } }),
    User.countDocuments({ role: { $in: CANONICAL_WORKER_ROLES }, online: true }),
    User.countDocuments({ role: { $in: CANONICAL_WORKER_ROLES }, kycStatus: { $in: ['pending', 'needs_review', 'Pending'] } }),
    Complaint.countDocuments(),
    Complaint.countDocuments({ status: { $in: complaintService.ACTIVE_COMPLAINT_STATUS_VARIANTS } }),
    Payment.find({ status: { $in: ['PAID', 'SUCCESS', 'Captured', 'COMPLETED'] } }).select('bookingId amount createdAt').lean(),
    Booking.find({
      $or: [
        {
          status: {
            $in: [
              BOOKING_STATES.COMPLETED,
              BOOKING_STATES.WORK_FINISHED,
              BOOKING_STATES.CUSTOMER_CONFIRMED,
              BOOKING_STATES.PAYMENT_COMPLETED,
              'Completed',
              'COMPLETED',
              'PAYMENT_SETTLED',
              'Finished',
              'Settled',
            ],
          },
        },
        { paymentStatus: { $in: ['PAID', 'Settled', 'Paid', 'PAID ONLINE', 'Cash on Service', 'SUCCESS'] } },
      ],
    }).select('customId id _id price priceNum paymentStatus createdAt').lean(),
    User.find({ role: { $in: CANONICAL_WORKER_ROLES } })
      .select('customId _id name email phone employeeId services online ratingAvg ratingCount status')
      .lean(),
  ]);

  // Calculate Real Financials from persistent Payment & Booking records
  const paymentRevenue = payments.reduce((sum, p) => sum + (p.amount || 0), 0);
  const paidBookingIds = new Set(payments.map(p => String(p.bookingId)));

  const bookingRevenue = completedBookingsList.reduce((sum, b) => {
    const bId = String(b.customId || b.id || b._id);
    if (paidBookingIds.has(bId)) return sum;
    const amt = Number(b.priceNum) || (typeof b.price === 'string' ? parseFloat(b.price.replace(/[^0-9.]/g, '')) : 0) || 0;
    return sum + amt;
  }, 0);

  const grossRevenue = paymentRevenue + bookingRevenue;
  const platformRevenue = Math.round(grossRevenue * 0.2); // 20% platform commission
  const workerEarnings = grossRevenue - platformRevenue;

  const todayRevenueNum = completedBookingsList
    .filter(b => b.createdAt && new Date(b.createdAt) >= startOfToday)
    .reduce((sum, b) => {
      const bId = String(b.customId || b.id || b._id);
      if (paidBookingIds.has(bId)) return sum;
      const amt = Number(b.priceNum) || (typeof b.price === 'string' ? parseFloat(b.price.replace(/[^0-9.]/g, '')) : 0) || 0;
      return sum + amt;
    }, 0) + payments.filter(p => p.createdAt && new Date(p.createdAt) >= startOfToday).reduce((s, p) => s + (p.amount || 0), 0);

  return res.json({
    stats: {
      totalBookings,
      todayBookings,
      activeBookings,
      pendingBookings,
      assignedBookings,
      completedBookings,
      cancelledBookings,
      grossRevenue: `₹${grossRevenue.toLocaleString('en-IN')}`,
      grossRevenueNum: grossRevenue,
      revenue: grossRevenue,
      totalRevenue: grossRevenue,
      todayRevenue: `₹${todayRevenueNum.toLocaleString('en-IN')}`,
      todayRevenueNum,
      platformRevenue: `₹${platformRevenue.toLocaleString('en-IN')}`,
      platformRevenueNum: platformRevenue,
      workerEarnings: `₹${workerEarnings.toLocaleString('en-IN')}`,
      workerEarningsNum: workerEarnings,
      pendingPayments,
      totalCustomers,
      activeCustomers,
      totalWorkers,
      onlineWorkers,
      workersOnline: onlineWorkers,
      pendingKyc,
      totalComplaints,
      openComplaints,
    },
    workers: allWorkers.map(w => ({
      id: w.customId || w._id.toString(),
      name: w.name,
      email: w.email,
      phone: w.phone,
      employeeId: w.employeeId,
      services: w.services || [],
    approvedServices: w.approvedServices || [],
    approvedCategories: w.approvedCategories || [],
    categorySkills: w.categorySkills || [],
    skillsManaged: Boolean(w.skillsManaged),
      online: Boolean(w.online),
      ratingAvg: typeof w.ratingAvg === 'number' ? w.ratingAvg : 0,
      ratingCount: w.ratingCount || 0,
      status: w.status,
    })),
  });
}

app.get('/api/admin/metrics', authRequired, requireRoles('admin'), handleGetAdminMetrics);
app.get('/api/admin/dashboard', authRequired, requireRoles('admin'), handleGetAdminMetrics);

// Finance data is isolated in its own Mongo connection. Every endpoint makes
// that dependency explicit and returns JSON if it cannot be reached.
const financeRoute = operation => async (req, res) => {
  try {
    await connectFinanceDb();
    const result = await operation(req);
    const financeDb = getFinanceDbHealth();
    return res.json({
      ...result,
      financeDb,
      dataAvailable: true,
      dataState: result?.dataState || 'loaded',
    });
  } catch (err) {
    const status = Number(err?.status) || 503;
    const safeMessage = String(err?.message || 'Finance service is temporarily unavailable.')
      .replace(/mongodb(?:\+srv)?:\/\/\S+/gi, 'mongodb://[redacted]')
      .slice(0, 300);
    const financeDb = { ...getFinanceDbHealth(), error: safeMessage };
    console.error('[Admin Finance API Error]:', safeMessage);
    return res.status(status).json({
      error: safeMessage,
      code: err?.code || (status === 503 ? 'FINANCE_DB_UNAVAILABLE' : 'FINANCE_REQUEST_FAILED'),
      dataAvailable: false,
      financeDb,
    });
  }
};

async function enrichAccountsWithWorkerMetadata(accounts = [], defaultRatePercent = null) {
  if (!Array.isArray(accounts) || accounts.length === 0) return accounts;
  try {
    const workers = await User.find({ role: { $in: CANONICAL_WORKER_ROLES } })
      .select('_id customId name employeeId phone status banReason kycStatus')
      .lean();
    const byId = new Map();
    for (const w of workers) {
      if (w._id) byId.set(String(w._id), w);
      if (w.customId) byId.set(String(w.customId), w);
    }
    return accounts.map(acc => {
      const w = byId.get(String(acc.partnerId));
      const totalCollections = Number(
        ((Number(acc.totalCodCollected) || 0) + (Number(acc.totalCustomerOnlinePayments) || 0)).toFixed(2)
      );
      return {
        ...acc,
        partnerName: acc.partnerName || w?.name || '',
        employeeId: acc.employeeId || w?.employeeId || '',
        phone: acc.phone || w?.phone || '',
        accountStatus: w?.status || 'active',
        kycStatus: w?.kycStatus || null,
        banReason: w?.banReason || null,
        totalCustomerCollections: totalCollections,
        commissionRatePercent: acc.commissionRatePercent ?? defaultRatePercent,
      };
    });
  } catch {
    return accounts;
  }
}

app.get('/api/admin/finance/overview', authRequired, requireRoles('admin'), financeRoute(async () => {
  const result = await financeService.getAdminFinanceOverview();
  const ratePct = result?.commissionConfig?.ratePercent ?? null;
  result.partnerAccounts = await enrichAccountsWithWorkerMetadata(result.partnerAccounts, ratePct);
  return result;
}));

app.get('/api/admin/finance/partners', authRequired, requireRoles('admin'), financeRoute(async req => {
  const search = String(req.query.search || '').trim();
  const filter = String(req.query.filter || 'ALL').toUpperCase();
  const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '25'), 10) || 25));

  const [overview, workers] = await Promise.all([
    financeService.getAdminFinanceOverview(),
    User.find({
      role: { $in: CANONICAL_WORKER_ROLES },
      kycStatus: { $in: ['approved', 'APPROVED', 'Approved'] },
    })
      .select('_id customId name employeeId phone status banReason kycStatus')
      .lean(),
  ]);

  const approvedIds = new Set();
  for (const w of workers) {
    if (w._id) approvedIds.add(String(w._id));
    if (w.customId) approvedIds.add(String(w.customId));
  }

  const ratePct = overview?.commissionConfig?.ratePercent ?? null;
  const enrichedAll = await enrichAccountsWithWorkerMetadata(overview.partnerAccounts || [], ratePct);
  const enriched = enrichedAll.filter(acc => approvedIds.has(String(acc.partnerId)));
  const byPartnerId = new Map();
  for (const acc of enriched) {
    byPartnerId.set(String(acc.partnerId), acc);
  }

  // Merge KYC-approved workers who do not yet have a PartnerFinancialAccount row
  const merged = [...enriched];
  for (const w of workers) {
    const pid = String(w.customId || w._id);
    if (byPartnerId.has(pid) || byPartnerId.has(String(w._id))) continue;
    merged.push({
      partnerId: pid,
      partnerName: w.name || '',
      employeeId: w.employeeId || '',
      phone: w.phone || '',
      accountStatus: w.status || 'active',
      kycStatus: w.kycStatus || 'approved',
      banReason: w.banReason || null,
      totalCodCollected: 0,
      totalCustomerOnlinePayments: 0,
      totalCustomerCollections: 0,
      grossEarnings: 0,
      netEarnings: 0,
      commissionRatePercent: ratePct,
      commissionGenerated: 0,
      commissionPaid: 0,
      outstandingCommission: 0,
      pendingClaimsCount: 0,
      pendingClaimsAmount: 0,
      restrictionStatus: 'ACTIVE',
      restrictionReason: null,
    });
  }

  const qLower = search.toLowerCase();
  const filtered = merged.filter(p => {
    if (filter === 'OUTSTANDING' && !(Number(p.outstandingCommission) > 0)) return false;
    if (filter === 'PAID' && !(Number(p.commissionPaid) > 0 && Number(p.outstandingCommission) <= 0)) return false;
    if (filter === 'PENDING_VERIFICATION' && !(Number(p.pendingClaimsCount) > 0)) return false;
    if (filter === 'ON_HOLD' && p.restrictionStatus !== 'COMMISSION_PAYMENT_HOLD') return false;
    if (filter === 'BANNED' && p.accountStatus !== 'banned') return false;
    if (!qLower) return true;
    return (
      String(p.partnerName || '').toLowerCase().includes(qLower) ||
      String(p.partnerId || '').toLowerCase().includes(qLower) ||
      String(p.employeeId || '').toLowerCase().includes(qLower) ||
      String(p.phone || '').toLowerCase().includes(qLower)
    );
  });

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const start = (page - 1) * limit;
  return {
    partners: filtered.slice(start, start + limit),
    total,
    page,
    limit,
    totalPages,
    commissionConfig: overview.commissionConfig,
  };
}));

app.get('/api/admin/finance/partners/:partnerId', authRequired, requireRoles('admin'), financeRoute(async req => {
  const { section, page, limit } = req.query;
  const allowedSections = ['cod', 'commission', 'settlements', 'earnings'];
  const sectionStr = section ? String(section).trim() : undefined;
  if (sectionStr && !allowedSections.includes(sectionStr)) {
    const err = new Error('Invalid section parameter.');
    err.status = 400;
    err.code = 'INVALID_SECTION';
    throw err;
  }
  const pageNum = page !== undefined && String(page).trim() !== '' ? Math.max(1, parseInt(String(page), 10) || 1) : 1;
  const limitNum = limit !== undefined && String(limit).trim() !== '' ? Math.min(100, Math.max(1, parseInt(String(limit), 10) || 50)) : (sectionStr ? 50 : 20);

  const detail = await financeService.getAdminPartnerAccount(req.params.partnerId, {
    section: sectionStr,
    page: pageNum,
    limit: limitNum,
  });

  if (sectionStr) {
    return detail;
  }

  const workerUser = await findUserByIdOrIdentifier(req.params.partnerId).catch(() => null);
  if (
    !detail.account &&
    !workerUser &&
    (detail.codHistory || []).length === 0 &&
    (detail.ledger || []).length === 0 &&
    (detail.settlements || []).length === 0 &&
    (detail.earnings || []).length === 0
  ) {
    const err = new Error(`Partner not found: ${req.params.partnerId}`);
    err.status = 404;
    err.code = 'PARTNER_NOT_FOUND';
    throw err;
  }
  const bookingIds = Array.from(
    new Set((detail.earnings || []).map(e => String(e.bookingId || '')).filter(Boolean))
  );
  const bookings = bookingIds.length
    ? await Booking.find({ customId: { $in: bookingIds } })
        .select('customId customerName paymentMethod status date time')
        .lean()
    : [];
  const bookingById = new Map(bookings.map(b => [String(b.customId), b]));
  const enrichedEarnings = (detail.earnings || []).map(e => {
    const b = bookingById.get(String(e.bookingId));
    return {
      ...e,
      customerName: e.customerName || b?.customerName || null,
      paymentMethod: e.paymentMethod || b?.paymentMethod || 'COD',
    };
  });
  return {
    ...detail,
    earnings: enrichedEarnings,
    partnerMeta: {
      partnerId: req.params.partnerId,
      partnerName: detail.account?.partnerName || workerUser?.name || '',
      employeeId: workerUser?.employeeId || '',
      phone: workerUser?.phone || '',
      accountStatus: workerUser?.status || 'active',
      banReason: workerUser?.banReason || null,
      restrictionStatus: detail.account?.restrictionStatus || 'ACTIVE',
      restrictionReason: detail.account?.restrictionReason || null,
    },
  };
}));
app.get('/api/admin/finance/settlements', authRequired, requireRoles('admin'), financeRoute(async req => {
  const overview = await financeService.getAdminFinanceOverview();
  const status = String(req.query.status || 'PENDING').toUpperCase();
  const settlements = status === 'APPROVED'
    ? overview.recentApprovedSettlements
    : status === 'ALL'
      ? [...overview.pendingSettlements, ...overview.recentApprovedSettlements]
      : overview.pendingSettlements;
  return { settlements };
}));
async function notifyPartnerFinanceUpdate(partnerId, title, body, extra = {}) {
  try {
    const user = await findUserByIdOrIdentifier(String(partnerId)).catch(() => null);
    const targets = [String(partnerId), user?._id?.toString(), user?.customId].filter(Boolean);
    broadcastToUsers(targets, {
      type: 'FINANCE_BALANCE_UPDATED',
      partnerId: String(partnerId),
      ...extra,
      at: new Date().toISOString(),
    });
    const recipientId = user?._id?.toString() || String(partnerId);
    await createAndDispatchNotification({
      recipientId,
      eventId: `evt_fin_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      type: 'COMMISSION_PAYMENT_UPDATE',
      priority: 'IMPORTANT',
      title,
      body,
    }).catch(() => {});
  } catch (err) {
    console.warn('[Finance Notify] Warning:', err.message);
  }
}

app.post('/api/admin/finance/settlements/:settlementId/review', authRequired, requireRoles('admin'), financeRoute(async req => {
  const settlement = await financeService.reviewSettlement(req.params.settlementId, {
    action: req.body?.action,
    adminId: req.auth.sub,
    reason: req.body?.reason,
    partnerId: req.body?.partnerId,
    confirmedAmount: req.body?.confirmedAmount ?? req.body?.verifiedAmount,
    idempotent: Boolean(req.body?.idempotent),
  });
  if (settlement?.partnerId && !settlement?.alreadyConfirmed) {
    const approved = String(req.body?.action || '').toUpperCase() === 'APPROVE';
    await notifyPartnerFinanceUpdate(
      settlement.partnerId,
      approved ? 'Commission Payment Verified' : 'Commission Claim Rejected',
      approved
        ? `Admin verified your payment of ₹${settlement.verifiedAmount || settlement.amount} (UTR: ${settlement.utrReference}).`
        : `Your payment claim (${settlement.utrReference}) was rejected: ${settlement.rejectionReason || 'Check details'}`,
      { settlementId: settlement.settlementId, status: settlement.status }
    );
  }
  return {
    settlement,
    alreadyConfirmed: Boolean(settlement?.alreadyConfirmed),
    cleanupWarning: settlement?.cleanupWarning || null,
  };
}));

app.post('/api/admin/finance/partners/:partnerId/settlements/:settlementId/confirm', authRequired, requireRoles('admin'), financeRoute(async req => {
  const settlement = await financeService.reviewSettlement(req.params.settlementId, {
    action: 'APPROVE',
    adminId: req.auth.sub,
    partnerId: req.params.partnerId,
    confirmedAmount: req.body?.confirmedAmount ?? req.body?.verifiedAmount,
    idempotent: true,
  });
  if (settlement?.partnerId && !settlement?.alreadyConfirmed) {
    await notifyPartnerFinanceUpdate(
      settlement.partnerId,
      'Commission Payment Verified',
      `Admin verified your payment of ₹${settlement.verifiedAmount || settlement.amount} (UTR: ${settlement.utrReference}).`,
      { settlementId: settlement.settlementId, status: settlement.status }
    );
  }
  return {
    success: true,
    settlement,
    alreadyConfirmed: Boolean(settlement?.alreadyConfirmed),
    cleanupWarning: settlement?.cleanupWarning || null,
  };
}));

app.post('/api/admin/finance/partners/:partnerId/settlements/:settlementId/reject', authRequired, requireRoles('admin'), financeRoute(async req => {
  const settlement = await financeService.reviewSettlement(req.params.settlementId, {
    action: 'REJECT',
    adminId: req.auth.sub,
    reason: req.body?.reason,
    partnerId: req.params.partnerId,
  });
  if (settlement?.partnerId) {
    await notifyPartnerFinanceUpdate(
      settlement.partnerId,
      'Commission Claim Rejected',
      `Your payment claim (${settlement.utrReference}) was rejected: ${settlement.rejectionReason || 'Check details'}`,
      { settlementId: settlement.settlementId, status: settlement.status }
    );
  }
  return { success: true, settlement };
}));

app.delete('/api/admin/finance/partners/:partnerId/settlements/:settlementId/proof', authRequired, requireRoles('admin'), financeRoute(async req => {
  const settlement = await financeService.deleteSettlementProof(req.params.settlementId, {
    adminId: req.auth.sub,
    partnerId: req.params.partnerId,
  });
  return {
    success: true,
    settlement,
    alreadyDeleted: Boolean(settlement?.alreadyDeleted),
    message: 'Screenshot deleted successfully – Cloudinary storage released.',
  };
}));
app.get('/api/admin/finance/commission', authRequired, requireRoles('admin'), financeRoute(async () => ({
  commission: await financeService.getActiveCommissionConfig(new Date(), { bootstrap: false }),
})));
app.post('/api/admin/finance/commission', authRequired, requireRoles('admin'), financeRoute(async req => ({
  commission: await financeService.setCommissionConfig({
    ...req.body,
    adminId: req.auth.sub,
  }),
})));
app.post('/api/admin/finance/adjustments', authRequired, requireRoles('admin'), financeRoute(async req => {
  const adjustment = await financeService.createCommissionWaiverOrAdjustment({
    partnerId: req.body?.partnerId,
    type: req.body?.type,
    amount: req.body?.amount,
    reason: req.body?.reason,
    reference: req.body?.reference,
    adminId: req.auth.sub,
    idempotencyKey: req.body?.idempotencyKey,
  });
  await notifyPartnerFinanceUpdate(
    adjustment.partnerId,
    `Finance ${adjustment.type} Applied`,
    `Admin recorded a ${adjustment.type} of ₹${adjustment.amount}: ${adjustment.reason}.`,
    { adjustmentId: adjustment.adjustmentId }
  );
  return { success: true, adjustment };
}));
app.post('/api/admin/finance/reconcile', authRequired, requireRoles('admin'), financeRoute(async () => ({
  result: await financeService.reconcileFinanceDatabase({ BookingModel: Booking, PaymentModel: Payment }),
})));

async function resolveAuthenticatedPartnerFinanceId(req) {
  const authSub = String(req.auth?.sub || '').trim();
  if (!authSub) {
    const err = new Error('Partner identity is required.');
    err.status = 401;
    throw err;
  }
  const user = await findUserByIdOrIdentifier(authSub).catch(() => null);
  const candidates = [authSub];
  if (user?.customId && String(user.customId).trim() !== authSub) {
    candidates.push(String(user.customId).trim());
  }
  const { getFinanceConnection } = require('./src/financeDb');
  const { getFinanceModels } = require('./src/models/financeModels');
  const { PartnerFinancialAccount } = getFinanceModels(getFinanceConnection());
  const existing = await PartnerFinancialAccount.findOne({ partnerId: { $in: candidates } })
    .select('partnerId')
    .lean();
  return existing?.partnerId || authSub;
}

app.get('/api/partner/finance/summary', authRequired, requireRoles('worker', 'partner'), financeRoute(async req => {
  const partnerId = await resolveAuthenticatedPartnerFinanceId(req);
  return financeService.getPartnerFinancialSummary(partnerId);
}));

app.get('/api/partner/finance/history', authRequired, requireRoles('worker', 'partner'), financeRoute(async req => {
  const { page, limit, startDate, endDate, section } = req.query;

  const allowedSections = ['transactions', 'settlements', 'ledger'];
  const sectionStr = section ? String(section).trim() : undefined;
  if (sectionStr && !allowedSections.includes(sectionStr)) {
    const err = new Error('Invalid section parameter.');
    err.status = 400;
    err.code = 'INVALID_SECTION';
    throw err;
  }

  let pageNum = 1;
  if (page !== undefined && String(page).trim() !== '') {
    if (!/^\d+$/.test(String(page).trim()) || Number(page) < 1) {
      const err = new Error('Invalid page parameter. Must be a positive integer.');
      err.status = 400;
      err.code = 'INVALID_PAGINATION';
      throw err;
    }
    pageNum = Number(page);
  }

  let limitNum = 20;
  if (limit !== undefined && String(limit).trim() !== '') {
    if (!/^\d+$/.test(String(limit).trim()) || Number(limit) < 1 || Number(limit) > 100) {
      const err = new Error('Invalid limit parameter. Must be an integer between 1 and 100.');
      err.status = 400;
      err.code = 'INVALID_PAGINATION';
      throw err;
    }
    limitNum = Number(limit);
  }

  if (startDate !== undefined && String(startDate).trim() !== '' && Number.isNaN(Date.parse(String(startDate)))) {
    const err = new Error('Invalid startDate parameter.');
    err.status = 400;
    err.code = 'INVALID_DATE_FILTER';
    throw err;
  }
  if (endDate !== undefined && String(endDate).trim() !== '' && Number.isNaN(Date.parse(String(endDate)))) {
    const err = new Error('Invalid endDate parameter.');
    err.status = 400;
    err.code = 'INVALID_DATE_FILTER';
    throw err;
  }

  const partnerId = await resolveAuthenticatedPartnerFinanceId(req);
  return financeService.getPartnerFinancialHistory(partnerId, {
    page: pageNum,
    limit: limitNum,
    startDate: startDate ? String(startDate).trim() : undefined,
    endDate: endDate ? String(endDate).trim() : undefined,
    section: sectionStr,
  });
}));

const multer = require('multer');
const paymentProofMulter = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

function hasValidImageMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  // WEBP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

app.post(
  '/api/partner/finance/settlements/upload-proof',
  authRequired,
  requireRoles('worker', 'partner'),
  (req, res, next) => {
    paymentProofMulter.single('screenshot')(req, res, err => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'Screenshot file size must be 8 MB or less.', code: 'FILE_TOO_LARGE' });
        }
        return res.status(400).json({ error: err.message || 'Invalid multipart image upload.' });
      }
      return next();
    });
  },
  financeRoute(async req => {
    const partnerId = await resolveAuthenticatedPartnerFinanceId(req);
    const file = req.file;
    if (!file || !file.buffer || file.buffer.length === 0) {
      const err = new Error('Payment screenshot image file is required.');
      err.status = 400;
      err.code = 'MISSING_SCREENSHOT_FILE';
      throw err;
    }
    const mime = String(file.mimetype || '').toLowerCase();
    const validMime = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(mime);
    const magicExt = hasValidImageMagicBytes(file.buffer);
    if (!validMime || !magicExt) {
      const err = new Error('Invalid image file. Only genuine JPG, PNG, or WEBP screenshots are supported.');
      err.status = 400;
      err.code = 'INVALID_IMAGE_TYPE';
      throw err;
    }
    const safePartner = String(partnerId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const uploaded = await cloudinaryService.uploadPaymentProof(file.buffer, {
      public_id: `proof_${safePartner}_${Date.now()}`,
    });
    return {
      success: true,
      secureUrl: uploaded.secure_url,
      publicId: uploaded.public_id,
      resourceType: uploaded.resource_type || 'image',
      tempProofUrl: uploaded.secure_url,
    };
  })
);

app.post('/api/partner/finance/settlements', authRequired, requireRoles('worker', 'partner'), financeRoute(async req => {
  const partnerId = await resolveAuthenticatedPartnerFinanceId(req);
  const workerUser = await findUserByIdOrIdentifier(String(req.auth?.sub || '')).catch(() => null);
  const partnerName = workerUser?.name || req.auth?.name || partnerId;
  const settlement = await financeService.submitPartnerSettlement(partnerId, {
    amount: req.body?.amount,
    paymentMethod: req.body?.paymentMethod,
    utrReference: req.body?.utrReference,
    paymentProofUrl: req.body?.paymentProofUrl,
    cloudinaryPublicId: req.body?.cloudinaryPublicId,
    cloudinaryResourceType: req.body?.cloudinaryResourceType,
    paymentDate: req.body?.paymentDate,
    notes: req.body?.notes,
    idempotencyKey: req.body?.idempotencyKey,
  });

  // Notify Admins immediately via WebSocket & push/notification feed
  try {
    broadcastToAdmins({
      type: 'COMMISSION_CLAIM_SUBMITTED',
      settlementId: settlement.settlementId,
      partnerId,
      partnerName,
      amount: settlement.amount,
      utrReference: settlement.utrReference,
      notes: settlement.notes,
      submittedAt: settlement.submittedAt,
    });
    const admins = await User.find({ role: 'admin' }).select('_id customId').lean();
    const seenAdmins = new Set();
    for (const adm of admins) {
      const targetId = adm.customId || String(adm._id);
      if (!targetId || seenAdmins.has(targetId)) continue;
      seenAdmins.add(targetId);
      await createAndDispatchNotification({
        recipientId: targetId,
        eventId: `evt_comm_claim_${settlement.settlementId}_${targetId}`,
        type: 'COMMISSION_CLAIM_SUBMITTED',
        priority: 'IMPORTANT',
        title: `Commission Payment Claim: ₹${settlement.amount}`,
        body: `${partnerName} submitted UTR ${settlement.utrReference} (${settlement.notes || 'Pending verification'})`,
        data: {
          settlementId: settlement.settlementId,
          partnerId,
          amount: String(settlement.amount),
          utrReference: settlement.utrReference,
        },
      }).catch(() => {});
    }
  } catch (notifyErr) {
    console.warn('[Commission Claim Admin Notify Warning]:', notifyErr.message);
  }

  return { success: true, settlement };
}));

app.get('/api/partner/finance/settlements/:settlementId/comments', authRequired, requireRoles('worker', 'partner'), financeRoute(async req => {
  const partnerId = await resolveAuthenticatedPartnerFinanceId(req);
  const result = await financeService.getSettlementComments({
    settlementId: req.params.settlementId,
    requesterId: partnerId,
    requesterRole: 'worker',
  });
  return { success: true, ...result };
}));

app.post('/api/partner/finance/settlements/:settlementId/comments', authRequired, requireRoles('worker', 'partner'), financeRoute(async req => {
  const partnerId = await resolveAuthenticatedPartnerFinanceId(req);
  const workerUser = await findUserByIdOrIdentifier(String(req.auth?.sub || '')).catch(() => null);
  const partnerName = workerUser?.name || req.auth?.name || partnerId;
  const result = await financeService.addSettlementComment({
    settlementId: req.params.settlementId,
    authorId: partnerId,
    authorRole: 'worker',
    authorName: partnerName,
    message: req.body?.message,
    attachmentUrl: req.body?.attachmentUrl,
  });

  try {
    broadcastToAdmins({
      type: 'COMMISSION_CLAIM_COMMENT',
      settlementId: result.settlement.settlementId,
      partnerId,
      partnerName,
      comment: result.comment,
    });
    const admins = await User.find({ role: 'admin' }).select('_id customId').lean();
    const seen = new Set();
    for (const adm of admins) {
      const targetId = adm.customId || String(adm._id);
      if (!targetId || seen.has(targetId)) continue;
      seen.add(targetId);
      await createAndDispatchNotification({
        recipientId: targetId,
        eventId: `evt_comm_cmt_${result.comment.commentId}_${targetId}`,
        type: 'COMMISSION_CLAIM_COMMENT',
        priority: 'IMPORTANT',
        title: `Partner Payment Comment (UTR: ${result.settlement.utrReference})`,
        body: `${partnerName}: ${result.comment.message}`,
        data: {
          settlementId: result.settlement.settlementId,
          partnerId,
          commentId: result.comment.commentId,
        },
      }).catch(() => {});
    }
  } catch {}

  return { success: true, ...result };
}));

app.get('/api/admin/finance/settlements/:settlementId/comments', authRequired, requireRoles('admin'), financeRoute(async req => {
  const result = await financeService.getSettlementComments({
    settlementId: req.params.settlementId,
    requesterId: String(req.auth.sub),
    requesterRole: 'admin',
  });
  return { success: true, ...result };
}));

app.post('/api/admin/finance/settlements/:settlementId/comments', authRequired, requireRoles('admin'), financeRoute(async req => {
  const adminUser = await findUserByIdOrIdentifier(String(req.auth?.sub || '')).catch(() => null);
  const adminName = adminUser?.name || req.auth?.name || 'Admin';
  const result = await financeService.addSettlementComment({
    settlementId: req.params.settlementId,
    authorId: String(req.auth.sub),
    authorRole: 'admin',
    authorName: adminName,
    message: req.body?.message,
    attachmentUrl: req.body?.attachmentUrl,
    requestMoreInfo: Boolean(req.body?.requestMoreInfo),
  });
  await notifyPartnerFinanceUpdate(
    result.settlement.partnerId,
    'Admin Replied on Payment Claim',
    `Admin reply (UTR ${result.settlement.utrReference}): ${result.comment.message}`,
    { settlementId: result.settlement.settlementId, status: result.settlement.status }
  );
  return { success: true, ...result };
}));

app.post('/api/partner/finance/commission/payment-order', authRequired, requireRoles('worker', 'partner'), (req, res) => {
  return res.status(410).json({
    error: 'Online Razorpay commission payments have been permanently removed. Please pay via Manual Admin UPI.',
    code: 'RAZORPAY_REMOVED',
  });
});

app.post('/api/partner/finance/commission/verify-payment', authRequired, requireRoles('worker', 'partner'), (req, res) => {
  return res.status(410).json({
    error: 'Online Razorpay commission verification has been permanently removed. Submit your UPI UTR for Admin verification.',
    code: 'RAZORPAY_REMOVED',
  });
});

app.get('/api/partner/finance/commission/payments/:id/status', authRequired, requireRoles('worker', 'partner'), (req, res) => {
  return res.status(410).json({
    error: 'Online Razorpay commission status checks have been permanently removed.',
    code: 'RAZORPAY_REMOVED',
  });
});

app.post('/api/partner/finance/commission/payments/:id/cancel', authRequired, requireRoles('worker', 'partner'), (req, res) => {
  return res.status(410).json({
    error: 'Online Razorpay commission cancellation has been permanently removed.',
    code: 'RAZORPAY_REMOVED',
  });
});

app.get('/api/partner/finance/upi-settings', authRequired, requireRoles('worker', 'partner'), financeRoute(async () => {
  return { upiSettings: await financeService.getPublicUpiSettingsForPartner() };
}));

app.get('/api/partner/finance/commission/payments', authRequired, requireRoles('worker', 'partner'), financeRoute(async req => {
  const partnerId = await resolveAuthenticatedPartnerFinanceId(req);
  return financeService.getPartnerCommissionPaymentsAndHistory(partnerId, {
    page: req.query?.page,
    limit: req.query?.limit,
  });
}));

app.post('/api/partner/finance/commission/dispute', authRequired, requireRoles('worker', 'partner'), financeRoute(async req => {
  const partnerId = await resolveAuthenticatedPartnerFinanceId(req);
  const dispute = await financeService.submitCommissionDispute(partnerId, {
    reason: req.body?.reason,
    settlementId: req.body?.settlementId,
  });
  return { success: true, dispute };
}));

app.get('/api/admin/finance/upi-settings', authRequired, requireRoles('admin'), financeRoute(async () => {
  const [upiSettings, history] = await Promise.all([
    financeService.getAdminUpiSettings(),
    financeService.getAdminUpiChangeHistory(50),
  ]);
  return { upiSettings, history };
}));

app.put('/api/admin/finance/upi-settings', authRequired, requireRoles('admin'), financeRoute(async req => {
  const upiSettings = await financeService.updateAdminUpiSettings({
    upiId: req.body?.upiId,
    payeeName: req.body?.payeeName,
    paymentPhone: req.body?.paymentPhone,
    qrImageUrl: req.body?.qrImageUrl,
    qrImageData: req.body?.qrImageData,
    removeQr: Boolean(req.body?.removeQr),
    instructions: req.body?.instructions,
    paymentDeadlineDays: req.body?.paymentDeadlineDays,
    gracePeriodDays: req.body?.gracePeriodDays,
    isEnabled: req.body?.isEnabled,
    changeReason: req.body?.changeReason,
    adminId: req.auth.sub,
  });
  const history = await financeService.getAdminUpiChangeHistory(50);
  return { success: true, upiSettings, history };
}));

app.get('/api/admin/finance/commission-payments', authRequired, requireRoles('admin'), financeRoute(async req => {
  return financeService.getAdminCommissionPaymentsOverview({
    search: req.query?.search,
    status: req.query?.status,
  });
}));

app.post('/api/admin/finance/commission-payments/record', authRequired, requireRoles('admin'), financeRoute(async req => {
  const result = await financeService.recordAdminCommissionPayment({
    partnerId: req.body?.partnerId,
    partnerName: req.body?.partnerName,
    amount: req.body?.amount,
    paymentMethod: req.body?.paymentMethod || 'UPI',
    utrReference: req.body?.utrReference,
    notes: req.body?.notes,
    settlementId: req.body?.settlementId || null,
    adminId: req.auth.sub,
    idempotencyKey: req.body?.idempotencyKey || null,
  });
  if (!result.idempotentReplay && result.settlement?.partnerId) {
    await notifyPartnerFinanceUpdate(
      result.settlement.partnerId,
      'Commission Payment Recorded',
      `Admin confirmed receipt of ₹${result.settlement.verifiedAmount || result.settlement.amount} (UTR: ${result.settlement.utrReference}). New outstanding: ₹${result.account?.outstandingCommission ?? 0}.`,
      { settlementId: result.settlement.settlementId, outstandingCommission: result.account?.outstandingCommission }
    );
  }
  return { success: true, ...result };
}));

app.post('/api/admin/finance/settlements/:settlementId/request-info', authRequired, requireRoles('admin'), financeRoute(async req => {
  const settlement = await financeService.requestSettlementInfo({
    settlementId: req.params.settlementId,
    message: req.body?.message,
    adminId: req.auth.sub,
  });
  await notifyPartnerFinanceUpdate(
    settlement.partnerId,
    'Additional Payment Info Requested',
    `Admin requested more info for UTR ${settlement.utrReference}: ${settlement.infoRequestMessage}`,
    { settlementId: settlement.settlementId, status: 'INFO_REQUESTED' }
  );
  return { success: true, settlement };
}));

app.post('/api/admin/finance/commission-waiver', authRequired, requireRoles('admin'), financeRoute(async req => {
  const adjustment = await financeService.createCommissionWaiverOrAdjustment({
    partnerId: req.body?.partnerId,
    type: req.body?.type || 'WAIVER',
    amount: req.body?.amount,
    reason: req.body?.reason,
    reference: req.body?.reference,
    adminId: req.auth.sub,
    idempotencyKey: req.body?.idempotencyKey,
  });
  await notifyPartnerFinanceUpdate(
    adjustment.partnerId,
    `Commission ${adjustment.type} Applied`,
    `Admin applied a ${adjustment.type} of ₹${adjustment.amount}: ${adjustment.reason}.`,
    { adjustmentId: adjustment.adjustmentId }
  );
  return { success: true, adjustment };
}));

app.post('/api/admin/finance/partners/:partnerId/ban', authRequired, requireRoles('admin'), financeRoute(async req => {
  const action = String(req.body?.action || '').toUpperCase();
  const reason = String(req.body?.reason || '').trim();
  if (!['BAN', 'UNBAN'].includes(action)) {
    const err = new Error('Action must be BAN or UNBAN.');
    err.status = 400;
    throw err;
  }
  if (action === 'BAN' && reason.length < 4) {
    const err = new Error('A ban reason (at least 4 characters) is required.');
    err.status = 400;
    throw err;
  }
  const user = await findUserByIdOrIdentifier(req.params.partnerId);
  if (!user || !isWorkerRole(user.role)) {
    const err = new Error('Partner not found.');
    err.status = 404;
    throw err;
  }
  const previousStatus = user.status;
  user.status = action === 'BAN' ? 'banned' : 'active';
  user.banReason = action === 'BAN' ? reason : null;
  user.bannedAt = action === 'BAN' ? new Date() : null;
  user.bannedBy = action === 'BAN' ? String(req.auth.sub) : null;
  await user.save();
  userLookupCache.clear();

  await logFinancialAudit(
    action === 'BAN' ? 'ADMIN_PARTNER_BAN' : 'ADMIN_PARTNER_UNBAN',
    user.customId || user._id.toString(),
    req.auth.sub,
    'admin',
    0,
    { previousStatus, newStatus: user.status, reason: user.banReason || reason || 'Admin unban' }
  );

  await notifyPartnerFinanceUpdate(
    user.customId || user._id.toString(),
    action === 'BAN' ? 'Partner Account Banned' : 'Partner Account Unbanned',
    action === 'BAN'
      ? `Your partner account has been banned from accepting new jobs: ${reason}`
      : 'Admin has unbanned your partner account. You can accept jobs again.',
    { accountStatus: user.status, banReason: user.banReason }
  );

  return {
    success: true,
    partner: {
      partnerId: user.customId || user._id.toString(),
      accountStatus: user.status,
      banReason: user.banReason,
      bannedAt: user.bannedAt,
    },
  };
}));

app.post('/api/admin/finance/partners/:partnerId/restriction', authRequired, requireRoles('admin'), financeRoute(async req => {
  const account = await financeService.updatePartnerRestriction({
    partnerId: req.params.partnerId,
    action: req.body?.action,
    reason: req.body?.reason,
    adminId: req.auth.sub,
  });
  await notifyPartnerFinanceUpdate(
    req.params.partnerId,
    account.restrictionStatus === 'COMMISSION_PAYMENT_HOLD' ? 'Job Acceptance Temporarily Restricted' : 'Job Acceptance Restored',
    account.restrictionStatus === 'COMMISSION_PAYMENT_HOLD'
      ? (account.restrictionReason || 'Your account is on temporary commission payment hold.')
      : 'Admin restored your job acceptance access.',
    { restrictionStatus: account.restrictionStatus }
  );
  return { success: true, account };
}));

app.post('/api/admin/finance/check-overdue-holds', authRequired, requireRoles('admin'), financeRoute(async () => {
  return financeService.evaluateOverdueCommissionHolds();
}));

// Requeue only records with evidence of rejection by the retired OneSignal provider.
// The existing outbox identity is preserved, preventing duplicate notifications.
app.post('/api/admin/notifications/outbox/requeue-obsolete-provider', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const requestedLimit = Number(req.body?.limit || 100);
    const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(100, Math.floor(requestedLimit))) : 100;
    const obsoleteProviderEvidence = {
      channel: 'PUSH',
      status: 'DEAD_LETTER',
      type: { $nin: ['INCOMING_CALL', 'CALL_DISMISS'] },
      $or: [
        { 'providerResponse.provider': { $regex: /^onesignal$/i } },
        { lastError: { $regex: /ONESIGNAL_HTTP_ERR|OneSignal Dispatch|idempotency_key is not a valid UUID/i } },
      ],
    };
    const candidates = await NotificationOutbox.find(obsoleteProviderEvidence)
      .sort({ createdAt: 1 }).limit(limit).select('_id').lean();
    let requeued = 0;
    for (const candidate of candidates) {
      const result = await NotificationOutbox.updateOne(
        { _id: candidate._id, ...obsoleteProviderEvidence },
        {
          $set: {
            status: 'PENDING', attempts: 0, nextRetryAt: new Date(), lockedBy: null, lockedAt: null,
            lastError: 'Requeued after obsolete OneSignal provider failure; dispatch via direct FCM.',
            providerResponse: { provider: 'fcm', requeuedFrom: 'onesignal', requeuedAt: new Date() },
          },
          $unset: { providerMessageId: '', providerAcceptedAt: '', deliveredAt: '' },
        }
      );
      requeued += result.modifiedCount || 0;
    }
    if (requeued) setImmediate(processOutboxQueue);
    return res.json({ requeued, scanned: candidates.length, limit, provider: 'fcm' });
  } catch (err) {
    console.error('[Outbox Requeue Error]:', err);
    return res.status(500).json({ error: 'Could not requeue obsolete-provider notifications.', code: 'OUTBOX_REQUEUE_FAILED' });
  }
});

// 2. Live Operations Monitor (Parallelized Booking & Worker Queries)
app.get('/api/admin/live-ops', authRequired, requireRoles('admin'), async (req, res) => {
  const [activeBookings, allWorkers] = await Promise.all([
    Booking.find({
      status: {
        $in: CANONICAL_ACTIVE_STATUS_VARIANTS,
      },
    })
      .sort({ createdAt: -1 })
      .lean(),
    User.find({ role: { $in: CANONICAL_WORKER_ROLES } })
      .select('customId _id name phone employeeId services serviceArea ratingAvg status online')
      .lean(),
  ]);

  const onlineWorkers = allWorkers.filter(w => w.online);

  const travellingWorkers = activeBookings.filter(b => {
    const s = normalizeState(b.status);
    return s === BOOKING_STATES.TRAVELLING;
  }).length;

  const arrivedWorkers = activeBookings.filter(b => {
    const s = normalizeState(b.status);
    return s === BOOKING_STATES.ARRIVED || s === BOOKING_STATES.ENTERED_HOME;
  }).length;

  const inProgressJobs = activeBookings.filter(b => {
    const s = normalizeState(b.status);
    return s === BOOKING_STATES.WORK_STARTED;
  }).length;

  const unassignedJobs = activeBookings.filter(b => {
    const s = normalizeState(b.status);
    return !b.providerId || s === BOOKING_STATES.PENDING || s === BOOKING_STATES.CONFIRMED || s === BOOKING_STATES.WORKER_ASSIGNED;
  }).length;

  const problemBookings = activeBookings.filter(b => {
    const ageMinutes = (Date.now() - new Date(b.createdAt).getTime()) / 60000;
    return (!b.providerId && ageMinutes > 15) || b.status === 'CANCELLED';
  });

  return res.json({
    summary: {
      totalActive: activeBookings.length,
      onlineWorkers: onlineWorkers.length,
      travellingWorkers,
      arrivedWorkers,
      inProgressJobs,
      unassignedJobs,
      problemCount: problemBookings.length,
    },
    activeBookings: activeBookings.map(b => formatBooking(b, 'admin')),
    problemBookings: problemBookings.map(b => formatBooking(b, 'admin')),
    onlineWorkers: onlineWorkers.map(w => ({
      id: w.customId || w._id.toString(),
      name: w.name,
      phone: w.phone,
      employeeId: w.employeeId,
      services: w.services || [],
    approvedServices: w.approvedServices || [],
    approvedCategories: w.approvedCategories || [],
    categorySkills: w.categorySkills || [],
    skillsManaged: Boolean(w.skillsManaged),
      serviceArea: w.serviceArea || 'Bengaluru',
      ratingAvg: typeof w.ratingAvg === 'number' ? w.ratingAvg : null,
      status: w.status,
      online: true,
      currentJobId: activeBookings.find(b => b.providerId === (w.customId || w._id.toString()))?.customId || null,
    })),
  });
});

// 3. Worker Management & KYC Lifecycle
app.get('/api/admin/workers', authRequired, requireRoles('admin'), async (req, res) => {
  const { status, kycStatus, service, search, page = 1, limit = 50 } = req.query;
  let query = { role: { $in: CANONICAL_WORKER_ROLES } };

  if (status && status !== 'all') {
    if (status === 'online') query.online = true;
    else if (status === 'offline') query.online = false;
    else query.status = status;
  }

  if (kycStatus && kycStatus !== 'all') {
    query.kycStatus = new RegExp(`^${escapeRegex(String(kycStatus).trim().slice(0, 100))}$`, 'i');
  }

  if (service && service !== 'all') {
    query.services = { $in: [service] };
  }

  if (search) {
    const q = escapeRegex(String(search).trim().slice(0, 100));
    query.$or = [
      { name: new RegExp(q, 'i') },
      { email: new RegExp(q, 'i') },
      { phone: new RegExp(q, 'i') },
      { employeeId: new RegExp(q, 'i') },
    ];
  }

  const pageNum = Math.max(1, parseInt(page));
  const limitNum = Math.max(1, parseInt(limit));
  const total = await User.countDocuments(query);

  const workers = await User.find(query)
    .sort({ createdAt: -1 })
    .skip((pageNum - 1) * limitNum)
    .limit(limitNum)
    .lean();

  const formatted = await Promise.all(
    workers.map(async w => {
      const completedQuery = buildWorkerBookingQuery(w, {
        status: { $in: CANONICAL_COMPLETED_STATUSES },
      });
      const completedCount = await Booking.countDocuments(completedQuery);

      const ratedBookings = await Booking.find(
        buildWorkerBookingQuery(w, { rating: { $exists: true, $ne: null, $gt: 0 } })
      ).lean();
      const liveRatingCount = ratedBookings.length;
      const liveRatingAvg = liveRatingCount > 0
        ? Number((ratedBookings.reduce((sum, b) => sum + Number(b.rating), 0) / liveRatingCount).toFixed(1))
        : (w.ratingCount > 0 ? Number(w.ratingAvg).toFixed(1) : null);

      return {
        id: w.customId || w._id.toString(),
        _id: w._id.toString(),
        name: w.name,
        email: w.email,
        phone: w.phone,
        employeeId: w.employeeId,
        role: w.role,
        status: w.status,
        kycStatus: w.kycStatus || 'pending',
        services: w.services || [],
    approvedServices: w.approvedServices || [],
    approvedCategories: w.approvedCategories || [],
    categorySkills: w.categorySkills || [],
    skillsManaged: Boolean(w.skillsManaged),
        serviceArea: w.serviceArea || 'Bengaluru',
        serviceRadiusKm: w.serviceRadiusKm || 15,
        ratingAvg: liveRatingAvg ? Number(liveRatingAvg) : null,
        ratingCount: liveRatingCount || w.ratingCount || 0,
        online: Boolean(w.online),
        todayEarnings: w.todayEarnings || 0,
        walletBalance: w.walletBalance || 0,
        completedJobsCount: completedCount,
        createdAt: w.createdAt ? w.createdAt.toISOString() : new Date().toISOString(),
      };
    })
  );

  return res.json({
    workers: formatted,
    pagination: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) || 1 },
  });
});

app.post('/api/admin/workers', authRequired, requireRoles('admin'), async (req, res) => {
  const { name, email, phone, employeeId, password, services, serviceArea, serviceRadiusKm } = req.body;
  if (!name || !email || !password || !employeeId) {
    return res.status(400).json({ error: 'Name, Email, Employee ID, and Password are required.' });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const normalizedPhone = phone ? normalizeIndianPhoneNumber(phone) : null;
  const normalizedEmpId = employeeId.trim().toUpperCase();

  const customId = `usr_work_${Date.now()}`;
  const rawUsername = (normalizedEmpId || customId).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const usernameCandidate = rawUsername.length >= 3 ? rawUsername : `work_${rawUsername}_${Date.now().toString().slice(-4)}`;

  // Parallelize duplicate credential queries and CPU-intensive bcrypt hashing concurrently
  const [existingEmail, existingPhone, existingEmpId, existingUsername, passwordHash] = await Promise.all([
    User.findOne({ email: normalizedEmail }).select('_id email').lean(),
    normalizedPhone ? User.findOne({ phone: normalizedPhone }).select('_id phone').lean() : null,
    User.findOne({ employeeId: normalizedEmpId }).select('_id employeeId').lean(),
    User.findOne({ username: usernameCandidate }).select('_id username').lean(),
    bcrypt.hash(password, 10),
  ]);

  if (existingEmail) {
    return res.status(409).json({
      error: 'An account with this email already exists. Please sign in or recover your account.',
      code: 'DUPLICATE_EMAIL',
      field: 'email',
    });
  }

  if (existingPhone) {
    return res.status(409).json({
      error: 'An account with this phone number already exists. Please sign in or recover your account.',
      code: 'DUPLICATE_PHONE',
      field: 'phone',
    });
  }

  if (existingEmpId) {
    return res.status(409).json({
      error: 'A technician or partner with this Employee ID is already registered.',
      code: 'DUPLICATE_EMPLOYEE_ID',
      field: 'employeeId',
    });
  }

  // Automatic unique username generation without collision
  let username = usernameCandidate;
  if (existingUsername) {
    username = `${rawUsername}_${Date.now().toString().slice(-4)}`;
  }

  let worker;
  try {
    worker = await User.create({
      customId,
      username,
      employeeId: normalizedEmpId,
      passwordHash,
      role: 'worker',
      status: 'active',
      kycStatus: 'pending',
      services: Array.isArray(services) && services.length ? services : [],
      approvedServices: Array.isArray(services) && services.length ? services : [],
      approvedCategories: Array.isArray(req.body.approvedCategories) ? req.body.approvedCategories : [],
      skillsManaged: true,
      serviceArea: serviceArea || 'Cantonment, Thillai Nagar, Tiruchirappalli (Trichy)',
      serviceRadiusKm: Number(serviceRadiusKm) || 15,
      online: true,
      ratingAvg: null,
      ratingCount: 0,
      todayEarnings: 0,
      walletBalance: 0,
    });
  } catch (createErr) {
    if (createErr.code === 11000 || (createErr.message && createErr.message.includes('E11000'))) {
      const keyPattern = createErr.keyPattern || {};
      const msg = createErr.message || '';
      const indexMatch = msg.match(/index:\s+([a-zA-Z0-9_]+)/);
      const indexName = indexMatch ? indexMatch[1] : '';

      if (keyPattern.email || indexName.startsWith('email') || /index:\s*email/i.test(msg)) {
        return res.status(409).json({
          success: false,
          error: 'An account with this email already exists. Please sign in or recover your account.',
          message: 'An account with this email already exists. Please sign in or recover your account.',
          code: 'DUPLICATE_EMAIL',
          field: 'email',
        });
      }
      if (keyPattern.phone || indexName.startsWith('phone') || /index:\s*phone/i.test(msg)) {
        return res.status(409).json({
          success: false,
          error: 'An account with this phone number already exists. Please sign in or recover your account.',
          message: 'An account with this phone number already exists. Please sign in or recover your account.',
          code: 'DUPLICATE_PHONE',
          field: 'phone',
        });
      }
      if (keyPattern.employeeId || indexName.startsWith('employeeId') || /index:\s*employeeId/i.test(msg)) {
        return res.status(409).json({
          success: false,
          error: 'A technician or partner with this Employee ID is already registered.',
          message: 'A technician or partner with this Employee ID is already registered.',
          code: 'DUPLICATE_EMPLOYEE_ID',
          field: 'employeeId',
        });
      }
      if (keyPattern.username || indexName.startsWith('username') || /index:\s*username/i.test(msg)) {
        return res.status(409).json({
          success: false,
          error: 'A technician or partner with this Employee ID or username is already registered.',
          message: 'A technician or partner with this Employee ID or username is already registered.',
          code: 'DUPLICATE_USERNAME',
          field: 'username',
        });
      }
      const collidedField = Object.keys(keyPattern)[0] || 'credentials';
      return res.status(409).json({
        success: false,
        error: `A worker with this ${collidedField} already exists.`,
        message: `A worker with this ${collidedField} already exists.`,
        code: 'DUPLICATE_ACCOUNT',
        field: collidedField,
      });
    }
    console.error('[Admin Worker Provisioning Error]:', createErr);
    return res.status(createErr.status || 500).json({
      success: false,
      error: createErr.message || 'Unable to provision partner. Please try again.',
      message: createErr.message || 'Unable to provision partner. Please try again.',
      code: createErr.code || 'WORKER_PROVISIONING_ERROR',
      field: null,
    });
  }

  logFinancialAudit('ADMIN_WORKER_PROVISIONED', worker.customId, req.auth.sub, 'admin', 0, {
    name: worker.name,
    email: worker.email,
    employeeId: worker.employeeId,
    services: worker.services,
  }).catch(err => console.error('[AuditLog Error]', err));

  return res.status(201).json({
    success: true,
    worker: {
      id: worker._id.toString(),
      _id: worker._id.toString(),
      customId: worker.customId,
      username: worker.username,
      name: worker.name,
      email: worker.email,
      phone: worker.phone,
      employeeId: worker.employeeId,
      services: worker.services,
      role: 'worker',
      status: 'active',
      kycStatus: worker.kycStatus,
    },
  });
});

app.get('/api/admin/workers/:id', authRequired, requireRoles('admin'), async (req, res) => {
  const worker = await findUserByIdOrIdentifier(req.params.id);
  if (!worker || !isWorkerRole(worker.role)) return res.status(404).json({ error: 'Worker not found.' });

  const workerQuery = buildWorkerBookingQuery(worker);
  const recentBookings = await Booking.find(workerQuery)
    .sort({ createdAt: -1 })
    .limit(15)
    .lean();

  const completedCount = await Booking.countDocuments(
    buildWorkerBookingQuery(worker, { status: { $in: CANONICAL_COMPLETED_STATUSES } })
  );

  const ratedBookings = await Booking.find(
    buildWorkerBookingQuery(worker, { rating: { $exists: true, $ne: null, $gt: 0 } })
  ).lean();
  const liveRatingCount = ratedBookings.length;
  const liveRatingAvg = liveRatingCount > 0
    ? Number((ratedBookings.reduce((sum, b) => sum + Number(b.rating), 0) / liveRatingCount).toFixed(1))
    : (worker.ratingCount > 0 ? Number(worker.ratingAvg).toFixed(1) : null);

  return res.json({
    worker: {
      id: worker.customId || worker._id.toString(),
      name: worker.name,
      email: worker.email,
      phone: worker.phone,
      employeeId: worker.employeeId,
      status: worker.status,
      kycStatus: worker.kycStatus || 'pending',
      services: worker.services || [],
      serviceArea: worker.serviceArea || 'Bengaluru',
      serviceRadiusKm: worker.serviceRadiusKm || 15,
      ratingAvg: liveRatingAvg ? Number(liveRatingAvg) : null,
      ratingCount: liveRatingCount || worker.ratingCount || 0,
      online: Boolean(worker.online),
      walletBalance: worker.walletBalance || 0,
      todayEarnings: worker.todayEarnings || 0,
      completedJobsCount: completedCount,
      recentBookings: recentBookings.map(formatBooking),
      kycDocuments: [
        { type: 'Aadhaar Card', status: worker.kycStatus === 'approved' ? 'Verified' : 'Submitted', documentId: `DOC-AADHAAR-${worker.employeeId || '8801'}` },
        { type: 'Trade Certificate / License', status: worker.kycStatus === 'approved' ? 'Verified' : 'Submitted', documentId: `DOC-LIC-${worker.employeeId || '8801'}` },
        { type: 'Police Verification Record', status: worker.kycStatus === 'approved' ? 'Verified' : 'Submitted', documentId: `DOC-POLICE-CLR` },
      ],
    },
  });
});

// KYC Action (Approve / Reject / Request Correction)
app.patch('/api/admin/workers/:id/kyc', authRequired, requireRoles('admin'), async (req, res) => {
  const { status, notes } = req.body;
  if (!status) return res.status(400).json({ error: 'KYC status is required (approved, rejected, needs_review).' });

  const worker = await findUserByIdOrIdentifier(req.params.id);
  if (!worker || !isWorkerRole(worker.role)) return res.status(404).json({ error: 'Worker not found.' });

  const prevStatus = worker.kycStatus;
  worker.kycStatus = status;
  await worker.save();

  await logFinancialAudit('ADMIN_KYC_UPDATE', worker.customId || worker._id.toString(), req.auth.sub, 'admin', 0, {
    workerName: worker.name,
    previousKyc: prevStatus,
    newKyc: status,
    notes: notes || `KYC status marked as ${status} by admin`,
  });

  await createAndDispatchNotification({
    recipientId: worker.customId || worker._id.toString(),
    eventId: `evt_kyc_${worker.customId}_${status}_${Date.now()}`,
    type: 'KYC_STATUS_UPDATED',
    priority: 'IMPORTANT',
    title: status === 'approved' ? 'KYC Verification Approved!' : 'KYC Verification Update',
    body: status === 'approved'
      ? 'Congratulations! Your KYC documents have been approved. You are now verified to accept service jobs.'
      : `Your KYC status is now: ${status}. Notes: ${notes || 'Please check with support.'}`,
  });

  return res.json({ success: true, worker });
});

// ── Worker Specializations & Service Areas ────────────────────────────
async function handleAdminWorkerServicesUpdate(req, res) {
  const { services, approvedCategories, categorySkills, serviceArea, serviceRadiusKm } = req.body;
  userLookupCache.clear();
  workerCandidateCache.clear();
  const worker = await findUserByIdOrIdentifier(req.params.id);
  if (!worker || !isWorkerRole(worker.role)) return res.status(404).json({ error: 'Worker not found.' });

  if (Array.isArray(categorySkills)) {
    const normalizedSkills = categorySkills
      .filter(s => s && s.categoryName)
      .map(s => ({
        categoryId: s.categoryId || null,
        categoryName: String(s.categoryName).trim(),
        active: s.active !== false,
        approved: Boolean(s.approved),
        services: Array.isArray(s.services) ? s.services.map(x => String(x).trim()).filter(Boolean) : [],
        approvedAt: s.approved ? (s.approvedAt || new Date()) : null,
        approvedBy: s.approved ? (s.approvedBy || req.auth.sub) : null,
      }));
    worker.categorySkills = normalizedSkills;
    const activeApproved = normalizedSkills.filter(s => s.approved && s.active);
    worker.approvedCategories = activeApproved.map(s => s.categoryName);
    worker.approvedServices = Array.from(new Set(activeApproved.flatMap(s => s.services)));
    worker.services = Array.from(new Set(normalizedSkills.flatMap(s => s.services)));
    worker.pendingServices = normalizedSkills.filter(s => !s.approved).map(s => s.categoryName);
    worker.skillsManaged = true;
  } else {
    if (Array.isArray(services)) {
      worker.services = services;
      worker.approvedServices = services;
      worker.pendingServices = [];
      worker.skillsManaged = true;
    }
    if (Array.isArray(approvedCategories)) {
      worker.approvedCategories = approvedCategories.map(c => String(c).trim()).filter(Boolean);
      worker.skillsManaged = true;
    }
  }
  if (serviceArea) worker.serviceArea = serviceArea;
  if (serviceRadiusKm) worker.serviceRadiusKm = Number(serviceRadiusKm);
  await worker.save();
  userLookupCache.clear();
  workerCandidateCache.clear();

  await logFinancialAudit('ADMIN_WORKER_SPECIALIZATIONS_UPDATE', worker.customId || worker._id.toString(), req.auth.sub, 'admin', 0, {
    workerName: worker.name,
    services: worker.services,
    approvedServices: worker.approvedServices,
    approvedCategories: worker.approvedCategories,
    serviceArea: worker.serviceArea,
    serviceRadiusKm: worker.serviceRadiusKm,
  });

  return res.json({ success: true, worker });
}

app.patch('/api/admin/workers/:id/services', authRequired, requireRoles('admin'), handleAdminWorkerServicesUpdate);
app.patch('/api/admin/workers/:id/specializations', authRequired, requireRoles('admin'), handleAdminWorkerServicesUpdate);
app.patch('/api/admin/workers/:id/skills', authRequired, requireRoles('admin'), handleAdminWorkerServicesUpdate);

app.get('/api/admin/workers/:id/skills', authRequired, requireRoles('admin'), async (req, res) => {
  const worker = await findUserByIdOrIdentifier(req.params.id);
  if (!worker || !isWorkerRole(worker.role)) return res.status(404).json({ error: 'Worker not found.' });
  const [categories, services] = await Promise.all([
    Category.find({ active: { $ne: false } }).sort({ sortOrder: 1, name: 1 }).lean(),
    Service.find({ active: { $ne: false } }).sort({ displayOrder: 1, name: 1 }).lean(),
  ]);
  return res.json({
    workerId: worker.customId || worker._id.toString(),
    skillsManaged: Boolean(worker.skillsManaged),
    approvedCategories: worker.approvedCategories || [],
    approvedServices: worker.approvedServices || [],
    pendingServices: worker.pendingServices || [],
    categorySkills: worker.categorySkills || [],
    catalog: categories.map(cat => ({
      categoryId: cat._id.toString(),
      categoryName: cat.name,
      services: services.filter(s => s.category === cat.name).map(s => ({ id: s.customId || s._id.toString(), name: s.name })),
    })),
  });
});

// Approve Pending Worker Specializations
app.patch('/api/admin/workers/:id/services/approve', authRequired, requireRoles('admin'), async (req, res) => {
  const { servicesToApprove } = req.body;
  userLookupCache.clear();
  const worker = await findUserByIdOrIdentifier(req.params.id);
  if (!worker || !isWorkerRole(worker.role)) return res.status(404).json({ error: 'Worker not found.' });

  const toApprove = Array.isArray(servicesToApprove) && servicesToApprove.length > 0
    ? servicesToApprove
    : (worker.pendingServices || []);

  const approvedSet = new Set(worker.approvedServices || []);
  const allServicesSet = new Set(worker.services || []);
  for (const s of toApprove) {
    approvedSet.add(s);
    allServicesSet.add(s);
  }

  worker.approvedServices = Array.from(approvedSet);
  worker.services = Array.from(allServicesSet);
  worker.pendingServices = (worker.pendingServices || []).filter(s => !approvedSet.has(s));
  worker.skillsManaged = true;
  await worker.save();
  userLookupCache.clear();
  workerCandidateCache.clear();

  await logFinancialAudit('ADMIN_WORKER_SERVICES_APPROVED', worker.customId || worker._id.toString(), req.auth.sub, 'admin', 0, {
    workerName: worker.name,
    approved: toApprove,
    allApprovedServices: worker.approvedServices,
  });

  return res.json({ success: true, worker });
});

// Worker Status (Active / Suspended)
app.patch('/api/admin/workers/:id/status', authRequired, requireRoles('admin'), async (req, res) => {
  userLookupCache.clear();
  const user = await findUserByIdOrIdentifier(req.params.id);
  if (!user || !isWorkerRole(user.role)) return res.status(404).json({ error: 'Worker not found.' });

  const prev = user.status;
  user.status = req.body.status || user.status;
  await user.save();
  userLookupCache.clear();
  workerCandidateCache.clear();

  await logFinancialAudit('ADMIN_WORKER_STATUS_UPDATE', user.customId || user._id.toString(), req.auth.sub, 'admin', 0, {
    workerName: user.name,
    previousStatus: prev,
    newStatus: user.status,
  });

  return res.json({ success: true, worker: user });
});

// Helper: Format Worker Profile for Admin
function formatWorkerProfile(w) {
  return {
    id: w.customId || w._id.toString(),
    _id: w._id.toString(),
    customId: w.customId || w._id.toString(),
    name: w.name,
    email: w.email,
    phone: w.phone,
    employeeId: w.employeeId,
    role: w.role,
    status: w.status,
    kycStatus: w.kycStatus || 'pending',
    services: w.services || [],
    approvedServices: w.approvedServices || [],
    approvedCategories: w.approvedCategories || [],
    categorySkills: w.categorySkills || [],
    skillsManaged: Boolean(w.skillsManaged),
    serviceArea: w.serviceArea || 'Bengaluru',
    serviceRadiusKm: w.serviceRadiusKm || 15,
    ratingAvg: typeof w.ratingAvg === 'number' ? w.ratingAvg : null,
    ratingCount: w.ratingCount || 0,
    online: Boolean(w.online),
    todayEarnings: w.todayEarnings || 0,
    walletBalance: w.walletBalance || 0,
  };
}

// Full Worker Profile Editing from Admin
async function handleAdminWorkerProfileUpdate(req, res) {
  const worker = await findUserByIdOrIdentifier(req.params.id);
  if (!worker || !isWorkerRole(worker.role)) return res.status(404).json({ error: 'Worker not found.' });

  const {
    name,
    email,
    phone,
    employeeId,
    services,
    serviceArea,
    serviceRadiusKm,
    kycStatus,
    status,
    password,
  } = req.body;

  if (name) worker.name = name;
  if (email) worker.email = email;
  if (phone) worker.phone = phone;
  if (employeeId) worker.employeeId = employeeId;
  if (Array.isArray(req.body.categorySkills)) {
    const normalizedSkills = req.body.categorySkills
      .filter(s => s && s.categoryName)
      .map(s => ({
        categoryId: s.categoryId || null,
        categoryName: String(s.categoryName).trim(),
        active: s.active !== false,
        approved: Boolean(s.approved),
        services: Array.isArray(s.services) ? s.services.map(x => String(x).trim()).filter(Boolean) : [],
        approvedAt: s.approved ? (s.approvedAt || new Date()) : null,
        approvedBy: s.approved ? (s.approvedBy || req.auth.sub) : null,
      }));
    worker.categorySkills = normalizedSkills;
    const activeApproved = normalizedSkills.filter(s => s.approved && s.active);
    worker.approvedCategories = activeApproved.map(s => s.categoryName);
    worker.approvedServices = Array.from(new Set(activeApproved.flatMap(s => s.services)));
    worker.services = Array.from(new Set(normalizedSkills.flatMap(s => s.services)));
    worker.skillsManaged = true;
  } else {
    if (Array.isArray(services)) {
      worker.services = services;
      worker.approvedServices = services;
      worker.pendingServices = [];
      worker.skillsManaged = true;
    }
    if (Array.isArray(req.body.approvedCategories)) {
      worker.approvedCategories = req.body.approvedCategories.map(c => String(c).trim()).filter(Boolean);
      worker.skillsManaged = true;
    }
  }
  if (serviceArea !== undefined) worker.serviceArea = serviceArea;
  if (serviceRadiusKm !== undefined) worker.serviceRadiusKm = Number(serviceRadiusKm);
  if (kycStatus) worker.kycStatus = kycStatus;
  if (status) worker.status = status;
  if (password && password.trim().length > 0) {
    const salt = await bcrypt.genSalt(10);
    worker.passwordHash = await bcrypt.hash(password, salt);
  }

  await worker.save();
  userLookupCache.clear();
  workerCandidateCache.clear();

  await logFinancialAudit('ADMIN_WORKER_PROFILE_UPDATE', worker.customId || worker._id.toString(), req.auth.sub, 'admin', 0, {
    workerName: worker.name,
    updatedFields: req.body,
  });

  return res.json({ success: true, worker: formatWorkerProfile(worker) });
}

app.patch('/api/admin/workers/:id', authRequired, requireRoles('admin'), handleAdminWorkerProfileUpdate);
app.put('/api/admin/workers/:id', authRequired, requireRoles('admin'), handleAdminWorkerProfileUpdate);

// 4. Customer Directory
app.get('/api/admin/customers', authRequired, requireRoles('admin'), async (req, res) => {
  const { search, status, page = 1, limit = 50 } = req.query;
  let query = { role: { $in: ['customer', 'Customer', 'CUSTOMER'] } };

  if (status && status !== 'all') {
    query.status = status;
  }

  if (search) {
    const q = escapeRegex(String(search).trim().slice(0, 100));
    query.$or = [
      { name: new RegExp(q, 'i') },
      { email: new RegExp(q, 'i') },
      { phone: new RegExp(q, 'i') },
      { customId: new RegExp(q, 'i') },
    ];
  }

  const pageNum = Math.max(1, parseInt(page));
  const limitNum = Math.max(1, parseInt(limit));
  const total = await User.countDocuments(query);

  const customers = await User.find(query)
    .sort({ createdAt: -1 })
    .skip((pageNum - 1) * limitNum)
    .limit(limitNum)
    .lean();

  if (customers.length === 0) {
    return res.json({
      customers: [],
      pagination: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) || 1 },
    });
  }

  // Efficient batch aggregation to avoid N+1 queries
  const custMongoIds = customers.map(c => c._id);
  const custMongoIdStrings = customers.map(c => c._id.toString());
  const custCustomIds = customers.map(c => c.customId).filter(Boolean);
  const custPhones = customers.map(c => c.phone).filter(Boolean);

  const allBookings = await Booking.find({
    $or: [
      { customerId: { $in: [...custMongoIdStrings, ...custCustomIds] } },
      { customer: { $in: custMongoIds } },
      { customerPhone: { $in: custPhones } },
    ],
  }).lean();



  const formatted = customers.map(c => {
    const cId = c.customId || c._id.toString();
    const cMongoIdStr = c._id.toString();

    // Match all bookings for this customer
    const userBookings = allBookings.filter(b => {
      const bCustId = String(b.customerId || '');
      const bCustRef = b.customer ? b.customer.toString() : '';
      const bPhone = String(b.customerPhone || '');
      return (
        bCustId === cMongoIdStr ||
        (c.customId && bCustId === c.customId) ||
        bCustRef === cMongoIdStr ||
        (c.phone && bPhone && bPhone === c.phone)
      );
    });

    const completedBookings = userBookings.filter(b => {
      const s = String(b.status || '').toUpperCase();
      const ps = String(b.paymentStatus || '').toUpperCase();
      return (
        s === 'COMPLETED' ||
        s === 'PAYMENT_COMPLETED' ||
        s === 'PAYMENT_SETTLED' ||
        ps === 'PAID' ||
        ps === 'SETTLED' ||
        ps === 'PAID ONLINE'
      );
    });

    const activeBookings = userBookings.filter(b => {
      const s = String(b.status || '').toUpperCase();
      return !['COMPLETED', 'CANCELLED', 'EXPIRED', 'DECLINED'].includes(s);
    });

    const totalSpendNum = completedBookings.reduce((sum, b) => {
      const amt = Number(b.priceNum) || (typeof b.price === 'string' ? parseFloat(b.price.replace(/[^0-9.]/g, '')) : 0) || 0;
      return sum + amt;
    }, 0);

    const primaryAddress = getCustomerPrimaryAddress(c);
    const cleanAddress = formatCustomerAddress(primaryAddress) || (typeof c.address === 'string' ? formatCustomerAddress(c.address) : null);

    return {
      id: cId,
      _id: cMongoIdStr,
      name: c.name,
      email: c.email,
      phone: c.phone,
      role: c.role,
      status: c.status || 'active',
      accountStatus: c.status || 'active',
      address: cleanAddress,
      primaryAddress,
      addresses: c.addresses || [],
      bookingCount: userBookings.length,
      totalBookings: userBookings.length,
      completedBookings: completedBookings.length,
      activeBookings: activeBookings.length,
      totalSpend: `₹${totalSpendNum.toLocaleString('en-IN')}`,
      totalSpendNum,
      createdAt: c.createdAt ? c.createdAt.toISOString() : new Date().toISOString(),
    };
  });

  return res.json({
    customers: formatted,
    pagination: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) || 1 },
  });
});

app.get('/api/admin/customers/:id', authRequired, requireRoles('admin'), async (req, res) => {
  const customer = await findUserByIdOrIdentifier(req.params.id);
  if (!customer || customer.role !== 'customer') return res.status(404).json({ error: 'Customer not found.' });

  const cId = customer.customId || customer._id.toString();
  const cMongoIdStr = customer._id.toString();

  const bookings = await Booking.find({
    $or: [
      { customerId: { $in: [cMongoIdStr, customer.customId].filter(Boolean) } },
      { customer: customer._id },
      { customerPhone: customer.phone },
    ],
  }).sort({ createdAt: -1 }).lean();

  const complaints = await Complaint.find({
    $or: [
      { customerId: { $in: [cMongoIdStr, customer.customId].filter(Boolean) } },
      { customer: customer._id },
    ],
  }).sort({ createdAt: -1 }).lean();

  const completedBookings = bookings.filter(b => {
    const s = String(b.status || '').toUpperCase();
    const ps = String(b.paymentStatus || '').toUpperCase();
    return (
      s === 'COMPLETED' ||
      s === 'PAYMENT_COMPLETED' ||
      s === 'PAYMENT_SETTLED' ||
      ps === 'PAID' ||
      ps === 'SETTLED' ||
      ps === 'PAID ONLINE'
    );
  });

  const activeBookings = bookings.filter(b => {
    const s = String(b.status || '').toUpperCase();
    return !['COMPLETED', 'CANCELLED', 'EXPIRED', 'DECLINED'].includes(s);
  });

  const totalSpendNum = completedBookings.reduce((sum, b) => {
    const amt = Number(b.priceNum) || (typeof b.price === 'string' ? parseFloat(b.price.replace(/[^0-9.]/g, '')) : 0) || 0;
    return sum + amt;
  }, 0);

  const primaryAddress = getCustomerPrimaryAddress(customer);
  const cleanAddress = formatCustomerAddress(primaryAddress) || (typeof customer.address === 'string' ? formatCustomerAddress(customer.address) : null);

  return res.json({
    customer: {
      id: cId,
      _id: cMongoIdStr,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      status: customer.status || 'active',
      accountStatus: customer.status || 'active',
      address: cleanAddress,
      primaryAddress,
      addresses: customer.addresses || [],
      totalBookings: bookings.length,
      bookingCount: bookings.length,
      completedBookings: completedBookings.length,
      activeBookings: activeBookings.length,
      totalSpend: `₹${totalSpendNum.toLocaleString('en-IN')}`,
      totalSpendNum,
      bookings: bookings.map(formatBooking),
      complaints,
      createdAt: customer.createdAt ? customer.createdAt.toISOString() : new Date().toISOString(),
    },
  });
});

// 5. Booking Command Center & Reporting Endpoints
app.get('/api/admin/bookings', authRequired, requireRoles('admin'), async (req, res) => {
  const {
    status,
    search,
    page = 1,
    limit = 50,
    period,
    startDate: qStartDate,
    endDate: qEndDate,
    service,
    workerId,
    customerId,
    paymentStatus,
  } = req.query;

  let query = {};
  let dateRange = null;

  if (period || qStartDate) {
    dateRange = reportingService.getPeriodDateRange(period, qStartDate, qEndDate);
    query.createdAt = { $gte: dateRange.startDate, $lte: dateRange.endDate };
  }

  if (status && status !== 'all') {
    const s = String(status).trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (['PENDING', 'CREATED', 'NEW', 'REQUESTED', 'SEARCHING_WORKER', 'OPEN', 'DRAFT', 'INITIATED'].includes(s)) {
      query.status = {
        $in: [
          'PENDING', 'pending', 'Pending',
          'CONFIRMED', 'confirmed', 'Confirmed',
          'CREATED', 'created', 'Created',
          'REQUESTED', 'requested', 'Requested',
          'SEARCHING_WORKER', 'searching_worker',
          'OPEN', 'open', 'Open',
          'DRAFT', 'draft', 'INITIATED', 'initiated', 'NEW', 'new',
        ],
      };
    } else if (['ACCEPTED', 'ASSIGNED', 'ASSIGNED_TRANSIT', 'WORKER_ASSIGNED', 'WORKER_ACCEPTED', 'MATCHED', 'DISPATCHED'].includes(s)) {
      // Mutually exclusive Assigned / Transit bucket (Accepted + Travelling + Arrived; excludes InProgress)
      query.status = {
        $in: [
          'WORKER_ASSIGNED', 'worker_assigned', 'Worker_Assigned', 'ASSIGNED', 'assigned', 'Assigned',
          'WORKER_ACCEPTED', 'worker_accepted', 'Worker_Accepted', 'ACCEPTED', 'accepted', 'Accepted',
          'MATCHED', 'matched', 'DISPATCHED', 'dispatched',
          'TRAVELLING', 'travelling', 'Travelling', 'ON_THE_WAY', 'on_the_way', 'Worker on the way', 'EN_ROUTE', 'en_route', 'ENROUTE', 'enroute',
          'ARRIVED', 'arrived', 'Arrived', 'ENTERED_HOME', 'entered_home', 'enteredhome', 'EnteredHome', 'REACHED', 'reached',
        ],
      };
    } else if (['TRAVELLING', 'ON_THE_WAY', 'WORKER_ON_THE_WAY'].includes(s)) {
      query.status = { $in: ['TRAVELLING', 'travelling', 'Travelling', 'WORKER_ON_THE_WAY', 'worker_on_the_way', 'ON_THE_WAY', 'on_the_way', 'Worker on the way', 'EN_ROUTE', 'en_route', 'ENROUTE', 'enroute'] };
    } else if (['ARRIVED', 'ENTERED_HOME', 'ENTEREDHOME'].includes(s)) {
      query.status = { $in: ['ARRIVED', 'arrived', 'Arrived', 'ENTERED_HOME', 'entered_home', 'enteredhome', 'EnteredHome', 'REACHED', 'reached'] };
    } else if (['INPROGRESS', 'IN_PROGRESS', 'WORK_STARTED', 'STARTED', 'ONGOING'].includes(s)) {
      query.status = { $in: ['WORK_STARTED', 'work_started', 'Work started', 'IN_PROGRESS', 'in_progress', 'INPROGRESS', 'inprogress', 'InProgress', 'STARTED', 'started', 'ONGOING', 'ongoing'] };
    } else if (['COMPLETED', 'RESOLVED', 'PAYMENT_COMPLETED', 'PAYMENT_SETTLED', 'WORK_FINISHED', 'CUSTOMER_CONFIRMED', 'FINISHED', 'SETTLED', 'PAID', 'CLOSED', 'DONE'].includes(s)) {
      query.status = {
        $in: [
          'COMPLETED', 'completed', 'Completed',
          'WORK_FINISHED', 'work_finished', 'Work finished', 'Finished', 'finished',
          'CUSTOMER_CONFIRMED', 'customer_confirmed',
          'PAYMENT_COMPLETED', 'payment_completed', 'PAYMENT_SETTLED', 'payment_settled', 'Settled', 'settled',
          'RESOLVED', 'resolved', 'PAID', 'paid', 'CLOSED', 'closed', 'DONE', 'done',
        ],
      };
    } else if (['CANCELLED', 'CANCELED', 'REJECTED', 'DECLINED', 'ABORTED'].includes(s)) {
      query.status = {
        $in: ['CANCELLED', 'cancelled', 'Cancelled', 'CANCELED', 'canceled', 'DECLINED', 'declined', 'Declined', 'REJECTED', 'rejected', 'Rejected', 'ABORTED', 'aborted'],
      };
    } else if (['FAILED', 'EXPIRED', 'TIMED_OUT', 'NO_WORKER_FOUND'].includes(s)) {
      query.status = {
        $in: ['FAILED', 'failed', 'Failed', 'EXPIRED', 'expired', 'Expired', 'TIMED_OUT', 'timed_out', 'NO_WORKER_FOUND', 'no_worker_found'],
      };
    } else if (s === 'UNKNOWN') {
      const knownVariants = [
        ...CANONICAL_ACTIVE_STATUS_VARIANTS,
        ...CANONICAL_COMPLETED_STATUS_VARIANTS,
        ...CANONICAL_CANCELLED_STATUS_VARIANTS,
        'FAILED', 'failed', 'Failed', 'EXPIRED', 'expired', 'Expired', 'TIMED_OUT', 'NO_WORKER_FOUND',
        'DRAFT', 'INITIATED', 'NEW', 'MATCHED', 'DISPATCHED', 'EN_ROUTE', 'ENROUTE', 'REACHED', 'ONGOING',
        'CANCELED', 'ABORTED', 'PAID', 'CLOSED', 'DONE',
      ];
      query.status = { $nin: knownVariants };
    } else {
      query.status = new RegExp(`^${escapeRegex(String(status).trim().slice(0, 100))}$`, 'i');
    }
  }

  if (service && service !== 'all') {
    query.service = new RegExp(`^${escapeRegex(String(service).trim().slice(0, 100))}$`, 'i');
  }

  if (paymentStatus && paymentStatus !== 'all') {
    query.paymentStatus = new RegExp(`^${escapeRegex(String(paymentStatus).trim().slice(0, 100))}$`, 'i');
  }

  if (workerId && workerId !== 'all') {
    query.$and = (query.$and || []).concat([{ $or: [{ providerId: workerId }, { worker: workerId }] }]);
  }

  if (customerId && customerId !== 'all') {
    query.$and = (query.$and || []).concat([{ $or: [{ customerId }, { customer: customerId }] }]);
  }

  if (search) {
    const q = escapeRegex(String(search).trim().slice(0, 100));
    query.$or = [
      { customId: new RegExp(q, 'i') },
      { customerName: new RegExp(q, 'i') },
      { customerPhone: new RegExp(q, 'i') },
      { service: new RegExp(q, 'i') },
      { providerName: new RegExp(q, 'i') },
      { address: new RegExp(q, 'i') },
    ];
  }

  const pageNum = Math.max(1, parseInt(page) || 1);
  const limitNum = Math.max(1, parseInt(limit) || 50);
  const total = await Booking.countDocuments(query);

  const bookings = await Booking.find(query)
    .sort({ createdAt: -1 })
    .skip((pageNum - 1) * limitNum)
    .limit(limitNum);

  // Period summary metrics derived from actual database records
  let periodSummary = null;
  if (dateRange) {
    periodSummary = await reportingService.getPeriodSummary(dateRange.startDate, dateRange.endDate);
  }

  return res.json({
    bookings: bookings.map(b => formatBooking(b, 'admin')),
    pagination: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) || 1 },
    dateRange: dateRange
      ? {
          startDate: dateRange.startDate,
          endDate: dateRange.endDate,
          period: dateRange.period,
          formattedLabel: reportingService.formatRangeLabel(dateRange.startDate, dateRange.endDate),
        }
      : null,
    summary: periodSummary,
  });
});

// Dedicated Reporting Engine API (Aggregated Reports, Trends, Breakdowns)
app.get('/api/admin/reports', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const {
      period = '1week',
      startDate: qStartDate,
      endDate: qEndDate,
      status,
      service,
      workerId,
      customerId,
      paymentStatus,
      search,
      page = 1,
      limit = 50,
    } = req.query;

    const dateRange = reportingService.getPeriodDateRange(period, qStartDate, qEndDate);
    const { startDate, endDate, period: normPeriod } = dateRange;
    const formattedLabel = reportingService.formatRangeLabel(startDate, endDate);

    // 1. Period-Specific Summary Cards (17 Authoritative Metrics)
    const summary = await reportingService.getPeriodSummary(startDate, endDate);

    // 2. Time-series Trends Breakdown (Daily for week/month, Monthly for year, plus weekly comparison buckets)
    const trends = await reportingService.getTrendsBreakdown(normPeriod, startDate, endDate);

    // 3. Status, Category, and Payment Distributions for Charts
    const distributions = await reportingService.getDistributions(startDate, endDate);

    // 4. Customer Report
    const customerReport = await reportingService.getCustomerReport(startDate, endDate);

    // 5. Worker Report
    const workerReport = await reportingService.getWorkerReport(startDate, endDate);

    // 6. Cancellation Report
    const cancellationReport = await reportingService.getCancellationReport(startDate, endDate);

    // 7. Filtered, Paginated Booking Report
    const bookingReport = await reportingService.getBookingReport(
      { startDate, endDate, status, service, workerId, customerId, paymentStatus, search },
      page,
      limit
    );

    // 8. Filtered, Paginated Payment Report
    const paymentReport = await reportingService.getPaymentReport(
      { startDate, endDate, paymentStatus, search },
      page,
      limit
    );

    return res.json({
      period: normPeriod,
      dateRange: {
        startDate,
        endDate,
        formattedLabel,
      },
      summary,
      trends,
      distributions,
      bookingReport,
      paymentReport,
      customerReport,
      workerReport,
      cancellationReport,
    });
  } catch (err) {
    console.error('[Admin Reports Error]', err);
    return res.status(500).json({ error: 'Failed to generate administrative reports: ' + err.message });
  }
});

// Reports CSV Export Endpoint (Respects Period and Active Filters)
app.get('/api/admin/reports/export', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const {
      type = 'bookings',
      period = '1week',
      startDate: qStartDate,
      endDate: qEndDate,
      status,
      service,
      workerId,
      customerId,
      paymentStatus,
      search,
    } = req.query;

    const dateRange = reportingService.getPeriodDateRange(period, qStartDate, qEndDate);
    const { startDate, endDate } = dateRange;

    let csvContent = '';
    const safePeriodName = String(period).toLowerCase().replace(/[^a-z0-9]/g, '');
    const filename = `homestepin-${type}-report-${safePeriodName}.csv`;

    if (type === 'bookings') {
      const { bookings } = await reportingService.getBookingReport(
        { startDate, endDate, status, service, workerId, customerId, paymentStatus, search },
        1,
        10000
      );
      const columns = [
        { key: 'id', label: 'Booking ID' },
        { key: 'createdAt', label: 'Created At' },
        { key: 'customerName', label: 'Customer Name' },
        { key: 'customerPhone', label: 'Customer Phone' },
        { key: 'category', label: 'Category' },
        { key: 'service', label: 'Service' },
        { key: 'scheduledAt', label: 'Scheduled Time' },
        { key: 'address', label: 'Address' },
        { key: 'providerName', label: 'Assigned Professional' },
        { key: 'status', label: 'Status' },
        { key: 'basePrice', label: 'Base Price (INR)' },
        { key: 'convenienceFee', label: 'Convenience Fee (INR)' },
        { key: 'tax', label: 'Tax & GST (INR)' },
        { key: 'discount', label: 'Discount (INR)' },
        { key: 'totalPrice', label: 'Total Payable (INR)' },
        { key: 'paymentStatus', label: 'Payment Status' },
        { key: 'paymentMethod', label: 'Payment Method' },
        { key: 'cancellationReason', label: 'Cancellation Reason' },
        { key: 'refundAmount', label: 'Refund Amount' },
        { key: 'refundStatus', label: 'Refund Status' },
      ];
      csvContent = reportingService.generateCsv(bookings, columns);
    } else if (type === 'revenue') {
      const trends = await reportingService.getTrendsBreakdown(period, startDate, endDate);
      const columns = [
        { key: 'fullLabel', label: 'Period' },
        { key: 'bookingsCount', label: 'Bookings' },
        { key: 'completedCount', label: 'Completed' },
        { key: 'cancelledCount', label: 'Cancelled' },
        { key: 'bookingValue', label: 'Booking Value (INR)' },
        { key: 'collected', label: 'Actually Collected (INR)' },
        { key: 'pending', label: 'Pending (INR)' },
        { key: 'refunds', label: 'Refunds (INR)' },
        { key: 'netCollected', label: 'Net Revenue (INR)' },
      ];
      csvContent = reportingService.generateCsv(trends.data, columns);
    } else if (type === 'payments') {
      const { payments } = await reportingService.getPaymentReport(
        { startDate, endDate, paymentStatus, search },
        1,
        10000
      );
      const columns = [
        { key: 'customId', label: 'Transaction Ref' },
        { key: 'bookingId', label: 'Booking ID' },
        { key: 'customerName', label: 'Customer' },
        { key: 'amount', label: 'Amount (INR)' },
        { key: 'status', label: 'Status' },
        { key: 'method', label: 'Payment Method' },
        { key: 'provider', label: 'Provider' },
        { key: 'createdAt', label: 'Transaction Date' },
        { key: 'refundAmount', label: 'Refund Amount (INR)' },
        { key: 'refundStatus', label: 'Refund Status' },
      ];
      csvContent = reportingService.generateCsv(payments, columns);
    } else if (type === 'customers') {
      const customerReport = await reportingService.getCustomerReport(startDate, endDate);
      const columns = [
        { key: 'customerId', label: 'Customer ID' },
        { key: 'name', label: 'Name' },
        { key: 'phone', label: 'Phone' },
        { key: 'bookingsCount', label: 'Total Bookings' },
        { key: 'completedCount', label: 'Completed Bookings' },
        { key: 'totalSpent', label: 'Total Spend (INR)' },
        { key: 'lastBookingDate', label: 'Last Booking' },
      ];
      csvContent = reportingService.generateCsv(customerReport.customers, columns);
    } else if (type === 'workers') {
      const workerReport = await reportingService.getWorkerReport(startDate, endDate);
      const columns = [
        { key: 'workerId', label: 'Worker ID' },
        { key: 'employeeId', label: 'Employee ID' },
        { key: 'name', label: 'Name' },
        { key: 'phone', label: 'Phone' },
        { key: 'assignments', label: 'Assignments' },
        { key: 'completedJobs', label: 'Completed Jobs' },
        { key: 'cancellations', label: 'Cancellations' },
        { key: 'acceptanceRate', label: 'Acceptance Rate' },
        { key: 'earnings', label: 'Recorded Earnings (INR)' },
      ];
      csvContent = reportingService.generateCsv(workerReport.workers, columns);
    } else if (type === 'cancellations') {
      const cancellationReport = await reportingService.getCancellationReport(startDate, endDate);
      const columns = [
        { key: 'bookingId', label: 'Booking ID' },
        { key: 'customerName', label: 'Customer Name' },
        { key: 'service', label: 'Service' },
        { key: 'bookingAmount', label: 'Amount (INR)' },
        { key: 'cancellationTimestamp', label: 'Cancelled At' },
        { key: 'reason', label: 'Cancellation Reason' },
        { key: 'cancelledBy', label: 'Cancelled By' },
        { key: 'refundAmount', label: 'Refund Amount (INR)' },
        { key: 'refundStatus', label: 'Refund Status' },
      ];
      csvContent = reportingService.generateCsv(cancellationReport.records, columns);
    } else {
      return res.status(400).json({ error: 'Unknown export report type.' });
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(csvContent);
  } catch (err) {
    console.error('[Reports Export Error]', err);
    return res.status(500).json({ error: 'Export failed: ' + err.message });
  }
});

// ── Service-Based Partner Assignment and Reassignment ───────────────────
// 1. Fetch Qualified & Eligible Technicians for a Booking
app.get('/api/admin/bookings/:id/eligible-workers', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const booking = await findBookingById(req.params.id);
    if (!booking) return res.status(404).json({ error: 'Booking not found.' });

    // Identify service and category details
    const serviceRecord = await Service.findOne({
      $or: [
        { customId: booking.service },
        { name: booking.service },
        { slug: booking.service },
        { shortName: booking.service },
        { name: new RegExp(`^${escapeRegex(booking.service)}$`, 'i') },
      ],
    });

    // Query active, KYC-approved, online workers
    const candidateWorkers = await User.find({
      role: 'worker',
      status: 'active',
      kycStatus: 'approved',
      online: true,
    }).lean();

    // Query busy workers engaged in incompatible active jobs on OTHER bookings
    const busyBookings = await Booking.find({
      _id: { $ne: booking._id },
      customId: { $ne: booking.customId },
      providerId: { $ne: null },
      status: { $in: INCOMPATIBLE_ACTIVE_JOB_STATUSES },
    }).select('providerId worker').lean();

    const busyWorkerIds = new Set();
    for (const b of busyBookings) {
      if (b.providerId) busyWorkerIds.add(String(b.providerId));
      if (b.worker) busyWorkerIds.add(String(b.worker));
    }

    const currentAssignedId = booking.providerId ? String(booking.providerId) : null;
    const currentWorkerOid = booking.worker ? String(booking.worker) : null;

    const eligibleWorkers = [];
    for (const w of candidateWorkers) {
      const wOid = String(w._id);
      const wCustom = w.customId ? String(w.customId) : null;

      // Rule 4 (Reassignment): Exclude currently assigned technician from replacement dropdown
      if (currentAssignedId && (wOid === currentAssignedId || (wCustom && wCustom === currentAssignedId))) {
        continue;
      }
      if (currentWorkerOid && wOid === currentWorkerOid) {
        continue;
      }

      // Rule 7: Exclude workers currently engaged in an incompatible active job
      if (busyWorkerIds.has(wOid) || (wCustom && busyWorkerIds.has(wCustom))) {
        continue;
      }

      // Rule 6: Location / Service Area verification
      if (!isWorkerLocationEligible(w, booking)) {
        continue;
      }

      // Rule 4: Service Qualification Verification
      const qualifications = getWorkerApprovedQualifications(w);
      const matchedSkill = checkWorkerQualification(qualifications, booking, serviceRecord);
      if (!matchedSkill) {
        continue;
      }

      eligibleWorkers.push({
        id: w.customId || wOid,
        _id: wOid,
        customId: w.customId,
        name: w.name,
        employeeId: w.employeeId || 'PRO',
        phone: w.phone,
        status: w.status,
        kycStatus: w.kycStatus,
        verificationStatus: 'Verified',
        online: Boolean(w.online),
        availabilityStatus: 'Available',
        matchedSkill: matchedSkill,
        services: w.services || [],
    approvedServices: w.approvedServices || [],
    approvedCategories: w.approvedCategories || [],
    categorySkills: w.categorySkills || [],
    skillsManaged: Boolean(w.skillsManaged),
        approvedServices: qualifications,
        serviceArea: w.serviceArea || 'Bengaluru',
        ratingAvg: w.ratingAvg || null,
        ratingCount: w.ratingCount || 0,
      });
    }

    return res.json({
      booking: {
        id: booking.customId || booking._id.toString(),
        customId: booking.customId,
        service: booking.service,
        category: booking.category,
        address: booking.address,
        area: booking.area,
        city: booking.city,
        currentWorkerId: booking.providerId || null,
        currentWorkerName: booking.providerName || null,
        isReassignment: Boolean(booking.providerId),
      },
      eligibleWorkers,
      count: eligibleWorkers.length,
    });
  } catch (err) {
    console.error('[Eligible Workers Query Error]', err);
    return res.status(500).json({ error: 'Failed to query eligible workers: ' + err.message });
  }
});

// 2. Assign / Reassign Worker Endpoint (with Strict Multi-Rule Validation & Concurrency Control)
app.post('/api/admin/bookings/:id/assign', authRequired, requireRoles('admin'), async (req, res) => {
  const { workerId, reason } = req.body;
  if (!workerId) {
    return res.status(400).json({ error: 'Worker ID is required for assignment.', code: 'MISSING_WORKER_ID' });
  }

  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.', code: 'BOOKING_NOT_FOUND' });

  if (['COMPLETED', 'CANCELLED'].includes(booking.status)) {
    return res.status(400).json({ error: 'Cannot assign a cancelled or completed booking.', code: 'INVALID_BOOKING_STATE' });
  }

  userLookupCache.clear();
  const worker = await findUserByIdOrIdentifier(workerId);
  if (!worker || worker.role !== 'worker') {
    return res.status(400).json({ error: 'A valid worker record is required for assignment.', code: 'INVALID_WORKER' });
  }

  // 1. Account status validation (Scenario 6)
  if (worker.status !== 'active') {
    return res.status(403).json({
      error: `Worker account is ${worker.status}. Only active workers can be assigned.`,
      code: 'WORKER_NOT_ACTIVE',
    });
  }

  // 2. KYC verification validation (Scenario 4)
  if (worker.kycStatus !== 'approved') {
    return res.status(400).json({
      error: 'Worker is not verified. KYC approval is required for job assignment.',
      code: 'WORKER_NOT_VERIFIED',
    });
  }

  // 3. Availability validation (Scenario 5)
  if (!worker.online) {
    return res.status(400).json({
      error: 'Worker is currently offline / unavailable for dispatch.',
      code: 'WORKER_OFFLINE',
    });
  }

  // 4. Approved qualification for booked service (Scenario 1, 2, 7)
  const serviceRecord = await Service.findOne({
    $or: [
      { customId: booking.service },
      { name: booking.service },
      { slug: booking.service },
      { shortName: booking.service },
      { name: new RegExp(`^${escapeRegex(booking.service)}$`, 'i') },
    ],
  });
  const qualifications = getWorkerApprovedQualifications(worker);
  const matchedSkill = checkWorkerQualification(qualifications, booking, serviceRecord);
  if (!matchedSkill) {
    return res.status(400).json({
      error: `Worker is not qualified for ${booking.service}. Only technicians with approved qualifications for this service can be assigned.`,
      code: 'WORKER_NOT_QUALIFIED',
    });
  }

  // 5. Reassignment validation: Cannot reassign to the same worker
  const isReassignment = Boolean(booking.providerId);
  const prevWorkerId = booking.providerId;
  const prevWorkerName = booking.providerName;
  if (isReassignment && (String(booking.providerId) === String(worker._id) || String(booking.providerId) === String(worker.customId))) {
    return res.status(400).json({
      error: 'This technician is already assigned to this booking.',
      code: 'SAME_WORKER',
    });
  }

  // 6. Location / Service Area validation
  if (!isWorkerLocationEligible(worker, booking)) {
    return res.status(400).json({
      error: 'Worker service area does not cover this booking location.',
      code: 'WORKER_LOCATION_MISMATCH',
    });
  }

  // 7. Conflicting active job validation (Scenario 11)
  const busyJob = await Booking.findOne({
    _id: { $ne: booking._id },
    customId: { $ne: booking.customId },
    providerId: { $in: [worker._id.toString(), worker.customId].filter(Boolean) },
    status: { $in: INCOMPATIBLE_ACTIVE_JOB_STATUSES },
  });
  if (busyJob) {
    return res.status(409).json({
      error: `Worker is currently engaged in an active job (#${busyJob.customId || busyJob._id}) and cannot be assigned.`,
      code: 'WORKER_BUSY',
    });
  }

  // 8. Atomic Concurrency Control (Scenario 12)
  const currentProviderId = booking.providerId || null;
  const updateQuery = {
    _id: booking._id,
    status: { $nin: ['COMPLETED', 'CANCELLED'] },
    providerId: currentProviderId,
  };

  const reassignmentReason = reason || (isReassignment ? 'Manual technician reassignment by administrator' : 'Manual dispatch assignment by administrator');

  const updatedBooking = await Booking.findOneAndUpdate(
    updateQuery,
    {
      $set: {
        providerId: worker._id.toString(),
        worker: worker._id,
        providerName: worker.name,
        providerPhone: worker.phone,
        providerIsVerified: true,
        status: 'WORKER_ACCEPTED',
      },
      $push: {
        history: {
          from: prevWorkerName ? `Assigned: ${prevWorkerName} (${prevWorkerId})` : (booking.status || 'PENDING'),
          to: `Assigned: ${worker.name} (${worker.customId || worker._id})`,
          by: req.auth.sub || 'admin',
          role: 'admin',
          action: isReassignment ? 'REASSIGN_WORKER' : 'ASSIGN_WORKER',
          note: reassignmentReason,
          at: new Date(),
        },
      },
    },
    { new: true }
  );

  if (!updatedBooking) {
    return res.status(409).json({
      error: 'Assignment conflict: This booking has already been modified or assigned by another administrator.',
      code: 'CONCURRENT_ASSIGNMENT_CONFLICT',
    });
  }

  // 9. Financial & Admin Audit Logging
  await logFinancialAudit(
    isReassignment ? 'ADMIN_MANUAL_REASSIGNMENT' : 'ADMIN_MANUAL_ASSIGNMENT',
    updatedBooking.customId || updatedBooking._id.toString(),
    req.auth.sub,
    'admin',
    0,
    {
      previousWorkerId: prevWorkerId || null,
      previousWorkerName: prevWorkerName || null,
      assignedWorkerId: updatedBooking.providerId,
      assignedWorkerName: updatedBooking.providerName,
      adminId: req.auth.sub,
      timestamp: new Date().toISOString(),
      reason: reassignmentReason,
    }
  );

  const timestamp = Date.now();

  // 10. Reassignment Notification: Notify Previous Worker (Scenario 9)
  if (isReassignment && prevWorkerId) {
    await createAndDispatchNotification({
      recipientId: prevWorkerId,
      eventId: `evt_admin_unassign_${updatedBooking.customId}_${timestamp}`,
      type: 'WORKER_UNASSIGNED',
      priority: 'IMPORTANT',
      title: 'Booking Reassigned',
      body: `Booking #${updatedBooking.customId || updatedBooking.id} has been reassigned to another technician.`,
      bookingId: updatedBooking.customId || updatedBooking.id,
    });
    broadcastToRoom(`user_${prevWorkerId}`, {
      type: 'BOOKING_UNASSIGNED',
      bookingId: updatedBooking.customId || updatedBooking.id,
    });
  }

  // 11. New Worker Notification (Scenario 9, 11)
  await createAndDispatchNotification({
    recipientId: updatedBooking.providerId,
    eventId: `evt_admin_assign_${updatedBooking.customId}_${updatedBooking.providerId}_${timestamp}`,
    type: 'WORKER_ASSIGNED',
    priority: 'IMPORTANT',
    title: isReassignment ? 'Booking Assigned (Reassignment)' : 'Booking Assigned by Admin',
    body: `You have been ${isReassignment ? 'reassigned' : 'manually assigned'} to booking #${updatedBooking.customId} for ${updatedBooking.service}.`,
    bookingId: updatedBooking.customId,
  });

  // 12. Customer Notification (Scenario 9, 10)
  await createAndDispatchNotification({
    recipientId: updatedBooking.customerId,
    eventId: `evt_admin_assign_cust_${updatedBooking.customId}_${timestamp}`,
    type: isReassignment ? 'BOOKING_REASSIGNED' : 'WORKER_ASSIGNED',
    priority: 'IMPORTANT',
    title: isReassignment ? 'Technician Reassigned' : 'Professional Assigned',
    body: isReassignment
      ? `Your booking #${updatedBooking.customId} has been reassigned to ${updatedBooking.providerName}.`
      : `${updatedBooking.providerName} has been assigned to your booking #${updatedBooking.customId}.`,
    bookingId: updatedBooking.customId,
  });

  const workerOid = worker._id.toString();
  const workerCustom = worker.customId || workerOid;

  // Real-time broadcast to all workers
  broadcastToWorkers({
    type: 'BOOKING_ASSIGNED',
    bookingId: updatedBooking.customId || updatedBooking.id,
    assignedWorkerId: workerOid,
    assignedWorkerCustomId: workerCustom,
    workerId: workerOid,
    status: updatedBooking.status,
  });

  // Direct WebSocket room dispatch for instant partner notification
  broadcastToRoom(`user_${workerOid}`, {
    type: 'BOOKING_ASSIGNED',
    bookingId: updatedBooking.customId || updatedBooking.id,
    assignedWorkerId: workerOid,
    assignedWorkerCustomId: workerCustom,
    status: updatedBooking.status,
  });

  if (workerCustom !== workerOid) {
    broadcastToRoom(`user_${workerCustom}`, {
      type: 'BOOKING_ASSIGNED',
      bookingId: updatedBooking.customId || updatedBooking.id,
      assignedWorkerId: workerCustom,
      assignedWorkerCustomId: workerCustom,
      status: updatedBooking.status,
    });
  }

  // Real-time update for customer tracking screen
  broadcastToRoom(`user_${updatedBooking.customerId}`, {
    type: 'booking_status_updated',
    bookingId: updatedBooking.customId || updatedBooking.id,
    status: updatedBooking.status,
    providerId: updatedBooking.providerId,
    providerName: updatedBooking.providerName,
    isReassignment,
  });

  // Admin live-ops update
  broadcastToAdmins({
    type: 'BOOKING_ASSIGNED',
    bookingId: updatedBooking.customId || updatedBooking.id,
    assignedWorkerId: workerOid,
    status: updatedBooking.status,
    isReassignment,
  });

  return res.json({ success: true, booking: formatBooking(updatedBooking) });
});

// Cancel Booking by Admin
app.post('/api/admin/bookings/:id/cancel', authRequired, requireRoles('admin'), async (req, res) => {
  const { reason } = req.body;
  const booking = await findBookingById(req.params.id);
  if (!booking) return res.status(404).json({ error: 'Booking not found.' });

  booking.status = 'CANCELLED';
  booking.chatLocked = true;
  await booking.save();
  await deactivateBookingCommunication(booking, 'booking_cancelled');

  await logFinancialAudit('ADMIN_BOOKING_CANCELLED', booking.customId, req.auth.sub, 'admin', 0, {
    reason: reason || 'Cancelled by administrator',
  });

  await createAndDispatchNotification({
    recipientId: booking.customerId,
    eventId: `evt_cancel_cust_${booking.customId}_${Date.now()}`,
    type: 'BOOKING_CANCELLED',
    priority: 'CRITICAL',
    title: 'Booking Cancelled',
    body: `Your booking #${booking.customId} has been cancelled by support. Reason: ${reason || 'Operational adjustment'}.`,
    bookingId: booking.customId,
  });

  return res.json({ success: true, booking: formatBooking(booking) });
});

// 6. Services & Pricing Catalog Management (Admin-Only)

// Helper: Process and upload service/category image buffer to Cloudinary (or local fallback if unconfigured)
async function processServiceImageUpload(buffer, options = {}) {
  const verifiedExt = detectAndValidateRasterImage(buffer);
  if (!verifiedExt || !['jpg', 'png', 'webp'].includes(verifiedExt)) {
    const err = new Error('Invalid image format: Only authentic JPEG, PNG, and WebP raster images are permitted. SVG, executable, and script files are strictly rejected.');
    err.code = 'INVALID_IMAGE_TYPE';
    throw err;
  }

  if (cloudinaryService.isCloudinaryConfigured()) {
    const uploadRes = await cloudinaryService.uploadServiceImage(buffer, options);
    return {
      secure_url: uploadRes.secure_url,
      url: uploadRes.secure_url,
      public_id: uploadRes.public_id,
      image: uploadRes.secure_url,
      imageUrl: uploadRes.secure_url,
      imagePublicId: uploadRes.public_id,
      storage: 'cloudinary',
      format: uploadRes.format,
      width: uploadRes.width,
      height: uploadRes.height,
      bytes: uploadRes.bytes,
    };
  }

  // Local filesystem fallback when Cloudinary API credentials are not yet configured
  console.warn('[Cloudinary Warning] CLOUDINARY_CLOUD_NAME / API_KEY / API_SECRET not set in .env; saving service image to local uploads directory.');
  const safeName = `service_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${verifiedExt}`;
  const filePath = path.join(SERVICES_UPLOADS_DIR, safeName);
  fs.writeFileSync(filePath, buffer);

  const publicUrl = `/uploads/services/${safeName}`;
  return {
    secure_url: publicUrl,
    url: publicUrl,
    public_id: `local_services_${safeName}`,
    image: publicUrl,
    imageUrl: publicUrl,
    imagePublicId: `local_services_${safeName}`,
    storage: 'local',
    format: verifiedExt,
    bytes: buffer.length,
  };
}

// Helper to extract buffer from either Multer multipart file or JSON base64 body
function extractServiceImageBuffer(req) {
  if (req.file && req.file.buffer) {
    return req.file.buffer;
  }
  const rawData = req.body?.image || req.body?.base64Data;
  if (rawData && typeof rawData === 'string') {
    const cleanBase64 = rawData.replace(/^data:[a-zA-Z0-9+/.-]+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');
    if (buffer.length > 5 * 1024 * 1024) {
      const err = new Error('Image file size exceeds the 5 MB maximum limit.');
      err.code = 'LIMIT_FILE_SIZE';
      throw err;
    }
    return buffer;
  }
  return null;
}

// 1. Upload Service Image (Admin-Only)
// Supports multipart/form-data (via Multer memoryStorage) and base64 JSON payload
const handleServiceImageUploadEndpoint = async (req, res) => {
  try {
    const buffer = extractServiceImageBuffer(req);
    if (!buffer) {
      return res.status(400).json({
        error: 'Image file is required (multipart file or base64 data).',
        code: 'MISSING_IMAGE_DATA',
      });
    }

    const result = await processServiceImageUpload(buffer);

    // If an existing serviceId was supplied in body or query, optionally associate it immediately
    const targetServiceId = req.body?.serviceId || req.query?.serviceId;
    if (targetServiceId) {
      const service = await Service.findOne({
        $or: [{ customId: targetServiceId }, { _id: /^[0-9a-fA-F]{24}$/.test(targetServiceId) ? targetServiceId : null }],
      });
      if (service) {
        // If replacing previous Cloudinary image
        if (service.imagePublicId && service.imagePublicId !== result.public_id && service.imagePublicId.startsWith('homestepin/')) {
          try {
            await cloudinaryService.deleteServiceImage(service.imagePublicId);
          } catch (e) {
            console.warn('[Cloudinary Warning] Failed to delete previous image asset:', e.message);
          }
        }
        service.image = result.secure_url;
        service.imageUrl = result.secure_url;
        service.imagePublicId = result.public_id;
        if (!service.images.includes(result.secure_url)) {
          service.images.unshift(result.secure_url);
        }
        await service.save();
        invalidateCatalogCache();
        result.service = service;
      }
    }

    return res.json({
      success: true,
      ...result,
    });
  } catch (err) {
    const statusCode = err.code === 'LIMIT_FILE_SIZE' || err.code === 'INVALID_IMAGE_TYPE' ? 400 : 500;
    return res.status(statusCode).json({
      error: err.message || 'Failed to upload service image',
      code: err.code || 'SERVICE_IMAGE_UPLOAD_FAILED',
    });
  }
};

app.post('/api/admin/services/upload-image', authRequired, requireRoles('admin'), handleServiceImageUpload('image'), handleServiceImageUploadEndpoint);
app.post('/api/admin/services/upload', authRequired, requireRoles('admin'), handleServiceImageUpload('image'), handleServiceImageUploadEndpoint);

// 2. Replace Existing Service Image (Admin-Only)
// Sequence strictly preserves existing service data and previous image on failure:
// 1) Verify existing service record (never creates a new service)
// 2) Upload new image to Cloudinary first
// 3) Update ONLY image fields (imageUrl, image, cloudinaryPublicId, imagePublicId) in MongoDB
// 4) Only after DB save succeeds, delete old Cloudinary image (logs warning on failure without reverting)
const handleReplaceServiceImage = async (req, res) => {
  let uploadedNewAsset = null;
  try {
    const service = await Service.findOne({
      $or: [{ customId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
    });
    if (!service) {
      return res.status(404).json({ error: 'Service not found. Cannot attach image to non-existent service.', code: 'SERVICE_NOT_FOUND' });
    }

    const buffer = extractServiceImageBuffer(req);
    if (!buffer) {
      return res.status(400).json({ error: 'Image file is required (JPEG, PNG, or WebP).', code: 'MISSING_IMAGE_DATA' });
    }

    const oldPublicId = service.cloudinaryPublicId || service.imagePublicId;
    const oldUrl = service.imageUrl || service.image;

    // Step 1: Upload new image to Cloudinary first
    const result = await processServiceImageUpload(buffer);
    uploadedNewAsset = result;

    // Step 2: Update only image-related fields in MongoDB
    service.imageUrl = result.secure_url;
    service.image = result.secure_url;
    service.cloudinaryPublicId = result.public_id;
    service.imagePublicId = result.public_id;
    service.images = [result.secure_url, ...(service.images || []).filter(u => u !== oldUrl && u !== result.secure_url)];

    try {
      await service.save();
    } catch (dbErr) {
      // If DB update fails, clean up the newly uploaded asset so we don't leave an orphan,
      // and preserve the original service record intact!
      if (uploadedNewAsset && uploadedNewAsset.public_id && uploadedNewAsset.storage === 'cloudinary') {
        try {
          await cloudinaryService.deleteServiceImage(uploadedNewAsset.public_id);
        } catch (_) {}
      }
      throw new Error(`Database update failed: ${dbErr.message}. Previous service image preserved.`);
    }

    invalidateCatalogCache();

    // Step 3: Delete old Cloudinary image only AFTER MongoDB save succeeds
    if (oldPublicId && oldPublicId !== result.public_id && oldPublicId.startsWith('homestepin/')) {
      try {
        await cloudinaryService.deleteServiceImage(oldPublicId);
      } catch (delErr) {
        console.warn(`[Cloudinary Warning] Service #${service.customId} image replaced in DB, but failed to delete old Cloudinary asset ${oldPublicId}: ${delErr.message}`);
      }
    }

    return res.json({
      success: true,
      message: 'Service image updated successfully',
      service,
      imageUrl: result.secure_url,
      cloudinaryPublicId: result.public_id,
      imagePublicId: result.public_id,
      secure_url: result.secure_url,
      public_id: result.public_id,
      storage: result.storage,
    });
  } catch (err) {
    const statusCode = err.code === 'LIMIT_FILE_SIZE' || err.code === 'INVALID_IMAGE_TYPE' ? 400 : 500;
    return res.status(statusCode).json({
      error: err.message || 'Failed to replace service image',
      code: err.code || 'REPLACE_IMAGE_FAILED',
    });
  }
};

app.put('/api/admin/services/:id/image', authRequired, requireRoles('admin'), handleServiceImageUpload('image'), handleReplaceServiceImage);
app.post('/api/admin/services/:id/image', authRequired, requireRoles('admin'), handleServiceImageUpload('image'), handleReplaceServiceImage);

// 3. Delete Service Image (Admin-Only)
app.delete('/api/admin/services/:id/image', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const service = await Service.findOne({
      $or: [{ customId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
    });
    if (!service) return res.status(404).json({ error: 'Service not found.', code: 'SERVICE_NOT_FOUND' });

    const oldPublicId = service.cloudinaryPublicId || service.imagePublicId;
    const oldUrl = service.imageUrl || service.image;

    if (oldPublicId && oldPublicId.startsWith('homestepin/')) {
      try {
        await cloudinaryService.deleteServiceImage(oldPublicId);
      } catch (delErr) {
        console.warn(`[Cloudinary Warning] Could not delete image ${oldPublicId}: ${delErr.message}`);
      }
    }

    service.image = '';
    service.imageUrl = '';
    service.imagePublicId = '';
    service.cloudinaryPublicId = '';
    service.images = (service.images || []).filter(u => u !== oldUrl);

    await service.save();
    invalidateCatalogCache();

    return res.json({
      success: true,
      message: 'Service image deleted successfully',
      service,
    });
  } catch (err) {
    return res.status(500).json({
      error: 'Failed to delete service image: ' + err.message,
      code: 'DELETE_IMAGE_FAILED',
    });
  }
});

// 4. Retrieve Service Images Catalog (Admin-Only)
app.get('/api/admin/services/images', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const services = await Service.find({}, 'customId name category image imageUrl imagePublicId images updatedAt')
      .sort({ category: 1, name: 1 })
      .lean();

    const formatted = services.map(s => ({
      id: s._id,
      customId: s.customId,
      name: s.name,
      category: s.category,
      image: s.image || s.imageUrl || '',
      imageUrl: s.imageUrl || s.image || '',
      imagePublicId: s.imagePublicId || '',
      images: s.images || [],
      updatedAt: s.updatedAt,
      isCloudinary: Boolean(s.imagePublicId && s.imagePublicId.startsWith('homestepin/')),
    }));

    return res.json({
      success: true,
      count: formatted.length,
      cloudinaryCount: formatted.filter(f => f.isCloudinary).length,
      services: formatted,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve service images: ' + err.message });
  }
});

// Retrieve Single Service Image (Admin-Only)
app.get('/api/admin/services/:id/image', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const service = await Service.findOne(
      { $or: [{ customId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }] },
      'customId name category image imageUrl imagePublicId images updatedAt'
    ).lean();

    if (!service) return res.status(404).json({ error: 'Service not found.' });

    return res.json({
      success: true,
      image: service.image || service.imageUrl || '',
      imageUrl: service.imageUrl || service.image || '',
      imagePublicId: service.imagePublicId || '',
      images: service.images || [],
      isCloudinary: Boolean(service.imagePublicId && service.imagePublicId.startsWith('homestepin/')),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve service image: ' + err.message });
  }
});

// List All Services (Admin-Only: returns both visible and hidden services)
app.get('/api/admin/services', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { search, category, status, sort } = req.query;
    const filter = {};
    if (category && category !== 'all') {
      filter.category = String(category).trim();
    }
    if (status === 'visible') {
      filter.is_visible = { $ne: false };
      filter.active = { $ne: false };
    } else if (status === 'hidden') {
      filter.$or = [{ is_visible: false }, { active: false }];
    }
    if (search && String(search).trim()) {
      const safeRegex = new RegExp(escapeRegex(String(search).trim()), 'i');
      const searchCond = [{ name: safeRegex }, { shortName: safeRegex }, { category: safeRegex }, { description: safeRegex }];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchCond }];
        delete filter.$or;
      } else {
        filter.$or = searchCond;
      }
    }

    let sortSpec = { displayOrder: 1, createdAt: 1 };
    if (sort === 'name') sortSpec = { name: 1 };
    else if (sort === 'price_asc' || sort === 'priceAsc') sortSpec = { finalPrice: 1, priceNum: 1 };
    else if (sort === 'price_desc' || sort === 'priceDesc') sortSpec = { finalPrice: -1, priceNum: -1 };
    else if (sort === 'newest') sortSpec = { createdAt: -1 };

    const [services, categories] = await Promise.all([
      Service.find(filter).sort(sortSpec).lean(),
      Category.find({}).sort({ displayOrder: 1, name: 1 }).lean(),
    ]);

    const ratingsMap = await computeAuthoritativeServiceRatingsMap(services);
    const formattedServices = services.map(s => {
      const stats = ratingsMap.get(s._id.toString()) || { ratingAvg: null, ratingCount: 0 };
      const isVisible = s.is_visible !== false && s.active !== false;
      return {
        _id: s._id.toString(),
        id: s.customId || s.slug || s._id.toString(),
        customId: s.customId,
        name: s.name,
        shortName: s.shortName || s.name,
        slug: s.slug,
        category: s.category,
        icon: s.icon || '🛠️',
        image: s.image || s.imageUrl || (s.images && s.images[0]) || '',
        imageUrl: s.imageUrl || s.image || (s.images && s.images[0]) || '',
        imagePublicId: s.imagePublicId || s.cloudinaryPublicId || '',
        cloudinaryPublicId: s.cloudinaryPublicId || s.imagePublicId || '',
        images: Array.isArray(s.images) ? s.images : [],
        priceStart: s.priceStart || `₹${s.finalPrice || s.priceNum || 0}`,
        priceNum: s.priceNum ?? s.finalPrice ?? 0,
        discount: s.discount || 0,
        finalPrice: s.finalPrice ?? s.priceNum ?? 0,
        deepInspectionExtra: typeof s.deepInspectionExtra === 'number' ? s.deepInspectionExtra : 300,
        packages: Array.isArray(s.packages) ? s.packages : [],
        priceUnit: s.priceUnit || 'per service',
        minCharge: s.minCharge || 0,
        badge: s.badge || (s.popular ? 'POPULAR' : 'PRO'),
        highlights: Array.isArray(s.highlights) ? s.highlights : [],
        features: Array.isArray(s.features) ? s.features : [],
        inclusions: Array.isArray(s.inclusions) ? s.inclusions : [],
        exclusions: Array.isArray(s.exclusions) ? s.exclusions : [],
        instructions: s.instructions || '',
        requirements: s.requirements || '',
        duration: s.duration || '45 mins',
        durationMinutes: s.durationMinutes || 45,
        displayOrder: s.displayOrder || 0,
        popular: Boolean(s.popular),
        featured: Boolean(s.featured),
        is_visible: isVisible,
        active: isVisible,
        ratingAvg: stats.ratingAvg,
        ratingCount: stats.ratingCount,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      };
    });

    return res.json({
      success: true,
      services: formattedServices,
      categories,
      total: formattedServices.length,
    });
  } catch (err) {
    console.error('[Admin Services List Error]:', err.message);
    return res.status(500).json({ error: 'Unable to load services catalog.' });
  }
});

// Create New Service (Admin-Only)
app.post('/api/admin/services', authRequired, requireRoles('admin'), async (req, res) => {
  const {
    name,
    shortName,
    category,
    description,
    detailedDescription,
    icon,
    imageUrl,
    images,
    priceStart,
    priceNum,
    discount,
    finalPrice,
    priceUnit,
    minCharge,
    badge,
    highlights,
    features,
    inclusions,
    exclusions,
    instructions,
    requirements,
    duration,
    durationMinutes,
    displayOrder,
    popular,
    featured,
    is_visible,
    active,
  } = req.body || {};

  if (!name || !String(name).trim() || !category || !String(category).trim()) {
    return res.status(400).json({ error: 'Service name and category are required.' });
  }

  const existing = await Service.findOne({ name: String(name).trim() });
  if (existing) return res.status(409).json({ error: 'A service with this name already exists.' });

  const numVal = parseInt(String(priceNum || req.body.basePrice || priceStart || '499').replace(/[^0-9]/g, ''), 10);
  const customId = `srv_${Date.now()}`;
  let baseSlug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
  let slug = baseSlug;
  let slugSuffix = 1;
  while (await Service.findOne({ slug })) {
    slug = `${baseSlug}-${slugSuffix++}`;
  }
  const visibleState = is_visible !== undefined ? Boolean(is_visible) : (active !== undefined ? Boolean(active) : true);

  const discountVal = Number(discount) || 0;
  const finalPriceNum = finalPrice !== undefined ? Number(finalPrice) : (discountVal > 0 ? Math.round(numVal * (1 - discountVal / 100)) : numVal);

  const created = await Service.create({
    customId,
    name: name.trim(),
    shortName: shortName ? shortName.trim() : name.trim(),
    slug,
    category: category.trim(),
    description: description || '',
    detailedDescription: detailedDescription || description || '',
    icon: icon || '🛠️',
    image: req.body.image || imageUrl || (Array.isArray(images) && images[0]) || '',
    imagePublicId: req.body.imagePublicId || '',
    imageUrl: imageUrl || req.body.image || (Array.isArray(images) && images[0]) || '',
    images: Array.isArray(images) ? images : ((req.body.image || imageUrl) ? [req.body.image || imageUrl] : []),
    priceStart: priceStart || `₹${finalPriceNum || numVal}`,
    priceNum: numVal,
    discount: discountVal,
    finalPrice: finalPriceNum,
    priceUnit: priceUnit || 'per service',
    minCharge: Number(minCharge) || 0,
    badge: badge || 'PRO',
    highlights: Array.isArray(highlights) ? highlights : [],
    features: Array.isArray(features) ? features : [],
    inclusions: Array.isArray(inclusions) && inclusions.length ? inclusions : ['Professional diagnostic', 'Standard service & cleanup', 'Genuine components warranty'],
    exclusions: Array.isArray(exclusions) && exclusions.length ? exclusions : ['Major spare parts replacements', 'Unapproved electrical rewiring'],
    instructions: instructions || '',
    requirements: requirements || '',
    duration: duration || '45 mins',
    durationMinutes: Number(durationMinutes) || 45,
    displayOrder: Number(displayOrder) || 0,
    popular: Boolean(popular),
    featured: Boolean(featured),
    deepInspectionExtra: req.body.deepInspectionExtra !== undefined ? Math.max(0, Number(req.body.deepInspectionExtra) || 0) : 300,
    packages: Array.isArray(req.body.packages) ? req.body.packages : [],
    is_visible: visibleState,
    active: visibleState,
  });

  await logFinancialAudit('ADMIN_SERVICE_CREATED', created.customId, req.auth.sub, 'admin', numVal, {
    name: created.name,
    category: created.category,
    price: created.priceStart,
    is_visible: created.is_visible,
  });

  invalidateCatalogCache();
  return res.status(201).json({ success: true, service: created });
});

// Update Service (Admin-Only)
app.put('/api/admin/services/:id', authRequired, requireRoles('admin'), async (req, res) => {
  const service = await Service.findOne({
    $or: [{ customId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
  });
  if (!service) return res.status(404).json({ error: 'Service not found.' });

  if (req.body.name && req.body.name.trim() !== service.name) {
    service.name = req.body.name.trim();
    let baseSlug = req.body.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    let slug = baseSlug;
    let slugSuffix = 1;
    while (await Service.findOne({ slug, _id: { $ne: service._id } })) {
      slug = `${baseSlug}-${slugSuffix++}`;
    }
    service.slug = slug;
  }
  if (req.body.shortName !== undefined) service.shortName = req.body.shortName.trim();
  if (req.body.category) service.category = req.body.category.trim();
  if (req.body.description !== undefined) service.description = req.body.description;
  if (req.body.detailedDescription !== undefined) service.detailedDescription = req.body.detailedDescription;
  if (req.body.icon !== undefined) service.icon = req.body.icon;
  if (req.body.imageUrl !== undefined) service.imageUrl = req.body.imageUrl;
  if (req.body.image !== undefined) service.image = req.body.image;
  if (req.body.imagePublicId !== undefined) service.imagePublicId = req.body.imagePublicId;
  if (Array.isArray(req.body.images)) service.images = req.body.images;
  if (req.body.priceNum !== undefined) service.priceNum = Number(req.body.priceNum);
  if (req.body.basePrice !== undefined) service.priceNum = Number(req.body.basePrice);
  if (req.body.discount !== undefined) service.discount = Number(req.body.discount);
  if (req.body.finalPrice !== undefined) {
    service.finalPrice = Number(req.body.finalPrice);
    if (!req.body.priceStart) service.priceStart = `₹${service.finalPrice}`;
  }
  if (req.body.priceStart !== undefined) service.priceStart = req.body.priceStart;
  else if (req.body.basePrice !== undefined && req.body.finalPrice === undefined) service.priceStart = `₹${service.priceNum}`;
  if (req.body.priceUnit !== undefined) service.priceUnit = req.body.priceUnit;
  if (req.body.minCharge !== undefined) service.minCharge = Number(req.body.minCharge);
  if (req.body.badge !== undefined) service.badge = req.body.badge;
  if (Array.isArray(req.body.highlights)) service.highlights = req.body.highlights;
  if (Array.isArray(req.body.features)) service.features = req.body.features;
  if (Array.isArray(req.body.inclusions)) service.inclusions = req.body.inclusions;
  if (Array.isArray(req.body.exclusions)) service.exclusions = req.body.exclusions;
  if (req.body.instructions !== undefined) service.instructions = req.body.instructions;
  if (req.body.requirements !== undefined) service.requirements = req.body.requirements;
  if (req.body.duration !== undefined) service.duration = req.body.duration;
  if (req.body.durationMinutes !== undefined) service.durationMinutes = Number(req.body.durationMinutes);
  if (req.body.displayOrder !== undefined) service.displayOrder = Number(req.body.displayOrder);
  if (req.body.popular !== undefined) service.popular = Boolean(req.body.popular);
  if (req.body.featured !== undefined) service.featured = Boolean(req.body.featured);
  if (req.body.deepInspectionExtra !== undefined) {
    service.deepInspectionExtra = Math.max(0, Number(req.body.deepInspectionExtra) || 0);
  }
  if (Array.isArray(req.body.packages)) {
    service.packages = req.body.packages;
  }

  if (typeof req.body.is_visible === 'boolean') {
    service.is_visible = req.body.is_visible;
    service.active = req.body.is_visible;
  } else if (typeof req.body.active === 'boolean') {
    service.active = req.body.active;
    service.is_visible = req.body.active;
  }

  await service.save();

  await logFinancialAudit('ADMIN_SERVICE_UPDATED', service.customId || service._id.toString(), req.auth.sub, 'admin', service.priceNum, {
    name: service.name,
    price: service.priceStart,
    is_visible: service.is_visible,
  });

  invalidateCatalogCache();
  return res.json({ success: true, service });
});

// Toggle Service Visibility (Admin-Only)
app.patch('/api/admin/services/:id/visibility', authRequired, requireRoles('admin'), async (req, res) => {
  const service = await Service.findOne({
    $or: [{ customId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
  });
  if (!service) return res.status(404).json({ error: 'Service not found.' });

  const targetState = typeof req.body.is_visible === 'boolean'
    ? req.body.is_visible
    : (typeof req.body.active === 'boolean' ? req.body.active : !(service.is_visible !== false && service.active !== false));

  service.is_visible = targetState;
  service.active = targetState;
  await service.save();

  await logFinancialAudit('ADMIN_SERVICE_VISIBILITY_TOGGLED', service.customId || service._id.toString(), req.auth.sub, 'admin', 0, {
    name: service.name,
    is_visible: service.is_visible,
  });

  invalidateCatalogCache();
  return res.json({ success: true, is_visible: service.is_visible, active: service.active, service });
});

// Bulk Reorder Services (Admin-Only)
app.patch('/api/admin/services/reorder', authRequired, requireRoles('admin'), async (req, res) => {
  const { items } = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'Array of items with id and displayOrder is required.' });

  for (const item of items) {
    if (item.id && typeof item.displayOrder === 'number') {
      await Service.updateOne(
        { $or: [{ customId: item.id }, { _id: /^[0-9a-fA-F]{24}$/.test(item.id) ? item.id : null }] },
        { $set: { displayOrder: item.displayOrder } }
      );
    }
  }

  invalidateCatalogCache();
  return res.json({ success: true, message: 'Services display order updated.' });
});

// Permanent Service Delete (Admin-Only: checks active bookings and safely protects historical records)
app.delete('/api/admin/services/:id', authRequired, requireRoles('admin'), async (req, res) => {
  const service = await Service.findOne({
    $or: [{ customId: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
  });
  if (!service) return res.status(404).json({ error: 'Service not found.' });

  // Safety Check: Check if there are active / in-flight bookings depending on this service
  const activeBookingsCount = await Booking.countDocuments({
    service: service.name,
    status: { $nin: ['Completed', 'CANCELLED', 'PAYMENT_SETTLED', 'DISPUTED'] },
  });

  if (activeBookingsCount > 0) {
    const msg = `Cannot permanently delete service "${service.name}" because ${activeBookingsCount} active/in-progress booking(s) currently depend on it. Please complete or cancel those bookings first, or hide the service instead.`;
    return res.status(400).json({
      error: msg,
      message: msg,
      code: 'ACTIVE_BOOKINGS_EXIST',
      activeBookingsCount,
    });
  }

  // Clean up Cloudinary asset if associated with this service
  if (service.imagePublicId && service.imagePublicId.startsWith('homestepin/')) {
    try {
      await cloudinaryService.deleteServiceImage(service.imagePublicId);
    } catch (e) {
      console.warn('[Cloudinary Warning] Failed to delete image asset on service deletion:', e.message);
    }
  }

  // Delete the service from catalog. Historical completed/cancelled bookings retain their denormalized snapshots safely.
  await Service.deleteOne({ _id: service._id });

  await logFinancialAudit('ADMIN_SERVICE_DELETED', service.customId || service._id.toString(), req.auth.sub, 'admin', 0, {
    name: service.name,
    category: service.category,
  });

  invalidateCatalogCache();
  return res.json({ success: true, message: `Service "${service.name}" was permanently deleted.` });
});

// Category Image Management (Admin-Only, Cloudinary homestepin/services folder)
const handleAdminCategoryImageUpload = async (req, res) => {
  try {
    const category = await Category.findOne({
      $or: [{ slug: req.params.id }, { name: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
    });
    if (!category) return res.status(404).json({ error: 'Category not found.' });

    const buffer = extractServiceImageBuffer(req);
    if (!buffer) {
      return res.status(400).json({ error: 'Image file is required.' });
    }

    const oldPublicId = category.imagePublicId;
    const result = await processServiceImageUpload(buffer);

    if (oldPublicId && oldPublicId !== result.public_id && oldPublicId.startsWith('homestepin/')) {
      try {
        await cloudinaryService.deleteServiceImage(oldPublicId);
      } catch (e) {
        console.warn(`[Cloudinary Warning] Failed to delete old category image ${oldPublicId}:`, e.message);
      }
    }

    category.image = result.secure_url;
    category.imageUrl = result.secure_url;
    category.imagePublicId = result.public_id;
    await category.save();
    invalidateCatalogCache();

    return res.json({
      success: true,
      message: 'Category image updated successfully',
      category,
      secure_url: result.secure_url,
      public_id: result.public_id,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update category image: ' + err.message });
  }
};

app.put('/api/admin/categories/:id/image', authRequired, requireRoles('admin'), handleServiceImageUpload('image'), handleAdminCategoryImageUpload);
app.post('/api/admin/categories/:id/image', authRequired, requireRoles('admin'), handleServiceImageUpload('image'), handleAdminCategoryImageUpload);

app.delete('/api/admin/categories/:id/image', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const category = await Category.findOne({
      $or: [{ slug: req.params.id }, { name: req.params.id }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
    });
    if (!category) return res.status(404).json({ error: 'Category not found.' });

    if (category.imagePublicId && category.imagePublicId.startsWith('homestepin/')) {
      try {
        await cloudinaryService.deleteServiceImage(category.imagePublicId);
      } catch (e) {
        console.warn(`[Cloudinary Warning] Failed to delete category image ${category.imagePublicId}:`, e.message);
      }
    }

    category.image = '';
    category.imageUrl = '';
    category.imagePublicId = '';
    await category.save();
    invalidateCatalogCache();

    return res.json({ success: true, message: 'Category image removed successfully', category });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete category image: ' + err.message });
  }
});

// 7. Coupons & Offers Management (Admin-Only)

// List All Coupons (Admin-Only: returns all coupons: active, hidden, expired)
app.get('/api/admin/coupons', authRequired, requireRoles('admin'), async (req, res) => {
  const { search, status, sort } = req.query;
  const filter = {};
  const now = new Date();

  if (status === 'active') {
    filter.is_visible = { $ne: false };
    filter.active = { $ne: false };
    filter.$or = [{ expiresAt: null }, { expiresAt: { $gt: now } }];
  } else if (status === 'hidden') {
    filter.$or = [{ is_visible: false }, { active: false }];
  } else if (status === 'expired') {
    filter.expiresAt = { $lte: now };
  }

  if (search && search.trim()) {
    const q = escapeRegex(String(search).trim().slice(0, 100));
    filter.$or = [
      { code: new RegExp(q, 'i') },
      { title: new RegExp(q, 'i') },
      { description: new RegExp(q, 'i') },
    ];
  }

  let sortObj = { displayOrder: 1, createdAt: -1 };
  if (sort === 'expiry') sortObj = { expiresAt: 1 };
  else if (sort === 'code') sortObj = { code: 1 };
  else if (sort === 'newest') sortObj = { createdAt: -1 };

  const coupons = await Coupon.find(filter).sort(sortObj).lean();
  const allCoupons = await Coupon.find().lean();

  const total = allCoupons.length;
  const activeCount = allCoupons.filter(c => (c.is_visible !== false && c.active !== false && (!c.expiresAt || new Date(c.expiresAt) > now))).length;
  const hiddenCount = allCoupons.filter(c => c.is_visible === false || c.active === false).length;
  const expiredCount = allCoupons.filter(c => c.expiresAt && new Date(c.expiresAt) <= now).length;

  return res.json({
    coupons,
    stats: {
      total,
      active: activeCount,
      hidden: hiddenCount,
      expired: expiredCount,
    },
  });
});

// Create Coupon (Admin-Only)
app.post('/api/admin/coupons', authRequired, requireRoles('admin'), async (req, res) => {
  const {
    code,
    title,
    description,
    discountType,
    discountValue,
    amount,
    percent,
    maxDiscount,
    minOrderAmount,
    applicableService,
    applicableCategory,
    startDate,
    expiresAt,
    usageLimit,
    perUserLimit,
    newCustomerOnly,
    paymentMethods,
    displayOrder,
    terms,
    is_visible,
    active,
  } = req.body;

  if (!code) return res.status(400).json({ error: 'Coupon code is required.' });

  const upperCode = code.trim().toUpperCase();
  const existing = await Coupon.findOne({ code: upperCode });
  if (existing) return res.status(409).json({ error: 'Coupon code already exists.' });

  const numAmount = amount !== undefined ? Number(amount) : (discountType === 'flat' ? Number(discountValue) : 0);
  const numPercent = percent !== undefined ? Number(percent) : (discountType === 'percentage' ? Number(discountValue) : 0);
  const visibleState = is_visible !== undefined ? Boolean(is_visible) : (active !== undefined ? Boolean(active) : true);

  const created = await Coupon.create({
    code: upperCode,
    title: title || (numAmount ? `Flat ₹${numAmount} OFF` : `${numPercent}% Instant Discount`),
    description: description || `Use code ${upperCode} at checkout to save on home services.`,
    discountType: discountType || (numPercent > 0 ? 'percentage' : 'flat'),
    discountValue: discountValue !== undefined ? Number(discountValue) : (numPercent || numAmount || 0),
    amount: numAmount || 0,
    percent: numPercent || 0,
    maxDiscount: Number(maxDiscount) || (numAmount || 250),
    minOrderAmount: Number(minOrderAmount) || (numAmount ? numAmount * 4 : 299),
    applicableService: applicableService || 'all',
    applicableCategory: applicableCategory || 'all',
    startDate: startDate ? new Date(startDate) : null,
    expiresAt: expiresAt ? new Date(expiresAt) : null,
    usageLimit: Number(usageLimit) || 0,
    perUserLimit: Number(perUserLimit) || 1,
    newCustomerOnly: Boolean(newCustomerOnly),
    paymentMethods: Array.isArray(paymentMethods) ? paymentMethods : [],
    displayOrder: Number(displayOrder) || 0,
    terms: Array.isArray(terms) ? terms.join('\n') : (terms || ''),
    is_visible: visibleState,
    active: visibleState,
  });

  await logFinancialAudit('ADMIN_COUPON_CREATED', created.code, req.auth.sub, 'admin', created.amount, {
    code: created.code,
    amount: created.amount,
    percent: created.percent,
    is_visible: created.is_visible,
  });

  return res.status(201).json({ success: true, coupon: created });
});

// Update Coupon (Admin-Only)
app.put('/api/admin/coupons/:id', authRequired, requireRoles('admin'), async (req, res) => {
  const coupon = await Coupon.findOne({
    $or: [{ code: req.params.id.toUpperCase() }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
  });
  if (!coupon) return res.status(404).json({ error: 'Coupon not found.' });

  if (req.body.title !== undefined) coupon.title = req.body.title;
  if (req.body.description !== undefined) coupon.description = req.body.description;
  if (req.body.discountType !== undefined) coupon.discountType = req.body.discountType;
  if (req.body.discountValue !== undefined) coupon.discountValue = Number(req.body.discountValue);
  if (req.body.amount !== undefined) coupon.amount = Number(req.body.amount);
  if (req.body.percent !== undefined) coupon.percent = Number(req.body.percent);
  if (req.body.maxDiscount !== undefined) coupon.maxDiscount = Number(req.body.maxDiscount);
  if (req.body.minOrderAmount !== undefined) coupon.minOrderAmount = Number(req.body.minOrderAmount);
  if (req.body.applicableService !== undefined) coupon.applicableService = req.body.applicableService;
  if (req.body.applicableCategory !== undefined) coupon.applicableCategory = req.body.applicableCategory;
  if (req.body.startDate !== undefined) coupon.startDate = req.body.startDate ? new Date(req.body.startDate) : null;
  if (req.body.expiresAt !== undefined) coupon.expiresAt = req.body.expiresAt ? new Date(req.body.expiresAt) : null;
  if (req.body.usageLimit !== undefined) coupon.usageLimit = Number(req.body.usageLimit);
  if (req.body.perUserLimit !== undefined) coupon.perUserLimit = Number(req.body.perUserLimit);
  if (req.body.newCustomerOnly !== undefined) coupon.newCustomerOnly = Boolean(req.body.newCustomerOnly);
  if (req.body.paymentMethods !== undefined) coupon.paymentMethods = Array.isArray(req.body.paymentMethods) ? req.body.paymentMethods : [];
  if (req.body.displayOrder !== undefined) coupon.displayOrder = Number(req.body.displayOrder);
  if (req.body.terms !== undefined) coupon.terms = Array.isArray(req.body.terms) ? req.body.terms.join('\n') : req.body.terms;

  if (typeof req.body.is_visible === 'boolean') {
    coupon.is_visible = req.body.is_visible;
    coupon.active = req.body.is_visible;
  } else if (typeof req.body.active === 'boolean') {
    coupon.active = req.body.active;
    coupon.is_visible = req.body.active;
  }

  // Ensure amount & percent reflect discountType & discountValue if provided
  if (req.body.discountType === 'flat' && req.body.discountValue !== undefined) {
    coupon.amount = Number(req.body.discountValue);
    coupon.percent = 0;
  } else if (req.body.discountType === 'percentage' && req.body.discountValue !== undefined) {
    coupon.percent = Number(req.body.discountValue);
    coupon.amount = 0;
  }

  await coupon.save();

  await logFinancialAudit('ADMIN_COUPON_UPDATED', coupon.code, req.auth.sub, 'admin', coupon.amount, {
    code: coupon.code,
    active: coupon.active,
    is_visible: coupon.is_visible,
  });

  return res.json({ success: true, coupon });
});

// Toggle Coupon Visibility (Admin-Only)
app.patch('/api/admin/coupons/:id/visibility', authRequired, requireRoles('admin'), async (req, res) => {
  const coupon = await Coupon.findOne({
    $or: [{ code: req.params.id.toUpperCase() }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
  });
  if (!coupon) return res.status(404).json({ error: 'Coupon not found.' });

  const targetState = typeof req.body.is_visible === 'boolean'
    ? req.body.is_visible
    : (typeof req.body.active === 'boolean' ? req.body.active : !(coupon.is_visible !== false && coupon.active !== false));

  coupon.is_visible = targetState;
  coupon.active = targetState;
  await coupon.save();

  await logFinancialAudit('ADMIN_COUPON_VISIBILITY_TOGGLED', coupon.code, req.auth.sub, 'admin', 0, {
    code: coupon.code,
    is_visible: coupon.is_visible,
  });

  return res.json({ success: true, is_visible: coupon.is_visible, active: coupon.active, coupon });
});

// Bulk Reorder Coupons (Admin-Only)
app.patch('/api/admin/coupons/reorder', authRequired, requireRoles('admin'), async (req, res) => {
  const { items } = req.body;
  if (!Array.isArray(items)) return res.status(400).json({ error: 'Array of items with id/code and displayOrder is required.' });

  for (const item of items) {
    const key = item.id || item.code;
    if (key && typeof item.displayOrder === 'number') {
      await Coupon.updateOne(
        { $or: [{ code: String(key).toUpperCase() }, { _id: /^[0-9a-fA-F]{24}$/.test(key) ? key : null }] },
        { $set: { displayOrder: item.displayOrder } }
      );
    }
  }

  return res.json({ success: true, message: 'Coupons display order updated.' });
});

// Permanent Coupon Delete (Admin-Only: checks active bookings and safely protects historical records)
app.delete('/api/admin/coupons/:id', authRequired, requireRoles('admin'), async (req, res) => {
  const coupon = await Coupon.findOne({
    $or: [{ code: req.params.id.toUpperCase() }, { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null }],
  });
  if (!coupon) return res.status(404).json({ error: 'Coupon not found.' });

  // Safety check: protect any ongoing / active bookings that have this coupon applied
  const activeBookingsCount = await Booking.countDocuments({
    'priceBreakdown.couponCode': coupon.code,
    status: { $nin: ['Completed', 'CANCELLED', 'PAYMENT_SETTLED', 'DISPUTED'] },
  });

  if (activeBookingsCount > 0) {
    const msg = `Cannot permanently delete coupon "${coupon.code}" because it is currently applied to ${activeBookingsCount} active booking(s). Please hide or disable the coupon instead.`;
    return res.status(400).json({
      error: msg,
      message: msg,
      code: 'ACTIVE_BOOKINGS_EXIST',
      activeBookingsCount,
    });
  }

  await Coupon.deleteOne({ _id: coupon._id });

  await logFinancialAudit('ADMIN_COUPON_DELETED', coupon.code, req.auth.sub, 'admin', 0, {
    code: coupon.code,
  });

  return res.json({ success: true, message: `Coupon "${coupon.code}" was permanently deleted.` });
});

// Coupon Analytics (Admin-Only)
app.get('/api/admin/coupons/:id/analytics', authRequired, requireRoles('admin'), async (req, res) => {
  const analytics = await couponService.getCouponAnalytics(req.params.id);
  if (!analytics) return res.status(404).json({ error: 'Coupon not found.' });
  return res.json({ success: true, analytics });
});

// Coupons Overview Analytics (Admin-Only)
app.get('/api/admin/coupons-overview', authRequired, requireRoles('admin'), async (req, res) => {
  const allCoupons = await Coupon.find().lean();
  const allUsages = await CouponUsage.find({ status: 'redeemed' }).lean();

  const totalCoupons = allCoupons.length;
  const now = new Date();
  const activeCoupons = allCoupons.filter(c => c.active !== false && c.is_visible !== false && (!c.expiresAt || new Date(c.expiresAt) > now)).length;
  const totalRedemptions = allUsages.length;
  const uniqueRedeemingCustomers = new Set(allUsages.map(u => u.customerId)).size;
  const totalDiscountGranted = allUsages.reduce((sum, u) => sum + (u.discountAmount || 0), 0);
  const totalRevenueGenerated = allUsages.reduce((sum, u) => sum + (u.originalAmount || 0), 0);

  return res.json({
    success: true,
    overview: {
      totalCoupons,
      activeCoupons,
      totalRedemptions,
      uniqueRedeemingCustomers,
      totalDiscountGranted,
      totalRevenueGenerated,
    },
  });
});

// 8. Payments, Financials & Refunds
app.get('/api/admin/financials', authRequired, requireRoles('admin'), async (req, res) => {
  const [payments, allBookings] = await Promise.all([
    Payment.find().sort({ createdAt: -1 }).lean(),
    Booking.find().sort({ createdAt: -1 }).lean(),
  ]);

  const COLLECTED_STATUSES = new Set([
    'PAID',
    'SUCCESS',
    'Captured',
    'CAPTURED',
    'COMPLETED',
    'COD_COLLECTED',
    'COLLECTED',
    'Settled',
    'SETTLED',
    'Paid',
    'PAID ONLINE',
  ]);
  const COMPLETED_WORK_STATUSES = new Set([
    BOOKING_STATES.COMPLETED,
    BOOKING_STATES.WORK_FINISHED,
    BOOKING_STATES.CUSTOMER_CONFIRMED,
    BOOKING_STATES.PAYMENT_COMPLETED,
    'Completed',
    'COMPLETED',
    'PAYMENT_SETTLED',
    'Finished',
    'Settled',
  ]);

  const getAmt = b =>
    Number(b.codConfirmedAmount || b.priceNum) ||
    (typeof b.price === 'string' ? parseFloat(b.price.replace(/[^0-9.]/g, '')) : 0) ||
    0;

  const isCod = b =>
    !b.paymentMethod ||
    /cash|cod/i.test(String(b.paymentMethod)) ||
    /cash|cod/i.test(String(b.paymentStatus || ''));

  const paidPayments = payments.filter(p => COLLECTED_STATUSES.has(p.status));
  const paidBookingIds = new Set(paidPayments.map(p => String(p.bookingId)));

  // Only bookings that are actually collected/paid (never uncollected COD!)
  const collectedBookingsWithoutPaymentDoc = allBookings.filter(b => {
    const bId = String(b.customId || b.id || b._id);
    if (paidBookingIds.has(bId)) return false;
    if (isCod(b)) {
      return Boolean(b.codCollectedAt) || ['COD_COLLECTED', 'COLLECTED', 'PAID', 'Settled', 'SETTLED'].includes(b.paymentStatus);
    }
    return COMPLETED_WORK_STATUSES.has(b.status) || COLLECTED_STATUSES.has(b.paymentStatus);
  });

  const paymentRevenue = paidPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const bookingRevenue = collectedBookingsWithoutPaymentDoc.reduce((sum, b) => sum + getAmt(b), 0);
  const totalRevenue = paymentRevenue + bookingRevenue;
  const platformCommission = Math.round(totalRevenue * 0.2);
  const workerEarnings = totalRevenue - platformCommission;

  // COD Reconciliation & Partner-Wise Collection
  let codCollected = 0;
  let codOutstanding = 0;
  let pendingCashCollectionCount = 0;
  let totalCompletedBookings = 0;
  let approvedExtrasTotal = 0;
  const partnerCodMap = {};
  const codRecords = [];

  for (const b of allBookings) {
    const bId = String(b.customId || b.id || b._id);
    const isCompletedWork = COMPLETED_WORK_STATUSES.has(b.status);
    if (isCompletedWork) {
      totalCompletedBookings += 1;
      approvedExtrasTotal += Number(b.approvedExtraAmount || 0);
    }

    if (!isCod(b) || b.status === BOOKING_STATES.CANCELLED || b.status === 'Cancelled') continue;

    const amt = getAmt(b);
    const isCollected =
      Boolean(b.codCollectedAt) ||
      ['COD_COLLECTED', 'COLLECTED', 'PAID', 'Settled', 'SETTLED'].includes(b.paymentStatus) ||
      paidBookingIds.has(bId);

    const pId = String(b.codCollectedBy || b.providerId || 'UNASSIGNED');
    const pName = b.providerName || 'Unassigned Partner';
    if (!partnerCodMap[pId]) {
      partnerCodMap[pId] = {
        partnerId: pId,
        partnerName: pName,
        collectedAmount: 0,
        pendingAmount: 0,
        collectedCount: 0,
        pendingCount: 0,
        lastCollectedAt: null,
      };
    }

    if (isCollected) {
      codCollected += amt;
      partnerCodMap[pId].collectedAmount += amt;
      partnerCodMap[pId].collectedCount += 1;
      if (b.codCollectedAt && (!partnerCodMap[pId].lastCollectedAt || new Date(b.codCollectedAt) > new Date(partnerCodMap[pId].lastCollectedAt))) {
        partnerCodMap[pId].lastCollectedAt = b.codCollectedAt;
      }
      codRecords.push({
        bookingId: bId,
        customerName: b.customerName,
        partnerId: pId,
        partnerName: pName,
        amount: amt,
        status: 'COD_COLLECTED',
        workStatus: b.status,
        collectedAt: b.codCollectedAt || b.updatedAt,
      });
    } else if (isCompletedWork || !['Cancelled', 'CANCELLED'].includes(b.status)) {
      codOutstanding += amt;
      if (isCompletedWork) pendingCashCollectionCount += 1;
      partnerCodMap[pId].pendingAmount += amt;
      partnerCodMap[pId].pendingCount += 1;
      codRecords.push({
        bookingId: bId,
        customerName: b.customerName,
        partnerId: pId,
        partnerName: pName,
        amount: amt,
        status: isCompletedWork ? 'CASH_COLLECTION_PENDING' : 'COD_DUE',
        workStatus: b.status,
        collectedAt: null,
      });
    }
  }

  const bookingTransactions = collectedBookingsWithoutPaymentDoc.map(b => ({
    _id: b._id,
    customId: `PAY-${b.customId || b.id}`,
    bookingId: b.customId || b.id,
    customerId: b.customerId,
    customerName: b.customerName,
    amount: getAmt(b),
    currency: 'INR',
    status: isCod(b) ? 'COD_COLLECTED' : 'PAID',
    method: b.paymentMethod || 'Online / UPI',
    provider: isCod(b) ? 'Cash on Services' : 'Historical Online Payment',
    collectedBy: b.codCollectedBy || b.providerId || null,
    collectedAt: b.codCollectedAt || b.finishedAt || b.updatedAt,
    createdAt: b.createdAt,
  }));

  const allTransactions = [...payments, ...bookingTransactions].sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
  );

  return res.json({
    summary: {
      totalRevenue: `₹${totalRevenue.toLocaleString('en-IN')}`,
      totalRevenueNum: totalRevenue,
      platformCommission: `₹${platformCommission.toLocaleString('en-IN')}`,
      workerEarnings: `₹${workerEarnings.toLocaleString('en-IN')}`,
      codCollected,
      codOutstanding,
      pendingCashCollectionCount,
      totalCompletedBookings,
      approvedExtrasTotal,
      transactionsCount: allTransactions.length,
      refundsCount: payments.filter(p => p.status === 'REFUNDED').length,
    },
    partnerWiseCod: Object.values(partnerCodMap),
    codRecords,
    payments: allTransactions,
    refunds: payments.filter(p => p.status === 'REFUNDED'),
  });
});

// Process Refund Workflow (Admin-Authenticated with Atomic Concurrency Protection)
app.post('/api/admin/financials/refund', authRequired, requireRoles('admin'), async (req, res) => {
  const { paymentId, bookingId, amount, reason } = req.body;
  if (!paymentId && !bookingId) return res.status(400).json({ error: 'Payment ID or Booking ID is required.' });

  let payment = null;
  if (paymentId) {
    payment = await Payment.findOne({
      $or: [
        { customId: paymentId },
        { orderId: paymentId },
        { razorpayPaymentId: paymentId },
        { paymentId: paymentId },
      ],
    }).sort({ createdAt: -1 });
  }

  if (!payment && bookingId) {
    payment = await Payment.findOne({
      bookingId,
      status: { $in: ['PAID', 'CAPTURED', 'Settled', 'PARTIALLY_REFUNDED', 'REFUNDED'] },
    }).sort({ createdAt: -1 });

    if (!payment) {
      payment = await Payment.findOne({ bookingId }).sort({ createdAt: -1 });
    }
  }

  if (!payment) {
    return res.status(404).json({ error: 'Payment not found.', code: 'PAYMENT_NOT_FOUND' });
  }

  const remainingRefundable = Math.max(0, (payment.amount || 0) - (payment.refundAmount || 0));
  if (payment.status === 'REFUNDED' || remainingRefundable <= 0) {
    return res.status(400).json({ error: 'This payment has already been fully refunded.', code: 'ALREADY_REFUNDED' });
  }

  if (!['PAID', 'CAPTURED', 'Settled', 'PARTIALLY_REFUNDED'].includes(payment.status)) {
    return res.status(400).json({ error: `Cannot refund payment in ${payment.status} status. Only captured or partially refunded payments are eligible.`, code: 'INELIGIBLE_FOR_REFUND' });
  }

  const refundAmt = amount !== undefined && amount !== null ? Number(amount) : remainingRefundable;
  if (isNaN(refundAmt) || refundAmt <= 0) {
    return res.status(400).json({ error: 'Refund amount must be a positive number greater than zero.', code: 'INVALID_REFUND_AMOUNT' });
  }

  if (refundAmt > remainingRefundable) {
    return res.status(400).json({
      error: `Requested refund amount (₹${refundAmt}) exceeds the remaining refundable balance (₹${remainingRefundable}).`,
      code: 'EXCESSIVE_REFUND_AMOUNT',
      remainingRefundable,
    });
  }

  // Atomic concurrency lock: Transition status to REFUND_IN_FLIGHT to prevent race conditions
  const lockedPayment = await Payment.findOneAndUpdate(
    {
      _id: payment._id,
      status: { $in: ['PAID', 'CAPTURED', 'Settled', 'PARTIALLY_REFUNDED'] },
    },
    {
      $set: { status: 'REFUND_IN_FLIGHT' },
    },
    { new: true }
  );

  if (!lockedPayment) {
    return res.status(409).json({
      error: 'A refund operation is already in progress for this payment or its status has changed.',
      code: 'REFUND_CONFLICT',
    });
  }

  const totalRefunded = (lockedPayment.refundAmount || 0) + refundAmt;
  const isFullyRefunded = totalRefunded >= lockedPayment.amount;
  const finalPaymentStatus = isFullyRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
  const finalRefundStatus = isFullyRefunded ? 'REFUNDED' : 'PARTIAL';

  lockedPayment.status = finalPaymentStatus;
  lockedPayment.refundAmount = totalRefunded;
  lockedPayment.refundReason = reason || 'Customer service dispute resolution';
  lockedPayment.refundedAt = new Date();
  lockedPayment.refundStatus = finalRefundStatus;
  await lockedPayment.save();

  const effectiveBookingId = bookingId || lockedPayment?.bookingId;
  let updatedBooking = null;
  if (effectiveBookingId) {
    updatedBooking = await findBookingById(effectiveBookingId);
    if (updatedBooking) {
      updatedBooking.paymentStatus = finalPaymentStatus;
      updatedBooking.refundStatus = finalRefundStatus;
      updatedBooking.refundAmount = totalRefunded;
      if (Array.isArray(updatedBooking.history)) {
        updatedBooking.history.push({
          from: updatedBooking.paymentStatus,
          to: finalPaymentStatus,
          by: req.auth.sub,
          role: 'admin',
          action: isFullyRefunded ? 'PAYMENT_REFUNDED' : 'PAYMENT_PARTIALLY_REFUNDED',
          note: `Admin processed refund of ₹${refundAmt}. Reason: ${reason || 'Resolution'}. Total refunded: ₹${totalRefunded}`,
          at: new Date(),
        });
      }
      await updatedBooking.save();
    }
  }

  await logFinancialAudit('ADMIN_PROCESS_REFUND', lockedPayment?.customId || effectiveBookingId, req.auth.sub, 'admin', refundAmt, {
    bookingId: effectiveBookingId,
    reason,
    refundId: lockedPayment?.refundId,
    totalRefunded,
    isFullyRefunded,
  });

  return res.json({
    success: true,
    message: `${isFullyRefunded ? 'Full' : 'Partial'} refund processed and recorded successfully.`,
    refund: lockedPayment,
    refundAmount: refundAmt,
    totalRefunded,
    remainingRefundable: Math.max(0, lockedPayment.amount - totalRefunded),
  });
});

// Worker Payout Review & Approval
app.post('/api/admin/financials/payout', authRequired, requireRoles('admin'), async (req, res) => {
  const { workerId, amount, notes } = req.body;
  const worker = await findUserByIdOrIdentifier(workerId);
  if (!worker || worker.role !== 'worker') return res.status(404).json({ error: 'Worker not found.' });

  const payoutAmount = Number(amount) || worker.walletBalance || 0;
  worker.walletBalance = Math.max(0, (worker.walletBalance || 0) - payoutAmount);
  await worker.save();

  await logFinancialAudit('ADMIN_WORKER_PAYOUT', worker.customId || worker._id.toString(), req.auth.sub, 'admin', payoutAmount, {
    workerName: worker.name,
    amount: payoutAmount,
    notes: notes || 'Bi-weekly payout disbursement',
  });

  return res.json({
    success: true,
    message: `Payout of ₹${payoutAmount} approved for ${worker.name}.`,
    remainingBalance: worker.walletBalance,
  });
});

// 9. Reviews & Ratings Moderation
app.get('/api/admin/reviews', authRequired, requireRoles('admin'), async (req, res) => {
  const { rating, moderationStatus } = req.query;
  let query = { rating: { $ne: null } };

  if (rating && rating !== 'all') {
    query.rating = Number(rating);
  }

  if (moderationStatus && moderationStatus !== 'all') {
    query.moderationStatus = moderationStatus;
  }

  const bookingsWithReviews = await Booking.find(query).sort({ updatedAt: -1 }).lean();
  const bookingIds = bookingsWithReviews.map(b => b.customId || b._id.toString());
  const reviewDocs = await Review.find({ booking: { $in: bookingIds }, isDeleted: { $ne: true } }).lean();
  const reviewMap = new Map(reviewDocs.map(r => [r.booking, r]));

  const reviews = bookingsWithReviews.map(b => {
    const bId = b.customId || b._id.toString();
    const rDoc = reviewMap.get(bId);
    return {
      id: `REV-${bId.replace('BK-', '')}`,
      bookingId: bId,
      customerName: b.customerName,
      providerName: b.providerName,
      service: b.service,
      rating: b.rating,
      serviceQuality: rDoc?.serviceQuality || b.rating,
      professionalBehaviour: rDoc?.professionalBehaviour || b.rating,
      workQuality: rDoc?.workQuality || b.rating,
      review: b.review || rDoc?.comment || 'No written comment.',
      moderationStatus: b.moderationStatus || rDoc?.moderationStatus || 'Approved',
      createdAt: rDoc?.createdAt ? new Date(rDoc.createdAt).toISOString() : (b.updatedAt ? b.updatedAt.toISOString() : new Date().toISOString()),
    };
  });

  return res.json({ reviews });
});

app.patch('/api/admin/reviews/:id/moderate', authRequired, requireRoles('admin'), async (req, res) => {
  const { moderationStatus, reason } = req.body;
  const rawId = req.params.id.replace('REV-', 'BK-');
  const booking = await findBookingById(rawId);
  if (!booking) return res.status(404).json({ error: 'Review/Booking not found.' });

  booking.moderationStatus = moderationStatus || 'Approved';
  await booking.save();

  await Review.updateOne(
    { booking: booking.customId || booking.id },
    { $set: { moderationStatus: booking.moderationStatus } }
  ).catch(() => {});

  if (booking.service) await recalculateServiceRating(booking.service);
  if (Array.isArray(booking.cartItems)) {
    for (const it of booking.cartItems) {
      if (it.serviceId) await recalculateServiceRating(it.serviceId);
    }
  }

  if (booking.providerId) {
    const worker = await findUserByIdOrIdentifier(booking.providerId);
    if (worker) {
      const allApproved = await Booking.find({
        providerId: booking.providerId,
        rating: { $gte: 1, $lte: 5 },
        status: { $in: ['Completed', 'COMPLETED', 'Finished', 'Settled', 'PAYMENT_SETTLED'] },
        moderationStatus: { $nin: ['Rejected', 'rejected', 'Spam', 'spam'] },
      }).select('rating').lean();
      const count = allApproved.length;
      worker.ratingAvg = count > 0 ? Number((allApproved.reduce((sum, b) => sum + b.rating, 0) / count).toFixed(2)) : null;
      worker.ratingCount = count;
      await worker.save();
    }
  }

  await logFinancialAudit('ADMIN_REVIEW_MODERATION', booking.customId, req.auth.sub, 'admin', 0, {
    moderationStatus: booking.moderationStatus,
    reason: reason || 'Admin content policy review',
  });

  return res.json({ success: true, moderationStatus: booking.moderationStatus });
});

// Admin manual sync/recalculation of all service ratings
app.post('/api/admin/services/recalculate-ratings', authRequired, requireRoles('admin'), async (req, res) => {
  const results = await recalculateAllServiceRatings();
  return res.json({ success: true, count: results.length, results });
});

// 10. Complaints & Dispute Center
app.get('/api/admin/complaints', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { status, category, search } = req.query;
    const allDocs = await Complaint.find({}).sort({ createdAt: -1 }).lean();
    const counts = {
      all: allDocs.length,
      pending: 0,
      SUBMITTED: 0,
      UNDER_REVIEW: 0,
      IN_PROGRESS: 0,
      WAITING_FOR_CUSTOMER: 0,
      RESOLVED: 0,
      REJECTED: 0,
      CLOSED: 0,
    };

    const serializedAll = allDocs.map(doc => {
      const s = complaintService.serializeComplaint(doc);
      if (typeof counts[s.status] === 'number') counts[s.status] += 1;
      if (complaintService.PENDING_COMPLAINT_STATUSES.includes(s.status)) counts.pending += 1;
      return s;
    });

    const filtered = serializedAll.filter(c => {
      if (status && status !== 'all' && status !== 'ALL') {
        if (status === 'PENDING_ALL') {
          if (!complaintService.PENDING_COMPLAINT_STATUSES.includes(c.status)) return false;
        } else if (c.status !== complaintService.normalizeComplaintStatus(status)) {
          return false;
        }
      }
      if (category && category !== 'all' && category !== 'ALL') {
        if (c.category.toLowerCase() !== String(category).trim().toLowerCase()) return false;
      }
      if (search && String(search).trim()) {
        const q = String(search).trim().toLowerCase();
        const match =
          String(c.complaintId || '').toLowerCase().includes(q) ||
          String(c.customerName || '').toLowerCase().includes(q) ||
          String(c.customerId || '').toLowerCase().includes(q) ||
          String(c.bookingId || '').toLowerCase().includes(q) ||
          String(c.subject || '').toLowerCase().includes(q) ||
          String(c.description || '').toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });

    return res.json({ complaints: filtered, counts });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve complaints.' });
  }
});

app.get('/api/admin/complaints/:id', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const doc = await Complaint.findOne({
      $or: [
        { complaintId: req.params.id },
        { customId: req.params.id },
        { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
      ],
    }).lean();
    if (!doc) return res.status(404).json({ error: 'Complaint not found.' });

    let booking = null;
    if (doc.bookingId) {
      booking = await Booking.findOne({
        $or: [
          { customId: doc.bookingId },
          { _id: /^[0-9a-fA-F]{24}$/.test(doc.bookingId) ? doc.bookingId : null },
        ],
      })
        .select('customId service category status scheduledDate scheduledSlot totalAmount providerName providerPhone address createdAt')
        .lean();
    }

    return res.json({ complaint: complaintService.serializeComplaint(doc), booking });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load complaint details.' });
  }
});

async function handleAdminComplaintUpdate(req, res, forcedStatus = null) {
  try {
    const complaint = await Complaint.findOne({
      $or: [
        { complaintId: req.params.id },
        { customId: req.params.id },
        { _id: /^[0-9a-fA-F]{24}$/.test(req.params.id) ? req.params.id : null },
      ],
    });
    if (!complaint) return res.status(404).json({ error: 'Complaint not found.' });

    const prevStatus = complaintService.normalizeComplaintStatus(complaint.status);
    const prevResponse = String(complaint.adminResponse || complaint.adminNotes || '').trim();

    const rawNextStatus = forcedStatus || req.body?.status;
    const nextStatus = rawNextStatus ? complaintService.normalizeComplaintStatus(rawNextStatus) : prevStatus;
    if (!complaintService.CANONICAL_COMPLAINT_STATUSES.includes(nextStatus)) {
      return res.status(400).json({ error: `Invalid complaint status: ${rawNextStatus}` });
    }

    const incomingResponse = req.body?.adminResponse !== undefined ? req.body.adminResponse : req.body?.notes;
    const cleanResponse = incomingResponse !== undefined ? String(incomingResponse || '').trim() : prevResponse;
    const assignToAdminId = req.body?.assignedAdminId;
    const assignToAdminName = req.body?.assignedAdminName;

    const statusChanged = nextStatus !== prevStatus;
    const responseChanged = incomingResponse !== undefined && cleanResponse !== prevResponse && cleanResponse.length > 0;

    complaint.status = nextStatus;
    if (incomingResponse !== undefined) {
      complaint.adminResponse = cleanResponse;
      complaint.adminNotes = cleanResponse;
    }

    if (req.body?.assignToMe) {
      complaint.assignedAdminId = String(req.auth.sub);
      complaint.assignedAdminName = req.auth.name || 'Admin';
      complaint.assignedTo = String(req.auth.sub);
    } else if (assignToAdminId !== undefined) {
      complaint.assignedAdminId = assignToAdminId || null;
      complaint.assignedAdminName = assignToAdminName || null;
      complaint.assignedTo = assignToAdminId || null;
    }

    if (['RESOLVED', 'CLOSED'].includes(nextStatus) && !complaint.resolvedAt) {
      complaint.resolvedAt = new Date();
      complaint.resolvedBy = req.auth.sub;
    }

    if (statusChanged || responseChanged) {
      if (!Array.isArray(complaint.statusHistory)) complaint.statusHistory = [];
      complaint.statusHistory.push({
        status: nextStatus,
        at: new Date(),
        by: String(req.auth.sub),
        byName: req.auth.name || 'Admin',
        byRole: 'admin',
        note: cleanResponse || `Status updated to ${nextStatus}`,
      });
    }

    await complaint.save();
    const serialized = complaintService.serializeComplaint(complaint);
    const counts = await complaintService.getComplaintCountsFromDb();

    await logFinancialAudit(
      'ADMIN_COMPLAINT_UPDATE',
      serialized.complaintId,
      req.auth.sub,
      'admin',
      0,
      { status: nextStatus, adminResponse: cleanResponse }
    );

    // Real-time WebSocket sync to Admin and Customer
    broadcastToAdmins({ type: 'COMPLAINT_UPDATED', complaint: serialized, counts });
    if (complaint.customerId) {
      broadcastToRoom(`user_${complaint.customerId}`, { type: 'COMPLAINT_UPDATED', complaint: serialized });
    }
    if (complaint.customer) {
      broadcastToRoom(`user_${String(complaint.customer)}`, { type: 'COMPLAINT_UPDATED', complaint: serialized });
    }

    // FCM + persistent notification to customer on status change or admin response (once per update)
    if ((statusChanged || responseChanged) && complaint.customerId) {
      const statusLabel = nextStatus.replace(/_/g, ' ');
      const title =
        nextStatus === 'RESOLVED'
          ? 'Complaint Resolved'
          : nextStatus === 'REJECTED'
          ? 'Complaint Update: Rejected'
          : responseChanged
          ? 'New Response on Your Complaint'
          : `Complaint Status: ${statusLabel}`;

      const body = responseChanged
        ? `${serialized.complaintId}: ${cleanResponse.slice(0, 120)}`
        : `Your complaint ${serialized.complaintId} is now ${statusLabel}.`;

      await createAndDispatchNotification({
        recipientId: complaint.customerId,
        eventId: `evt_complaint_upd_${serialized.complaintId}_${nextStatus}_${Date.now()}`,
        type: 'COMPLAINT_UPDATED',
        title,
        body,
        bookingId: serialized.bookingId || undefined,
        data: {
          complaintId: serialized.complaintId,
          status: nextStatus,
        },
      });
    }

    return res.json({ success: true, complaint: serialized, counts });
  } catch (err) {
    console.error('[Admin Complaint Update Error]:', err);
    return res.status(500).json({ error: 'Failed to update complaint.' });
  }
}

app.patch(['/api/admin/complaints/:id', '/api/complaints/:id'], authRequired, requireRoles('admin'), async (req, res) => {
  return handleAdminComplaintUpdate(req, res, null);
});

app.post('/api/admin/complaints/:id/resolve', authRequired, requireRoles('admin'), async (req, res) => {
  return handleAdminComplaintUpdate(req, res, 'RESOLVED');
});

// 11. Admin Operational Notifications Feed
app.get('/api/admin/notifications', authRequired, requireRoles('admin'), async (req, res) => {
  const pendingKycCount = await User.countDocuments({ role: 'worker', kycStatus: 'pending' });
  const openComplaintsCount = await Complaint.countDocuments({ status: { $in: complaintService.ACTIVE_COMPLAINT_STATUS_VARIANTS } });

  const adminNotifications = [
    {
      id: 'notif_kyc_alert',
      type: 'KYC_PENDING',
      title: 'Pending Worker KYC Submissions',
      body: `${pendingKycCount} partner applications are awaiting verification approval.`,
      severity: pendingKycCount > 0 ? 'warning' : 'info',
      createdAt: new Date().toISOString(),
    },
    {
      id: 'notif_complaint_alert',
      type: 'COMPLAINT_OPEN',
      title: 'Active Support Disputes',
      body: `${openComplaintsCount} customer complaints require immediate review.`,
      severity: openComplaintsCount > 0 ? 'alert' : 'info',
      createdAt: new Date().toISOString(),
    },
  ];

  return res.json({ notifications: adminNotifications });
});

// 12. Marketplace Analytics Engine
app.get('/api/admin/analytics', authRequired, requireRoles('admin'), async (req, res) => {
  const { range = '30d' } = req.query;

  // Execute all independent analytics queries concurrently to prevent sequential DB round-trip latency
  const [
    totalBookings,
    completedBookings,
    cancelledBookings,
    payments,
    assignedOffers,
    uniqueCustomers,
    repeatCustomersAgg,
    services,
  ] = await Promise.all([
    Booking.countDocuments(),
    Booking.countDocuments({ status: { $in: ['Completed', 'PAYMENT_SETTLED', 'COMPLETED'] } }),
    Booking.countDocuments({ status: { $in: ['CANCELLED', 'Cancelled'] } }),
    Payment.find({ status: { $in: ['PAID', 'SUCCESS', 'Captured'] } }).select('amount').lean(),
    Booking.countDocuments({ providerId: { $ne: null } }),
    Booking.distinct('customerId'),
    Booking.aggregate([
      { $group: { _id: '$customerId', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $count: 'repeatCount' },
    ]),
    Service.find({ active: true }).select('name category priceStart popular').lean(),
  ]);

  const cancellationRate = totalBookings > 0 ? ((cancelledBookings / totalBookings) * 100).toFixed(1) + '%' : '0%';
  const completionRate = totalBookings > 0 ? ((completedBookings / totalBookings) * 100).toFixed(1) + '%' : '0%';

  const totalGmv = payments.reduce((sum, p) => sum + (p.amount || 0), 0);
  const totalPlatformFees = Math.round(totalGmv * 0.2);
  const totalWorkerPayouts = totalGmv - totalPlatformFees;

  const workerAcceptanceRate = totalBookings > 0 ? ((assignedOffers / totalBookings) * 100).toFixed(1) + '%' : '0%';
  const onTimeArrivalRate = completedBookings > 0 ? '100.0%' : '0%';
  const repeatCount = (repeatCustomersAgg && repeatCustomersAgg[0] && repeatCustomersAgg[0].repeatCount) || 0;
  const customerRetention = uniqueCustomers.length > 0 ? ((repeatCount / uniqueCustomers.length) * 100).toFixed(1) + '%' : '0%';

  return res.json({
    metrics: {
      range,
      totalBookings,
      completedBookings,
      cancelledBookings,
      cancellationRate,
      completionRate,
      totalGmv: `₹${totalGmv.toLocaleString('en-IN')}`,
      totalGmvNum: totalGmv,
      totalPlatformFees: `₹${totalPlatformFees.toLocaleString('en-IN')}`,
      totalWorkerPayouts: `₹${totalWorkerPayouts.toLocaleString('en-IN')}`,
      avgBookingValue: totalBookings > 0 ? `₹${Math.round(totalGmv / (completedBookings || 1))}` : '₹0',
      workerAcceptanceRate,
      onTimeArrivalRate,
      customerRetention,
    },
    popularServices: services.map(s => ({
      name: s.name,
      category: s.category,
      basePrice: s.priceStart,
      popularity: s.popular ? 'High' : 'Standard',
    })),
  });
});

// 13. Global Search Multi-Entity Indexer
app.get('/api/admin/search', authRequired, requireRoles('admin'), async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q || q.length < 2) {
    return res.json({ results: { bookings: [], workers: [], customers: [], complaints: [] } });
  }

  const regex = new RegExp(escapeRegex(q.slice(0, 100)), 'i');

  const [bookings, workers, customers, complaints] = await Promise.all([
    Booking.find({
      $or: [{ customId: regex }, { customerName: regex }, { service: regex }, { providerName: regex }],
    }).limit(6).lean(),
    User.find({
      role: { $in: CANONICAL_WORKER_ROLES },
      $or: [{ name: regex }, { email: regex }, { phone: regex }, { employeeId: regex }],
    }).limit(6).lean(),
    User.find({
      role: 'customer',
      $or: [{ name: regex }, { email: regex }, { phone: regex }],
    }).limit(6).lean(),
    Complaint.find({
      $or: [{ customId: regex }, { customerName: regex }, { subject: regex }],
    }).limit(6).lean(),
  ]);

  return res.json({
    results: {
      bookings: bookings.map(formatBooking),
      workers: workers.map(w => ({ id: w.customId || w._id.toString(), name: w.name, email: w.email, employeeId: w.employeeId })),
      customers: customers.map(c => ({ id: c.customId || c._id.toString(), name: c.name, email: c.email, phone: c.phone })),
      complaints: complaints.map(comp => ({ id: comp.customId || comp._id.toString(), subject: comp.subject, status: comp.status })),
    },
  });
});

// 14. Audit Logs
app.get('/api/admin/audit-logs', authRequired, requireRoles('admin'), async (req, res) => {
  const auditLogs = await AuditLog.find().sort({ createdAt: -1 }).limit(150).lean();
  return res.json({ auditLogs });
});

// 15. Admin Users & RBAC Management
app.get('/api/admin/users', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const rawUsers = await User.find({ role: 'admin' }).select('-passwordHash').sort({ createdAt: -1 }).lean();
    const adminUsers = rawUsers.map(u => ({
      ...u,
      id: u.customId || u._id.toString(),
      username: u.username || (u.employeeId ? u.employeeId.replace(/^ADM-/, '').toLowerCase() : (u.customId ? u.customId.replace(/^usr_adm_/, '') : '')),
      adminRole: u.adminRole || (u.isSystemSuperAdmin ? 'SUPER_ADMIN' : 'ADMIN'),
      status: u.status || 'active',
      createdAt: u.createdAt || new Date(),
    }));
    return res.json({ adminUsers });
  } catch (err) {
    console.error('Fetch admin users error:', err);
    return res.status(500).json({ error: 'Failed to retrieve administrator accounts.' });
  }
});

app.post('/api/admin/users', authRequired, requireSuperAdmin, async (req, res) => {
  try {
    const { name, email, username, adminId, password, confirmPassword, adminRole } = req.body;

    // Validate Name
    if (!name || typeof name !== 'string' || name.trim().length < 2) {
      return res.status(400).json({ error: 'Full name is required (minimum 2 characters).', code: 'INVALID_NAME' });
    }
    if (name.trim().length > 80) {
      return res.status(400).json({ error: 'Full name cannot exceed 80 characters.', code: 'INVALID_NAME' });
    }

    // Validate Email
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      return res.status(400).json({ error: 'A valid email address is required.', code: 'INVALID_EMAIL' });
    }
    const normalizedEmail = String(email).trim().toLowerCase();

    // Validate Username / Admin ID
    const rawUsername = String(username || adminId || '').trim();
    if (!rawUsername || !/^[a-zA-Z0-9_\-\.]{3,40}$/.test(rawUsername)) {
      return res.status(400).json({
        error: 'Admin ID / username is required (3-40 alphanumeric characters, hyphens, or underscores).',
        code: 'INVALID_USERNAME',
      });
    }
    const cleanUsername = rawUsername.toLowerCase();

    // Validate Temporary Password & Confirmation
    if (!password || typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({
        error: 'Temporary password must be at least 8 characters long.',
        code: 'INVALID_PASSWORD',
      });
    }
    if (confirmPassword !== undefined && password !== confirmPassword) {
      return res.status(400).json({ error: 'Passwords do not match.', code: 'PASSWORD_MISMATCH' });
    }

    // Validate Administrator Role
    const normalizedRole = String(adminRole || '').toUpperCase();
    const validRoles = ['SUPER_ADMIN', 'ADMIN'];
    if (!validRoles.includes(normalizedRole)) {
      return res.status(400).json({
        error: 'Invalid administrator role. Allowed roles: SUPER_ADMIN, ADMIN.',
        code: 'INVALID_ROLE',
      });
    }

    // Check duplicate email across all accounts
    const existingEmail = await User.findOne({ email: normalizedEmail });
    if (existingEmail) {
      return res.status(409).json({
        error: 'An account with this email address already exists.',
        code: 'DUPLICATE_EMAIL',
      });
    }

    // Check duplicate username / Admin ID
    const existingUsername = await User.findOne({
      $or: [
        { username: cleanUsername },
        { employeeId: cleanUsername.toUpperCase() },
        { employeeId: `ADM-${cleanUsername.toUpperCase()}` },
        { customId: cleanUsername },
        { customId: `usr_adm_${cleanUsername}` },
      ],
    });
    if (existingUsername) {
      return res.status(409).json({
        error: 'An account with this Admin ID / username already exists.',
        code: 'DUPLICATE_USERNAME',
      });
    }

    // Hash Password securely
    const passwordHash = await bcrypt.hash(password, 10);
    const customId = `usr_adm_${cleanUsername}`;

    const created = await User.create({
      customId,
      username: cleanUsername,
      name: name.trim(),
      email: normalizedEmail,
      employeeId: `ADM-${cleanUsername.toUpperCase()}`,
      passwordHash,
      role: 'admin',
      adminRole: normalizedRole,
      status: 'active',
      isSystemSuperAdmin: false,
      isProtected: false,
      createdBy: req.adminUser.email || req.adminUser.customId,
      emailVerified: true,
      mustChangePassword: true,
    });

    // Record Administrator Creation in Immutable Audit Logs
    await AuditLog.create({
      action: 'ADMIN_USER_CREATED',
      actor: req.adminUser.email || req.adminUser.customId,
      role: req.adminUser.adminRole,
      targetType: 'User',
      targetId: created.customId,
      meta: {
        id: created.customId,
        name: created.name,
        email: created.email,
        username: created.username,
        adminRole: created.adminRole,
        createdBy: req.adminUser.email || req.adminUser.customId,
        timestamp: new Date().toISOString(),
      },
    });

    return res.status(201).json({
      success: true,
      user: {
        id: created.customId,
        _id: created._id.toString(),
        customId: created.customId,
        username: created.username,
        name: created.name,
        email: created.email,
        role: created.role,
        adminRole: created.adminRole,
        status: created.status,
        createdAt: created.createdAt,
        mustChangePassword: created.mustChangePassword,
      },
    });
  } catch (err) {
    console.error('Create admin error:', err);
    return res.status(500).json({ error: 'Failed to create administrator account.' });
  }
});

// Update Administrator Status (Activate / Suspend)
app.patch('/api/admin/users/:id/status', authRequired, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const allowedStatuses = ['active', 'suspended', 'disabled'];
    if (!status || !allowedStatuses.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed statuses: ${allowedStatuses.join(', ')}.`, code: 'INVALID_STATUS' });
    }

    const targetUser = await User.findOne({
      $or: [
        { _id: /^[0-9a-fA-F]{24}$/.test(id) ? id : null },
        { customId: id },
        { username: id.toLowerCase() },
        { email: id.toLowerCase() },
      ].filter(Boolean),
    });

    if (!targetUser || targetUser.role !== 'admin') {
      return res.status(404).json({ error: 'Administrator account not found.', code: 'NOT_FOUND' });
    }

    // Protection rule 1: Cannot modify own status
    if (targetUser._id.toString() === req.adminUser._id.toString()) {
      return res.status(400).json({ error: 'You cannot alter your own account status.', code: 'SELF_MODIFICATION_BLOCKED' });
    }

    // Protection rule 2: System protected accounts cannot be deactivated
    if (targetUser.isProtected && status !== 'active') {
      return res.status(403).json({ error: 'Protected system administrator accounts cannot be deactivated.', code: 'PROTECTED_ACCOUNT' });
    }

    // Protection rule 3: Cannot deactivate last active Super Admin
    if ((targetUser.adminRole === 'SUPER_ADMIN' || targetUser.adminRole === 'Super Admin') && status !== 'active') {
      const activeSuperCount = await User.countDocuments({
        role: 'admin',
        adminRole: { $in: ['SUPER_ADMIN', 'Super Admin'] },
        status: 'active',
      });
      if (activeSuperCount <= 1) {
        return res.status(403).json({
          error: 'Cannot deactivate the last active Super Administrator.',
          code: 'LAST_SUPER_ADMIN_PROTECTED',
        });
      }
    }

    const oldStatus = targetUser.status;
    targetUser.status = status;
    await targetUser.save();

    // Invalidate user lookup cache immediately
    if (targetUser.customId) userLookupCache.delete(String(targetUser.customId).toLowerCase());
    if (targetUser.email) userLookupCache.delete(String(targetUser.email).toLowerCase());
    if (targetUser.phone) userLookupCache.delete(String(targetUser.phone).toLowerCase());
    userLookupCache.delete(targetUser._id.toString());

    await AuditLog.create({
      action: 'ADMIN_STATUS_UPDATED',
      actor: req.adminUser.email || req.adminUser.customId,
      role: req.adminUser.adminRole,
      targetType: 'User',
      targetId: targetUser.customId,
      meta: {
        targetEmail: targetUser.email,
        oldStatus,
        newStatus: status,
        timestamp: new Date().toISOString(),
      },
    });

    return res.json({
      success: true,
      user: {
        id: targetUser.customId,
        _id: targetUser._id.toString(),
        name: targetUser.name,
        email: targetUser.email,
        adminRole: targetUser.adminRole,
        status: targetUser.status,
      },
    });
  } catch (err) {
    console.error('Update admin status error:', err);
    return res.status(500).json({ error: 'Failed to update administrator status.' });
  }
});

// Update Administrator Role (Promote / Demote)
app.patch('/api/admin/users/:id/role', authRequired, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { adminRole } = req.body;

    const normalizedRole = String(adminRole || '').toUpperCase();
    const validRoles = ['SUPER_ADMIN', 'ADMIN'];
    if (!validRoles.includes(normalizedRole)) {
      return res.status(400).json({ error: 'Invalid role. Allowed roles: SUPER_ADMIN, ADMIN.', code: 'INVALID_ROLE' });
    }

    const targetUser = await User.findOne({
      $or: [
        { _id: /^[0-9a-fA-F]{24}$/.test(id) ? id : null },
        { customId: id },
        { username: id.toLowerCase() },
        { email: id.toLowerCase() },
      ].filter(Boolean),
    });

    if (!targetUser || targetUser.role !== 'admin') {
      return res.status(404).json({ error: 'Administrator account not found.', code: 'NOT_FOUND' });
    }

    // Protection rule 1: Cannot demote own Super Admin account
    if (targetUser._id.toString() === req.adminUser._id.toString() && normalizedRole !== 'SUPER_ADMIN') {
      return res.status(400).json({ error: 'You cannot demote your own Super Administrator account.', code: 'SELF_DEMOTION_BLOCKED' });
    }

    // Protection rule 2: Protected system super admin cannot be demoted
    if (targetUser.isProtected && normalizedRole !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Protected system administrator roles cannot be modified.', code: 'PROTECTED_ACCOUNT' });
    }

    // Protection rule 3: Cannot demote last active Super Admin
    if ((targetUser.adminRole === 'SUPER_ADMIN' || targetUser.adminRole === 'Super Admin') && normalizedRole !== 'SUPER_ADMIN') {
      const activeSuperCount = await User.countDocuments({
        role: 'admin',
        adminRole: { $in: ['SUPER_ADMIN', 'Super Admin'] },
        status: 'active',
      });
      if (activeSuperCount <= 1) {
        return res.status(403).json({
          error: 'Cannot demote the last active Super Administrator.',
          code: 'LAST_SUPER_ADMIN_PROTECTED',
        });
      }
    }

    const oldRole = targetUser.adminRole;
    targetUser.adminRole = normalizedRole;
    await targetUser.save();

    await AuditLog.create({
      action: 'ADMIN_ROLE_UPDATED',
      actor: req.adminUser.email || req.adminUser.customId,
      role: req.adminUser.adminRole,
      targetType: 'User',
      targetId: targetUser.customId,
      meta: {
        targetEmail: targetUser.email,
        oldRole,
        newRole: normalizedRole,
        timestamp: new Date().toISOString(),
      },
    });

    return res.json({
      success: true,
      user: {
        id: targetUser.customId,
        _id: targetUser._id.toString(),
        name: targetUser.name,
        email: targetUser.email,
        adminRole: targetUser.adminRole,
        status: targetUser.status,
      },
    });
  } catch (err) {
    console.error('Update admin role error:', err);
    return res.status(500).json({ error: 'Failed to update administrator role.' });
  }
});

// Delete Administrator Account
app.delete('/api/admin/users/:id', authRequired, requireSuperAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    const targetUser = await User.findOne({
      $or: [
        { _id: /^[0-9a-fA-F]{24}$/.test(id) ? id : null },
        { customId: id },
        { username: id.toLowerCase() },
        { email: id.toLowerCase() },
      ].filter(Boolean),
    });

    if (!targetUser || targetUser.role !== 'admin') {
      return res.status(404).json({ error: 'Administrator account not found.', code: 'NOT_FOUND' });
    }

    // Protection rule 1: Cannot delete self
    if (targetUser._id.toString() === req.adminUser._id.toString()) {
      return res.status(400).json({ error: 'You cannot delete your own administrator account.', code: 'SELF_DELETION_BLOCKED' });
    }

    // Protection rule 2: Cannot delete protected system account
    if (targetUser.isProtected || targetUser.isSystemSuperAdmin) {
      return res.status(403).json({ error: 'Protected system administrator accounts cannot be deleted.', code: 'PROTECTED_ACCOUNT' });
    }

    // Protection rule 3: Cannot delete last active Super Admin
    if (targetUser.adminRole === 'SUPER_ADMIN' || targetUser.adminRole === 'Super Admin') {
      const activeSuperCount = await User.countDocuments({
        role: 'admin',
        adminRole: { $in: ['SUPER_ADMIN', 'Super Admin'] },
        status: 'active',
      });
      if (activeSuperCount <= 1) {
        return res.status(403).json({
          error: 'Cannot delete the last active Super Administrator.',
          code: 'LAST_SUPER_ADMIN_PROTECTED',
        });
      }
    }

    const deletedEmail = targetUser.email;
    const deletedCustomId = targetUser.customId;
    await User.deleteOne({ _id: targetUser._id });

    // Invalidate user lookup cache immediately
    if (deletedCustomId) userLookupCache.delete(String(deletedCustomId).toLowerCase());
    if (deletedEmail) userLookupCache.delete(String(deletedEmail).toLowerCase());
    if (targetUser.phone) userLookupCache.delete(String(targetUser.phone).toLowerCase());
    userLookupCache.delete(targetUser._id.toString());

    await AuditLog.create({
      action: 'ADMIN_USER_DELETED',
      actor: req.adminUser.email || req.adminUser.customId,
      role: req.adminUser.adminRole,
      targetType: 'User',
      targetId: deletedCustomId,
      meta: {
        deletedEmail,
        deletedCustomId,
        timestamp: new Date().toISOString(),
      },
    });

    return res.json({ success: true, message: 'Administrator account successfully deleted.' });
  } catch (err) {
    console.error('Delete admin error:', err);
    return res.status(500).json({ error: 'Failed to delete administrator account.' });
  }
});

// 16. Persistent Platform Settings (MongoDB-backed)
app.get('/api/admin/settings', authRequired, requireRoles('admin'), async (req, res) => {
  let settings = await PlatformSetting.findOne({ key: 'global_config' });
  if (!settings) {
    settings = await PlatformSetting.create({ key: 'global_config' });
  }
  return res.json({ settings });
});

app.put('/api/admin/settings', authRequired, requireRoles('admin'), async (req, res) => {
  const allowedFields = [
    'platformName',
    'platformCommissionPercent',
    'convenienceFee',
    'freeDeliveryThreshold',
    'taxRatePercent',
    'defaultServiceRadiusKm',
    'supportPhone',
    'supportEmail',
    'autoDispatchEnabled',
  ];
  const updateData = {};
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      updateData[field] = req.body[field];
    }
  }
  const settings = await PlatformSetting.findOneAndUpdate(
    { key: 'global_config' },
    { $set: updateData },
    { new: true, upsert: true }
  );
  await logFinancialAudit('ADMIN_SETTINGS_UPDATED', 'PLATFORM_CONFIG', req.auth.sub, 'admin', 0, req.body);
  return res.json({ success: true, settings });
});

// ── 16b. Help & Support Settings & Live Support Chat (Second DB: homestepin_finance) ──
let loggedSupportStorageDb = false;
async function getSupportFinanceModels() {
  const { connectFinanceDb, getFinanceConnection } = require('./src/financeDb');
  const { getFinanceModels } = require('./src/models/financeModels');
  let conn = getFinanceConnection();
  if (!conn || conn.readyState !== 1) {
    conn = await connectFinanceDb();
  }
  const dbName = conn?.db?.databaseName || conn?.name || 'unknown';
  if (!loggedSupportStorageDb) {
    loggedSupportStorageDb = true;
    console.log(`[SupportStorage] Using second MongoDB database: ${dbName}`);
  }
  const { SupportSetting, SupportConversation, SupportMessage } = getFinanceModels(conn);
  return { SupportSetting, SupportConversation, SupportMessage, dbName };
}

function serializeSupportSettings(doc) {
  if (!doc) {
    return {
      supportPhone: '',
      supportDisplayName: 'HomeStepIn Care',
      callCareEnabled: false,
      supportAvailability: '',
      supportUpdatedBy: null,
      supportUpdatedAt: null,
    };
  }
  return {
    supportPhone: String(doc.supportPhone || ''),
    supportDisplayName: String(doc.supportDisplayName || 'HomeStepIn Care'),
    callCareEnabled: doc.callCareEnabled === true,
    supportAvailability: String(doc.supportAvailability || ''),
    supportUpdatedBy: doc.supportUpdatedBy || null,
    supportUpdatedAt: doc.supportUpdatedAt || doc.updatedAt || null,
  };
}

function sanitizeChatText(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

const supportChatRateBuckets = new Map();
function checkSupportChatRateLimit(userId) {
  const key = String(userId);
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxMsgs = 30;
  const arr = (supportChatRateBuckets.get(key) || []).filter(ts => now - ts < windowMs);
  if (arr.length >= maxMsgs) return false;
  arr.push(now);
  supportChatRateBuckets.set(key, arr);
  return true;
}

app.get('/api/support/settings', async (_req, res) => {
  try {
    const { SupportSetting } = await getSupportFinanceModels();
    const settings = await SupportSetting.findOne({ key: 'support_config' }).lean();
    return res.json({
      success: true,
      settings: serializeSupportSettings(settings),
    });
  } catch (err) {
    console.error('[SupportSettings] public get error:', err);
    return res.status(500).json({ error: 'Failed to load support settings.' });
  }
});

app.get('/api/admin/support/settings', authRequired, requireRoles('admin'), async (_req, res) => {
  try {
    const { SupportSetting } = await getSupportFinanceModels();
    const settings = await SupportSetting.findOne({ key: 'support_config' }).lean();
    return res.json({
      success: true,
      settings: serializeSupportSettings(settings),
    });
  } catch (err) {
    console.error('[SupportSettings] admin get error:', err);
    return res.status(500).json({ error: 'Failed to load admin support settings.' });
  }
});

app.put('/api/admin/support/settings', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const callCareEnabled =
      req.body?.callCareEnabled === undefined ? true : Boolean(req.body.callCareEnabled);
    const supportPhone = String(req.body?.supportPhone ?? '').trim();
    const supportDisplayName = String(req.body?.supportDisplayName ?? 'HomeStepIn Care')
      .trim()
      .slice(0, 80);
    const supportAvailability = String(req.body?.supportAvailability ?? '')
      .trim()
      .slice(0, 120);

    const digitsOnly = supportPhone.replace(/\D/g, '');
    if (callCareEnabled && (digitsOnly.length < 7 || digitsOnly.length > 15)) {
      return res.status(400).json({
        error: 'Please enter a valid support phone number (7 to 15 digits) when Call Care is enabled.',
      });
    }
    if (supportPhone && (digitsOnly.length < 7 || digitsOnly.length > 15 || !/^[+\d\s().-]+$/.test(supportPhone))) {
      return res.status(400).json({
        error: 'Support phone number contains invalid characters.',
      });
    }

    const { SupportSetting } = await getSupportFinanceModels();
    const updated = await SupportSetting.findOneAndUpdate(
      { key: 'support_config' },
      {
        $set: {
          supportPhone: supportPhone || '',
          supportDisplayName: supportDisplayName || 'HomeStepIn Care',
          callCareEnabled,
          supportAvailability,
          supportUpdatedBy: String(req.auth.sub),
          supportUpdatedAt: new Date(),
        },
      },
      { new: true, upsert: true }
    ).lean();

    const serialized = serializeSupportSettings(updated);
    await logFinancialAudit(
      'ADMIN_SUPPORT_SETTINGS_UPDATED',
      'SUPPORT_SETTINGS',
      req.auth.sub,
      'admin',
      0,
      serialized
    );
    broadcastToCustomers({ type: 'SUPPORT_SETTINGS_UPDATED', settings: serialized });
    broadcastToAdmins({ type: 'SUPPORT_SETTINGS_UPDATED', settings: serialized });
    return res.json({ success: true, settings: serialized });
  } catch (err) {
    console.error('[SupportSettings] update error:', err);
    return res.status(500).json({ error: 'Failed to update support settings.' });
  }
});

async function getOrCreateCustomerSupportConversation(customerId) {
  const { SupportConversation } = await getSupportFinanceModels();
  const cid = String(customerId);
  let conv = await SupportConversation.findOne({ customerId: cid }).lean();
  if (conv) return conv;

  const user = await User.findById(cid).select('name phone email customId').lean().catch(() => null);
  const conversationId = `supconv_${cid}`;
  try {
    conv = await SupportConversation.create({
      conversationId,
      customerId: cid,
      customerName: user?.name || 'Customer',
      customerPhone: user?.phone || '',
      customerEmail: user?.email || '',
      status: 'OPEN',
    });
    return conv.toObject ? conv.toObject() : conv;
  } catch (err) {
    if (err && err.code === 11000) {
      return await SupportConversation.findOne({ customerId: cid }).lean();
    }
    throw err;
  }
}

app.get('/api/customer/support-chat/conversation', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const conversation = await getOrCreateCustomerSupportConversation(req.auth.sub);
    return res.json({ success: true, conversation });
  } catch (err) {
    console.error('[SupportChat] customer get conversation error:', err);
    return res.status(500).json({ error: 'Failed to load support conversation.' });
  }
});

app.get('/api/customer/support-chat/messages', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const { SupportMessage } = await getSupportFinanceModels();
    const conversation = await getOrCreateCustomerSupportConversation(req.auth.sub);
    const pageNum = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));

    const filter = { conversationId: conversation.conversationId, customerId: String(req.auth.sub) };
    const afterRaw = req.query.after ? String(req.query.after).trim() : '';
    if (afterRaw) {
      const afterDate = new Date(afterRaw);
      if (!Number.isNaN(afterDate.getTime())) {
        const missed = await SupportMessage.find({ ...filter, createdAt: { $gt: afterDate } })
          .sort({ createdAt: 1, _id: 1 })
          .limit(200)
          .lean();
        return res.json({
          success: true,
          conversation,
          messages: missed,
          hasMore: false,
          unreadCount: Number(conversation?.unreadByCustomer || 0),
        });
      }
    }

    const total = await SupportMessage.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const skipFromNewest = (pageNum - 1) * limitNum;
    const rawMsgs = await SupportMessage.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skipFromNewest)
      .limit(limitNum)
      .lean();
    const messages = rawMsgs.reverse();

    return res.json({
      success: true,
      conversation,
      messages,
      pagination: { page: pageNum, limit: limitNum, total, totalPages },
    });
  } catch (err) {
    console.error('[SupportChat] customer get messages error:', err);
    return res.status(500).json({ error: 'Failed to load chat messages.' });
  }
});

app.post('/api/customer/support-chat/messages', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const { SupportConversation, SupportMessage } = await getSupportFinanceModels();
    const customerId = String(req.auth.sub);
    if (!checkSupportChatRateLimit(customerId)) {
      return res.status(429).json({ error: 'Too many messages sent. Please wait a moment.' });
    }
    const text = sanitizeChatText(req.body?.text);
    if (!text) {
      return res.status(400).json({ error: 'Message text cannot be empty.' });
    }
    if (text.length > 2000) {
      return res.status(400).json({ error: 'Message cannot exceed 2000 characters.' });
    }
    const clientMessageId = req.body?.clientMessageId ? String(req.body.clientMessageId).trim().slice(0, 120) : null;
    const conversation = await getOrCreateCustomerSupportConversation(customerId);

    if (clientMessageId) {
      const existing = await SupportMessage.findOne({
        conversationId: conversation.conversationId,
        clientMessageId,
      }).lean();
      if (existing) {
        return res.json({ success: true, message: existing, conversation, deduplicated: true });
      }
    }

    const user = await User.findById(customerId).select('name phone email').lean().catch(() => null);
    const now = new Date();
    const messageId = `supmsg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const createdMsg = await SupportMessage.create({
      messageId,
      conversationId: conversation.conversationId,
      customerId,
      senderId: customerId,
      senderRole: 'customer',
      senderName: user?.name || conversation.customerName || 'Customer',
      text,
      clientMessageId,
      readByCustomer: true,
      readByCustomerAt: now,
      readByAdmin: false,
    });
    const messageObj = createdMsg.toObject ? createdMsg.toObject() : createdMsg;

    const updatedConv = await SupportConversation.findOneAndUpdate(
      { conversationId: conversation.conversationId },
      {
        $set: {
          customerName: user?.name || conversation.customerName || 'Customer',
          customerPhone: user?.phone || conversation.customerPhone || '',
          customerEmail: user?.email || conversation.customerEmail || '',
          lastMessageText: text.slice(0, 200),
          lastMessageSenderRole: 'customer',
          lastMessageAt: now,
          status: 'OPEN',
        },
        $inc: { unreadByAdmin: 1 },
      },
      { new: true }
    ).lean();

    const wsPayload = {
      type: 'SUPPORT_CHAT_MESSAGE',
      conversation: updatedConv,
      message: messageObj,
    };
    broadcastToAdmins(wsPayload);
    broadcastToRoom(`user_${customerId}`, wsPayload);

    // Notify Admin team through existing Notification pipeline
    try {
      const admins = await User.find({ role: 'admin', status: { $ne: 'deleted' } }).select('_id').lean();
      for (const adm of admins) {
        await createAndDispatchNotification({
          recipientId: String(adm._id),
          eventId: `supchat_adm_${messageId}_${adm._id}`,
          type: 'SUPPORT_CHAT_MESSAGE',
          title: `New Support Message from ${updatedConv.customerName || 'Customer'}`,
          body: text.slice(0, 140),
          deepLink: `homestepin://admin/live-chat/${conversation.conversationId}`,
          priority: 'IMPORTANT',
          metadata: {
            conversationId: conversation.conversationId,
            customerId,
            messageId,
          },
        });
      }
    } catch (notifErr) {
      console.warn('[SupportChat] admin notification error:', notifErr.message);
    }

    return res.status(201).json({ success: true, message: messageObj, conversation: updatedConv });
  } catch (err) {
    console.error('[SupportChat] customer send error:', err);
    return res.status(500).json({ error: 'Failed to send message.' });
  }
});

app.get('/api/customer/support-chat/unread', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const { SupportConversation } = await getSupportFinanceModels();
    const conv = await SupportConversation.findOne({ customerId: String(req.auth.sub) }).lean();
    return res.json({ success: true, unreadCount: Number(conv?.unreadByCustomer || 0) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch unread count.' });
  }
});

app.post('/api/customer/support-chat/read', authRequired, requireRoles('customer'), async (req, res) => {
  try {
    const { SupportConversation, SupportMessage } = await getSupportFinanceModels();
    const customerId = String(req.auth.sub);
    const conv = await SupportConversation.findOne({ customerId }).lean();
    if (!conv) return res.json({ success: true });
    const now = new Date();
    await SupportMessage.updateMany(
      { conversationId: conv.conversationId, senderRole: 'admin', readByCustomer: false },
      { $set: { readByCustomer: true, readByCustomerAt: now } }
    );
    const updated = await SupportConversation.findOneAndUpdate(
      { conversationId: conv.conversationId },
      { $set: { unreadByCustomer: 0 } },
      { new: true }
    ).lean();
    broadcastToAdmins({ type: 'SUPPORT_CHAT_READ', conversationId: conv.conversationId, readBy: 'customer' });
    return res.json({ success: true, conversation: updated });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to mark messages as read.' });
  }
});

app.get('/api/admin/support-chat/conversations', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { SupportConversation } = await getSupportFinanceModels();
    const search = String(req.query.search || '').trim();
    const filterMode = String(req.query.filter || 'all').toLowerCase();
    const pageNum = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));

    const query = {};
    if (filterMode === 'unread') {
      query.unreadByAdmin = { $gt: 0 };
    }
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      query.$or = [
        { customerName: regex },
        { customerId: regex },
        { customerPhone: regex },
        { lastMessageText: regex },
      ];
    }

    const [conversations, total, unreadAgg] = await Promise.all([
      SupportConversation.find(query)
        .sort({ lastMessageAt: -1, updatedAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      SupportConversation.countDocuments(query),
      SupportConversation.aggregate([{ $group: { _id: null, totalUnread: { $sum: '$unreadByAdmin' } } }]),
    ]);

    return res.json({
      success: true,
      conversations,
      totalUnread: Number(unreadAgg[0]?.totalUnread || 0),
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.max(1, Math.ceil(total / limitNum)) },
    });
  } catch (err) {
    console.error('[SupportChat] admin list error:', err);
    return res.status(500).json({ error: 'Failed to load support conversations.' });
  }
});

app.get('/api/admin/support-chat/conversations/:conversationId/messages', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { SupportConversation, SupportMessage } = await getSupportFinanceModels();
    const conv = await SupportConversation.findOne({ conversationId: req.params.conversationId }).lean();
    if (!conv) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }
    const pageNum = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '100'), 10) || 100));

    const filter = { conversationId: conv.conversationId };
    const afterRaw = req.query.after ? String(req.query.after).trim() : '';
    if (afterRaw) {
      const afterDate = new Date(afterRaw);
      if (!Number.isNaN(afterDate.getTime())) {
        const missed = await SupportMessage.find({ ...filter, createdAt: { $gt: afterDate } })
          .sort({ createdAt: 1, _id: 1 })
          .limit(200)
          .lean();
        return res.json({
          success: true,
          conversation: conv,
          messages: missed,
        });
      }
    }

    const total = await SupportMessage.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / limitNum));
    const rawMsgs = await SupportMessage.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .lean();
    const messages = rawMsgs.reverse();

    const customerProfile = await User.findById(conv.customerId)
      .select('name phone email customId status createdAt')
      .lean()
      .catch(() => null);

    return res.json({
      success: true,
      conversation: conv,
      customerProfile,
      messages,
      pagination: { page: pageNum, limit: limitNum, total, totalPages },
    });
  } catch (err) {
    console.error('[SupportChat] admin get messages error:', err);
    return res.status(500).json({ error: 'Failed to load conversation messages.' });
  }
});

app.post('/api/admin/support-chat/conversations/:conversationId/messages', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { SupportConversation, SupportMessage } = await getSupportFinanceModels();
    const adminId = String(req.auth.sub);
    const text = sanitizeChatText(req.body?.text);
    if (!text) {
      return res.status(400).json({ error: 'Reply message text cannot be empty.' });
    }
    if (text.length > 2000) {
      return res.status(400).json({ error: 'Message cannot exceed 2000 characters.' });
    }
    const conv = await SupportConversation.findOne({ conversationId: req.params.conversationId }).lean();
    if (!conv) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }

    const clientMessageId = req.body?.clientMessageId ? String(req.body.clientMessageId).trim().slice(0, 120) : null;
    if (clientMessageId) {
      const existing = await SupportMessage.findOne({ conversationId: conv.conversationId, clientMessageId }).lean();
      if (existing) {
        return res.json({ success: true, message: existing, conversation: conv, deduplicated: true });
      }
    }

    const adminUser = await User.findById(adminId).select('name').lean().catch(() => null);
    const now = new Date();
    const messageId = `supmsg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const createdMsg = await SupportMessage.create({
      messageId,
      conversationId: conv.conversationId,
      customerId: conv.customerId,
      senderId: adminId,
      senderRole: 'admin',
      senderName: adminUser?.name || 'HomeStepIn Support',
      text,
      clientMessageId,
      readByAdmin: true,
      readByAdminAt: now,
      readByCustomer: false,
    });
    const messageObj = createdMsg.toObject ? createdMsg.toObject() : createdMsg;

    const updatedConv = await SupportConversation.findOneAndUpdate(
      { conversationId: conv.conversationId },
      {
        $set: {
          lastMessageText: text.slice(0, 200),
          lastMessageSenderRole: 'admin',
          lastMessageAt: now,
          unreadByAdmin: 0,
        },
        $inc: { unreadByCustomer: 1 },
      },
      { new: true }
    ).lean();

    const wsPayload = {
      type: 'SUPPORT_CHAT_MESSAGE',
      conversation: updatedConv,
      message: messageObj,
    };
    broadcastToRoom(`user_${conv.customerId}`, wsPayload);
    broadcastToAdmins(wsPayload);

    // Dispatch FCM push notification for offline/background customer (idempotent via eventId)
    try {
      await createAndDispatchNotification({
        recipientId: conv.customerId,
        eventId: `supchat_cust_${messageId}`,
        type: 'SUPPORT_CHAT_REPLY',
        title: 'HomeStepIn Support Reply',
        body: text.slice(0, 140),
        deepLink: 'homestepin://support/chat',
        priority: 'IMPORTANT',
        metadata: {
          conversationId: conv.conversationId,
          messageId,
        },
      });
    } catch (pushErr) {
      console.warn('[SupportChat] customer push error:', pushErr.message);
    }

    return res.status(201).json({ success: true, message: messageObj, conversation: updatedConv });
  } catch (err) {
    console.error('[SupportChat] admin reply error:', err);
    return res.status(500).json({ error: 'Failed to send reply.' });
  }
});

app.post('/api/admin/support-chat/conversations/:conversationId/read', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { SupportConversation, SupportMessage } = await getSupportFinanceModels();
    const conv = await SupportConversation.findOne({ conversationId: req.params.conversationId }).lean();
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });
    const now = new Date();
    await SupportMessage.updateMany(
      { conversationId: conv.conversationId, senderRole: 'customer', readByAdmin: false },
      { $set: { readByAdmin: true, readByAdminAt: now } }
    );
    const updated = await SupportConversation.findOneAndUpdate(
      { conversationId: conv.conversationId },
      { $set: { unreadByAdmin: 0 } },
      { new: true }
    ).lean();
    broadcastToRoom(`user_${conv.customerId}`, { type: 'SUPPORT_CHAT_READ', conversationId: conv.conversationId, readBy: 'admin' });
    broadcastToAdmins({ type: 'SUPPORT_CHAT_READ', conversationId: conv.conversationId, readBy: 'admin' });
    return res.json({ success: true, conversation: updated });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to mark conversation as read.' });
  }
});

app.post('/api/admin/support-chat/conversations/:conversationId/keep', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { SupportConversation } = await getSupportFinanceModels();
    const updated = await SupportConversation.findOneAndUpdate(
      { conversationId: req.params.conversationId },
      { $set: { status: 'KEPT', keptByAdminId: String(req.auth.sub), keptAt: new Date() } },
      { new: true }
    ).lean();
    if (!updated) return res.status(404).json({ error: 'Conversation not found.' });
    broadcastToAdmins({ type: 'SUPPORT_CHAT_UPDATED', conversation: updated });
    return res.json({ success: true, conversation: updated });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to keep conversation.' });
  }
});

app.delete('/api/admin/support-chat/conversations/:conversationId', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { SupportConversation, SupportMessage } = await getSupportFinanceModels();
    if (req.body?.confirmDelete !== true) {
      return res.status(400).json({ error: 'Explicit confirmation (confirmDelete: true) is required to permanently delete chat history.' });
    }
    const conv = await SupportConversation.findOne({ conversationId: req.params.conversationId }).lean();
    if (!conv) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }
    const msgDel = await SupportMessage.deleteMany({ conversationId: conv.conversationId });
    await SupportConversation.deleteOne({ conversationId: conv.conversationId });

    // Record Admin audit event WITHOUT retaining deleted message contents
    await logFinancialAudit(
      'ADMIN_SUPPORT_CHAT_DELETED',
      'SUPPORT_CONVERSATION',
      req.auth.sub,
      'admin',
      0,
      {
        conversationId: conv.conversationId,
        customerId: conv.customerId,
        deletedMessageCount: msgDel.deletedCount || 0,
      }
    );

    const delPayload = {
      type: 'SUPPORT_CHAT_DELETED',
      conversationId: conv.conversationId,
      customerId: conv.customerId,
    };
    broadcastToRoom(`user_${conv.customerId}`, delPayload);
    broadcastToAdmins(delPayload);

    return res.json({
      success: true,
      deletedMessages: msgDel.deletedCount || 0,
      conversationId: conv.conversationId,
    });
  } catch (err) {
    console.error('[SupportChat] delete error:', err);
    return res.status(500).json({ error: 'Failed to delete chat history.' });
  }
});

// ── 17. Admin Service Area & Geographic Boundary Management ────────────────
app.get('/api/admin/service-areas', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const areas = await ServiceArea.find().sort({ isDefault: -1, createdAt: -1 });
    const attemptCounts = await OutOfAreaAttempt.aggregate([
      { $group: { _id: '$type', count: { $sum: 1 } } },
    ]);
    const totalAttempts = await OutOfAreaAttempt.countDocuments();
    return res.json({
      success: true,
      serviceAreas: areas,
      attemptSummary: { total: totalAttempts, byType: attemptCounts },
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve service areas.' });
  }
});

app.post('/api/admin/service-areas', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const {
      name,
      code,
      city,
      state,
      radiusKm,
      polygon,
      approvedPincodes,
      approvedLocalities,
      status,
      isDefault,
      description,
      center,
    } = req.body;
    if (!name || !code) {
      return res.status(400).json({ error: 'Service area name and unique code are required.' });
    }

    const cleanCode = String(code).trim().toUpperCase();
    const existing = await ServiceArea.findOne({ code: cleanCode });
    if (existing) {
      return res.status(409).json({ error: `Service area with code ${cleanCode} already exists.` });
    }

    const created = await ServiceArea.create({
      name: name.trim(),
      code: cleanCode,
      city: city || 'Tiruchirappalli',
      state: state || 'Tamil Nadu',
      country: 'India',
      status: status || 'active',
      isDefault: Boolean(isDefault),
      radiusKm: Number(radiusKm) || 18,
      center: center || { latitude: 10.805, longitude: 78.6856 },
      polygon: polygon || { type: 'Polygon', coordinates: [DEFAULT_TRICHY_COORDINATES] },
      approvedPincodes:
        Array.isArray(approvedPincodes) && approvedPincodes.length
          ? approvedPincodes
          : DEFAULT_APPROVED_PINCODES,
      approvedLocalities:
        Array.isArray(approvedLocalities) && approvedLocalities.length
          ? approvedLocalities
          : DEFAULT_APPROVED_LOCALITIES,
      description: description || '',
    });

    invalidateServiceAreaCache();
    await logFinancialAudit('SERVICE_AREA_CREATED', created.code, req.auth.sub, 'admin', 0, {
      name: created.name,
    });
    return res.status(201).json({ success: true, serviceArea: created });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to create service area.' });
  }
});

app.put('/api/admin/service-areas/:id', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const target = await ServiceArea.findOne({
      $or: [
        { _id: /^[0-9a-fA-F]{24}$/.test(id) ? id : null },
        { code: id },
      ].filter(Boolean),
    });

    if (!target) {
      return res.status(404).json({ error: 'Service area not found.' });
    }

    const allowed = [
      'name',
      'status',
      'isDefault',
      'radiusKm',
      'center',
      'polygon',
      'approvedPincodes',
      'approvedLocalities',
      'description',
      'city',
      'state',
    ];
    allowed.forEach((field) => {
      if (req.body[field] !== undefined) {
        target[field] = req.body[field];
      }
    });

    await target.save();
    invalidateServiceAreaCache();
    await logFinancialAudit('SERVICE_AREA_UPDATED', target.code, req.auth.sub, 'admin', 0, req.body);
    return res.json({ success: true, serviceArea: target });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to update service area.' });
  }
});

app.post('/api/admin/service-areas/reset-default', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    let area = await ServiceArea.findOne({ code: 'TRICHY_CENTRAL' });
    if (!area) {
      area = await bootstrapDefaultTrichyArea();
    } else {
      area.name = 'Tiruchirappalli (Trichy) Central Service Area';
      area.status = 'active';
      area.isDefault = true;
      area.boundaryType = 'polygon';
      area.center = { latitude: 10.805, longitude: 78.6856 };
      area.radiusKm = 18;
      area.polygon = { type: 'Polygon', coordinates: [DEFAULT_TRICHY_COORDINATES] };
      area.approvedPincodes = DEFAULT_APPROVED_PINCODES;
      area.approvedLocalities = DEFAULT_APPROVED_LOCALITIES;
      await area.save();
    }
    invalidateServiceAreaCache();
    return res.json({
      success: true,
      message: 'Default Trichy service boundary restored successfully.',
      serviceArea: area,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to reset default service area.' });
  }
});

app.get('/api/admin/service-areas/out-of-area-attempts', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { page = 1, limit = 50, type, search } = req.query;
    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 50));

    const query = {};
    if (type && type !== 'all') {
      query.type = type;
    }
    if (search && search.trim()) {
      const q = new RegExp(escapeRegex(String(search).trim().slice(0, 100)), 'i');
      query.$or = [{ address: q }, { userEmail: q }, { userPhone: q }, { city: q }, { pincode: q }];
    }

    const total = await OutOfAreaAttempt.countDocuments(query);
    const attempts = await OutOfAreaAttempt.find(query)
      .sort({ createdAt: -1 })
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .lean();

    return res.json({
      success: true,
      attempts,
      pagination: { total, page: pageNum, limit: limitNum, totalPages: Math.ceil(total / limitNum) || 1 },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to retrieve out-of-area attempts.' });
  }
});

app.post('/api/admin/service-areas/test-location', authRequired, requireRoles('admin'), async (req, res) => {
  try {
    const { latitude, longitude, address, city, state, pincode } = req.body;
    const result = await validateServiceLocation({ latitude, longitude, address, city, state, pincode });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to test location.' });
  }
});

// ── 8. SYSTEM HEALTH & OBSERVABILITY ──────────────────────────────────
app.get(['/health', '/api/health', '/api/healthz'], async (req, res) => {
  const dbHealth = getDbHealth();
  const liveness = !isShuttingDown;
  const readiness = !isShuttingDown && dbHealth.isConnected;

  res.status(liveness ? 200 : 503).json({
    status: readiness ? 'ok' : 'degraded',
    liveness,
    readiness,
    service: 'HomeStepIn Core API',
    timestamp: new Date().toISOString(),
  });
});

app.get('/ready', async (req, res) => {
  const mainDbHealth = getDbHealth();
  const financeDbHealth = getFinanceDbHealth();
  const stateHealth = sharedState.getSharedStateHealth();
  const mainReady = Boolean(mainDbHealth && mainDbHealth.isConnected);
  const financeReady = Boolean(financeDbHealth && financeDbHealth.isConnected);
  const redisReady = !stateHealth.multiInstanceRequired || stateHealth.redisConnected;
  const ready = !isShuttingDown && mainReady && financeReady && redisReady;

  return res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'not_ready',
    readiness: ready,
    shuttingDown: isShuttingDown,
    checks: {
      mainDb: mainReady,
      financeDb: financeReady,
      sharedState: redisReady,
    },
    timestamp: new Date().toISOString(),
  });
});

async function cleanLegacyCustomerAddresses() {
  try {
    const users = await User.find({ role: 'customer' });
    for (const u of users) {
      let changed = false;
      if (Array.isArray(u.addresses) && u.addresses.length > 1) {
        const hasReal = u.addresses.some(a => a.latitude && a.longitude);
        if (hasReal) {
          const filtered = u.addresses.filter(a => !(a.address === 'Indiranagar, Bengaluru' && !a.latitude));
          if (filtered.length !== u.addresses.length) {
            u.addresses = filtered;
            changed = true;
          }
        }
      }
      const prim = getCustomerPrimaryAddress(u);
      const clean = formatCustomerAddress(prim);
      if (clean && u.address !== clean) {
        u.address = clean;
        changed = true;
      }
      if (changed) {
        await u.save();
      }
    }
  } catch (e) {
    console.warn('[Address Cleaner Warning]:', e.message);
  }
}

// ── Server Startup with Persistent Database Initialization ───────────
// Unknown API paths and parser failures use JSON too, so browser callers never
// receive Express' default HTML 404/error pages for an API request.
app.use('/api', (req, res) => res.status(404).json({
  error: `API route not found: ${req.method} ${req.originalUrl}`,
  code: 'API_ROUTE_NOT_FOUND',
}));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number(err?.status || err?.statusCode) || 500;
  return res.status(status).json({
    error: status >= 500 ? 'The server could not complete this request.' : (err.message || 'Invalid request.'),
    code: err?.code || 'API_REQUEST_FAILED',
  });
});

let serverInstance = null;

async function startServer() {
  try {
    assertProductionSafety();
    console.log('[HomeStepIn Backend] Initializing database connection...');
    await connectDb();
    await connectFinanceDb().catch(err =>
      console.warn('[HomeStepIn Backend] Finance/Support DB pre-warm warning:', err.message)
    );
    await User.init().catch(err => console.warn('[User Index Init Warning]:', err.message));
    await bootstrapDefaultTrichyArea().catch(err => console.warn('[ServiceArea Bootstrap Warning]:', err.message));
    await User.updateMany(
      { role: 'worker', $or: [{ serviceArea: { $regex: /bengaluru|bangalore/i } }, { serviceArea: null }, { serviceArea: '' }] },
      { $set: { serviceArea: 'Cantonment, Thillai Nagar, Tiruchirappalli (Trichy)' } }
    ).catch(err => console.warn('[Worker ServiceArea Migration Warning]:', err.message));
    if (process.env.SEED_DATABASE === 'true') {
      await seedDatabase();
    }
    await backfillLegacyCompletedBookings().catch(err => console.warn('[Backfill Warning]:', err));
    await Booking.updateMany(
      { status: { $in: CANONICAL_COMPLETED_STATUSES }, chatLocked: { $ne: true } },
      { $set: { chatLocked: true } }
    ).catch(err => console.warn('[ChatLock Backfill Warning]:', err));
    await cleanLegacyCustomerAddresses().catch(err => console.warn('[Clean Addresses Warning]:', err));
    recalculateAllServiceRatings().catch(err => console.warn('[Startup Rating Sync Warning]:', err.message));

    const resendStatus = resendService.validateResendConfig();
    if (resendStatus.configured) {
      console.log(`[Resend Service] Customer Email OTP delivery initialized (Sender: ${resendStatus.senderEmail})`);
    } else {
      console.warn('[Resend Service Warning] RESEND_API_KEY is missing or invalid. Customer email OTP will require RESEND_API_KEY.');
    }

    fcmService.initFcmApp();
    const fcmStartupStatus = fcmService.getFcmStatus();
    if (fcmStartupStatus.initialized) {
      console.log(`[FCM Service] Ready at startup (project: ${fcmStartupStatus.expectedProjectId}, app: ${fcmStartupStatus.appName})`);
    } else {
      console.warn(`[FCM Service Warning] Not initialized at startup: ${fcmStartupStatus.error || 'missing FCM credentials'}`);
    }

    await sharedState.initSharedState({
      onWsRoomBroadcast: (roomName, payload) => broadcastToRoom(roomName, payload, null, false),
      onWsUsersBroadcast: (userIds, payload) => broadcastToUsers(userIds, payload, null, false),
      onCacheInvalidate: (scope) => {
        if (scope === 'catalog') invalidateCatalogCache(false);
        else if (scope === 'serviceArea' && typeof invalidateServiceAreaCache === 'function') {
          invalidateServiceAreaCache();
        }
      },
    });

    wssInstance = setupWebSocketServer(server);

    server.on('error', err => {
      if (err.code === 'EADDRINUSE') {
        console.error(`\n[HomeStepIn Port Error] Port ${config.port} is already in use by another process.`);
        console.error(`Tip: Free port ${config.port} or specify another PORT in your .env file.\n`);
      } else {
        console.error('[HomeStepIn Server Error]:', err.message);
      }
      process.exit(1);
    });

    serverInstance = server.listen(config.port, '0.0.0.0', () => {
      console.log(`[HomeStepIn Backend API & WS] Running on http://0.0.0.0:${config.port} (WS on /ws)`);
    });
  } catch (err) {
    console.error('[HomeStepIn Startup Error] Failed to start server:', err);
    process.exit(1);
  }
}

// ── Graceful Shutdown Handler ─────────────────────────────────────────
async function handleGracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[HomeStepIn Server] Received ${signal}. Starting graceful shutdown...`);
  try {
    clearInterval(outboxInterval);
    clearInterval(reconcileInterval);

    if (wssInstance) {
      try {
        wssInstance.clients.forEach((ws) => {
          try { ws.close(1001, 'Server shutting down'); } catch (_) {}
        });
        wssInstance.close();
      } catch (_) {}
    }

    if (serverInstance) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        serverInstance.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    await sharedState.closeSharedState();
    await disconnectFinanceDb();
    await disconnectDb();
    console.log('[HomeStepIn Server] Connections closed cleanly. Exiting.');
    process.exit(0);
  } catch (err) {
    console.error('[HomeStepIn Server] Error during graceful shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));

if (require.main === module) {
  startServer();
}

module.exports = { app, server, startServer, handleGracefulShutdown, setupWebSocketServer, calculateAuthoritativePrice, processOutboxQueue, createAndDispatchNotification };
