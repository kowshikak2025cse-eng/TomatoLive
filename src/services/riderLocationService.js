'use strict';

const { getRedisClient, REDIS_KEYS } = require('../config/redis');
const { env } = require('../config/env');
const { isValidCoordinate } = require('../utils/geoUtils');
const { BadRequestError } = require('../utils/errors');
const { logger } = require('../utils/logger');

function normalizeTimestampMs(input) {
  if (input === undefined || input === null) {
    return Date.now();
  }
  if (typeof input === 'number' && Number.isFinite(input)) {
    // Distinguish Unix seconds vs milliseconds
    return input < 1e12 ? input * 1000 : input;
  }
  const parsed = Date.parse(input);
  if (Number.isNaN(parsed)) {
    throw new BadRequestError('Invalid location timestamp', 'INVALID_TIMESTAMP');
  }
  return parsed;
}

/**
 * Stores a rider GPS ping in Redis GEO and metadata hash.
 * Deliberately DOES NOT write to MongoDB so 5-second pings scale cheaply.
 */
async function updateRiderLocation(riderId, { latitude, longitude, timestamp }) {
  if (!isValidCoordinate(latitude, longitude)) {
    throw new BadRequestError(
      'Invalid coordinates. latitude must be [-90, 90] and longitude [-180, 180].',
      'INVALID_COORDINATES'
    );
  }

  const pingTimestampMs = normalizeTimestampMs(timestamp);
  const nowMs = Date.now();
  const idStr = String(riderId);
  const redis = getRedisClient();
  const metaKey = REDIS_KEYS.riderMeta(idStr);
  const metaTtlSeconds = Math.max(env.RIDER_OFFLINE_SECONDS * 3, 180);

  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.RIDERS_GEO, longitude, latitude, idStr);
  pipeline.zadd(REDIS_KEYS.RIDERS_LAST_SEEN, nowMs, idStr);
  pipeline.hset(metaKey, {
    lat: String(latitude),
    lng: String(longitude),
    lastSeenAt: String(nowMs),
    pingTimestamp: String(pingTimestampMs),
    online: '1',
  });
  pipeline.expire(metaKey, metaTtlSeconds);
  await pipeline.exec();

  return {
    riderId: idStr,
    latitude,
    longitude,
    timestamp: new Date(pingTimestampMs).toISOString(),
    lastSeenAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Retrieves rider's latest live location and online status from Redis.
 */
async function getRiderLiveLocation(riderId) {
  const redis = getRedisClient();
  const meta = await redis.hgetall(REDIS_KEYS.riderMeta(String(riderId)));
  if (!meta || !meta.lat || !meta.lng) {
    return null;
  }

  const lastSeenAtMs = Number.parseInt(meta.lastSeenAt, 10);
  const ageSeconds = Number.isFinite(lastSeenAtMs)
    ? Math.max(0, Math.round((Date.now() - lastSeenAtMs) / 1000))
    : null;
  const isOnline =
    meta.online === '1' &&
    Number.isFinite(lastSeenAtMs) &&
    Date.now() - lastSeenAtMs <= env.RIDER_OFFLINE_SECONDS * 1000;

  return {
    latitude: Number.parseFloat(meta.lat),
    longitude: Number.parseFloat(meta.lng),
    lastSeenAt: Number.isFinite(lastSeenAtMs) ? new Date(lastSeenAtMs).toISOString() : null,
    ageSeconds,
    isOnline,
    pingTimestamp: meta.pingTimestamp
      ? new Date(Number.parseInt(meta.pingTimestamp, 10)).toISOString()
      : null,
  };
}

/**
 * Queries nearest riders within radiusMeters using Redis GEO,
 * filtering out riders whose last ping exceeds RIDER_OFFLINE_SECONDS.
 */
async function findNearbyOnlineRiders({
  lat,
  lng,
  radiusMeters = env.DISPATCH_RADIUS_METERS,
  count = 50,
}) {
  if (!isValidCoordinate(lat, lng)) {
    throw new BadRequestError('Invalid search coordinates', 'INVALID_COORDINATES');
  }

  const redis = getRedisClient();
  const rawResults = await redis.geosearch(
    REDIS_KEYS.RIDERS_GEO,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusMeters,
    'm',
    'WITHDIST',
    'ASC',
    'COUNT',
    count
  );

  if (!rawResults || rawResults.length === 0) {
    return [];
  }

  const metaPipeline = redis.pipeline();
  const candidates = rawResults.map(([member, distStr]) => {
    const riderId = String(member);
    metaPipeline.hgetall(REDIS_KEYS.riderMeta(riderId));
    return { riderId, distanceMeters: Number.parseFloat(distStr) };
  });

  const metaReplies = await metaPipeline.exec();
  const nowMs = Date.now();
  const offlineThresholdMs = env.RIDER_OFFLINE_SECONDS * 1000;
  const freshRiders = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const [err, meta] = metaReplies[i] || [];
    if (err || !meta || !meta.lastSeenAt || meta.online !== '1') {
      continue;
    }

    const lastSeenAtMs = Number.parseInt(meta.lastSeenAt, 10);
    if (!Number.isFinite(lastSeenAtMs) || nowMs - lastSeenAtMs > offlineThresholdMs) {
      continue;
    }

    freshRiders.push({
      riderId: candidates[i].riderId,
      distanceMeters: candidates[i].distanceMeters,
      latitude: Number.parseFloat(meta.lat),
      longitude: Number.parseFloat(meta.lng),
      lastSeenAtMs,
    });
  }

  return freshRiders;
}

