import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { client, newCity, startServers } from './helpers.js';

let servers, api;
const actors = (n = 0) => api.actors(n, newCity());
before(async () => { servers = await startServers([4101]); api = client(servers.urls[0]); });
after(() => servers.stop());

test('auth, roles, validation and one error format', async () => {
  const { customers: [c, other], restaurants: [r] } = await actors();
  const codes = async (promise, status, code) => {
    const res = await promise;
    assert.equal(res.status, status);
    assert.equal(res.body.error.code, code);
    assert.ok(res.body.error.message && res.body.error.request_id);
  };
  await codes(api.get('/api/orders'), 401, 'UNAUTHORIZED');
  await codes(api.get('/api/orders', 'garbage'), 401, 'UNAUTHORIZED');
  await codes(api.order(r, r), 403, 'FORBIDDEN');
  await codes(api.post('/api/orders', c.token, { restaurant_id: r.id, items: [{ name: 'x', price: 5 }] }), 400, 'VALIDATION_ERROR'); // no key
  await codes(api.order(c, r, undefined, { items: [] }), 400, 'VALIDATION_ERROR');
  await codes(api.order(c, r, undefined, { items: [{ name: 'Masala Dosa', quantity: -1 }] }), 400, 'VALIDATION_ERROR');
  await codes(api.call('POST', '/api/orders', { token: c.token, body: '{bad' }), 400, 'VALIDATION_ERROR');
  await codes(api.get('/api/orders/not-a-uuid', c.token), 400, 'VALIDATION_ERROR');
  await codes(api.get(`/api/orders/${randomUUID()}`, c.token), 404, 'NOT_FOUND');
  await codes(api.get('/api/nope'), 404, 'NOT_FOUND');
  const { body: order } = await api.order(c, r);
  await codes(api.get(`/api/orders/${order.id}`, other.token), 403, 'FORBIDDEN');
});

test('awkward input is a 4xx, never a 500', async () => {
  const { customers: [c], restaurants: [r] } = await actors();
  const { body: order } = await api.order(c, r);
  const item = (i, extra) => api.order(c, r, undefined, { items: [i], ...extra });
  const ask = (headers) => api.call('POST', '/api/support/ask', { token: c.token, body: '{}', headers });
  const responses = await Promise.all([
    item({ name: 'a\u0000b', price: 5 }),
    item({ name: 'Veg Biryani' }, { drop_address: 'x\u0000' }),
    item({ name: 'x', price: 0.001 }),
    api.order(c, r, undefined, { items: Array(50).fill({ name: 'x', price: 100_000, quantity: 50 }) }),
    api.post('/api/auth/register', null, { email: `${randomUUID()}@example.com`, password: 'long enough', name: 'a\u0000', role: 'customer' }),
    api.webhook({ ...api.paid(order), data: { order_id: order.id, amount: 1e300 } }),
    api.webhook(api.paid(order, 'evt\u0000')),
    api.get('/api/orders/%E0%A4%A', c.token),
    ask({ 'Content-Type': 'application/json; charset=foo' }),
    ask({ 'Content-Encoding': 'foo' }),
  ]);
  for (const [i, res] of responses.entries()) {
    assert.ok(res.status >= 400 && res.status < 500, `case ${i} returned ${res.status}`);
    assert.ok(res.body.error.code);
  }
});

test('register and login; nobody can register as admin', async () => {
  const email = `${randomUUID()}@example.com`;
  const signup = { email, password: 'correct horse', name: 'Asha', role: 'customer' };
  assert.equal((await api.post('/api/auth/register', null, signup)).status, 201);
  assert.equal((await api.post('/api/auth/register', null, signup)).status, 409);
  assert.equal((await api.post('/api/auth/register', null, { ...signup, email: `a${email}`, role: 'admin' })).status, 400);
  assert.equal((await api.post('/api/auth/login', null, { email, password: 'wrong' })).status, 401);
  const { body } = await api.post('/api/auth/login', null, { email, password: 'correct horse' });
  assert.equal((await api.get('/api/orders', body.token)).status, 200);
});

