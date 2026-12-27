import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { config } from '../config.js';
import { requireAuth } from '../auth.js';
import { query } from '../db.js';
import { notFound } from '../errors.js';
import { rateLimit } from '../ratelimit.js';
import { menuBody, supportBody, uuid } from '../schemas.js';
import { delayReport } from '../modules/delays.js';
import { surge } from '../modules/dispatch.js';
import { askSupport } from '../modules/support.js';

export const supportRoutes = Router();
supportRoutes.post('/ask', requireAuth(), rateLimit('support', config.rateLimit.supportPerMinute), async (req, res) => {
  const b = req.body ?? {};
  res.json(await askSupport(req.user, supportBody.parse({ question: b.question ?? b.message ?? b.query, order_id: b.order_id ?? b.orderId })));
});

export const opsRoutes = Router();
opsRoutes.use(requireAuth('admin'));
opsRoutes.get('/delays', async (_req, res) => res.json(await delayReport()));
opsRoutes.get('/surge', async (_req, res) => res.json(await surge()));

export const restaurantRoutes = Router();
restaurantRoutes.get('/', async (_req, res) => {
  const { rows } = await query("SELECT id, name, lat, lng FROM users WHERE role = 'restaurant' ORDER BY created_at DESC LIMIT 100");
  res.json({ restaurants: rows });
});
restaurantRoutes.get('/:id/menu', async (req, res) => {
  const id = uuid.parse(req.params.id, { path: ['id'] });
  const { rowCount } = await query("SELECT 1 FROM users WHERE id = $1 AND role = 'restaurant'", [id]);
  if (!rowCount) throw notFound('Restaurant');
  const { rows } = await query('SELECT id, name, price::float FROM menu_items WHERE restaurant_id = $1 ORDER BY name', [id]);
  res.json({ items: rows });
});
restaurantRoutes.post('/menu', requireAuth('restaurant'), async (req, res) => {
  const { name, price } = menuBody.parse(req.body);
  const id = randomUUID();
  await query('INSERT INTO menu_items (id, restaurant_id, name, price) VALUES ($1,$2,$3,$4)', [id, req.user.id, name, price]);
  res.status(201).json({ id, name, price });
});
