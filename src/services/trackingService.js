'use strict';

const { EventEmitter } = require('events');
const {
  getRedisClient,
  getPublisherClient,
  getSubscriberClient,
  REDIS_KEYS,
} = require('../config/redis');
const { logger } = require('../utils/logger');

const EVENT_HISTORY_LIMIT = 50;
const EVENT_HISTORY_TTL_SECONDS = 60 * 60 * 6; // 6 hours

// Multiplexes all SSE listeners in this process over ONE Redis Pub/Sub connection.
const localBus = new EventEmitter();
localBus.setMaxListeners(0);

const channelRefCounts = new Map();
let subscriberInitialized = false;

function ensureSubscriberAttached() {
  if (subscriberInitialized) return;
  const sub = getSubscriberClient();
  sub.on('message', (channel, rawMessage) => {
    try {
      const event = JSON.parse(rawMessage);
      localBus.emit(channel, event);
    } catch (err) {
      logger.warn('Failed to parse tracking pubsub message', { channel, error: err.message });
    }
  });
  subscriberInitialized = true;
}

function resetTrackingSubscriberState() {
  subscriberInitialized = false;
  channelRefCounts.clear();
  localBus.removeAllListeners();
}

/**
 * Persists a tracking event to Redis history (for Last-Event-ID replay)
 * and publishes it to Redis Pub/Sub for real-time SSE streaming.
 */
async function publishOrderEvent(orderId, eventType, data) {
  const idStr = String(orderId);
  const redis = getRedisClient();
  const pub = getPublisherClient();
  const channel = REDIS_KEYS.orderChannel(idStr);
  const historyKey = REDIS_KEYS.orderHistory(idStr);
  const seqKey = REDIS_KEYS.orderSeq(idStr);

  const seq = await redis.incr(seqKey);
  const eventId = `${Date.now()}-${seq}`;
  const event = {
    id: eventId,
    event: eventType,
    data: {
      ...data,
      timestamp: data.timestamp || new Date().toISOString(),
    },
  };

  const serialized = JSON.stringify(event);

  const pipeline = redis.pipeline();
  pipeline.rpush(historyKey, serialized);
  pipeline.ltrim(historyKey, -EVENT_HISTORY_LIMIT, -1);
  pipeline.expire(historyKey, EVENT_HISTORY_TTL_SECONDS);
  pipeline.expire(seqKey, EVENT_HISTORY_TTL_SECONDS);
  await pipeline.exec();

  await pub.publish(channel, serialized);
  return event;
}

/**
 * Replays events newer than lastEventId from Redis history.
 */
async function getMissedEvents(orderId, lastEventId) {
  if (!lastEventId) return [];
  const redis = getRedisClient();
  const historyKey = REDIS_KEYS.orderHistory(String(orderId));
  const rawEvents = await redis.lrange(historyKey, 0, -1);
  const parsed = [];
  let found = false;

  for (const raw of rawEvents) {
    try {
      const evt = JSON.parse(raw);
      if (evt.id === lastEventId) {
        found = true;
        continue;
      }
      if (found) {
        parsed.push(evt);
      }
    } catch (_err) {
      // skip malformed entry
    }
  }

  return found ? parsed : [];
}

/**
 * Subscribes a listener function to real-time events for an order.
 * Returns an async unsubscribe cleanup function.
 */
async function subscribeToOrderEvents(orderId, listener) {
  ensureSubscriberAttached();
  const channel = REDIS_KEYS.orderChannel(String(orderId));
  const sub = getSubscriberClient();

  localBus.on(channel, listener);
  const prevCount = channelRefCounts.get(channel) || 0;
  channelRefCounts.set(channel, prevCount + 1);

  if (prevCount === 0) {
    await sub.subscribe(channel);
  }

  let unsubscribed = false;
  return async function unsubscribe() {
    if (unsubscribed) return;
    unsubscribed = true;
    localBus.removeListener(channel, listener);

    const current = (channelRefCounts.get(channel) || 1) - 1;
    if (current <= 0) {
      channelRefCounts.delete(channel);
      try {
        await sub.unsubscribe(channel);
      } catch (err) {
        logger.debug('Redis unsubscribe error during cleanup', { channel, error: err.message });
      }
    } else {
      channelRefCounts.set(channel, current);
    }
  };
}

function formatSSEMessage({ id, event, data }) {
  const lines = [];
  if (id) lines.push(`id: ${id}`);
  if (event) lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

module.exports = {
  publishOrderEvent,
  getMissedEvents,
  subscribeToOrderEvents,
  formatSSEMessage,
  resetTrackingSubscriberState,
};
