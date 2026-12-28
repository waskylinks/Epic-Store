import 'dotenv/config';
import { createClient } from 'redis';

/* ================= CONFIG ================= */

const PREFIX = 'epicstore:';
const CONNECT_TIMEOUT_MS = 5000;

const REDIS_HOST = process.env.REDIS_HOST;
const REDIS_PORT = Number(process.env.REDIS_PORT);
const REDIS_USER = process.env.REDIS_USER || 'default';
const REDIS_PASSWORD = process.env.REDIS_PASSWORD;

const REDIS_AVAILABLE =
  !!REDIS_HOST && !!REDIS_PASSWORD && Number.isInteger(REDIS_PORT) && REDIS_PORT > 0;

if (!REDIS_AVAILABLE) {
  console.warn('Redis environment variables missing or invalid. Caching will be disabled.');
}

/* ================= CLIENT ================= */

const redis = REDIS_AVAILABLE
  ? createClient({
      username: REDIS_USER,
      password: REDIS_PASSWORD,
      socket: {
        host: REDIS_HOST,
        port: REDIS_PORT,
        connectTimeout: CONNECT_TIMEOUT_MS,
        reconnectStrategy: retries => Math.min(retries * 500, 30000)
      }
    })
  : null;

/* ================= EVENTS ================= */

if (redis) {
  redis.on('connect',      () => console.log('Redis connected'));
  redis.on('ready',        () => console.log('Redis ready'));
  redis.on('reconnecting', () => console.warn('Redis reconnecting...'));
  redis.on('end',          () => console.warn('Redis connection closed'));
  redis.on('error',   err => console.error('Redis error:', err.message));
}

/* ================= HELPERS ================= */

// Use isReady rather than isOpen: isOpen remains true during reconnects, causing commands to queue
const isReady = () => redis !== null && redis.isReady;

/* ================= INITIALIZER ================= */

export const initializeRedis = async () => {
  if (!redis) {
    console.warn('Redis client not created — skipping initialization');
    return;
  }

  if (redis.isOpen) {
    console.log('Redis already connected');
    return;
  }

  let timer;
  try {
    // connect() retries indefinitely; bound it so server startup is not blocked
    await Promise.race([
      redis.connect(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis connect timed out')), CONNECT_TIMEOUT_MS);
      })
    ]);

    await redis.ping();
    console.log('Redis health check passed');
  } catch (error) {
    console.error('Redis initialization failed:', error.message);
    console.warn('Application will continue without Redis caching');
  } finally {
    clearTimeout(timer);
  }
};

/* ================= CACHE HELPERS ================= */

export const getCache = async key => {
  try {
    if (!isReady()) return null;
    const data = await redis.get(PREFIX + key);
    return data ? JSON.parse(data) : null;
  } catch (error) {
    console.error('Redis GET error:', error);
    return null;
  }
};

export const setCache = async (key, value, ttl = 300) => {
  try {
    if (!isReady()) return;
    await redis.set(PREFIX + key, JSON.stringify(value), { EX: ttl });
  } catch (error) {
    console.error('Redis SET error:', error);
  }
};

export const deleteCache = async key => {
  try {
    if (!isReady()) return;
    await redis.del([PREFIX + key, `${PREFIX + key}:age`]);
  } catch (error) {
    console.error('Redis DEL error:', error);
  }
};

/**
 * @param {string} pattern - Glob pattern, e.g. 'sitemap*', 'product_*_seo'
 * @returns {Promise<number>} Number of keys deleted
 */
export const deleteCachePattern = async pattern => {
  try {
    if (!isReady()) {
      console.warn('Redis not connected, skipping pattern delete');
      return 0;
    }

    let cursor = '0';
    let deletedCount = 0;

    do {
      const result = await redis.scan(cursor, { MATCH: PREFIX + pattern, COUNT: 100 });

      // node-redis v4 returns a number, v5 a string
      cursor = String(result.cursor);

      if (result.keys.length > 0) {
        deletedCount += await redis.del(result.keys);
      }
    } while (cursor !== '0');

    if (deletedCount > 0) {
      console.log(`Deleted ${deletedCount} keys matching pattern: ${pattern}`);
    }

    return deletedCount;
  } catch (error) {
    console.error('Redis pattern delete error:', error);
    return 0;
  }
};

/**
 * @param {string[]} keys
 * @returns {Promise<Object>} Map of key → parsed value (or null on miss)
 */
export const getCacheMultiple = async keys => {
  try {
    if (!isReady() || !keys.length) return {};

    const values = await redis.mGet(keys.map(k => PREFIX + k));

    return Object.fromEntries(
      keys.map((key, i) => [key, values[i] ? JSON.parse(values[i]) : null])
    );
  } catch (error) {
    console.error('Redis MGET error:', error);
    return {};
  }
};

/**
 * Set multiple cache keys in one MULTI transaction.
 */
export const setCacheMultiple = async (keyValuePairs, ttl = 300) => {
  try {
    if (!isReady() || !Object.keys(keyValuePairs).length) return;

    const pipeline = redis.multi();
    for (const [key, value] of Object.entries(keyValuePairs)) {
      pipeline.set(PREFIX + key, JSON.stringify(value), { EX: ttl });
    }
    await pipeline.exec();
  } catch (error) {
    console.error('Redis MSET error:', error);
  }
};

