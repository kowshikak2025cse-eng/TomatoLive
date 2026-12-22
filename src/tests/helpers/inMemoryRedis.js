'use strict';

const { EventEmitter } = require('events');
const { haversineDistanceMeters } = require('../../utils/geoUtils');

/**
 * High-fidelity in-memory Redis + PubSub adapter strictly for automated tests
 * when a live Redis server is not running locally.
 * Supports Redis GEO (geoadd/geosearch), hashes, sets, sorted sets, lists, TTLs, pipelines, and pub/sub.
 */
function createInMemoryRedisCluster() {
  const kv = new Map();
  const hashes = new Map();
  const sets = new Map();
  const zsets = new Map();
  const lists = new Map();
  const geos = new Map(); // key -> Map<member, { lng, lat }>
  const expiries = new Map(); // key -> timestampMs
  const pubsub = new EventEmitter();
  pubsub.setMaxListeners(0);

  function checkExpired(key) {
    const exp = expiries.get(key);
    if (exp && Date.now() >= exp) {
      expiries.delete(key);
      kv.delete(key);
      hashes.delete(key);
      sets.delete(key);
      zsets.delete(key);
      lists.delete(key);
      geos.delete(key);
      return true;
    }
    return false;
  }

  function makeClient() {
    const client = new EventEmitter();
    const subscribed = new Set();

    const messageHandlers = new Map();

    client.ping = async () => 'PONG';
    client.quit = async () => 'OK';
    client.disconnect = () => {};

    client.del = async (...keys) => {
      let count = 0;
      for (const k of keys) {
        if (kv.delete(k) || hashes.delete(k) || sets.delete(k) || zsets.delete(k) || lists.delete(k) || geos.delete(k)) {
          count += 1;
        }
        expiries.delete(k);
      }
      return count;
    };

    client.expire = async (key, seconds) => {
      expiries.set(key, Date.now() + Number(seconds) * 1000);
      return 1;
    };

    client.incr = async (key) => {
      checkExpired(key);
      const next = (Number.parseInt(kv.get(key) || '0', 10) || 0) + 1;
      kv.set(key, String(next));
      return next;
    };

    client.get = async (key) => {
      checkExpired(key);
      return kv.has(key) ? kv.get(key) : null;
    };

    client.set = async (key, value, ...args) => {
      checkExpired(key);
      if (args.includes('NX') && kv.has(key)) return null;
      kv.set(key, String(value));
      const pxIdx = args.indexOf('PX');
      if (pxIdx !== -1 && args[pxIdx + 1]) {
        expiries.set(key, Date.now() + Number(args[pxIdx + 1]));
      }
      const exIdx = args.indexOf('EX');
      if (exIdx !== -1 && args[exIdx + 1]) {
        expiries.set(key, Date.now() + Number(args[exIdx + 1]) * 1000);
      }
      return 'OK';
    };

    client.hset = async (key, ...args) => {
      checkExpired(key);
      let map = hashes.get(key);
      if (!map) {
        map = new Map();
        hashes.set(key, map);
      }
      if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
        for (const [f, v] of Object.entries(args[0])) {
          map.set(String(f), String(v));
        }
      } else {
        for (let i = 0; i < args.length; i += 2) {
          map.set(String(args[i]), String(args[i + 1]));
        }
      }
      return 1;
    };

    client.hgetall = async (key) => {
      checkExpired(key);
      const map = hashes.get(key);
      if (!map) return {};
      const out = {};
      for (const [f, v] of map.entries()) out[f] = v;
      return out;
    };

    client.sadd = async (key, ...members) => {
      checkExpired(key);
      let s = sets.get(key);
      if (!s) {
        s = new Set();
        sets.set(key, s);
      }
      let added = 0;
      for (const m of members) {
        const str = String(m);
        if (!s.has(str)) {
          s.add(str);
          added += 1;
        }
      }
      return added;
    };

    client.srem = async (key, ...members) => {
      checkExpired(key);
      const s = sets.get(key);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) {
        if (s.delete(String(m))) removed += 1;
      }
      return removed;
    };

    client.smembers = async (key) => {
      checkExpired(key);
      const s = sets.get(key);
      return s ? Array.from(s) : [];
    };

    client.scard = async (key) => {
      checkExpired(key);
      const s = sets.get(key);
      return s ? s.size : 0;
    };

    client.zadd = async (key, score, member) => {
      checkExpired(key);
      let z = zsets.get(key);
      if (!z) {
        z = new Map();
        zsets.set(key, z);
      }
      z.set(String(member), Number(score));
      return 1;
    };

    client.zrem = async (key, ...members) => {
      checkExpired(key);
      let count = 0;
      const z = zsets.get(key);
      const g = geos.get(key);
      for (const m of members) {
        const str = String(m);
        if (z && z.delete(str)) count += 1;
        if (g && g.delete(str)) count += 1;
      }
      return count;
    };

    client.zrangebyscore = async (key, min, max, ...args) => {
      checkExpired(key);
      const z = zsets.get(key);
      if (!z) return [];
      const minVal = min === '-inf' ? -Infinity : Number(min);
      const maxVal = max === '+inf' ? Infinity : Number(max);
      let entries = Array.from(z.entries())
        .filter(([, score]) => score >= minVal && score <= maxVal)
        .sort((a, b) => a[1] - b[1])
        .map(([member]) => member);

      const limIdx = args.indexOf('LIMIT');
      if (limIdx !== -1) {
        const offset = Number(args[limIdx + 1] || 0);
        const count = Number(args[limIdx + 2] || entries.length);
        entries = entries.slice(offset, offset + count);
      }
      return entries;
    };

    client.geoadd = async (key, lng, lat, member) => {
      checkExpired(key);
      let g = geos.get(key);
      if (!g) {
        g = new Map();
        geos.set(key, g);
      }
      g.set(String(member), { lng: Number(lng), lat: Number(lat) });
      return 1;
    };

    client.geosearch = async (key, _fromMode, lng, lat, _byRadius, radius, unit, ...flags) => {
      checkExpired(key);
      const g = geos.get(key);
      if (!g) return [];
      const radiusMeters = unit === 'km' ? Number(radius) * 1000 : Number(radius);
      const withDist = flags.includes('WITHDIST');
      const countIdx = flags.indexOf('COUNT');
      const limit = countIdx !== -1 ? Number(flags[countIdx + 1]) : Infinity;

      const results = [];
      for (const [member, pos] of g.entries()) {
        const dist = haversineDistanceMeters(Number(lat), Number(lng), pos.lat, pos.lng);
        if (dist <= radiusMeters) {
          results.push({ member, dist });
        }
      }
      results.sort((a, b) => a.dist - b.dist);
      const sliced = results.slice(0, limit);
      return withDist
        ? sliced.map((r) => [r.member, r.dist.toFixed(4)])
        : sliced.map((r) => r.member);
    };

    client.rpush = async (key, ...vals) => {
      checkExpired(key);
      let l = lists.get(key);
      if (!l) {
        l = [];
        lists.set(key, l);
      }
      for (const v of vals) l.push(String(v));
      return l.length;
    };

    client.ltrim = async (key, start, stop) => {
      checkExpired(key);
      const l = lists.get(key);
      if (!l) return 'OK';
      const len = l.length;
      const normStart = start < 0 ? Math.max(0, len + start) : start;
      const normStop = stop < 0 ? len + stop : stop;
      lists.set(key, l.slice(normStart, normStop + 1));
      return 'OK';
    };

    client.lrange = async (key, start, stop) => {
      checkExpired(key);
      const l = lists.get(key);
      if (!l) return [];
      const len = l.length;
      const normStart = start < 0 ? Math.max(0, len + start) : start;
      const normStop = stop < 0 ? len + stop : stop;
      return l.slice(normStart, normStop + 1);
    };

    client.publish = async (channel, message) => {
      pubsub.emit(channel, message);
      return pubsub.listenerCount(channel);
    };

    client.subscribe = async (...channels) => {
      for (const ch of channels) {
        if (subscribed.has(ch)) continue;
        subscribed.add(ch);
        const handler = (msg) => {
          client.emit('message', ch, msg);
        };
        messageHandlers.set(ch, handler);
        pubsub.on(ch, handler);
      }
      return subscribed.size;
    };

    client.unsubscribe = async (...channels) => {
      for (const ch of channels) {
        if (!subscribed.has(ch)) continue;
        subscribed.delete(ch);
        const handler = messageHandlers.get(ch);
        if (handler) {
          pubsub.removeListener(ch, handler);
          messageHandlers.delete(ch);
        }
      }
      return subscribed.size;
    };

    client.flushall = async () => {
      kv.clear();
      hashes.clear();
      sets.clear();
      zsets.clear();
      lists.clear();
      geos.clear();
      expiries.clear();
      return 'OK';
    };

    client.pipeline = () => {
      const ops = [];
      const proxy = new Proxy(
        {},
        {
          get(_target, prop) {
            if (prop === 'exec') {
              return async () => {
                const results = [];
                for (const [cmd, cmdArgs] of ops) {
                  try {
                    const val = await client[cmd](...cmdArgs);
                    results.push([null, val]);
                  } catch (err) {
                    results.push([err, null]);
                  }
                }
                return results;
              };
            }
            return (...cmdArgs) => {
              ops.push([prop, cmdArgs]);
              return proxy;
            };
          },
        }
      );
      return proxy;
    };

    return client;
  }

  return {
    primary: makeClient(),
    publisher: makeClient(),
    subscriber: makeClient(),
    reset: async () => {
      kv.clear();
      hashes.clear();
      sets.clear();
      zsets.clear();
      lists.clear();
      geos.clear();
      expiries.clear();
    },
  };
}

module.exports = { createInMemoryRedisCluster };
