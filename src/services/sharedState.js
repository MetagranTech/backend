const os = require('os');
const crypto = require('crypto');

const INSTANCE_ID = `${os.hostname()}_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;

const CHANNELS = {
  WS_ROOM: 'homestepin:ws:room',
  WS_USERS: 'homestepin:ws:users',
  CACHE_INVALIDATE: 'homestepin:cache:invalidate',
};

let Redis = null;
try {
  Redis = require('ioredis');
} catch (_) {
  Redis = null;
}

let cmdClient = null;
let pubClient = null;
let subClient = null;
let redisEnabled = false;
let redisReady = false;
let lastRedisError = null;
let initialized = false;

const handlers = {
  onWsRoomBroadcast: null,
  onWsUsersBroadcast: null,
  onCacheInvalidate: null,
};

// Bounded local fallback rate limit store (used in single-instance mode or brief Redis outage)
const localRateLimitStore = new Map();
const MAX_LOCAL_RATE_LIMIT_ENTRIES = 15000;
let rateLimitPruneTimer = null;

function pruneLocalRateLimits() {
  const now = Date.now();
  for (const [key, entry] of localRateLimitStore.entries()) {
    if (!entry || now > entry.resetAt) {
      localRateLimitStore.delete(key);
    }
  }
  if (localRateLimitStore.size > MAX_LOCAL_RATE_LIMIT_ENTRIES) {
    const excess = localRateLimitStore.size - MAX_LOCAL_RATE_LIMIT_ENTRIES;
    let removed = 0;
    for (const key of localRateLimitStore.keys()) {
      localRateLimitStore.delete(key);
      removed++;
      if (removed >= excess) break;
    }
  }
}

function isMultiInstanceRequired() {
  return process.env.MULTI_INSTANCE === 'true' || Number(process.env.INSTANCE_COUNT || 1) > 1;
}

function createRedisConnection(url, role) {
  const client = new Redis(url, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    autoResubscribe: true,
    lazyConnect: true,
    retryStrategy(times) {
      return Math.min(times * 200, 5000);
    },
  });

  client.on('ready', () => {
    if (role === 'cmd') {
      redisReady = true;
      lastRedisError = null;
    }
  });
  client.on('close', () => {
    if (role === 'cmd') redisReady = false;
  });
  client.on('error', (err) => {
    lastRedisError = err?.message || 'Redis connection error';
    if (role === 'cmd') redisReady = false;
  });
  return client;
}

async function initSharedState(callbacks = {}) {
  if (callbacks.onWsRoomBroadcast) handlers.onWsRoomBroadcast = callbacks.onWsRoomBroadcast;
  if (callbacks.onWsUsersBroadcast) handlers.onWsUsersBroadcast = callbacks.onWsUsersBroadcast;
  if (callbacks.onCacheInvalidate) handlers.onCacheInvalidate = callbacks.onCacheInvalidate;

  if (!rateLimitPruneTimer) {
    rateLimitPruneTimer = setInterval(pruneLocalRateLimits, 60000);
    if (typeof rateLimitPruneTimer.unref === 'function') rateLimitPruneTimer.unref();
  }

  if (initialized) return getSharedStateHealth();

  const redisUrl = (process.env.REDIS_URL || '').trim();
  const multiInstance = isMultiInstanceRequired();

  if (multiInstance && !redisUrl) {
    throw new Error(
      'MULTI_INSTANCE is enabled (or INSTANCE_COUNT > 1), so REDIS_URL is required to prevent split WebSocket rooms, rate limits, and catalog caches.'
    );
  }

  if (!redisUrl) {
    initialized = true;
    redisEnabled = false;
    redisReady = false;
    console.log('[SharedState] Running in single-instance mode (in-memory WS rooms, bounded rate limiter, local cache).');
    return getSharedStateHealth();
  }

  if (!Redis) {
    throw new Error('REDIS_URL is configured, but ioredis package is unavailable.');
  }

  cmdClient = createRedisConnection(redisUrl, 'cmd');
  pubClient = createRedisConnection(redisUrl, 'pub');
  subClient = createRedisConnection(redisUrl, 'sub');

  subClient.on('message', (channel, raw) => {
    try {
      const msg = JSON.parse(raw);
      if (!msg || msg.originInstanceId === INSTANCE_ID) return;
      if (channel === CHANNELS.WS_ROOM && handlers.onWsRoomBroadcast && msg.roomName) {
        handlers.onWsRoomBroadcast(msg.roomName, msg.payload);
      } else if (channel === CHANNELS.WS_USERS && handlers.onWsUsersBroadcast && Array.isArray(msg.userIds)) {
        handlers.onWsUsersBroadcast(msg.userIds, msg.payload);
      } else if (channel === CHANNELS.CACHE_INVALIDATE && handlers.onCacheInvalidate && msg.scope) {
        handlers.onCacheInvalidate(msg.scope);
      }
    } catch (_) {}
  });

  try {
    await Promise.all([cmdClient.connect(), pubClient.connect(), subClient.connect()]);
    await subClient.subscribe(CHANNELS.WS_ROOM, CHANNELS.WS_USERS, CHANNELS.CACHE_INVALIDATE);
    redisEnabled = true;
    redisReady = true;
    initialized = true;
    console.log(`[SharedState] Redis connected & subscribed (instanceId=${INSTANCE_ID}).`);
  } catch (err) {
    lastRedisError = err?.message || 'Redis connect failed';
    if (multiInstance) {
      await closeSharedState();
      throw new Error(`Redis initialization failed in MULTI_INSTANCE mode: ${lastRedisError}`);
    }
    console.warn(`[SharedState Warning] Redis unavailable (${lastRedisError}); continuing in single-instance fallback.`);
    redisEnabled = true;
    redisReady = false;
    initialized = true;
  }

  return getSharedStateHealth();
}

async function publishWsRoomBroadcast(roomName, payload) {
  if (!pubClient || !redisReady) return false;
  try {
    await pubClient.publish(CHANNELS.WS_ROOM, JSON.stringify({
      originInstanceId: INSTANCE_ID,
      roomName,
      payload,
    }));
    return true;
  } catch (_) {
    return false;
  }
}

async function publishWsUsersBroadcast(userIds, payload) {
  if (!pubClient || !redisReady) return false;
  try {
    await pubClient.publish(CHANNELS.WS_USERS, JSON.stringify({
      originInstanceId: INSTANCE_ID,
      userIds,
      payload,
    }));
    return true;
  } catch (_) {
    return false;
  }
}

async function publishCacheInvalidation(scope) {
  if (!pubClient || !redisReady) return false;
  try {
    await pubClient.publish(CHANNELS.CACHE_INVALIDATE, JSON.stringify({
      originInstanceId: INSTANCE_ID,
      scope,
    }));
    return true;
  } catch (_) {
    return false;
  }
}

const REDIS_RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  return {current, tonumber(ARGV[1])}
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

async function checkRateLimit(key, maxRequests, windowMs) {
  if (cmdClient && redisReady) {
    try {
      const redisKey = `rl:${key}`;
      const [count, ttlMs] = await cmdClient.eval(REDIS_RATE_LIMIT_LUA, 1, redisKey, String(windowMs));
      return {
        allowed: Number(count) <= maxRequests,
        count: Number(count),
        retryAfterMs: Math.max(0, Number(ttlMs) || windowMs),
        store: 'redis',
      };
    } catch (_) {
      // Fall through to bounded local limiter if Redis blips
    }
  }

  const now = Date.now();
  let entry = localRateLimitStore.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { count: 1, resetAt: now + windowMs };
    localRateLimitStore.set(key, entry);
  } else {
    entry.count += 1;
  }

  return {
    allowed: entry.count <= maxRequests,
    count: entry.count,
    retryAfterMs: Math.max(0, entry.resetAt - now),
    store: 'memory',
  };
}

function getSharedStateHealth() {
  return {
    instanceId: INSTANCE_ID,
    mode: redisEnabled ? 'redis' : 'single-instance',
    multiInstanceRequired: isMultiInstanceRequired(),
    redisConfigured: Boolean((process.env.REDIS_URL || '').trim()),
    redisConnected: redisReady,
    lastError: lastRedisError,
  };
}

async function closeSharedState() {
  if (rateLimitPruneTimer) {
    clearInterval(rateLimitPruneTimer);
    rateLimitPruneTimer = null;
  }
  const clients = [subClient, pubClient, cmdClient].filter(Boolean);
  subClient = null;
  pubClient = null;
  cmdClient = null;
  redisReady = false;
  initialized = false;
  await Promise.all(
    clients.map(async (c) => {
      try {
        await c.quit();
      } catch (_) {
        try { c.disconnect(); } catch (__) {}
      }
    })
  );
}

module.exports = {
  INSTANCE_ID,
  CHANNELS,
  initSharedState,
  publishWsRoomBroadcast,
  publishWsUsersBroadcast,
  publishCacheInvalidation,
  checkRateLimit,
  getSharedStateHealth,
  closeSharedState,
  localRateLimitStore,
};
