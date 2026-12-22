import { randomUUID } from 'node:crypto';

// Sliding window: at most `limit` accepted hits in any `windowMs`.
// Returns 0 if accepted, otherwise the milliseconds to wait.
const LUA = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1] - ARGV[2])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return tonumber(oldest[2]) + ARGV[2] - ARGV[1]
end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 0`;

export function createLimiter({ limit, windowMs, redis, now = Date.now }) {
  const hits = new Map();
  setInterval(() => {
    for (const [k, list] of hits) if (list.at(-1) <= now() - windowMs) hits.delete(k);
  }, 60_000).unref();

  function local(key) {
    const t = now();
    const list = (hits.get(key) ?? []).filter((h) => h > t - windowMs);
    hits.set(key, list);
    if (list.length >= limit) return list[0] + windowMs - t;
    list.push(t);
    return 0;
  }

  return async function take(key) {
    if (redis) {
      try {
        return await redis.command('EVAL', LUA, 1, `rl:${key}`, now(), windowMs, limit, randomUUID());
      } catch { /* Redis down: limit per instance */ }
    }
    return local(key);
  };
}
