import { Redis } from 'ioredis';
import { config } from './config.js';

export const redis = new Redis(config.redisUrl);
// A Redis connection in subscribe mode cannot run other commands, so pub/sub gets its own.
const subscriber = new Redis(config.redisUrl);
for (const c of [redis, subscriber]) c.on('error', (err) => console.error('redis error', err.message));

const handlers = new Map(); // channel -> Set of callbacks

subscriber.on('message', (channel, raw) => {
  const message = JSON.parse(raw);
  for (const handler of handlers.get(channel) ?? []) handler(message);
});

export const publish = (channel, message) => redis.publish(channel, JSON.stringify(message));

/**
 * Listen to a channel. Many listeners share one Redis subscription.
 * Returns a function that stops listening.
 */
export async function subscribe(channel, handler) {
  let set = handlers.get(channel);
  if (!set) handlers.set(channel, (set = new Set()));
  set.add(handler);
  await subscriber.subscribe(channel);
  return () => {
    set.delete(handler);
    if (set.size === 0 && handlers.get(channel) === set) {
      handlers.delete(channel);
      subscriber.unsubscribe(channel).catch(() => {});
    }
  };
}

export async function closeRedis() {
  await Promise.allSettled([redis.quit(), subscriber.quit()]);
}
