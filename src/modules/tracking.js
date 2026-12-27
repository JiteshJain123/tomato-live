import { subscribe } from '../redis.js';
import { loadOrder } from './orders.js';
import { riderPosition } from './locations.js';
import { etaFields } from './eta.js';

const REFRESH_MS = 15_000;
const isFinal = (order) => order.status === 'DELIVERED' || order.status === 'CANCELLED';

/**
 * Stream an order over Server-Sent Events.
 *   snapshot  sent once on connect
 *   status    the order changed (new status, or a rider was assigned)
 *   location  the rider moved
 *   eta       periodic refresh, which also repairs any message lost in pub/sub
 *   end       the order is finished; the server then closes the stream
 */
export async function streamOrder(req, res, id) {
  let order = await loadOrder(id, req.user); // 404 / 403 go out as normal JSON errors
  let position = null;
  let stopRider = null;
  let riderId = null;
  let closed = false;
  let queue = Promise.resolve();

  const send = (type) => {
    if (closed) return;
    const active = order.status === 'READY' || order.status === 'PICKED_UP';
    const data = {
      type,
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id,
      rider_location: active ? position : null,
      ...(type === 'location' && { lat: position.lat, lng: position.lng }),
      ...etaFields(order, position),
      at: new Date().toISOString(),
    };
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const followRider = async () => {
    const wanted = isFinal(order) ? null : order.rider_id;
    if (wanted === riderId) return;
    stopRider?.();
    stopRider = null;
    riderId = wanted;
    if (!wanted) return;
    const stop = await subscribe(`rider:${wanted}`, (p) => {
      position = p;
      send('location');
    });
    if (closed) return stop();
    stopRider = stop;
    position = (await riderPosition(wanted)) ?? position;
  };

  const refresh = async (type) => {
    if (closed) return;
    const before = order;
    order = await loadOrder(id);
    await followRider();
    const changed = before.status !== order.status || before.rider_id !== order.rider_id;
    send(changed ? 'status' : type);
    if (isFinal(order)) {
      send('end');
      close();
      res.end();
    }
  };
  // One refresh at a time, so events reach the client in order.
  const enqueue = (type) => {
    queue = queue.then(() => refresh(type)).catch((err) => console.error('tracking refresh failed', err.message));
  };

  let stopOrder = null;
  let timer = null;
  const close = () => {
    closed = true;
    clearInterval(timer);
    stopOrder?.();
    stopRider?.();
  };

  res.on('close', close);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // tell proxies not to buffer
  });
  res.write('retry: 3000\n\n');

  // Subscribe first, read second: a change in between is then delivered, not missed.
  stopOrder = await subscribe(`order:${id}`, () => enqueue('status'));
  if (closed) return stopOrder();
  queue = queue.then(() => refresh('snapshot')).catch((err) => {
    console.error('tracking snapshot failed', err.message);
    close();
    res.end();
  });
  timer = setInterval(() => enqueue('eta'), REFRESH_MS);
}