/**
 * Increment a counter. TTL is set only on first creation.
 */
export const incrementCache = async (key, increment = 1, ttl = 3600) => {
  try {
    if (!isReady()) return 0;

    const [newValue] = await redis
      .multi()
      .incrBy(PREFIX + key, increment)
      .expire(PREFIX + key, ttl, 'NX') // needs Redis 7+
      .exec();

    return Number(newValue);
  } catch (error) {
    console.error('Redis INCR error:', error);
    return 0;
  }
};

export const cacheExists = async key => {
  try {
    if (!isReady()) return false;
    return (await redis.exists(PREFIX + key)) === 1;
  } catch (error) {
    console.error('Redis EXISTS error:', error);
    return false;
  }
};

/**
 * Cache-aside: return cached value or fetch, cache, and return.
 */
export const getCacheWithFallback = async (key, fetchFn, ttl = 300) => {
  const cached = await getCache(key);
  if (cached !== null) return cached;

  const data = await fetchFn();
  await setCache(key, data, ttl);
  return data;
};

/* ================= LOCKS ================= */

// Token per lock held by this process, so another process's lock is never released
const lockTokens = new Map();

const RELEASE_SCRIPT = `
  if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
  end
  return 0
`;

export const acquireLock = async (lockKey, ttl = 30) => {
  try {
    if (!isReady()) return false;
    const token = crypto.randomUUID();
    const result = await redis.set(`${PREFIX}lock:${lockKey}`, token, { NX: true, EX: ttl });
    if (result !== 'OK') return false;
    lockTokens.set(lockKey, token);
    return true;
  } catch (error) {
    console.error('Redis lock acquire error:', error);
    return false;
  }
};

export const releaseLock = async lockKey => {
  const token = lockTokens.get(lockKey);
  lockTokens.delete(lockKey);

  try {
    if (!isReady() || !token) return;
    await redis.eval(RELEASE_SCRIPT, {
      keys: [`${PREFIX}lock:${lockKey}`],
      arguments: [token]
    });
  } catch (error) {
    console.error('Redis lock release error:', error);
  }
};

/**
 * Run `fn` under a lock. Returns null if the lock isn't acquired
 * (held elsewhere, or Redis is down).
 */
export const executeWithLock = async (lockKey, fn, lockTTL = 30) => {
  const acquired = await acquireLock(lockKey, lockTTL);
  if (!acquired) {
    console.log(`Lock not acquired for: ${lockKey}`);
    return null;
  }

  try {
    return await fn();
  } finally {
    await releaseLock(lockKey);
  }
};

/* ================= RAW STRING CACHE (XML / HTML / text) ================= */

export const setCacheRaw = async (key, value, ttl = 300) => {
  try {
    if (!isReady()) return;
    await redis.set(PREFIX + key, value, { EX: ttl });
  } catch (error) {
    console.error('Redis SET (raw) error:', error);
  }
};

export const getCacheRaw = async key => {
  try {
    if (!isReady()) return null;
    return await redis.get(PREFIX + key);
  } catch (error) {
    console.error('Redis GET (raw) error:', error);
    return null;
  }
};

export const getCacheRawWithFallback = async (key, fetchFn, ttl = 300) => {
  const cached = await getCacheRaw(key);
  if (cached !== null) return cached;

  const data = await fetchFn();
  await setCacheRaw(key, data, ttl);
  return data;
};

/* ================= STALE-WHILE-REVALIDATE ================= */

/**
 * Returns cached data immediately and refreshes in the background when older
 * than `staleAfter` seconds. Age lives in a separate `:age` key.
 */
const swr = async (key, fetchFn, { ttl = 300, staleAfter = 240 }, read, write) => {
  const ageKey = `${key}:age`;

  const refresh = async () => {
    const fresh = await fetchFn();
    await write(key, fresh, ttl);
    await setCacheRaw(ageKey, String(Date.now()), ttl);
    return fresh;
  };

  const cached = await read(key);
  if (cached === null) return refresh();

  const cachedAt = await getCacheRaw(ageKey);
  if (!cachedAt || Date.now() - Number(cachedAt) > staleAfter * 1000) {
    refresh().catch(err => console.error('SWR refresh error:', err));
  }

  return cached;
};

export const getCacheWithSWR = (key, fetchFn, options = {}) =>
  swr(key, fetchFn, options, getCache, setCache);

export const getCacheRawWithSWR = (key, fetchFn, options = {}) =>
  swr(key, fetchFn, options, getCacheRaw, setCacheRaw);

/* ================= STATS ================= */

export const getCacheStats = async () => {
  try {
    if (!isReady()) return { connected: false };

    const info     = await redis.info('stats');
    const keyspace = await redis.info('keyspace');
    return { connected: true, info, keyspace };
  } catch (error) {
    console.error('Redis stats error:', error);
    return { connected: false, error: error.message };
  }
};

/* ================= SHUTDOWN ================= */

export const shutdownRedis = async () => {
  try {
    if (!redis || !redis.isOpen) return;

    // quit() can hang while the client is reconnecting
    if (redis.isReady) await redis.quit();
    else await redis.disconnect();

    console.log('Redis connection closed');
  } catch (error) {
    console.error('Redis shutdown error:', error);
  }
};

export default redis;