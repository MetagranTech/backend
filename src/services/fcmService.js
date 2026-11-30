'use strict';

const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const config = require('../config');

const FCM_APP_NAME = 'homestepin-fcm';
const EXPECTED_PROJECT_ID = 'homestepin-bf3b8';

let fcmApp = null;
let initError = null;
let testMessagingTransport = null;

function setTestFcmTransport(transport) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('FCM test transport is strictly forbidden outside NODE_ENV === "test"');
  }
  testMessagingTransport = transport;
}

function normalizePrivateKey(rawValue) {
  let key = String(rawValue || '').trim();
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1).trim();
  }
  return key.replace(/\\n/g, '\n').trim();
}

function getCredentialsFromEnv() {
  const rawJson = (process.env.FCM_SERVICE_ACCOUNT_JSON || config.fcmServiceAccountJson || '').trim();
  if (rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error('FCM_SERVICE_ACCOUNT_JSON is invalid JSON.');
    }
    if (!parsed || !parsed.project_id || !parsed.client_email || !parsed.private_key) {
      throw new Error('FCM_SERVICE_ACCOUNT_JSON is missing required fields.');
    }
    const credentials = {
      projectId: String(parsed.project_id).trim(),
      clientEmail: String(parsed.client_email).trim(),
      privateKey: String(parsed.private_key).replace(/\\n/g, '\n').trim(),
    };
    if (credentials.projectId !== EXPECTED_PROJECT_ID) {
      throw new Error(`FCM credentials must target Firebase project ${EXPECTED_PROJECT_ID}.`);
    }
    return credentials;
  }

  const projectId = (process.env.FCM_PROJECT_ID || config.fcmProjectId || '').trim();
  const clientEmail = (process.env.FCM_CLIENT_EMAIL || config.fcmClientEmail || '').trim();
  const privateKey = normalizePrivateKey(process.env.FCM_PRIVATE_KEY || config.fcmPrivateKey || '');

  if (!projectId || !clientEmail || !privateKey) {
    return null;
  }

  if (projectId !== EXPECTED_PROJECT_ID) {
    throw new Error(`FCM credentials must target Firebase project ${EXPECTED_PROJECT_ID}.`);
  }

  if (!privateKey.includes('BEGIN PRIVATE KEY')) {
    throw new Error('FCM_PRIVATE_KEY is malformed (missing PEM header).');
  }

  return { projectId, clientEmail, privateKey };
}

function initFcmApp() {
  try {
    const existing = getApps().find(a => a && a.name === FCM_APP_NAME);
    if (existing) {
      fcmApp = existing;
      initError = null;
      return fcmApp;
    }

    const creds = getCredentialsFromEnv();
    if (!creds) {
      initError = 'FCM credentials not configured (FCM_PROJECT_ID, FCM_CLIENT_EMAIL, FCM_PRIVATE_KEY or FCM_SERVICE_ACCOUNT_JSON missing).';
      return null;
    }

    fcmApp = initializeApp(
      {
        credential: cert({
          projectId: creds.projectId,
          clientEmail: creds.clientEmail,
          privateKey: creds.privateKey,
        }),
      },
      FCM_APP_NAME
    );
    initError = null;
    console.log(`[FCM Service] Initialized dedicated Firebase Admin app '${FCM_APP_NAME}' for project '${creds.projectId}'.`);
    return fcmApp;
  } catch (err) {
    // Never log private key or credential strings
    initError = err.message || 'Failed to initialize FCM Firebase Admin app.';
    fcmApp = null;
    console.warn(`[FCM Service Warning] Initialization skipped: ${initError}`);
    return null;
  }
}

function isConfigured() {
  if (process.env.NODE_ENV === 'test' && testMessagingTransport) {
    return true;
  }
  if (!fcmApp) {
    initFcmApp();
  }
  return Boolean(fcmApp);
}

function getFcmStatus() {
  const credsConfigured = Boolean(
    process.env.FCM_SERVICE_ACCOUNT_JSON ||
    (process.env.FCM_PROJECT_ID && process.env.FCM_CLIENT_EMAIL && process.env.FCM_PRIVATE_KEY) ||
    config.fcmServiceAccountJson ||
    (config.fcmProjectId && config.fcmClientEmail && config.fcmPrivateKey)
  );
  if (credsConfigured && !fcmApp && process.env.NODE_ENV !== 'test') {
    initFcmApp();
  }
  return {
    appName: FCM_APP_NAME,
    expectedProjectId: EXPECTED_PROJECT_ID,
    configured: credsConfigured,
    initialized: Boolean(fcmApp || getApps().find(a => a && a.name === FCM_APP_NAME)),
    error: initError,
  };
}

