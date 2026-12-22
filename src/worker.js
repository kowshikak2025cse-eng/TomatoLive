'use strict';

const { env, validateProductionEnv } = require('./config/env');
const { connectDatabase, disconnectDatabase } = require('./config/database');
const { getRedisClient, closeRedisClients } = require('./config/redis');
const { closeDispatchQueue } = require('./queues/dispatchQueue');
const { startDispatchWorker, stopDispatchWorker } = require('./queues/dispatchWorker');
const { logger } = require('./utils/logger');

let shuttingDown = false;

async function startWorkerProcess() {
  validateProductionEnv();

  await connectDatabase();
  const redis = getRedisClient();
  await redis.ping();

  startDispatchWorker({ concurrency: env.DISPATCH_CONCURRENCY });
  logger.info('Tomato Live worker process running', {
    env: env.NODE_ENV,
    concurrency: env.DISPATCH_CONCURRENCY,
  });
}

async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Worker graceful shutdown initiated', { signal });

  try {
    await stopDispatchWorker();
    await closeDispatchQueue();
    await closeRedisClients();
    await disconnectDatabase();
    logger.info('Worker shutdown complete');
    process.exit(0);
  } catch (err) {
    logger.error('Error during worker shutdown', { err });
    process.exit(1);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('Worker unhandled rejection', {
    error: reason instanceof Error ? reason.message : String(reason),
  });
});

startWorkerProcess().catch((err) => {
  logger.error('Failed to start worker process', { err });
  process.exit(1);
});
