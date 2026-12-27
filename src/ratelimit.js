import { redis } from './redis.js';
import { ApiError } from './errors.js';

/** Fixed one-minute window counter in Redis, so the limit holds across instances. */
export const rateLimit = (name, limit) => async (req, res, next) => {
  const who = req.user?.id ?? req.ip;
  const key = `rl:${name}:${who}:${Math.floor(Date.now() / 60_000)}`;
  let count;
  try {
    [[, count]] = await redis.pipeline().incr(key).expire(key, 60).exec();
  } catch {
    return next(); // If Redis is down, serving the request beats enforcing the limit.
  }
  res.set({ 'RateLimit-Limit': String(limit), 'RateLimit-Remaining': String(Math.max(0, limit - count)) });
  if (count > limit) {
    res.set('Retry-After', String(60 - (Math.floor(Date.now() / 1000) % 60)));
    throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, slow down');
  }
  next();
};