function stringifyDataValues(dataObj) {
  const out = {};
  if (!dataObj || typeof dataObj !== 'object') return out;
  for (const [k, v] of Object.entries(dataObj)) {
    if (v === undefined || v === null) continue;
    out[String(k)] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

function isInvalidTokenErrorCode(code) {
  return [
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token',
    'messaging/mismatched-credential',
  ].includes(code);
}

function isTransientErrorCode(code) {
  return [
    'messaging/server-unavailable',
    'messaging/internal-error',
    'messaging/quota-exceeded',
    'messaging/message-rate-exceeded',
    'messaging/device-message-rate-exceeded',
    'messaging/topics-message-rate-exceeded',
  ].includes(code);
}

async function resolveTargetFcmTokens(userId, appType = 'customer') {
  const mongoose = require('mongoose');
  if (!mongoose.connection || mongoose.connection.readyState !== 1) return { user: null, tokens: [] };
  const User = mongoose.models.User;
  if (!User) return { user: null, tokens: [] };

  const isOid = mongoose.Types.ObjectId.isValid(userId) && /^[0-9a-fA-F]{24}$/.test(String(userId));
  const user = await User.findOne({
    $or: [
      ...(isOid ? [{ _id: userId }] : []),
      { customId: userId },
      { id: userId },
      { employeeId: userId },
    ],
  }).select('_id customId role fcmTokens');

  if (!user || !Array.isArray(user.fcmTokens) || user.fcmTokens.length === 0) {
    return { user, tokens: [] };
  }

  const normalizedAppType = appType === 'worker' ? 'partner' : appType;
  const userRoleApp = (user.role === 'worker' || user.role === 'partner') ? 'partner' : 'customer';

  // Role & app separation: only match tokens registered for this appType (or legacy untagged tokens if role matches)
  const tokens = user.fcmTokens
    .filter(t => {
      if (!t || !t.token) return false;
      const tok = String(t.token).trim();
      // Skip synthetic placeholder tokens (dev_android_...)
      if (!tok || tok.startsWith('dev_')) return false;
      if (t.appType) {
        return t.appType === normalizedAppType;
      }
      return userRoleApp === normalizedAppType;
    })
    .map(t => String(t.token).trim());

  return { user, tokens: Array.from(new Set(tokens)) };
}

async function pruneInvalidTokens(user, invalidTokens) {
  if (!user || !Array.isArray(invalidTokens) || invalidTokens.length === 0) return 0;
  try {
    const mongoose = require('mongoose');
    const User = mongoose.models.User;
    if (!User) return 0;
    const res = await User.updateOne(
      { _id: user._id },
      { $pull: { fcmTokens: { token: { $in: invalidTokens } } } }
    );
    return res.modifiedCount || 0;
  } catch (err) {
    console.warn('[FCM Token Prune Warning]:', err.message);
    return 0;
  }
}

async function sendToTokens(tokens, { title, body, data = {}, sound = 'default', android = null }, appType = 'customer', ownerUser = null) {
  const validTokens = Array.from(new Set((Array.isArray(tokens) ? tokens : [tokens]).map(t => String(t || '').trim()).filter(t => t && !t.startsWith('dev_'))));
  if (validTokens.length === 0) {
    return {
      success: false,
      skipped: true,
      provider: 'fcm',
      reason: 'NO_FCM_TOKENS',
      recipients: 0,
      isPermanent: true,
      isTransient: false,
    };
  }

  if (!isConfigured()) {
    return {
      success: false,
      skipped: true,
      provider: 'fcm',
      reason: 'FCM_NOT_CONFIGURED',
      error: initError || 'FCM is not configured.',
      isTransient: true,
      isPermanent: false,
    };
  }

  const eventType = String(data?.type || 'NOTIFICATION');
  const upperEventType = eventType.toUpperCase();
  const isChatMessage = upperEventType === 'CHAT_MESSAGE';
  const isIncomingCall = upperEventType === 'INCOMING_CALL';
  const isCallDismiss = ['CALL_DISMISS', 'CALL_CANCELLED', 'CALL_ENDED', 'CALL_MISSED'].includes(upperEventType);
  const isCallDataOnly = isIncomingCall || isCallDismiss || data?.silent === true;
  const isMuted = sound === null || android?.sound === null;
  const channelId = isCallDataOnly
    ? 'homestepin_calls_v3'
    : isMuted
      ? (isChatMessage ? 'homestepin_messages_silent' : 'homestepin_jobs_silent')
      : (isChatMessage ? 'homestepin_messages_v2' : 'homestepin_jobs_v3');
  const correlationId = String(data?.eventId || data?.notificationId || data?.callSessionId || `fcm_${Date.now()}`);
  const normalizedAppType = appType === 'worker' ? 'partner' : appType;

  const messagePayload = isCallDataOnly
    ? {
      tokens: validTokens,
      data: stringifyDataValues({
        ...data,
        type: upperEventType,
        callId: data?.callId || data?.callSessionId || '',
        callType: data?.callType || 'VOICE',
        title: String(title || 'HomeStepIn'),
        body: String(body || ''),
        createdAt: data?.createdAt || new Date().toISOString(),
        correlationId,
        appType: normalizedAppType,
      }),
      android: {
        priority: 'high',
        ttl: 40000,
      },
    }
    : {
      tokens: validTokens,
      notification: {
        title: String(title || 'HomeStepIn'),
        body: String(body || ''),
      },
      data: stringifyDataValues({
        ...data,
        title: String(title || 'HomeStepIn'),
        body: String(body || ''),
        correlationId,
        appType: normalizedAppType,
      }),
      android: {
        priority: 'high',
        notification: {
          icon: 'ic_notification',
          channelId,
          tag: correlationId,
          sound: isMuted ? undefined : (isChatMessage ? 'homestepin_message' : 'homestepin_notification'),
        },
      },
    };

  try {
    let response;
    if (process.env.NODE_ENV === 'test' && testMessagingTransport) {
      response = await testMessagingTransport(messagePayload, normalizedAppType);
    } else {
      const messaging = getMessaging(fcmApp);
      response = await messaging.sendEachForMulticast(messagePayload);
    }

    const invalidTokens = [];
    const messageIds = [];
    const errorCodes = [];
    let hasTransientError = false;

    if (Array.isArray(response?.responses)) {
      response.responses.forEach((r, idx) => {
        if (r.success && r.messageId) {
          messageIds.push(r.messageId);
        } else if (r.error) {
          if (r.error.code) errorCodes.push(r.error.code);
          if (isInvalidTokenErrorCode(r.error.code)) {
            invalidTokens.push(validTokens[idx]);
          } else if (isTransientErrorCode(r.error.code)) {
            hasTransientError = true;
          }
        }
      });
    }

    if (invalidTokens.length > 0 && ownerUser) {
      await pruneInvalidTokens(ownerUser, invalidTokens);
    }

    const successCount = Number(response?.successCount || 0);
    if (successCount > 0) {
      return {
        success: true,
        provider: 'fcm',
        id: messageIds[0] || correlationId,
        messageIds,
        recipients: successCount,
        failureCount: Number(response?.failureCount || 0),
        prunedTokensCount: invalidTokens.length,
      };
    }

    const firstErrorCode = errorCodes[0] || '';
    const firstErrorMsg = response?.responses?.[0]?.error?.message || 'FCM rejected all target tokens.';
    return {
      success: false,
      provider: 'fcm',
      recipients: 0,
      failureCount: Number(response?.failureCount || validTokens.length),
      prunedTokensCount: invalidTokens.length,
      errorCode: firstErrorCode,
      error: firstErrorCode ? `${firstErrorCode}: ${firstErrorMsg}` : firstErrorMsg,
      isTransient: hasTransientError,
      isPermanent: !hasTransientError,
    };
  } catch (err) {
    const code = err?.code || '';
    const transient = !code || isTransientErrorCode(code) || /timeout|ECONNRESET|ETIMEDOUT|ENOTFOUND/i.test(String(err?.message || ''));
    return {
      success: false,
      provider: 'fcm',
      recipients: 0,
      errorCode: code,
      error: err.message || 'FCM sendEachForMulticast failed.',
      isTransient: transient,
      isPermanent: !transient,
    };
  }
}

async function sendToToken(token, details, appType = 'customer') {
  return sendToTokens([token], details, appType, null);
}

async function sendToUser(userId, details, appType = 'customer') {
  if (!userId) return { success: false, reason: 'USER_ID_REQUIRED', provider: 'fcm', isPermanent: true };

  if (!isConfigured()) {
    return {
      success: false,
      skipped: true,
      provider: 'fcm',
      reason: 'FCM_NOT_CONFIGURED',
      error: initError || 'FCM is not configured.',
      isTransient: true,
    };
  }

  const { user, tokens } = await resolveTargetFcmTokens(userId, appType);
  if (tokens.length === 0) {
    return {
      success: false,
      skipped: true,
      provider: 'fcm',
      reason: 'NO_FCM_TOKENS',
      recipients: 0,
      isPermanent: true,
    };
  }

  return sendToTokens(tokens, details, appType, user);
}

async function notifyJobOfferToWorkers(workerIds, booking) {
  const validIds = (Array.isArray(workerIds) ? workerIds : [])
    .map(id => String(id || '').trim())
    .filter(id => id && id !== 'null' && id !== 'undefined');
  if (!validIds.length) return { success: false, reason: 'NO_WORKERS', provider: 'fcm', recipients: 0 };

  const results = await Promise.allSettled(
    validIds.map(wid =>
      sendToUser(
        wid,
        {
          title: 'New Service Request! ⚡',
          body: `New booking: ${booking?.service || 'Service'} in ${booking?.address || booking?.area || booking?.city || 'Trichy'}`,
          data: {
            type: 'NEW_JOB_OFFER',
            bookingId: String(booking?.customId || booking?._id || booking?.id || ''),
            service: String(booking?.service || ''),
          },
        },
        'partner'
      )
    )
  );
  const totalRecipients = results.reduce((sum, r) => sum + (r.status === 'fulfilled' ? (r.value?.recipients || 0) : 0), 0);
  return {
    success: totalRecipients > 0,
    provider: 'fcm',
    recipients: totalRecipients,
  };
}

module.exports = {
  FCM_APP_NAME,
  initFcmApp,
  isConfigured,
  getFcmStatus,
  sendToToken,
  sendToTokens,
  sendToUser,
  notifyJobOfferToWorkers,
  resolveTargetFcmTokens,
  pruneInvalidTokens,
  setTestFcmTransport,
};
