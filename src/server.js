'use strict';

const http = require('http');
const { env, validateProductionEnv } = require('./config/env');
const { connectDatabase, disconnectDatabase } = require('./config/database');
const { getRedisClient, closeRedisClients } = require('./config/redis');
const { closeDispatchQueue } = require('./queues/dispatchQueue');
const { createApp } = require('./app');
const { logger } = require('./utils/logger');

let server = null;
let shuttingDown = false;

async function startServer() {
  validateProductionEnv();

  await connectDatabase();
  const redis = getRedisClient();
  await redis.ping();

  const app = createApp();
  server = http.createServer(app);

  // Keep-alive timeouts tuned for Render / reverse proxies
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  server.listen(env.PORT, '0.0.0.0', () => {
    logger.info('Tomato Live API server started', {
      port: env.PORT,
      env: env.NODE_ENV,
      evalEndpointsEnabled: env.ENABLE_EVAL_ENDPOINTS,
      docsPath: '/docs',
    });
  });
}

async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Graceful shutdown initiated', { signal });

  const forceTimer = setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 15000);
  if (forceTimer.unref) forceTimer.unref();

  try {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      logger.info('HTTP server closed');
    }
    await closeDispatchQueue();
    await closeRedisClients();
    await disconnectDatabase();
    clearTimeout(forceTimer);
    logger.info('Shutdown complete');
    process.exit(0);
  } catch (err) {
    logger.error('Error during shutdown', { err });
    process.exit(1);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled Promise rejection', {
    error: reason instanceof Error ? reason.message : String(reason),
  });
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception', { err });
  gracefulShutdown('uncaughtException');
});

startServer().catch((err) => {
  logger.error('Failed to start API server', { err });
  process.exit(1);
});
