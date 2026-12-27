import { redis } from '../redis.js';
import { config } from '../config.js';

// Rider positions live only in Redis. A ping never touches Postgres.
const LIVE = 'riders:geo';     // GEO set: riders that sent a real ping
const SEEDED = 'riders:seeded'; // GEO set: eval riders that were given a start position but have not pinged yet
const SEEN = 'riders:seen';    // sorted set: rider id -> time of last ping (ms)

const cutoff = () => Date.now() - config.riderOfflineSeconds * 1000;

/** One round trip, O(log N). Returns true if the rider just came online. */
export async function recordPing(riderId, { lat, lng }) {
  const at = Date.now();
  const results = await redis.pipeline()
    .geoadd(LIVE, lng, lat, riderId)
    .zadd(SEEN, at, riderId)
    .zrem(SEEDED, riderId)
    // Whoever is tracking this rider listens here. With no listeners Redis just drops it.
    .publish(`rider:${riderId}`, JSON.stringify({ lat, lng, at: new Date(at).toISOString() }))
    .exec();
  const failed = results.find(([err]) => err);
  if (failed) throw failed[0];
  return results[0][1] === 1;
}

export async function seedPositions(riders) {
  if (!riders.length) return;
  const now = Date.now();
  await redis.pipeline()
    .geoadd(SEEDED, ...riders.flatMap((r) => [r.lng, r.lat, r.id]))
    .zadd(SEEN, ...riders.flatMap((r) => [now, r.id]))
    .exec();
}

async function search(key, { lat, lng }, radiusKm) {
  const hits = await redis.geosearch(key, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 200, 'WITHDIST');
  if (!hits.length) return [];
  const seen = await redis.zmscore(SEEN, ...hits.map(([id]) => id));
  const oldest = cutoff();
  const quiet = Date.now() - config.riderQuietSeconds * 1000;
  return hits
    .map(([id, km], i) => ({ id, distance_m: Math.round(Number(km) * 1000), seen: Number(seen[i]) }))
    .filter((r) => r.seen >= oldest) // never trust the sweeper alone for freshness
    .map(({ seen: at, ...r }) => ({ ...r, quiet: at < quiet }));
}

/**
 * Online riders inside the radius, nearest first. Riders who have missed several pings are probably
 * unreachable, so they come last: each offer they ignore would cost the customer 30 seconds.
 */
export async function nearestRiders(point, radiusKm) {
  const [live, seeded] = await Promise.all([search(LIVE, point, radiusKm), search(SEEDED, point, radiusKm)]);
  const all = [...live, ...seeded]; // a real ping beats a seeded position
  return [...all.filter((r) => !r.quiet), ...all.filter((r) => r.quiet)];
}

export async function riderPosition(riderId) {
  if (!riderId) return null;
  const [[, live], [, seeded], [, seen]] = await redis.pipeline()
    .geopos(LIVE, riderId).geopos(SEEDED, riderId).zscore(SEEN, riderId).exec();
  const pos = live?.[0] ?? seeded?.[0];
  if (!pos || !seen) return null;
  return { lat: Number(Number(pos[1]).toFixed(6)), lng: Number(Number(pos[0]).toFixed(6)), at: new Date(Number(seen)).toISOString() };
}

export const onlineRiderIds = () => redis.zrangebyscore(SEEN, cutoff(), '+inf');

// Atomic, so a ping that lands mid-sweep cannot be deleted by mistake.
const SWEEP = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[1], 'LIMIT', 0, 500)
if #ids > 0 then
  redis.call('ZREM', KEYS[1], unpack(ids))
  redis.call('ZREM', KEYS[2], unpack(ids))
  redis.call('ZREM', KEYS[3], unpack(ids))
end
return ids`;

/** Remove riders that have been silent too long. Returns their ids. */
export const sweepOffline = () => redis.eval(SWEEP, 3, SEEN, LIVE, SEEDED, String(cutoff()));
