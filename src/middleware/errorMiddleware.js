'use strict';

const { AppError } = require('../utils/errors');
const { logger } = require('../utils/logger');

function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
    code: 'ROUTE_NOT_FOUND',
  });
}

function errorHandler(err, req, res, _next) {
  let statusCode = err.statusCode || 500;
  let message = err.message || 'Internal server error';
  let code = err.code || 'INTERNAL_SERVER_ERROR';

  if (err.type === 'entity.parse.failed') {
    statusCode = 400;
    message = 'Invalid JSON payload';
    code = 'INVALID_JSON';
  } else if (err.name === 'CastError') {
    statusCode = 400;
    message = `Invalid ${err.path}: ${err.value}`;
    code = 'INVALID_ID';
  } else if (err.name === 'ValidationError' && err.errors) {
    statusCode = 400;
    message = Object.values(err.errors)
      .map((e) => e.message)
      .join('; ');
    code = 'VALIDATION_ERROR';
  } else if (err.code === 11000) {
    statusCode = 409;
    message = 'Duplicate resource conflict';
    code = 'DUPLICATE_KEY';
  }

  if (statusCode >= 500 || !(err instanceof AppError)) {
    logger.error('Request error', {
      method: req.method,
      path: req.originalUrl,
      statusCode,
      code,
      message,
      stack: err.stack,
    });
  }

  const body = {
    success: false,
    message: statusCode >= 500 && process.env.NODE_ENV === 'production' ? 'Internal server error' : message,
    code,
  };

  if (err.details && process.env.NODE_ENV !== 'production') {
    body.details = err.details;
  }

  if (res.headersSent) {
    return res.end();
  }
  return res.status(statusCode).json(body);
}

module.exports = { notFoundHandler, errorHandler };
