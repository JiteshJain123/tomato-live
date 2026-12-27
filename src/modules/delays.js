import { query } from '../db.js';
import { etaSeconds, travelSeconds } from './eta.js';
import { riderPosition } from './locations.js';

const EXPLANATION = {
  ON_TIME: 'The order is within its promised time.',
  PAYMENT_PENDING: 'Payment has not been confirmed yet, so the restaurant has not started.',
  KITCHEN_DELAY: 'The restaurant is taking longer than planned to prepare the food.',
  NO_RIDER_AVAILABLE: 'The food is ready but no rider nearby is free yet.',
  RIDERS_NOT_ACCEPTING: 'The food is ready but the riders who were offered the order did not take it.',
  RIDER_SLOW_TO_PICKUP: 'The rider took longer than expected to collect the food.',
  RIDER_OFFLINE: "We have stopped receiving the rider's location.",
  SLOW_TRANSIT: 'The trip from the restaurant is taking longer than expected.',
  CANCELLED: 'The order was cancelled.',
};

const secondsBetween = (from, to, now) => (from ? ((to ? new Date(to) : now) - new Date(from)) / 1000 : 0);

/**
 * Explain a delay using timestamps only. Each stage has an expected length; the stage
 * that overran the most is the reason. Pure function, so it is easy to test.
 */
export function classifyDelay(order, { missedOffers = 0, riderPos = null, now = Date.now() } = {}) {
  const result = (reason, late = 0, stages = undefined) => ({
    reason, explanation: EXPLANATION[reason], is_late: late > 0, late_by_minutes: Math.max(0, Math.round(late / 60)), stage_overrun_seconds: stages,
  });
  if (order.status === 'CANCELLED') return result('CANCELLED');
  if (order.status === 'PLACED') return result(secondsBetween(order.placed_at, null, now) > 120 ? 'PAYMENT_PENDING' : 'ON_TIME');

  const expectedArrival = order.delivered_at ? new Date(order.delivered_at).getTime() : now + etaSeconds(order, riderPos, now) * 1000;
  const late = (expectedArrival - new Date(order.promised_at).getTime()) / 1000;

  const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
  const drop = { lat: order.drop_lat, lng: order.drop_lng };
  const overrun = {
    kitchen: secondsBetween(order.accepted_at, order.ready_at, now) - order.prep_minutes * 60,
    finding_rider: secondsBetween(order.ready_at, order.assigned_at, now) - 120,
    pickup: secondsBetween(order.assigned_at, order.picked_up_at, now) - 480,
    transit: secondsBetween(order.picked_up_at, order.delivered_at, now) - travelSeconds(pickup, drop) - 120,
  };
  const stages = Object.fromEntries(Object.entries(overrun).map(([k, v]) => [k, Math.max(0, Math.round(v))]));
  if (late <= 60) return result('ON_TIME', 0, stages);

  const riderActive = order.rider_id && !order.delivered_at;
  if (riderActive && !riderPos) return result('RIDER_OFFLINE', late, stages);
  const [worst] = Object.entries(overrun).sort((a, b) => b[1] - a[1])[0];
  const reason = {
    kitchen: 'KITCHEN_DELAY',
    finding_rider: missedOffers > 0 ? 'RIDERS_NOT_ACCEPTING' : 'NO_RIDER_AVAILABLE',
    pickup: 'RIDER_SLOW_TO_PICKUP',
    transit: 'SLOW_TRANSIT',
  }[worst];
  return result(reason, late, stages);
}

const MISSED = "(SELECT count(*)::int FROM offers f WHERE f.order_id = o.id AND f.status IN ('EXPIRED','DECLINED')) AS missed_offers";

export async function delayFor(order) {
  const { rows: [r] } = await query(`SELECT ${MISSED} FROM orders o WHERE o.id = $1`, [order.id]);
  return classifyDelay(order, { missedOffers: r.missed_offers, riderPos: await riderPosition(order.rider_id) });
}

/** Ops view: late orders of the last 24 hours, with totals per reason. */
export async function delayReport(limit = 200) {
  const { rows } = await query(
    `SELECT o.*, ${MISSED} FROM orders o
     WHERE placed_at > now() - interval '24 hours' AND status <> 'CANCELLED'
       AND (delivered_at > promised_at OR (delivered_at IS NULL AND (promised_at < now() + interval '30 minutes' OR status = 'PLACED')))
     ORDER BY placed_at DESC LIMIT $1`, [limit]);
  const orders = [];
  for (const o of rows) {
    const riderPos = o.delivered_at ? null : await riderPosition(o.rider_id);
    const delay = classifyDelay(o, { missedOffers: o.missed_offers, riderPos });
    if (delay.reason !== 'ON_TIME') orders.push({ order_id: o.id, status: o.status, ...delay });
  }
  const by_reason = {};
  for (const o of orders) by_reason[o.reason] = (by_reason[o.reason] ?? 0) + 1;
  return { by_reason, orders };
}
