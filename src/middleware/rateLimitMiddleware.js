'use strict';

const rateLimit = require('express-rate-limit');
const { env } = require('../config/env');

function buildLimiter({ max, windowMs = env.RATE_LIMIT_WINDOW_MS, message, code = 'RATE_LIMIT_EXCEEDED' }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => env.NODE_ENV === 'test',
    handler(_req, res) {
      res.status(429).json({
        success: false,
        message: message || 'Too many requests, please try again later',
        code,
      });
    },
  });
}

const generalLimiter = buildLimiter({
  max: env.RATE_LIMIT_MAX_GENERAL,
  message: 'Too many requests from this IP',
});

const loginLimiter = buildLimiter({
  max: env.RATE_LIMIT_MAX_LOGIN,
  message: 'Too many login attempts, please try again later',
  code: 'LOGIN_RATE_LIMIT_EXCEEDED',
});

const orderLimiter = buildLimiter({
  max: env.RATE_LIMIT_MAX_ORDERS,
  message: 'Too many order requests, please slow down',
  code: 'ORDER_RATE_LIMIT_EXCEEDED',
});

const locationLimiter = buildLimiter({
  max: env.RATE_LIMIT_MAX_LOCATION,
  message: 'Too many location updates',
  code: 'LOCATION_RATE_LIMIT_EXCEEDED',
});

const supportLimiter = buildLimiter({
  max: env.RATE_LIMIT_MAX_SUPPORT,
  message: 'Too many support requests, please wait a moment',
  code: 'SUPPORT_RATE_LIMIT_EXCEEDED',
});

module.exports = {
  generalLimiter,
  loginLimiter,
  orderLimiter,
  locationLimiter,
  supportLimiter,
};
