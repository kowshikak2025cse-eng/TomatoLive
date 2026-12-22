'use strict';

const jwt = require('jsonwebtoken');
const { env } = require('../config/env');
const { UnauthorizedError } = require('../utils/errors');

function extractToken(req, { allowQueryToken = false } = {}) {
  const authHeader = req.headers.authorization;
  if (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  if (allowQueryToken && req.query && typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return null;
}

function buildAuthMiddleware({ allowQueryToken = false } = {}) {
  return (req, _res, next) => {
    try {
      const token = extractToken(req, { allowQueryToken });
      if (!token) {
        return next(new UnauthorizedError('Authentication token required', 'TOKEN_MISSING'));
      }

      const decoded = jwt.verify(token, env.JWT_SECRET);
      req.user = {
        id: decoded.sub,
        role: decoded.role,
        email: decoded.email,
        riderId: decoded.riderId || null,
        restaurantId: decoded.restaurantId || null,
      };
      return next();
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return next(new UnauthorizedError('Authentication token expired', 'TOKEN_EXPIRED'));
      }
      return next(new UnauthorizedError('Invalid authentication token', 'TOKEN_INVALID'));
    }
  };
}

const authenticate = buildAuthMiddleware({ allowQueryToken: false });
const authenticateSSE = buildAuthMiddleware({ allowQueryToken: true });

module.exports = { authenticate, authenticateSSE };
