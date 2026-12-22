'use strict';

const Redis = require('ioredis');
const { env } = require('./env');
const { logger } = require('../utils/logger');

let primaryClient = null;
let subscriberClient = null;
let publisherClient = null;

function createRedisClient(name, overrides = {}) {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    retryStrategy(times) {
      return Math.min(times * 200, 3000);
    },
    ...overrides,
  });

  client.on('connect', () => {
    logger.info('Redis client connected', { name });
  });

  client.on('ready', () => {
    logger.info('Redis client ready', { name });
  });

  client.on('error', (err) => {
    logger.error('Redis client error', { name, error: err.message });
  });

  client.on('close', () => {
    logger.warn('Redis client closed', { name });
  });

  return client;
}

function getRedisClient() {
  if (!primaryClient) {
    primaryClient = createRedisClient('primary');
  }
  return primaryClient;
}

function getPublisherClient() {
  if (!publisherClient) {
    publisherClient = createRedisClient('publisher');
  }
  return publisherClient;
}

function getSubscriberClient() {
  if (!subscriberClient) {
    subscriberClient = createRedisClient('subscriber');
  }
  return subscriberClient;
}

/**
 * Allows tests to inject a custom Redis client (or mock) cleanly.
 */
function setRedisClients({ primary, publisher, subscriber } = {}) {
  if (primary !== undefined) primaryClient = primary;
  if (publisher !== undefined) publisherClient = publisher;
  if (subscriber !== undefined) subscriberClient = subscriber;
}

async function isRedisReady() {
  if (!primaryClient) return false;
  try {
    const res = await primaryClient.ping();
    return res === 'PONG';
  } catch (_err) {
    return false;
  }
}

async function closeRedisClients() {
  const clients = [primaryClient, publisherClient, subscriberClient].filter(Boolean);
  await Promise.all(
    clients.map(async (c) => {
      try {
        await c.quit();
      } catch (_err) {
        c.disconnect();
      }
    })
  );
  primaryClient = null;
  publisherClient = null;
  subscriberClient = null;
  logger.info('All Redis clients closed');
}

/**
 * Shared key naming convention for Redis.
 */
const REDIS_KEYS = {
  RIDERS_GEO: 'riders:geo',
  RIDERS_LAST_SEEN: 'riders:last_seen',
  riderMeta: (riderId) => `rider:meta:${riderId}`,
  riderActiveOrders: (riderId) => `rider:active_orders:${riderId}`,
  orderLock: (orderId) => `lock:order:${orderId}`,
  orderChannel: (orderId) => `order:events:${orderId}`,
  orderHistory: (orderId) => `order:events:history:${orderId}`,
  orderSeq: (orderId) => `order:events:seq:${orderId}`,
  surgeZone: (cell) => `surge:zone:${cell}`,
  surgeOrderSet: (cell) => `surge:orders:${cell}`,
};

module.exports = {
  createRedisClient,
  getRedisClient,
  getPublisherClient,
  getSubscriberClient,
  setRedisClients,
  isRedisReady,
  closeRedisClients,
  REDIS_KEYS,
};
