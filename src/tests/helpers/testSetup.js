'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_jwt_secret_key_for_tomato_live_123456';
process.env.WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
process.env.ENABLE_EVAL_ENDPOINTS = 'true';
process.env.OFFER_TIMEOUT_SECONDS = '30';
process.env.RIDER_OFFLINE_SECONDS = '60';
process.env.DISPATCH_RADIUS_METERS = '5000';
process.env.REQUIRE_PAYMENT_BEFORE_ACCEPT = 'true';
process.env.ALLOW_ADMIN_SIGNUP = 'true';
process.env.AI_API_KEY = '';

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { connectDatabase, disconnectDatabase, resetTransactionSupportCache } = require('../../config/database');
const { setRedisClients } = require('../../config/redis');
const { setDispatchQueue } = require('../../queues/dispatchQueue');
const { resetTrackingSubscriberState } = require('../../services/trackingService');
const { createInMemoryRedisCluster } = require('./inMemoryRedis');

let replSet = null;
let redisCluster = null;
let recordedJobs = [];

function detectSystemMongod() {
  if (process.env.MONGOMS_SYSTEM_BINARY && fs.existsSync(process.env.MONGOMS_SYSTEM_BINARY)) {
    return process.env.MONGOMS_SYSTEM_BINARY;
  }
  if (process.platform === 'win32') {
    const baseDir = 'C:\\Program Files\\MongoDB\\Server';
    if (fs.existsSync(baseDir)) {
      const versions = fs.readdirSync(baseDir).sort().reverse();
      for (const ver of versions) {
        const candidate = path.join(baseDir, ver, 'bin', 'mongod.exe');
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

function createFakeQueue() {
  return {
    add: async (name, data, opts = {}) => {
      const job = { id: opts.jobId || `job-${Date.now()}-${Math.random()}`, name, data, opts };
      recordedJobs.push(job);
      return job;
    },
    close: async () => {},
  };
}

async function setupTestEnvironment() {
  // Start real MongoDB replica set so transactions & unique partial indexes are truly tested!
  if (process.env.TEST_MONGO_URI) {
    await connectDatabase(process.env.TEST_MONGO_URI);
  } else {
    const systemBinary = detectSystemMongod();
    const binaryOpts = systemBinary ? { systemBinary, checkMD5: false } : undefined;
    replSet = await MongoMemoryReplSet.create({
      binary: binaryOpts,
      replSet: { count: 1, storageEngine: 'wiredTiger' },
    });
    const uri = replSet.getUri('tomato_live_test');
    resetTransactionSupportCache();
    await connectDatabase(uri);
  }

  // Ensure all model indexes (including partial unique indexes) are built before tests run
  const models = Object.values(mongoose.models);
  await Promise.all(models.map((m) => m.syncIndexes()));

  redisCluster = createInMemoryRedisCluster();
  setRedisClients({
    primary: redisCluster.primary,
    publisher: redisCluster.publisher,
    subscriber: redisCluster.subscriber,
  });

  recordedJobs = [];
  setDispatchQueue(createFakeQueue());
}

async function clearTestData() {
  const collections = mongoose.connection.collections;
  await Promise.all(Object.values(collections).map((c) => c.deleteMany({})));
  if (redisCluster) {
    await redisCluster.reset();
  }
  recordedJobs = [];
}

async function teardownTestEnvironment() {
  resetTrackingSubscriberState();
  await disconnectDatabase();
  if (replSet) {
    await replSet.stop();
    replSet = null;
  }
}

function getRecordedJobs() {
  return recordedJobs;
}

function clearRecordedJobs() {
  recordedJobs = [];
}

module.exports = {
  setupTestEnvironment,
  clearTestData,
  teardownTestEnvironment,
  getRecordedJobs,
  clearRecordedJobs,
};
