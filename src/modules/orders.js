import { createHash, randomUUID } from 'node:crypto';
import { query, tx } from '../db.js';
import { publish } from '../redis.js';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../errors.js';
import { MAX_AMOUNT } from '../schemas.js';
import { etaFields, etaSeconds } from './eta.js';
import { riderPosition } from './locations.js';
import { enqueueDispatch, nudgeWaitingOrders, wakeDispatcher } from './dispatch.js';

/** The whole state machine: from -> to -> roles allowed to do it. Anything absent is illegal. */
const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

const TIMESTAMP = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

export const canView = (user, order) =>
  user.role === 'admin' || [order.customer_id, order.restaurant_id, order.rider_id].includes(user.id);

export async function loadOrder(id, user) {
  const { rows: [order] } = await query('SELECT * FROM orders WHERE id = $1', [id]);
  if (!order) throw notFound('Order');
  if (user && !canView(user, order)) throw forbidden('This order belongs to someone else');
  return order;
}

export async function lockOrder(client, id) {
  const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
  if (!order) throw notFound('Order');
  return order;
}

export const addEvent = (client, orderId, type, actorId, data) =>
  client.query('INSERT INTO order_events (order_id, type, actor_id, data) VALUES ($1,$2,$3,$4)', [orderId, type, actorId, data]);

export const announce = (order, type) => publish(`order:${order.id}`, { type, order_id: order.id });

/** Public JSON for an order. */
export function orderJson(o, riderPos = null) {
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    drop: { lat: o.drop_lat, lng: o.drop_lng, address: o.drop_address },
    rider_location: riderPos,
    ...etaFields(o, riderPos),
    promised_at: o.promised_at,
    placed_at: o.placed_at,
    accepted_at: o.accepted_at,
    ready_at: o.ready_at,
    assigned_at: o.assigned_at,
    picked_up_at: o.picked_up_at,
    delivered_at: o.delivered_at,
    cancelled_at: o.cancelled_at,
    cancel_reason: o.cancel_reason,
  };
}

const isActive = (o) => o.status === 'READY' || o.status === 'PICKED_UP';
export const orderView = async (o) => orderJson(o, isActive(o) ? await riderPosition(o.rider_id) : null);

/** Menu price wins. Items that are not on the menu must carry a price. */
async function priceItems(restaurantId, items) {
  const { rows: menu } = await query('SELECT id, name, price FROM menu_items WHERE restaurant_id = $1', [restaurantId]);
  const byId = new Map(menu.map((m) => [m.id, m]));
  const byName = new Map(menu.map((m) => [m.name.toLowerCase(), m]));
  let paise = 0; // integers, so 0.1 + 0.2 never reaches the bill
  const lines = items.map((item, i) => {
    const match = byId.get(item.menu_item_id) ?? byName.get(item.name?.toLowerCase());
    const price = match ? Number(match.price) : item.price;
    if (!price) throw badRequest('Item is not on the menu and has no price', [{ field: `items.${i}`, message: 'Unknown menu item' }]);
    paise += Math.round(price * 100) * item.quantity;
    return { menu_item_id: match?.id ?? null, name: match?.name ?? item.name ?? item.menu_item_id, quantity: item.quantity, price };
  });
  if (paise / 100 > MAX_AMOUNT) throw badRequest('Order total is too large', [{ field: 'items', message: `Total must be at most ${MAX_AMOUNT}` }]);
  return { lines, total: paise / 100 };
}

/** Returns { order, created }. The same key always yields the same order. */
export async function createOrder(customerId, key, body) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const { rows: people } = await query('SELECT id, role, lat, lng FROM users WHERE id = ANY($1)', [[customerId, body.restaurant_id]]);
  const restaurant = people.find((p) => p.id === body.restaurant_id && p.role === 'restaurant');
  if (!restaurant) throw notFound('Restaurant');
  const home = people.find((p) => p.id === customerId);
  const drop = body.drop ?? (home?.lat != null ? { lat: home.lat, lng: home.lng } : null);
  if (!drop) throw badRequest('Delivery location is required', [{ field: 'drop', message: 'Send drop: { lat, lng }' }]);
  const { lines, total } = await priceItems(restaurant.id, body.items);

  return tx(async (c) => {
    // The UNIQUE (customer_id, idempotency_key) constraint settles races: a second
    // request with the same key waits here for the first, then inserts nothing.
    const { rows: [order] } = await c.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng,
                           drop_address, idempotency_key, request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
      [randomUUID(), customerId, restaurant.id, JSON.stringify(lines), total, restaurant.lat, restaurant.lng,
        drop.lat, drop.lng, body.drop_address ?? null, key, hash],
    );
    if (order) {
      await addEvent(c, order.id, 'PLACED', customerId, null);
      return { order, created: true };
    }
    const { rows: [existing] } = await c.query('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customerId, key]);
    if (existing.request_hash !== hash) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
    }
    return { order: existing, created: false };
  });
}

