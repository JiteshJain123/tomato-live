import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { classifyDelay } from '../src/modules/delays.js';
import { distanceMeters, etaSeconds } from '../src/modules/eta.js';
import { isGrounded } from '../src/modules/support.js';
import { signPayload, verifySignature } from '../src/modules/payments.js';
import { pool } from '../src/db.js';
import { closeRedis } from '../src/redis.js';

after(async () => { await pool.end(); await closeRedis(); });

const now = Date.parse('2026-01-01T12:00:00Z');
const ago = (min) => new Date(now - min * 60_000).toISOString();
const base = { pickup_lat: 12.97, pickup_lng: 77.59, drop_lat: 12.99, drop_lng: 77.59, prep_minutes: 15 };

test('distance and ETA are sensible', () => {
  const km = distanceMeters({ lat: 12.97, lng: 77.59 }, { lat: 12.98, lng: 77.59 });
  assert.ok(km > 1100 && km < 1120);
  const at = (lat) => etaSeconds({ ...base, status: 'PICKED_UP' }, { lat, lng: 77.59 }, now);
  assert.ok(at(12.97) > at(12.98) && at(12.98) > at(12.99));
  assert.equal(etaSeconds({ ...base, status: 'DELIVERED' }, null, now), null);
});

test('delay reasons come from the stage that overran', () => {
  const reason = (o, extra) => classifyDelay({ ...base, promised_at: ago(5), ...o }, { now, riderPos: { lat: 12.97, lng: 77.59 }, ...extra }).reason;
  assert.equal(reason({ status: 'PLACED', placed_at: ago(10) }), 'PAYMENT_PENDING');
  assert.equal(reason({ status: 'ACCEPTED', accepted_at: ago(40) }), 'KITCHEN_DELAY');
  assert.equal(reason({ status: 'READY', accepted_at: ago(40), ready_at: ago(25) }), 'NO_RIDER_AVAILABLE');
  assert.equal(reason({ status: 'READY', accepted_at: ago(40), ready_at: ago(25) }, { missedOffers: 3 }), 'RIDERS_NOT_ACCEPTING');
  const riding = { status: 'READY', rider_id: 'x', accepted_at: ago(40), ready_at: ago(28), assigned_at: ago(27) };
  assert.equal(reason(riding), 'RIDER_SLOW_TO_PICKUP');
  assert.equal(reason(riding, { riderPos: null }), 'RIDER_OFFLINE');
  assert.equal(reason({ ...riding, status: 'PICKED_UP', picked_up_at: ago(26) }), 'SLOW_TRANSIT');
  assert.equal(reason({ status: 'ACCEPTED', accepted_at: ago(1), promised_at: ago(-60) }), 'ON_TIME');
});

test('model answers that contradict the data are refused', () => {
  const log = [{ tool: 'get_order_status', result: { status: 'READY', eta_minutes: 18 } }];
  assert.ok(isGrounded('Your food is ready and should reach you in about 18 minutes.', log));
  assert.ok(!isGrounded('It has been delivered!', log));
  assert.ok(!isGrounded('Your rider is out for delivery.', log));
  assert.ok(!isGrounded('It will be there in 5 minutes.', log));
  assert.ok(!isGrounded('Your food is ready.', []));
});

test('signature covers both the timestamp and the exact bytes', () => {
  const raw = Buffer.from('{"a":1}');
  const t = Math.floor(now / 1000);
  verifySignature(signPayload(raw, t), raw, now);
  assert.throws(() => verifySignature(signPayload(raw, t), Buffer.from('{"a": 1}'), now), /does not match/);
  assert.throws(() => verifySignature(signPayload(raw, t).replace(`t=${t}`, `t=${t + 1}`), raw, now), /does not match/);
  assert.throws(() => verifySignature(signPayload(raw, t - 301), raw, now), /window/);
});

test('"on its way" is refused unless the order was picked up', () => {
  const log = [{ result: { status: 'ACCEPTED' } }];
  assert.equal(isGrounded('Your order is accepted and is on its way!', log), false);
  assert.equal(isGrounded('A rider is on the way to collect it.', log), true);
  assert.equal(isGrounded('It is on its way!', [{ result: { status: 'PICKED_UP' } }]), true);
});