test('idempotent creation: 20 parallel requests with one key make one order', async () => {
  const { customers: [c, c2], restaurants: [r] } = await actors();
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 20 }, () => api.order(c, r, key)));
  assert.equal(new Set(results.map((x) => x.body.id)).size, 1);
  assert.equal(results.filter((x) => x.status === 201).length, 1);
  assert.equal(results[0].body.total, 180); // 2 x 90, from the menu
  assert.equal((await api.order(c, r, key, { items: [{ name: 'Veg Biryani' }] })).status, 409);
  assert.notEqual((await api.order(c2, r, key)).body.id, results[0].body.id); // keys are per customer
});

test('the menu price beats a price sent by the client', async () => {
  const { customers: [c], restaurants: [r] } = await actors();
  const { body } = await api.order(c, r, undefined, { items: [{ name: 'masala dosa', price: 1, quantity: 1 }] });
  assert.equal(body.total, 90);
});

test('state machine: legal path works, illegal jumps and wrong actors do not', async () => {
  const { customers: [c], restaurants: [r], riders: [rider] } = await actors(1);
  const { body: order } = await api.order(c, r);
  assert.equal(order.status, 'PLACED');
  const expect = async (who, status, http, code) => {
    const res = await api.status(order, who, status);
    assert.equal(res.status, http, `${status}: ${JSON.stringify(res.body)}`);
    if (code) assert.equal(res.body.error.code, code);
  };
  await expect(r, 'ACCEPTED', 409, 'PAYMENT_REQUIRED');
  await expect(r, 'READY', 409, 'ILLEGAL_TRANSITION');
  await expect(r, 'DELIVERED', 409, 'ILLEGAL_TRANSITION');
  await expect(c, 'ACCEPTED', 403, 'FORBIDDEN');
  await expect(rider, 'PICKED_UP', 403, 'FORBIDDEN');
  await expect(r, 'BANANA', 400, 'VALIDATION_ERROR');
  await api.webhook(api.paid(order));
  await expect(r, 'ACCEPTED', 200); // already accepted by the payment: a harmless repeat
  await expect(r, 'READY', 200);
  await expect(c, 'CANCELLED', 403, 'FORBIDDEN'); // too late for the customer
  const offer = await api.offerFor(rider, order);
  assert.equal((await api.accept(rider, offer.offer_id)).status, 200);
  await expect(rider, 'DELIVERED', 409, 'ILLEGAL_TRANSITION');
  await expect(rider, 'PICKED_UP', 200);
  await expect(r, 'CANCELLED', 409, 'ILLEGAL_TRANSITION');
  await expect(rider, 'DELIVERED', 200);
  await expect(r, 'CANCELLED', 409, 'ILLEGAL_TRANSITION');
  assert.equal((await api.get(`/api/orders/${order.id}`, c.token)).body.status, 'DELIVERED');
});

test('cancelling a paid order asks for a refund, and a late payment cannot revive it', async () => {
  const { customers: [c], restaurants: [r] } = await actors();
  const { body: a } = await api.order(c, r);
  await api.webhook(api.paid(a));
  assert.equal((await api.status(a, c, 'CANCELLED')).body.payment_status, 'REFUND_PENDING');
  const { body: b } = await api.order(c, r);
  await api.status(b, c, 'CANCELLED');
  await api.webhook(api.paid(b));
  const { body } = await api.get(`/api/orders/${b.id}`, c.token);
  assert.deepEqual([body.status, body.payment_status], ['CANCELLED', 'REFUND_PENDING']);
});

test('webhook: forged, tampered, stale and mismatched events are rejected', async () => {
  const { customers: [c], restaurants: [r] } = await actors();
  const { body: order } = await api.order(c, r);
  const event = api.paid(order);
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await api.webhook(event, { secret: 'whsec_wrong' })).status, 401);
  assert.equal((await api.webhook(event, { header: '' })).status, 401);
  assert.equal((await api.webhook(event, { header: `t=${now},v1=abc` })).status, 401);
  assert.equal((await api.webhook(event, { t: now - 3600 })).status, 401);
  assert.equal((await api.webhook(event, { t: now + 3600 })).status, 401);
  assert.equal((await api.webhook({ ...event, data: { ...event.data, amount: 1 } })).status, 422);
  assert.equal((await api.webhook(api.paid({ id: randomUUID(), total: 5 }))).status, 404);
  assert.equal((await api.get(`/api/orders/${order.id}`, c.token)).body.status, 'PLACED');
  // The rejected amount did not burn the event id.
  assert.equal((await api.webhook(event)).body.outcome, 'accepted');
});

