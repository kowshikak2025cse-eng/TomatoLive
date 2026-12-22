'use strict';

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');

const { env } = require('./config/env');
const { isDatabaseReady } = require('./config/database');
const { isRedisReady } = require('./config/redis');
const { swaggerSpec } = require('./docs/swagger');
const { generalLimiter } = require('./middleware/rateLimitMiddleware');
const { notFoundHandler, errorHandler } = require('./middleware/errorMiddleware');
const { logger } = require('./utils/logger');

const authRoutes = require('./routes/authRoutes');
const restaurantRoutes = require('./routes/restaurantRoutes');
const orderRoutes = require('./routes/orderRoutes');
const riderRoutes = require('./routes/riderRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const supportRoutes = require('./routes/supportRoutes');
const evaluationRoutes = require('./routes/evaluationRoutes');

function createApp() {
  const app = express();

  app.set('trust proxy', 1);

  // Security headers (relax CSP slightly for Swagger UI assets)
  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );

  // CORS
  const allowedOrigins =
    env.CORS_ORIGIN === '*'
      ? '*'
      : env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
  app.use(
    cors({
      origin: allowedOrigins,
      credentials: allowedOrigins !== '*',
      exposedHeaders: ['X-Signature', 'Idempotency-Key'],
    })
  );

  // Health check endpoint (before rate limiter)
  app.get('/health', async (_req, res) => {
    const dbReady = isDatabaseReady();
    const redisReady = await isRedisReady();
    const healthy = dbReady && redisReady;

    return res.status(healthy ? 200 : 503).json({
      success: healthy,
      data: {
        status: healthy ? 'ok' : 'degraded',
        mongodb: dbReady ? 'connected' : 'disconnected',
        redis: redisReady ? 'connected' : 'disconnected',
        uptimeSeconds: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
      },
    });
  });

  // Swagger / OpenAPI Documentation
  app.get('/docs.json', (_req, res) => res.json(swaggerSpec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, { explorer: true }));

  // Capture exact raw request body strictly for payment webhook signature verification
  app.use(
    '/api/payments/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
    (req, _res, next) => {
      req.rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      next();
    }
  );

  // Standard JSON body parsing for all other routes
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false }));

  // Lightweight structured request logging (skip noisy health checks & test env)
  if (env.NODE_ENV !== 'test') {
    app.use((req, res, next) => {
      const start = Date.now();
      res.on('finish', () => {
        if (req.path === '/health') return;
        logger.info('HTTP request', {
          method: req.method,
          path: req.originalUrl,
          statusCode: res.statusCode,
          durationMs: Date.now() - start,
        });
      });
      next();
    });
  }

  // Payment webhook mounted before general rate limiter so provider retries are never dropped
  app.use('/api/payments', paymentRoutes);

  // Rate limit general API traffic
  app.use('/api', generalLimiter);

  // Application routes
  app.use('/api/auth', authRoutes);
  app.use('/api/restaurants', restaurantRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/riders', riderRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/eval', evaluationRoutes);

  app.get('/', (_req, res) => {
    res.json({
      success: true,
      data: {
        name: 'Tomato Live API',
        docs: '/docs',
        health: '/health',
      },
    });
  });

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