/** Move a locked order to a new status and record it. Callers have already checked the rules. */
export async function applyStatus(c, order, to, actorId, reason) {
  // ACCEPTED fixes the delivery promise; "late" is measured against it.
  const promise = to === 'ACCEPTED'
    ? new Date(Date.now() + 1000 * etaSeconds({ ...order, status: 'ACCEPTED', accepted_at: new Date() }, null))
    : order.promised_at;
  const { rows: [updated] } = await c.query(
    `UPDATE orders SET status = $2, ${TIMESTAMP[to]} = now(), promised_at = $3, cancel_reason = COALESCE($4, cancel_reason),
            payment_status = CASE WHEN $2 = 'CANCELLED' AND payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END
     WHERE id = $1 RETURNING *`,
    [order.id, to, promise, reason ?? null],
  );
  await addEvent(c, order.id, to, actorId, reason ? { reason } : null);
  return updated;
}

export async function changeStatus(id, user, to, reason) {
  let freedRider = null;
  const { order, changed } = await tx(async (c) => {
    const current = await lockOrder(c, id); // serialises every change to this order
    if (!canView(user, current)) throw forbidden('This order belongs to someone else');
    const roles = TRANSITIONS[current.status][to];
    if (current.status === to) {
      // A retry of a request that already worked is not an error.
      const doneBy = Object.values(TRANSITIONS).flatMap((t) => t[to] ?? []);
      if (doneBy.includes(user.role)) return { order: current, changed: false };
    }
    if (!roles) {
      throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${current.status} to ${to}`, {
        from: current.status, to, allowed: Object.keys(TRANSITIONS[current.status]),
      });
    }
    if (!roles.includes(user.role)) throw forbidden(`A ${user.role} cannot move an order from ${current.status} to ${to}`);
    if (to === 'ACCEPTED' && current.payment_status !== 'PAID') {
      throw conflict('PAYMENT_REQUIRED', 'The order can be accepted only after payment succeeds');
    }
    if (to === 'PICKED_UP' && !current.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');

    const updated = await applyStatus(c, current, to, user.id, reason);
    if (to === 'READY') await enqueueDispatch(c, id);
    if (to === 'DELIVERED' || to === 'CANCELLED') freedRider = await releaseRider(c, current);
    return { order: updated, changed: true };
  });

  if (changed) {
    await announce(order, 'status');
    if (to === 'READY') wakeDispatcher();
    if (freedRider) await nudgeWaitingOrders(freedRider);
  }
  return order;
}

/** Give back the slot this order was using, whether assigned or only offered. Returns the freed rider's id. */
async function releaseRider(c, order) {
  await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [order.id]);
  if (order.rider_id) {
    await c.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [order.rider_id]);
    return order.rider_id;
  }
  const { rows: [offer] } = await c.query(
    "UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id", [order.id]);
  if (offer) await c.query('UPDATE riders SET open_offers = open_offers - 1 WHERE id = $1', [offer.rider_id]);
  return offer?.rider_id ?? null;
}

/** Apply a verified payment event exactly once. */
export async function applyPayment(event) {
  const { order_id: orderId, amount } = event.data;
  const result = await tx(async (c) => {
    const order = await lockOrder(c, orderId);
    const { rowCount: isNew } = await c.query(
      `INSERT INTO payment_events (id, order_id, type, amount, outcome) VALUES ($1,$2,$3,$4,'received') ON CONFLICT (id) DO NOTHING`,
      [event.id, orderId, event.type, amount]);
    if (!isNew) return { outcome: 'duplicate', order };

    const finish = async (outcome, updated = order) => {
      await c.query('UPDATE payment_events SET outcome = $2 WHERE id = $1', [event.id, outcome]);
      return { outcome, order: updated };
    };
    if (event.type === 'payment.failed') {
      if (order.payment_status !== 'PENDING') return finish('ignored');
      const { rows: [failed] } = await c.query("UPDATE orders SET payment_status = 'FAILED' WHERE id = $1 RETURNING *", [orderId]);
      return finish('payment_failed', failed);
    }
    // Throwing rolls back the event row too, so a corrected retry can still go through.
    if (Math.round(amount * 100) !== Math.round(Number(order.total) * 100)) {
      throw new ApiError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total');
    }
    if (order.payment_status === 'PAID' || order.payment_status === 'REFUND_PENDING') return finish('already_paid');
    const cancelled = order.status === 'CANCELLED';
    const { rows: [paid] } = await c.query('UPDATE orders SET payment_status = $2 WHERE id = $1 RETURNING *',
      [orderId, cancelled ? 'REFUND_PENDING' : 'PAID']);
    await addEvent(c, orderId, 'PAID', null, { event_id: event.id });
    if (cancelled) return finish('refund_pending', paid);
    return finish('accepted', await applyStatus(c, paid, 'ACCEPTED', null));
  });
  if (result.outcome === 'accepted') await announce(result.order, 'status');
  return result;
}
