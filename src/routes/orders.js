import { Router } from 'express';
import { config } from '../config.js';
import { requireAuth, requireStreamAuth } from '../auth.js';
import { query } from '../db.js';
import { badRequest, conflict, forbidden } from '../errors.js';
import { rateLimit } from '../ratelimit.js';
import { normalizeOrder, orderBody, statusBody, uuid } from '../schemas.js';
import { changeStatus, createOrder, loadOrder, orderView } from '../modules/orders.js';
import { sendMockPayment } from '../modules/payments.js';
import { streamOrder } from '../modules/tracking.js';

export const orderRoutes = Router();
const writes = rateLimit('write', config.rateLimit.writesPerMinute);

orderRoutes.param('id', (_req, _res, next, id) => { uuid.parse(id, { path: ['id'] }); next(); });

orderRoutes.post('/', requireAuth('customer'), writes, async (req, res) => {
  const key = req.get('idempotency-key')?.trim();
  if (!key || key.length > 200) throw badRequest('Idempotency-Key header is required (1 to 200 characters)', [{ field: 'Idempotency-Key', message: 'Required' }]);
  const { order, created } = await createOrder(req.user.id, key, orderBody.parse(normalizeOrder(req.body)));
  if (!created) res.set('Idempotent-Replayed', 'true');
  res.status(created ? 201 : 200).json(await orderView(order));
});

orderRoutes.get('/', requireAuth(), async (req, res) => {
  const { rows } = req.user.role === 'admin'
    ? await query('SELECT * FROM orders ORDER BY placed_at DESC LIMIT 50')
    : await query(`SELECT * FROM orders WHERE ${req.user.role}_id = $1 ORDER BY placed_at DESC LIMIT 50`, [req.user.id]);
  res.json({ orders: await Promise.all(rows.map(orderView)) });
});

orderRoutes.get('/:id', requireAuth(), async (req, res) => {
  res.json(await orderView(await loadOrder(req.params.id, req.user)));
});

orderRoutes.get('/:id/events', requireAuth(), async (req, res) => {
  await loadOrder(req.params.id, req.user);
  const { rows } = await query('SELECT type, actor_id, data, at FROM order_events WHERE order_id = $1 ORDER BY id', [req.params.id]);
  res.json({ events: rows });
});

orderRoutes.post('/:id/status', requireAuth(), writes, async (req, res) => {
  const body = { ...req.body };
  if (typeof body.status === 'string') body.status = body.status.toUpperCase().replace('CANCELED', 'CANCELLED');
  const { status, reason } = statusBody.parse(body);
  res.json(await orderView(await changeStatus(req.params.id, req.user, status, reason)));
});

/** Demo helper: asks the mock payment provider to charge this order. It answers with a signed webhook. */
orderRoutes.post('/:id/pay', requireAuth('customer'), writes, async (req, res) => {
  const order = await loadOrder(req.params.id, req.user);
  if (order.customer_id !== req.user.id) throw forbidden('This order belongs to someone else');
  if (order.status !== 'PLACED') throw conflict('NOT_PAYABLE', `The order is already ${order.status}`);
  await sendMockPayment(order);
  res.status(202).json({ message: 'Payment submitted. The order is accepted when the webhook arrives.' });
});

orderRoutes.get('/:id/track', requireStreamAuth, (req, res) => streamOrder(req, res, req.params.id));
