import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { client, DATABASE_URL, newCity, OFFER_TTL, OFFLINE_AFTER, QUIET_AFTER, sleep, startServers, until } from './helpers.js';

// Two processes, so two dispatch workers compete for the same jobs and riders.
let servers, api, api2, db;
before(async () => {
  servers = await startServers([4111, 4112]);
  [api, api2] = servers.urls.map(client);
  db = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
});
after(async () => { servers.stop(); await db.end(); });

const load = async (rider) => (await api.get(`/api/riders/${rider.id}`, rider.token)).body;

test('the nearest rider gets the offer; when it times out the next one does, and a late accept fails', async () => {
  const near = newCity();
  const { customers: [c], restaurants: [r], riders: [far, close] } = await api.actors(2, near);
  const keepAlive = () => Promise.all([api.ping(far, near.lat + 0.02, near.lng), api.ping(close, near.lat + 0.002, near.lng)]);
  await keepAlive();
  const order = await api.readyOrder(c, r);
  const first = await api.offerFor(close, order);
  assert.equal((await api.offers(far)).length, 0);
  await sleep(1500);
  await keepAlive();
  const second = await api.offerFor(far, order, OFFER_TTL * 1000 + 1500);
  const late = await api.accept(close, first.offer_id);
  assert.deepEqual([late.status, late.body.error.code], [409, 'OFFER_EXPIRED']);
  assert.equal((await load(close)).open_offers, 0);
  const won = await api.accept(far, second.offer_id);
  assert.equal(won.body.order.rider_id, far.id);
  assert.equal((await api.accept(far, second.offer_id)).status, 200); // a retry is harmless
  assert.equal((await load(far)).active_orders, 1);
});

test('declining moves the order on at once; nobody can accept an offer made to someone else', async () => {
  const near = newCity();
  const { customers: [c], restaurants: [r], riders: [a, b] } = await api.actors(2, near);
  await api.ping(a, near.lat + 0.001, near.lng);
  await api.ping(b, near.lat + 0.01, near.lng);
  const order = await api.readyOrder(c, r);
  const offer = await api.offerFor(a, order);
  assert.equal((await api.post(`/api/riders/${b.id}/offers/${offer.offer_id}/accept`, b.token)).status, 404);
  assert.equal((await api.post(`/api/riders/${a.id}/offers/${offer.offer_id}/accept`, b.token)).status, 403);
  await api.post(`/api/riders/${a.id}/offers/${offer.offer_id}/decline`, a.token);
  await api.offerFor(b, order, 1500);
});

test('race: 40 parallel accepts of one offer, on two servers, assign it once', async () => {
  const { customers: [c], restaurants: [r], riders: [rider] } = await api.actors(1, newCity());
  const order = await api.readyOrder(c, r);
  const offer = await api.offerFor(rider, order);
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? api : api2).accept(rider, offer.offer_id)));
  assert.ok(results.every((x) => x.status === 200));
  assert.equal((await load(rider)).active_orders, 1);
  const { rows: [n] } = await db.query("SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'RIDER_ASSIGNED'", [order.id]);
  assert.equal(n.n, 1);
});

test('race: accept against cancel never leaves a cancelled order holding a rider', async () => {
  const { customers: [c], restaurants: [r], riders } = await api.actors(8, newCity(), { rider_capacity: 1 });
  const orders = await Promise.all(riders.map(() => api.readyOrder(c, r)));
  await Promise.all(orders.map(async (order) => {
    const { rider, offer } = await until(async () => {
      for (const rider of riders) for (const offer of await api.offers(rider)) if (offer.order_id === order.id) return { rider, offer };
      return null;
    });
    await Promise.all([api.accept(rider, offer.offer_id), api2.status(order, r, 'CANCELLED')]);
  }));
  for (const rider of riders) {
    const { active_orders, open_offers } = await load(rider);
    assert.deepEqual({ active_orders, open_offers }, { active_orders: 0, open_offers: 0 });
  }
});

test('race: 60 orders ready at once, 20 riders of capacity 2: 40 assigned, none twice, nobody overloaded', async () => {
  const near = newCity();
  const { customers: [c], restaurants: [r], riders } = await api.actors(20, near);
  const placed = await Promise.all(Array.from({ length: 60 }, () => api.order(c, r)));
  const orders = placed.map((x) => x.body);
  await Promise.all(orders.map((o) => api.webhook(api.paid(o))));
  await Promise.all(orders.map((o, i) => (i % 2 ? api : api2).status(o, r, 'READY')));

  let stop = false;
  const accepted = [];
  const riding = riders.map(async (rider, i) => {
    const mine = i % 2 ? api : api2;
    while (!stop) {
      await mine.ping(rider, near.lat + 0.001 * i, near.lng);
      for (const offer of await mine.offers(rider)) {
        // Every rider taps twice, on both servers.
        const [x] = await Promise.all([api.accept(rider, offer.offer_id), api2.accept(rider, offer.offer_id)]);
        if (x.status === 200) accepted.push(offer.order_id);
      }
      await sleep(100);
    }
  });
  await until(() => accepted.length >= 40, 20_000, '40 assignments');
  await sleep(1500); // give it time to go wrong
  stop = true;
  await Promise.all(riding);

  assert.equal(accepted.length, 40);
  assert.equal(new Set(accepted).size, 40);
  const { rows } = await db.query('SELECT rider_id, count(*)::int AS n FROM orders WHERE id = ANY($1) AND rider_id IS NOT NULL GROUP BY 1', [orders.map((o) => o.id)]);
  assert.equal(rows.reduce((sum, x) => sum + x.n, 0), 40);
  assert.ok(rows.every((x) => x.n === 2));
  await Promise.all(orders.filter((o) => !accepted.includes(o.id)).map((o) => api.status(o, r, 'CANCELLED')));
});