test('webhook: 10 parallel deliveries of one event are applied once', async () => {
  const { customers: [c], restaurants: [r] } = await actors();
  const { body: order } = await api.order(c, r);
  const event = api.paid(order);
  const results = await Promise.all(Array.from({ length: 10 }, () => api.webhook(event)));
  assert.ok(results.every((x) => x.status === 200));
  assert.equal(results.filter((x) => x.body.outcome === 'accepted').length, 1);
  assert.equal((await api.webhook(api.paid(order))).body.outcome, 'already_paid'); // new event id, same order
  const { events } = (await api.get(`/api/orders/${order.id}/events`, c.token)).body;
  assert.deepEqual(events.map((e) => e.type), ['PLACED', 'PAID', 'ACCEPTED']);
});

test('the mock provider pays through the real webhook', async () => {
  const { customers: [c], restaurants: [r] } = await actors();
  const { body: order } = await api.order(c, r);
  assert.equal((await api.post(`/api/orders/${order.id}/pay`, c.token)).status, 202);
  assert.equal((await api.get(`/api/orders/${order.id}`, c.token)).body.status, 'ACCEPTED');
});

test('support answers from real data and never for a stranger or an unknown order', async () => {
  const { customers: [c, other], restaurants: [r] } = await actors();
  const ask = (who, question, order_id) => api.post('/api/support/ask', who.token, { question, order_id });
  assert.equal((await ask(c, 'Where is my order?')).body.status, null); // no orders yet
  const { body: order } = await api.order(c, r);
  let { body } = await ask(c, 'Where is my order?', order.id);
  assert.equal(body.status, 'PLACED');
  assert.match(body.answer, /waiting for payment/);
  await api.webhook(api.paid(order));
  ({ body } = await ask(c, 'Why is it late?'));
  assert.equal(body.status, 'ACCEPTED');
  assert.deepEqual(body.tools_used, ['get_order_status', 'get_delay_reason']);
  assert.match(body.answer, /not running late/);
  assert.equal((await ask(other, 'where is it', order.id)).status, 403);
  assert.equal((await ask(c, `where is ${randomUUID()}`)).status, 404);
});

test('ops endpoints are admin only', async () => {
  const { customers: [c] } = await actors();
  assert.equal((await api.get('/api/ops/delays', c.token)).status, 403);
  const { body } = await api.post('/api/auth/login', null, { email: 'admin@test.local', password: 'admin-test-password' });
  assert.ok((await api.get('/api/ops/delays', body.token)).body.by_reason);
  assert.equal(typeof (await api.get('/api/ops/surge', body.token)).body.ratio, 'number');
});

test('rate limiting returns 429 with Retry-After', async () => {
  const { customers: [c] } = await actors();
  const results = [];
  for (let i = 0; i < 45; i++) results.push(await api.post('/api/support/ask', c.token, { question: 'hi' }));
  const limited = results.find((x) => x.status === 429); // 45 requests cover a window boundary at a limit of 20
  assert.equal(limited.body.error.code, 'RATE_LIMITED');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('docs are served', async () => {
  const { body } = await api.get('/openapi.json');
  assert.ok(body.paths['/api/riders/{id}/offers/{offerId}/accept']);
  assert.equal((await fetch(`${servers.urls[0]}/docs/`)).status, 200);
});

test('the demo logins in the README work', async () => {
  for (const role of ['customer', 'restaurant', 'rider']) {
    const { status, body } = await api.post('/api/auth/login', null, { email: `${role}@demo.tomato.test`, password: 'tomato-demo-123' });
    assert.equal(status, 200);
    assert.equal(body.user.role, role);
  }
});

test('without an AI key, questions about food and money get those answers', async () => {
  const { customers: [c], restaurants: [rest] } = await actors();
  const { body: order } = await api.order(c, rest);
  await api.webhook(api.paid(order));
  const ask = async (question) => (await api.post('/api/support/ask', c.token, { question, order_id: order.id })).body.answer;
  assert.equal(await ask('What did I order?'), 'You ordered 2 × Masala Dosa.');
  assert.match(await ask('How much did I pay?'), /total is ₹180\. Your payment has been received\./);
  assert.match(await ask('Where is my order?'), /being prepared/);
});