/**
 * Tracks a rider's active order IDs in Redis so GPS pings can publish SSE updates
 * without querying MongoDB.
 */
async function syncRiderActiveOrder(riderId, orderId, action = 'add', orderMeta = null) {
  const redis = getRedisClient();
  const key = REDIS_KEYS.riderActiveOrders(String(riderId));
  if (action === 'add') {
    await redis.sadd(key, String(orderId));
    await redis.expire(key, 60 * 60 * 12);
    if (orderMeta) {
      await redis.hset(`order:trackmeta:${orderId}`, {
        status: orderMeta.status || 'READY',
        pickupLat: String(orderMeta.pickupLocation?.lat ?? ''),
        pickupLng: String(orderMeta.pickupLocation?.lng ?? ''),
        dropoffLat: String(orderMeta.deliveryAddress?.lat ?? ''),
        dropoffLng: String(orderMeta.deliveryAddress?.lng ?? ''),
      });
      await redis.expire(`order:trackmeta:${orderId}`, 60 * 60 * 12);
    }
  } else {
    await redis.srem(key, String(orderId));
    if (orderMeta === 'clear') {
      await redis.del(`order:trackmeta:${orderId}`);
    }
  }
}

async function getRiderActiveOrderIds(riderId) {
  const redis = getRedisClient();
  return redis.smembers(REDIS_KEYS.riderActiveOrders(String(riderId)));
}

async function setRiderOfflineInRedis(riderId) {
  const redis = getRedisClient();
  const idStr = String(riderId);
  const pipeline = redis.pipeline();
  pipeline.zrem(REDIS_KEYS.RIDERS_GEO, idStr);
  pipeline.zrem(REDIS_KEYS.RIDERS_LAST_SEEN, idStr);
  pipeline.hset(REDIS_KEYS.riderMeta(idStr), 'online', '0');
  await pipeline.exec();
}

/**
 * Periodic reaper invoked by the worker process:
 * removes stale riders (no ping for > RIDER_OFFLINE_SECONDS) from Redis GEO index.
 */
async function pruneStaleRiders() {
  const redis = getRedisClient();
  const cutoffMs = Date.now() - env.RIDER_OFFLINE_SECONDS * 1000;
  const staleIds = await redis.zrangebyscore(REDIS_KEYS.RIDERS_LAST_SEEN, '-inf', cutoffMs, 'LIMIT', 0, 500);

  if (!staleIds || staleIds.length === 0) {
    return 0;
  }

  const pipeline = redis.pipeline();
  for (const id of staleIds) {
    pipeline.zrem(REDIS_KEYS.RIDERS_GEO, id);
    pipeline.zrem(REDIS_KEYS.RIDERS_LAST_SEEN, id);
    pipeline.hset(REDIS_KEYS.riderMeta(id), 'online', '0');
  }
  await pipeline.exec();

  logger.info('Pruned stale riders from Redis GEO', { count: staleIds.length });
  return staleIds.length;
}

module.exports = {
  updateRiderLocation,
  getRiderLiveLocation,
  findNearbyOnlineRiders,
  syncRiderActiveOrder,
  getRiderActiveOrderIds,
  setRiderOfflineInRedis,
  pruneStaleRiders,
};
