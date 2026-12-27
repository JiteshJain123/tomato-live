import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { client, newCity, startServers, until } from './helpers.js';

let servers, api, api2;
before(async () => { servers = await startServers([4121, 4122]); [api, api2] = servers.urls.map(client); });
after(() => servers.stop());

async function track(url, order, token) {
  const events = [];
  const res = await fetch(`${url}/api/orders/${order.id}/track`, { headers: { Authorization: `Bearer ${token}` } });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const state = { events, ended: false };
  (async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop();
      for (const b of blocks) {
        const data = b.split('\n').find((l) => l.startsWith('data: '));
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
    state.ended = true;
  })().catch(() => {});
  state.next = (match, what) => until(() => events.find(match), 5000, what);
  return state;
}

test('a customer sees every status, the rider moving and a falling ETA, across servers', async () => {
  const near = newCity();
  const { customers: [c, stranger], restaurants: [r], riders: [rider] } = await api.actors(1, near);
  const { body: order } = await api.order(c, r, undefined, { drop: { lat: near.lat + 0.03, lng: near.lng } });
  assert.equal((await api.get(`/api/orders/${order.id}/track`, stranger.token)).status, 403);
  assert.equal((await api.get(`/api/orders/${order.id}/track`)).status, 401);

  const stream = await track(servers.urls[0], order, c.token); // watch on server 1, act on server 2
  await stream.next((e) => e.type === 'snapshot' && e.status === 'PLACED', 'snapshot');
  await api2.webhook(api.paid(order));
  await stream.next((e) => e.status === 'ACCEPTED', 'accepted');
  await api2.ping(rider, near.lat - 0.01, near.lng);
  await api2.status(order, r, 'READY');
  await stream.next((e) => e.status === 'READY', 'ready');
  await api2.accept(rider, (await api2.offerFor(rider, order)).offer_id);
  await stream.next((e) => e.rider_id === rider.id, 'assignment');
  await api2.status(order, rider, 'PICKED_UP');
  await stream.next((e) => e.status === 'PICKED_UP', 'picked up');

  for (let i = 0; i < 4; i++) {
    const lat = near.lat + i * 0.01;
    await api2.ping(rider, lat, near.lng);
    await stream.next((e) => e.type === 'location' && Math.abs(e.lat - lat) < 1e-4, `location ${i}`);
  }
  const etas = stream.events.filter((e) => e.type === 'location' && e.status === 'PICKED_UP').map((e) => e.eta_seconds);
  assert.equal(etas.length, 4);
  assert.ok(etas.every((v, i) => i === 0 || v < etas[i - 1]), `ETA should fall: ${etas}`);

  await api2.status(order, rider, 'DELIVERED');
  await stream.next((e) => e.type === 'end' && e.status === 'DELIVERED', 'end');
  await until(() => stream.ended, 2000, 'stream close');
});
