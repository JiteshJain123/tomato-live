/*
 * Simulates a busy city against any deployment that has EVAL_ENABLED=true.
 *   node scripts/simulate.js --url http://localhost:3000 --orders 200 --riders 100 --seconds 60
 * Riders ping every 5 s while moving, poll for offers, accept most of them, ignore a few,
 * and deliver. Travel is sped up. At the end every order is checked from the outside.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values: arg } = parseArgs({ options: {
  url: { type: 'string', default: 'http://localhost:3000' },
  orders: { type: 'string', default: '200' },
  riders: { type: 'string', default: '100' },
  seconds: { type: 'string', default: '60' },
  secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test' },
} });
const [ORDERS, RIDERS, SECONDS] = [arg.orders, arg.riders, arg.seconds].map(Number);
const NEAR = { lat: 12.9716, lng: 77.5946 };
const POLL_MS = 1000;
const IGNORE_RATE = 0.03;
const TRACKED = Math.min(20, ORDERS);

const latencies = [];
const failures = {};
async function api(method, path, token, body, headers) {
  const started = performance.now();
  const res = await fetch(arg.url + path, {
    method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const json = await res.json();
  latencies.push(performance.now() - started);
  if (!res.ok) {
    const key = `${res.status} ${json.error?.code}`;
    failures[key] = (failures[key] ?? 0) + 1;
  }
  return { ok: res.ok, body: json };
}

const { body: cast } = await api('POST', '/api/eval/actors', null, { riders: RIDERS, restaurants: 10, customers: 50, near: NEAR, rider_capacity: 2 });
const orders = new Map(); // id -> facts observed from outside
let running = true;
let maxCarried = 0;
let duplicates = 0; // one Idempotency-Key that produced two orders

async function pay(order) {
  const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', arg.secret).update(`${t}.${raw}`).digest('hex');
  return api('POST', '/api/payments/webhook', null, raw, { 'X-Signature': `t=${t},v1=${v1}` });
}

async function track(id, token, facts) {
  const res = await fetch(`${arg.url}/api/orders/${id}/track`, { headers: { Authorization: `Bearer ${token}` } });
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    for (const [, type] of decoder.decode(chunk, { stream: true }).matchAll(/^event: (\w+)$/gm)) facts.events[type] = (facts.events[type] ?? 0) + 1;
  }
}

async function placeOrder(i) {
  const customer = cast.customers[i % cast.customers.length];
  const restaurant = cast.restaurants[i % cast.restaurants.length];
  const key = randomUUID();
  const send = () => api('POST', '/api/orders', customer.token, { restaurant_id: restaurant.id, items: [{ name: 'Veg Biryani', quantity: 1 + (i % 3) }] }, { 'Idempotency-Key': key });
  const replies = await Promise.all([send(), ...(i % 10 === 0 ? [send()] : [])]); // some clients double-submit
  while (!replies.some((r) => r.ok)) { // same key, so retrying can never create a second order
    await sleep(1000);
    replies.push(await send());
  }
  const good = replies.filter((r) => r.ok);
  const order = good[0].body;
  if (good.some((r) => r.body.id !== order.id)) duplicates++;
  const facts = { customer, accepts: [], events: {}, tracked: i < TRACKED };
  orders.set(order.id, facts);
  if (facts.tracked) track(order.id, customer.token, facts).catch((err) => console.error('tracking', err.message));
  await pay(order);
  await sleep(500);
  facts.readyAt = Date.now();
  await api('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
}

async function ride(rider) {
  const pos = { lat: NEAR.lat + (Math.random() - 0.5) * 0.03, lng: NEAR.lng + (Math.random() - 0.5) * 0.03 };
  let carried = 0;
  const pinging = (async () => {
    await sleep(Math.random() * 5000);
    while (running) {
      pos.lat += (Math.random() - 0.5) * 0.002;
      pos.lng += (Math.random() - 0.5) * 0.002;
      await api('POST', `/api/riders/${rider.id}/location`, rider.token, pos);
      await sleep(5000);
    }
  })();
  const deliver = async (orderId) => {
    await sleep(2000 + Math.random() * 3000);
    await api('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'PICKED_UP' });
    await sleep(3000 + Math.random() * 7000);
    carried--;
    await api('POST', `/api/orders/${orderId}/status`, rider.token, { status: 'DELIVERED' });
    orders.get(orderId).delivered = true;
  };
  await sleep(Math.random() * POLL_MS);
  const ignored = new Set();
  while (running) {
    const { body } = await api('GET', `/api/riders/${rider.id}/offers`, rider.token);
    for (const offer of body.offers ?? []) {
      if (ignored.has(offer.offer_id) || !orders.has(offer.order_id)) continue;
      if (Math.random() < IGNORE_RATE) { ignored.add(offer.offer_id); continue; }
      const res = await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
      if (!res.ok) continue;
      const facts = orders.get(offer.order_id);
      facts.accepts.push(rider.id);
      facts.assignedAt = Date.now();
      maxCarried = Math.max(maxCarried, ++carried);
      deliver(offer.order_id).catch((err) => console.error('delivery', err.message));
    }
    await sleep(POLL_MS);
  }
  await pinging;
}

const started = Date.now();
const riding = cast.riders.map(ride);
const placing = Array.from({ length: ORDERS }, async (_, i) => {
  await sleep((i / ORDERS) * SECONDS * 1000);
  await placeOrder(i);
});
const progress = setInterval(() => {
  const all = [...orders.values()];
  console.log(`${Math.round((Date.now() - started) / 1000)}s  placed ${all.length}  assigned ${all.filter((o) => o.accepts.length).length}  delivered ${all.filter((o) => o.delivered).length}`);
}, 10_000);
await Promise.all(placing);
const deadline = Date.now() + 90_000;
while ([...orders.values()].some((o) => !o.delivered) && Date.now() < deadline) await sleep(500);
running = false;
clearInterval(progress);
await Promise.all(riding);

const all = [...orders.entries()];
let mismatched = 0;
for (let i = 0; i < all.length; i += 20) {
  await Promise.all(all.slice(i, i + 20).map(async ([id, o]) => {
    const { body } = await api('GET', `/api/orders/${id}`, o.customer.token);
    if (body.status !== 'DELIVERED' || body.rider_id !== o.accepts[0]) mismatched++;
  }));
}
const pct = (list, p) => Math.round(list.toSorted((a, b) => a - b)[Math.floor((list.length - 1) * p)] ?? 0);
const waits = all.filter(([, o]) => o.assignedAt).map(([, o]) => o.assignedAt - o.readyAt);
const tracked = all.map(([, o]) => o).filter((o) => o.tracked);
const report = {
  orders: all.length,
  delivered: all.filter(([, o]) => o.delivered).length,
  duplicate_orders: duplicates,
  double_assigned: all.filter(([, o]) => o.accepts.length > 1).length,
  most_orders_carried_by_one_rider: maxCarried,
  server_disagrees_with_riders: mismatched,
  ready_to_assigned_ms: { p50: pct(waits, 0.5), p95: pct(waits, 0.95), max: pct(waits, 1) },
  tracking_streams: tracked.length,
  tracking_streams_that_ended_cleanly: tracked.filter((o) => o.events.end).length,
  requests: latencies.length,
  request_ms: { p50: pct(latencies, 0.5), p95: pct(latencies, 0.95), p99: pct(latencies, 0.99) },
  error_responses: failures,
};
console.log(JSON.stringify(report, null, 2));
const passed = report.delivered === ORDERS && !duplicates && !report.double_assigned && maxCarried <= 2 && !mismatched && report.tracking_streams_that_ended_cleanly === tracked.length;
console.log(passed ? 'PASS' : 'FAIL');
process.exit(passed ? 0 : 1);
