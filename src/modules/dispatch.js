import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { query, tx } from '../db.js';
import { publish, subscribe } from '../redis.js';
import { config } from '../config.js';
import { conflict, notFound } from '../errors.js';
import { distanceMeters } from './eta.js';
import { nearestRiders, onlineRiderIds, riderPosition } from './locations.js';

/*
 * Lock order, everywhere in the codebase: order row -> offer row -> ONE rider row.
 * Every change to an order's offers happens while holding that order's row lock, and a
 * transaction never waits for a second rider row while holding one, so there are no deadlocks.
 */

const BATCH_DROP_METERS = 1500;   // two drops this close count as one route
const BATCH_DETOUR_METERS = 500;  // how much farther than the nearest rider a batching rider may be
const WAKE = 'dispatch:wake';

// ---------------------------------------------------------------- queue

export const enqueueDispatch = (client, orderId) =>
  client.query('INSERT INTO dispatch_jobs (order_id) VALUES ($1) ON CONFLICT (order_id) DO NOTHING', [orderId]);

/** Tell workers in every process to look at the queue now. Losing this message only costs latency. */
export const wakeDispatcher = () => { publish(WAKE, {}).catch(() => {}); };

/** This rider has a free slot or came online: retry the longest-waiting orders around them. */
export async function nudgeWaitingOrders(riderId) {
  const pos = await riderPosition(riderId);
  if (!pos) return;
  const dLat = config.maxRadiusKm / 111; // a box is enough here; the real search measures distance
  const dLng = dLat / Math.cos((pos.lat * Math.PI) / 180);
  const { rowCount } = await query(
    `UPDATE dispatch_jobs SET run_at = now() WHERE order_id IN (
       SELECT j.order_id FROM dispatch_jobs j JOIN orders o ON o.id = j.order_id
       WHERE j.waiting AND j.run_at > now()
         AND o.pickup_lat BETWEEN $1 AND $2 AND o.pickup_lng BETWEEN $3 AND $4
       ORDER BY j.created_at LIMIT 3 FOR UPDATE OF j SKIP LOCKED)`,
    [pos.lat - dLat, pos.lat + dLat, pos.lng - dLng, pos.lng + dLng]);
  if (rowCount) wakeDispatcher();
}

/** Take due jobs. SKIP LOCKED lets many workers claim in parallel without getting the same job. */
async function claimJobs(limit) {
  const { rows } = await query(
    `UPDATE dispatch_jobs SET locked_until = now() + interval '15 seconds' WHERE order_id IN (
       SELECT order_id FROM dispatch_jobs
       WHERE run_at <= now() AND (locked_until IS NULL OR locked_until < now())
       ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING order_id`, [limit]);
  return rows.map((r) => r.order_id);
}

// ---------------------------------------------------------------- surge

let surgeCache = { at: 0, value: null };

/** Demand vs supply. Above 1, more orders are waiting than riders have free slots. */
export async function surge() {
  if (Date.now() - surgeCache.at < 2000) return surgeCache.value;
  const online = await onlineRiderIds();
  const { rows: [r] } = await query(
    `SELECT (SELECT count(*)::int FROM dispatch_jobs WHERE waiting) AS waiting_orders,
            (SELECT COALESCE(sum(capacity - active_orders - open_offers), 0)::int FROM riders WHERE id = ANY($1)) AS free_slots`, [online]);
  const ratio = Number((r.waiting_orders / Math.max(1, r.free_slots)).toFixed(2));
  surgeCache = { at: Date.now(), value: { ...r, online_riders: online.length, ratio, surging: ratio > 1 } };
  return surgeCache.value;
}

// ---------------------------------------------------------------- offering

/** If this order's offer ran out of time, close it and free the rider's slot. */
async function expireOffer(orderId) {
  await tx(async (c) => {
    await c.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const { rows: [offer] } = await c.query(
      `UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()
       RETURNING id, rider_id`, [orderId]);
    if (!offer) return;
    await c.query('UPDATE riders SET open_offers = open_offers - 1 WHERE id = $1', [offer.rider_id]);
    await c.query("INSERT INTO order_events (order_id, type, data) VALUES ($1, 'OFFER_EXPIRED', $2)", [orderId, { rider_id: offer.rider_id }]);
  });
}

/** Two orders, same restaurant, nearby drops: prefer the rider already going there, if barely farther. */
async function preferBatching(c, order, candidates) {
  if (candidates.length === 0) return candidates;
  const { rows } = await c.query(
    `SELECT id, rider_id, drop_lat, drop_lng FROM orders
     WHERE rider_id = ANY($1) AND restaurant_id = $2 AND status = 'READY'`, [candidates.map((r) => r.id), order.restaurant_id]);
  const here = { lat: order.drop_lat, lng: order.drop_lng };
  for (const other of rows) {
    const rider = candidates.find((r) => r.id === other.rider_id);
    const closeDrop = distanceMeters(here, { lat: other.drop_lat, lng: other.drop_lng }) <= BATCH_DROP_METERS;
    if (closeDrop && !rider.quiet && rider.distance_m <= candidates[0].distance_m + BATCH_DETOUR_METERS) {
      return [{ ...rider, batched_with: other.id }, ...candidates.filter((r) => r !== rider)];
    }
  }
  return candidates;
}