test('the counters always match the rows they summarise', async () => {
  const { rows } = await db.query(`
    SELECT r.id FROM riders r WHERE
      active_orders <> (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP'))
      OR open_offers <> (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING')`);
  assert.deepEqual(rows, []);
});

test('a delivery frees the slot and the waiting order is offered right away', async () => {
  const { customers: [c], restaurants: [r], riders: [rider] } = await api.actors(1, newCity(), { rider_capacity: 1 });
  const first = await api.readyOrder(c, r);
  await api.accept(rider, (await api.offerFor(rider, first)).offer_id);
  const second = await api.readyOrder(c, r);
  await sleep(700);
  assert.equal((await api.offers(rider)).length, 0);
  await api.status(first, rider, 'PICKED_UP');
  await api.status(first, rider, 'DELIVERED');
  await api.offerFor(rider, second, 1500);
});

test('batching: a rider already collecting here gets the second order if the drops are close', async () => {
  const near = newCity();
  const { customers: [c], restaurants: [r], riders: [busy, idle] } = await api.actors(2, near);
  const drop = { lat: near.lat + 0.02, lng: near.lng };
  await api.ping(busy, near.lat + 0.003, near.lng);
  const first = await api.readyOrder(c, r, { drop });
  await api.accept(busy, (await api.offerFor(busy, first)).offer_id);
  await api.ping(idle, near.lat + 0.001, near.lng); // nearer, but only by about 220 m
  const second = await api.readyOrder(c, r, { drop: { lat: drop.lat + 0.002, lng: drop.lng } });
  assert.equal((await api.offerFor(busy, second)).batched_with, first.id);
  const third = await api.readyOrder(c, r, { drop: { lat: near.lat - 0.03, lng: near.lng } }); // other direction
  await api.offerFor(idle, third);
});

test('a rider who missed several pings is asked only after riders heard from recently', async () => {
  const near = newCity();
  const { customers: [c], restaurants: [r], riders: [quiet, fresh] } = await api.actors(2, near);
  await api.ping(quiet, near.lat + 0.001, near.lng);
  await sleep(QUIET_AFTER * 1000 + 300);
  await api.ping(fresh, near.lat + 0.02, near.lng);
  const order = await api.readyOrder(c, r);
  const offer = await api.offerFor(fresh, order, 1500);
  await api.ping(fresh, near.lat + 0.02, near.lng);
  await api.post(`/api/riders/${fresh.id}/offers/${offer.offer_id}/decline`, fresh.token);
  await api.offerFor(quiet, order, 1500); // still usable as a fallback
});

test('riders silent for too long go offline and get no offers until they ping again', async () => {
  const near = newCity();
  const { customers: [c], restaurants: [r], riders: [rider] } = await api.actors(1, near);
  await api.ping(rider, near.lat, near.lng);
  assert.equal((await load(rider)).online, true);
  await sleep(OFFLINE_AFTER * 1000 + 300);
  assert.equal((await load(rider)).online, false);
  const order = await api.readyOrder(c, r);
  await sleep(600);
  assert.equal((await api.offers(rider)).length, 0);
  await api.ping(rider, near.lat, near.lng);
  await api.offerFor(rider, order, 1500);
});

test('an order that has had no rider for an hour is cancelled for refund', async () => {
  const { customers: [c], restaurants: [r] } = await api.actors(0, newCity());
  const order = await api.readyOrder(c, r);
  await db.query("UPDATE orders SET ready_at = now() - interval '61 minutes' WHERE id = $1", [order.id]);
  const { body } = await until(async () => {
    const res = await api.get(`/api/orders/${order.id}`, c.token);
    return res.body.status === 'CANCELLED' && res;
  }, 7000);
  assert.equal(body.payment_status, 'REFUND_PENDING');
  assert.equal(body.cancel_reason, 'No rider found');
});

test('riders outside the maximum radius are not offered the order', async () => {
  const near = newCity();
  const { customers: [c], restaurants: [r], riders: [rider] } = await api.actors(1, near);
  await api.ping(rider, near.lat + 0.2, near.lng); // about 22 km
  await api.readyOrder(c, r);
  await sleep(3500);
  assert.equal((await api.offers(rider)).length, 0);
});
