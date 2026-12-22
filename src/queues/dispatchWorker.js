'use strict';

const { Worker } = require('bullmq');
const { createRedisClient } = require('../config/redis');
const { env } = require('../config/env');
const { QUEUE_NAME } = require('./dispatchQueue');
const { dispatchOrder, expireOffer } = require('../services/dispatchService');
const { pruneStaleRiders } = require('../services/riderLocationService');
const { logger } = require('../utils/logger');

let workerInstance = null;
let workerConnection = null;
let reaperInterval = null;

async function processDispatchJob(job) {
  const { name, data } = job;
  logger.debug('Processing dispatch queue job', { jobId: job.id, name, data });

  if (name === 'dispatch-order') {
    return dispatchOrder(data.orderId, data.attemptNumber || 1);
  }

  if (name === 'expire-offer') {
    return expireOffer({
      offerId: data.offerId,
      orderId: data.orderId,
      riderId: data.riderId,
    });
  }

  logger.warn('Unknown dispatch job name', { name, jobId: job.id });
  return { status: 'UNKNOWN_JOB' };
}

function startDispatchWorker({ concurrency = env.DISPATCH_CONCURRENCY } = {}) {
  if (workerInstance) {
    return workerInstance;
  }

  workerConnection = createRedisClient('bullmq-worker');
  workerInstance = new Worker(QUEUE_NAME, processDispatchJob, {
    connection: workerConnection,
    concurrency,
    lockDuration: 30000,
    stalledInterval: 15000,
    maxStalledCount: 2,
  });

  workerInstance.on('completed', (job, result) => {
    logger.debug('Dispatch job completed', {
      jobId: job.id,
      name: job.name,
      result,
    });
  });

  workerInstance.on('failed', (job, err) => {
    logger.error('Dispatch job failed', {
      jobId: job?.id,
      name: job?.name,
      attemptsMade: job?.attemptsMade,
      error: err.message,
    });
  });

  workerInstance.on('error', (err) => {
    logger.error('Dispatch worker error', { error: err.message });
  });

  // Periodic stale rider reaper (marks offline after RIDER_OFFLINE_SECONDS without ping)
  reaperInterval = setInterval(() => {
    pruneStaleRiders().catch((err) => {
      logger.warn('Stale rider reaper error', { error: err.message });
    });
  }, 15000);
  if (reaperInterval.unref) reaperInterval.unref();

  logger.info('BullMQ dispatch worker started', { queue: QUEUE_NAME, concurrency });
  return workerInstance;
}

async function stopDispatchWorker() {
  if (reaperInterval) {
    clearInterval(reaperInterval);
    reaperInterval = null;
  }
  if (workerInstance) {
    await workerInstance.close();
    workerInstance = null;
  }
  if (workerConnection) {
    try {
      await workerConnection.quit();
    } catch (_err) {
      workerConnection.disconnect();
    }
    workerConnection = null;
  }
  logger.info('BullMQ dispatch worker stopped');
}

module.exports = {
  startDispatchWorker,
  stopDispatchWorker,
  processDispatchJob,
};
