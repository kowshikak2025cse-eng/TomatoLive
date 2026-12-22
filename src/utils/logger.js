'use strict';

const LOG_LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const currentLevel =
  process.env.LOG_LEVEL && LOG_LEVELS[process.env.LOG_LEVEL]
    ? LOG_LEVELS[process.env.LOG_LEVEL]
    : process.env.NODE_ENV === 'test'
      ? LOG_LEVELS.error
      : LOG_LEVELS.info;

function formatLog(level, message, meta) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...(meta && typeof meta === 'object' ? meta : {}),
  };
  return JSON.stringify(entry);
}

const logger = {
  debug(message, meta) {
    if (currentLevel <= LOG_LEVELS.debug) {
      console.debug(formatLog('debug', message, meta));
    }
  },
  info(message, meta) {
    if (currentLevel <= LOG_LEVELS.info) {
      console.log(formatLog('info', message, meta));
    }
  },
  warn(message, meta) {
    if (currentLevel <= LOG_LEVELS.warn) {
      console.warn(formatLog('warn', message, meta));
    }
  },
  error(message, meta) {
    if (currentLevel <= LOG_LEVELS.error) {
      const normalized =
        meta instanceof Error
          ? { error: meta.message, stack: meta.stack, code: meta.code }
          : meta && meta.err instanceof Error
            ? { ...meta, err: { message: meta.err.message, stack: meta.err.stack, code: meta.err.code } }
            : meta;
      console.error(formatLog('error', message, normalized));
    }
  },
};

module.exports = { logger };
