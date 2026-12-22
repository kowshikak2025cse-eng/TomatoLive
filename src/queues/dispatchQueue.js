'use strict';

const { Queue } = require('bullmq');
const { createRedisClient } = require('../config/redis');
const { env } = require('../config/env');
const { logger } = require('../utils/logger');

const QUEUE_NAME = 'order-dispatch';

let dispatchQueue = null;
let queueConnection = null;

function getDispatchQueue() {
  if (!dispatchQueue) {
    queueConnection = createRedisClient('bullmq-queue');
    dispatchQueue = new Queue(QUEUE_NAME, {
      connection: queueConnection,
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    });
  }
  return dispatchQueue;
}

/**
 * Allows tests to inject a fake/in-memory queue implementation.
 */
function setDispatchQueue(customQueue) {
  dispatchQueue = customQueue;
}

async function addDispatchJob({ orderId, attemptNumber = 1, priority = 5, delayMs = 0, dedupeSuffix = '' }) {
  const queue = getDispatchQueue();
  const baseId = `dispatch-${orderId}-a${attemptNumber}${dedupeSuffix ? `-${dedupeSuffix}` : ''}`;
  const job = await queue.add(
    'dispatch-order',
    {
      orderId: String(orderId),
      attemptNumber,
    },
    {
      jobId: baseId,
      priority,
      delay: delayMs,
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
    }
  );
  logger.debug('Enqueued dispatch job', { orderId: String(orderId), jobId: job.id, attemptNumber, priority });
  return job;
}

async function addOfferExpiryJob({ offerId, orderId, riderId, delayMs = env.OFFER_TIMEOUT_SECONDS * 1000 }) {
  const queue = getDispatchQueue();
  const jobId = `expire-${offerId}`;
  const job = await queue.add(
    'expire-offer',
    {
      offerId: String(offerId),
      orderId: String(orderId),
      riderId: String(riderId),
    },
    {
      jobId,
      delay: Math.max(0, delayMs),
      priority: 1,
      attempts: 3,
      backoff: { type: 'fixed', delay: 1000 },
    }
  );
  logger.debug('Enqueued offer expiry job', { offerId: String(offerId), orderId: String(orderId), delayMs });
  return job;
}

async function closeDispatchQueue() {
  if (dispatchQueue) {
    await dispatchQueue.close();
    dispatchQueue = null;
  }
  if (queueConnection) {
    try {
      await queueConnection.quit();
    } catch (_err) {
      queueConnection.disconnect();
    }
    queueConnection = null;
  }
}

module.exports = {
  QUEUE_NAME,
  getDispatchQueue,
  setDispatchQueue,
  addDispatchJob,
  addOfferExpiryJob,
  closeDispatchQueue,
};
