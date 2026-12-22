'use strict';

const mongoose = require('mongoose');
const { env } = require('./env');
const { logger } = require('../utils/logger');

let supportsTransactions = null;

async function detectTransactionSupport() {
  if (supportsTransactions !== null) return supportsTransactions;
  try {
    const admin = mongoose.connection.db.admin();
    const hello = await admin.command({ hello: 1 });
    supportsTransactions = Boolean(hello.setName || hello.msg === 'isdbgrid');
  } catch (_err) {
    supportsTransactions = false;
  }
  return supportsTransactions;
}

function resetTransactionSupportCache() {
  supportsTransactions = null;
}

async function connectDatabase(uri = env.MONGO_URI) {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  mongoose.set('strictQuery', true);

  mongoose.connection.on('error', (err) => {
    logger.error('MongoDB connection error', { err });
  });

  mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB disconnected');
  });

  await mongoose.connect(uri, {
    maxPoolSize: 50,
    minPoolSize: 5,
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 45000,
  });

  const txSupported = await detectTransactionSupport();
  logger.info('MongoDB connected', {
    db: mongoose.connection.name,
    transactionsSupported: txSupported,
  });

  return mongoose.connection;
}

async function disconnectDatabase() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    supportsTransactions = null;
    logger.info('MongoDB disconnected gracefully');
  }
}

/**
 * Runs a callback inside a MongoDB transaction when replica-set / mongos is available.
 * Otherwise passes session=null so callers rely on atomic conditional updates + compensation.
 */
async function withOptionalTransaction(fn) {
  const txSupported = await detectTransactionSupport();
  if (!txSupported) {
    return fn(null, false);
  }

  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    const session = await mongoose.startSession();
    try {
      let result;
      await session.withTransaction(
        async () => {
          result = await fn(session, true);
        },
        {
          readConcern: { level: 'snapshot' },
          writeConcern: { w: 'majority' },
        }
      );
      return result;
    } catch (err) {
      const isTransient =
        err &&
        (err.hasErrorLabel?.('TransientTransactionError') ||
          err.code === 112 || // WriteConflict
          /WriteConflict/i.test(err.message || ''));
      if (isTransient && attempt < maxRetries) {
        logger.warn('Retrying transient MongoDB transaction', { attempt, error: err.message });
        continue;
      }
      throw err;
    } finally {
      await session.endSession();
    }
  }
  return undefined;
}

function isDatabaseReady() {
  return mongoose.connection.readyState === 1;
}

module.exports = {
  connectDatabase,
  disconnectDatabase,
  detectTransactionSupport,
  resetTransactionSupportCache,
  withOptionalTransaction,
  isDatabaseReady,
};
