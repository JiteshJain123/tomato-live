import { Router, raw } from 'express';
import { badRequest } from '../errors.js';
import { webhookEvent } from '../schemas.js';
import { applyPayment } from '../modules/orders.js';
import { verifySignature } from '../modules/payments.js';

export const paymentRoutes = Router();

// The signature covers the exact bytes sent, so this route needs the raw body, not parsed JSON.
paymentRoutes.post('/webhook', raw({ type: () => true, limit: '64kb' }), async (req, res) => {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  verifySignature(req.get('x-signature'), body);

  let json;
  try { json = JSON.parse(body.toString('utf8')); } catch { throw badRequest('Webhook body is not valid JSON'); }
  if (typeof json?.type === 'string' && !['payment.succeeded', 'payment.failed'].includes(json.type)) {
    return res.json({ received: true, outcome: 'ignored' });
  }
  const { outcome, order } = await applyPayment(webhookEvent.parse(json));
  res.json({ received: true, outcome, duplicate: outcome === 'duplicate', order_id: order.id, order_status: order.status });
});
