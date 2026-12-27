import { Router } from 'express';
import { config } from '../config.js';
import { requireAuth } from '../auth.js';
import { query } from '../db.js';
import { forbidden, notFound } from '../errors.js';
import { rateLimit } from '../ratelimit.js';
import { normalizePoint, point, uuid } from '../schemas.js';
import { acceptOffer, declineOffer, nudgeWaitingOrders, pendingOffers } from '../modules/dispatch.js';
import { recordPing, riderPosition } from '../modules/locations.js';
import { orderView } from '../modules/orders.js';

export const riderRoutes = Router();
const writes = rateLimit('write', config.rateLimit.writesPerMinute);
const ownRider = [requireAuth('rider'), (req, _res, next) => {
  if (req.params.id !== req.user.id) throw forbidden('You can only act as yourself');
  next();
}];

riderRoutes.param('id', (_req, _res, next, id) => { uuid.parse(id, { path: ['id'] }); next(); });
riderRoutes.param('offerId', (_req, _res, next, id) => { uuid.parse(id, { path: ['offerId'] }); next(); });

// The hot path: no database, no rate-limit round trip, one Redis pipeline.
riderRoutes.post('/:id/location', ownRider, async (req, res) => {
  const cameOnline = await recordPing(req.user.id, point.parse(normalizePoint(req.body)));
  if (cameOnline) await nudgeWaitingOrders(req.user.id);
  res.json({ ok: true });
});

riderRoutes.get('/:id/offers', ownRider, async (req, res) => {
  res.json({ offers: await pendingOffers(req.user.id) });
});

riderRoutes.post('/:id/offers/:offerId/accept', ownRider, writes, async (req, res) => {
  const { offer, order } = await acceptOffer(req.user.id, req.params.offerId);
  res.json({ offer_id: offer.id, order_id: order.id, status: 'ACCEPTED', order: await orderView(order) });
});

riderRoutes.post('/:id/offers/:offerId/decline', ownRider, writes, async (req, res) => {
  const offer = await declineOffer(req.user.id, req.params.offerId);
  res.json({ offer_id: offer.id, order_id: offer.order_id, status: 'DECLINED' });
});

riderRoutes.get('/:id', requireAuth('rider', 'admin'), async (req, res) => {
  if (req.user.role === 'rider' && req.params.id !== req.user.id) throw forbidden('You can only view yourself');
  const { rows: [rider] } = await query('SELECT id, capacity, active_orders, open_offers FROM riders WHERE id = $1', [req.params.id]);
  if (!rider) throw notFound('Rider');
  const location = await riderPosition(rider.id);
  const online = Boolean(location) && Date.now() - new Date(location.at).getTime() <= config.riderOfflineSeconds * 1000;
  res.json({ ...rider, online, location });
});
