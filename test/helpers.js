import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export { sleep };
export const SECRET = 'whsec_test';
export const OFFER_TTL = 3;
export const OFFLINE_AFTER = 5;
export const QUIET_AFTER = 2;
export const DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato_test';
export const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://localhost:6379/1';

/** Start real server processes. Several of them share one database, like a scaled deployment. */
export async function startServers(ports, extraEnv = {}) {
  const servers = ports.map((port) => {
    const child = spawn(process.execPath, ['src/server.js'], {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: {
        ...process.env, NODE_ENV: 'test', PORT: port, DATABASE_URL, REDIS_URL, EVAL_ENABLED: 'true', PAYMENT_WEBHOOK_SECRET: SECRET,
        OFFER_TTL_SECONDS: OFFER_TTL, RIDER_OFFLINE_SECONDS: OFFLINE_AFTER, RIDER_QUIET_SECONDS: QUIET_AFTER, RATE_LIMIT_WRITES: 1000, RATE_LIMIT_SUPPORT: 20,
        ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'admin-test-password', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: '', ...extraEnv,
      },
    });
    return { child, url: `http://127.0.0.1:${port}` };
  });
  await Promise.all(servers.map(({ url }) => until(() => fetch(`${url}/ready`).then((r) => r.ok, () => false), 15_000, 'server start')));
  return { urls: servers.map((s) => s.url), stop: () => servers.forEach((s) => s.child.kill()) };
}

export async function until(check, ms = 5000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export function client(url) {
  const call = async (method, path, { token, body, headers } = {}) => {
    const res = await fetch(url + path, {
      method,
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const api = {
    call,
    get: (path, token) => call('GET', path, { token }),
    post: (path, token, body = {}, headers) => call('POST', path, { token, body, headers }),
    actors: async (riders, near, extra = {}) => (await api.post('/api/eval/actors', null, { riders, restaurants: 1, customers: 2, near, rider_capacity: 2, ...extra })).body,
    order: (customer, restaurant, key = randomUUID(), body = {}) => api.post('/api/orders', customer.token,
      { restaurant_id: restaurant.id, items: [{ name: 'Masala Dosa', quantity: 2 }], ...body }, { 'Idempotency-Key': key }),
    webhook: (event, { secret = SECRET, t = Math.floor(Date.now() / 1000), header } = {}) => {
      const raw = JSON.stringify(event);
      const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
      return api.post('/api/payments/webhook', null, raw, { 'X-Signature': header ?? `t=${t},v1=${v1}` });
    },
    paid: (order, id = randomUUID()) => ({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } }),
    status: (order, who, status) => api.post(`/api/orders/${order.id}/status`, who.token, { status }),
    ping: (rider, lat, lng) => api.post(`/api/riders/${rider.id}/location`, rider.token, { lat, lng }),
    offers: async (rider) => (await api.get(`/api/riders/${rider.id}/offers`, rider.token)).body.offers,
    accept: (rider, offerId) => api.post(`/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token),
    /** Create, pay and cook an order. */
    readyOrder: async (customer, restaurant, body) => {
      const { body: order } = await api.order(customer, restaurant, undefined, body);
      await api.webhook(api.paid(order));
      await api.status(order, restaurant, 'READY');
      return order;
    },
    offerFor: (rider, order, ms = 5000) => until(async () => (await api.offers(rider)).find((o) => o.order_id === order.id), ms, 'offer'),
  };
  return api;
}

/** Each test works in its own random place, so riders and leftover orders of other tests or runs are out of range. */
export const newCity = () => ({ lat: -50 + Math.random() * 100, lng: -170 + Math.random() * 340 });
