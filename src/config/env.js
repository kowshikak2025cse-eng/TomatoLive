'use strict';

require('dotenv').config();

const toInt = (val, fallback) => {
  const parsed = Number.parseInt(val, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toFloat = (val, fallback) => {
  const parsed = Number.parseFloat(val);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toBool = (val, fallback = false) => {
  if (val === undefined || val === null || val === '') return fallback;
  return String(val).toLowerCase() === 'true' || val === '1';
};

const env = {
  PORT: toInt(process.env.PORT, 5000),
  NODE_ENV: process.env.NODE_ENV || 'development',
  CORS_ORIGIN: process.env.CORS_ORIGIN || '*',

  MONGO_URI: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/tomato_live',
  REDIS_URL: process.env.REDIS_URL || 'redis://127.0.0.1:6379',

  JWT_SECRET:
    process.env.JWT_SECRET ||
    (process.env.NODE_ENV === 'production' ? '' : 'dev_only_tomato_live_jwt_secret_change_me'),
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '1d',
  ALLOW_ADMIN_SIGNUP: toBool(process.env.ALLOW_ADMIN_SIGNUP, false),
  ADMIN_SETUP_KEY: process.env.ADMIN_SETUP_KEY || '',

  WEBHOOK_SECRET:
    process.env.WEBHOOK_SECRET ||
    (process.env.NODE_ENV === 'production' ? '' : 'whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: toInt(process.env.WEBHOOK_TOLERANCE_SECONDS, 300),
  REQUIRE_PAYMENT_BEFORE_ACCEPT: toBool(process.env.REQUIRE_PAYMENT_BEFORE_ACCEPT, true),

  ENABLE_EVAL_ENDPOINTS: toBool(process.env.ENABLE_EVAL_ENDPOINTS, false),

  AI_API_KEY: process.env.AI_API_KEY || '',
  AI_MODEL: process.env.AI_MODEL || 'gpt-4o-mini',
  AI_BASE_URL: (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
  AI_TIMEOUT_MS: toInt(process.env.AI_TIMEOUT_MS, 8000),

  DISPATCH_RADIUS_METERS: toInt(process.env.DISPATCH_RADIUS_METERS, 5000),
  MAX_DISPATCH_RADIUS_METERS: toInt(process.env.MAX_DISPATCH_RADIUS_METERS, 10000),
  OFFER_TIMEOUT_SECONDS: toInt(process.env.OFFER_TIMEOUT_SECONDS, 30),
  RIDER_OFFLINE_SECONDS: toInt(process.env.RIDER_OFFLINE_SECONDS, 60),
  MAX_DISPATCH_ATTEMPTS: toInt(process.env.MAX_DISPATCH_ATTEMPTS, 10),
  DISPATCH_CONCURRENCY: toInt(process.env.DISPATCH_CONCURRENCY, 10),
  AVERAGE_SPEED_KMH: toFloat(process.env.AVERAGE_SPEED_KMH, 24),
  BATCH_DISPATCH_ENABLED: toBool(process.env.BATCH_DISPATCH_ENABLED, true),
  BATCH_MAX_PICKUP_DISTANCE_METERS: toInt(process.env.BATCH_MAX_PICKUP_DISTANCE_METERS, 1500),
  BATCH_MAX_DROPOFF_DISTANCE_METERS: toInt(process.env.BATCH_MAX_DROPOFF_DISTANCE_METERS, 3500),
  SURGE_PENDING_THRESHOLD: toInt(process.env.SURGE_PENDING_THRESHOLD, 5),
  DELIVERY_FEE_INR: toFloat(process.env.DELIVERY_FEE_INR, 30),

  RATE_LIMIT_WINDOW_MS: toInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
  RATE_LIMIT_MAX_GENERAL: toInt(process.env.RATE_LIMIT_MAX_GENERAL, 300),
  RATE_LIMIT_MAX_LOGIN: toInt(process.env.RATE_LIMIT_MAX_LOGIN, 20),
  RATE_LIMIT_MAX_ORDERS: toInt(process.env.RATE_LIMIT_MAX_ORDERS, 60),
  RATE_LIMIT_MAX_LOCATION: toInt(process.env.RATE_LIMIT_MAX_LOCATION, 120),
  RATE_LIMIT_MAX_SUPPORT: toInt(process.env.RATE_LIMIT_MAX_SUPPORT, 30),
};

function validateProductionEnv() {
  if (env.NODE_ENV !== 'production') return;
  const required = ['MONGO_URI', 'REDIS_URL', 'JWT_SECRET', 'WEBHOOK_SECRET'];
  const missing = required.filter((key) => !process.env[key] || !String(process.env[key]).trim());
  if (missing.length > 0) {
    throw new Error(`Missing required production environment variables: ${missing.join(', ')}`);
  }
  if (env.JWT_SECRET.length < 16) {
    throw new Error('JWT_SECRET must be at least 16 characters in production');
  }
}

module.exports = { env, validateProductionEnv };