/** Process one queued order: offer it to the best rider, or schedule another try. */
export async function dispatchOrder(orderId) {
  await expireOffer(orderId);

  const { rows: [job] } = await query(
    'SELECT j.misses, o.pickup_lat AS lat, o.pickup_lng AS lng FROM dispatch_jobs j JOIN orders o ON o.id = j.order_id WHERE j.order_id = $1', [orderId]);
  if (!job) return null;
  // The radius grows with every failed search, and is at its maximum straight away during a surge.
  const radius = (await surge()).surging ? config.maxRadiusKm : Math.min(config.maxRadiusKm, config.radiusKm + 2.5 * job.misses);
  const nearby = await nearestRiders(job, radius);

  const result = await tx(async (c) => {
    const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (order.status !== 'READY' || order.rider_id) {
      await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [orderId]);
      return null;
    }

    const { rows: [live] } = await c.query("SELECT expires_at FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    if (live) { // another worker got here first
      await c.query('UPDATE dispatch_jobs SET run_at = $2, waiting = false, locked_until = NULL WHERE order_id = $1', [orderId, live.expires_at]);
      return null;
    }

    const { rows: free } = await c.query(
      `SELECT id FROM riders r WHERE id = ANY($1) AND active_orders + open_offers < capacity
         AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.order_id = $2 AND o.rider_id = r.id AND o.round = $3)`,
      [nearby.map((r) => r.id), orderId, order.dispatch_round]);
    const freeIds = new Set(free.map((r) => r.id));
    const candidates = await preferBatching(c, order, nearby.filter((r) => freeIds.has(r.id)));

    for (const rider of candidates) {
      // The check and the reservation are one atomic statement. If another worker takes the
      // rider's last slot first, this waits, re-checks the WHERE, and matches no row.
      const { rowCount: reserved } = await c.query(
        'UPDATE riders SET open_offers = open_offers + 1 WHERE id = $1 AND active_orders + open_offers < capacity', [rider.id]);
      if (!reserved) continue;
      const { rows: [offer] } = await c.query(
        `INSERT INTO offers (id, order_id, rider_id, round, distance_m, batched_with, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6, clock_timestamp() + make_interval(secs => $7)) RETURNING *`,
        [randomUUID(), orderId, rider.id, order.dispatch_round, rider.distance_m, rider.batched_with ?? null, config.offerTtlSeconds]);
      await c.query('UPDATE dispatch_jobs SET run_at = $2, waiting = false, misses = 0, locked_until = NULL WHERE order_id = $1', [orderId, offer.expires_at]);
      await c.query("INSERT INTO order_events (order_id, type, data) VALUES ($1, 'OFFERED', $2)",
        [orderId, { rider_id: rider.id, distance_m: rider.distance_m, batched_with: rider.batched_with }]);
      return offer;
    }

    if (Date.now() - order.ready_at.getTime() > config.giveUpMinutes * 60_000) {
      await c.query(
        `UPDATE orders SET status = 'CANCELLED', cancelled_at = now(), cancel_reason = 'No rider found',
                payment_status = CASE WHEN payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END WHERE id = $1`, [orderId]);
      await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [orderId]);
      await c.query("INSERT INTO order_events (order_id, type, data) VALUES ($1, 'CANCELLED', $2)", [orderId, { reason: 'No rider found' }]);
      return { gaveUp: true };
    }

    // Nobody free. Start a new round so riders who ignored the order can be asked again later.
    await c.query(
      `UPDATE orders SET dispatch_round = dispatch_round + 1 WHERE id = $1
         AND EXISTS (SELECT 1 FROM offers WHERE order_id = $1 AND round = $2)`, [orderId, order.dispatch_round]);
    // Retry after 1, 2, ... 5 seconds; every 30 seconds once it has been going on for about 5 minutes.
    const delay = job.misses < 60 ? Math.min(5, 1 + job.misses) : 30;
    await c.query(
      `UPDATE dispatch_jobs SET run_at = now() + make_interval(secs => $2), waiting = true, misses = misses + 1, locked_until = NULL
       WHERE order_id = $1`, [orderId, delay]);
    return null;
  });
  if (result?.gaveUp) await publish(`order:${orderId}`, { type: 'status', order_id: orderId });
}

// ---------------------------------------------------------------- rider answers

export async function pendingOffers(riderId) {
  const { rows } = await query(
    `SELECT f.id AS offer_id, f.order_id, f.distance_m, f.batched_with, f.expires_at, o.restaurant_id,
            o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng
     FROM offers f JOIN orders o ON o.id = f.order_id
     WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now() ORDER BY f.created_at`, [riderId]);
  return rows.map(({ pickup_lat, pickup_lng, drop_lat, drop_lng, ...o }) => ({
    ...o, pickup: { lat: pickup_lat, lng: pickup_lng }, drop: { lat: drop_lat, lng: drop_lng },
  }));
}

