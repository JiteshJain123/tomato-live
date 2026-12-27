import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { config } from './config.js';
import { query } from './db.js';
import { redis } from './redis.js';
import { errorHandler, notFound } from './errors.js';
import { openapi } from './openapi.js';
import { authRoutes } from './routes/auth.js';
import { evalRoutes } from './routes/eval.js';
import { opsRoutes, restaurantRoutes, supportRoutes } from './routes/misc.js';
import { orderRoutes } from './routes/orders.js';
import { paymentRoutes } from './routes/payments.js';
import { riderRoutes } from './routes/riders.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    req.id = randomUUID();
    res.set({ 'X-Request-Id': req.id, 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': '*' });
    if (req.method === 'OPTIONS') {
      res.set({ 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Idempotency-Key' });
      return res.sendStatus(204);
    }
    next();
  });

  const folder = (path) => express.static(fileURLToPath(new URL(path, import.meta.url)));
  app.use(folder('../public/')); // the website
  app.use('/vendor/leaflet', folder('../node_modules/leaflet/dist/'));
  app.use('/vendor/font', folder('../node_modules/@fontsource-variable/bricolage-grotesque/files/'));
  app.get('/health', (_req, res) => res.json({ ok: true })); // no database call: safe for uptime pings
  app.get('/ready', async (_req, res) => {
    await Promise.all([query('SELECT 1'), redis.ping()]);
    res.json({ ok: true });
  });
  app.get('/openapi.json', (_req, res) => res.json(openapi));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: 'Tomato Live API' }));

  app.use('/api/payments', paymentRoutes); // before the JSON parser: it needs the raw body
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api/restaurants', restaurantRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/riders', riderRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/ops', opsRoutes);
  if (config.evalEnabled) app.use('/api/eval', evalRoutes);

  app.use((_req, _res) => { throw notFound('Route'); });
  app.use(errorHandler);
  return app;
}