/** Lock the order, then the offer, and check that the rider can still answer it. */
async function lockOffer(c, riderId, offerId) {
  const { rows: [ref] } = await c.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
  if (!ref) throw notFound('Offer');
  const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [ref.order_id]);
  // clock_timestamp(), not now(): now() is when the transaction began, which may be before a lock wait.
  const { rows: [offer] } = await c.query(
    'SELECT *, expires_at <= clock_timestamp() AS too_late FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
  return { order, offer };
}

function assertPending(offer) {
  if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.too_late)) {
    throw conflict('OFFER_EXPIRED', 'This offer has expired and the order is moving to another rider');
  }
  if (offer.status !== 'PENDING') throw conflict('OFFER_NOT_AVAILABLE', `This offer is already ${offer.status}`);
}

export async function acceptOffer(riderId, offerId) {
  const { offer, order, changed } = await tx(async (c) => {
    const locked = await lockOffer(c, riderId, offerId);
    if (locked.offer.status === 'ACCEPTED') return { ...locked, changed: false }; // a retry
    assertPending(locked.offer);
    if (locked.order.status !== 'READY' || locked.order.rider_id) throw conflict('ORDER_NOT_AVAILABLE', 'This order is no longer available');

    // The reserved slot becomes an active order; the total load does not change.
    await c.query('UPDATE riders SET open_offers = open_offers - 1, active_orders = active_orders + 1 WHERE id = $1', [riderId]);
    await c.query("UPDATE offers SET status = 'ACCEPTED' WHERE id = $1", [offerId]);
    const { rows: [updated] } = await c.query(
      'UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1 AND rider_id IS NULL RETURNING *', [locked.order.id, riderId]);
    await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [locked.order.id]);
    await c.query("INSERT INTO order_events (order_id, type, actor_id) VALUES ($1, 'RIDER_ASSIGNED', $2)", [locked.order.id, riderId]);
    return { offer: { ...locked.offer, status: 'ACCEPTED' }, order: updated, changed: true };
  });
  if (changed) await publish(`order:${order.id}`, { type: 'assigned', order_id: order.id });
  return { offer, order };
}

export async function declineOffer(riderId, offerId) {
  const offer = await tx(async (c) => {
    const locked = await lockOffer(c, riderId, offerId);
    if (locked.offer.status === 'DECLINED') return locked.offer;
    assertPending(locked.offer);
    await c.query("UPDATE offers SET status = 'DECLINED' WHERE id = $1", [offerId]);
    await c.query('UPDATE riders SET open_offers = open_offers - 1 WHERE id = $1', [riderId]);
    await c.query('UPDATE dispatch_jobs SET run_at = now(), waiting = true, locked_until = NULL WHERE order_id = $1', [locked.order.id]);
    await c.query("INSERT INTO order_events (order_id, type, actor_id) VALUES ($1, 'OFFER_DECLINED', $2)", [locked.order.id, riderId]);
    return { ...locked.offer, status: 'DECLINED' };
  });
  wakeDispatcher();
  return offer;
}

// ---------------------------------------------------------------- worker

const MAX_SLEEP = 30 * 60_000;

/**
 * The worker sleeps until the next job is due or a wake signal arrives. It does not poll,
 * so an idle deployment leaves Postgres alone.
 */
export async function startDispatchWorker() {
  const bell = new EventEmitter();
  let stopped = false;
  let rung = false;
  const ring = () => { rung = true; bell.emit('ring'); };
  const unsubscribe = await subscribe(WAKE, ring);

  const sleep = (ms) => new Promise((resolve) => {
    if (rung || stopped) return resolve();
    const done = () => { clearTimeout(timer); bell.off('ring', done); resolve(); };
    const timer = setTimeout(done, ms);
    bell.on('ring', done);
  });

  const loop = (async () => {
    while (!stopped) {
      try {
        rung = false;
        const ids = await claimJobs(config.workerConcurrency);
        if (ids.length) {
          const results = await Promise.allSettled(ids.map(dispatchOrder));
          // A failed job stays locked for 15 seconds and is then claimed again.
          for (const r of results) if (r.status === 'rejected') console.error('dispatch job failed', r.reason);
          continue;
        }
        const { rows: [{ ms }] } = await query(
          `SELECT EXTRACT(EPOCH FROM min(GREATEST(run_at, COALESCE(locked_until, run_at))) - now())::float * 1000 AS ms FROM dispatch_jobs`);
        await sleep(ms === null ? MAX_SLEEP : Math.min(MAX_SLEEP, Math.max(20, ms)));
      } catch (err) {
        console.error('dispatch worker error, retrying', err.message);
        rung = false;
        await sleep(2000);
      }
    }
  })();

  return async function stop() {
    stopped = true;
    ring();
    unsubscribe();
    await loop;
  };
}
