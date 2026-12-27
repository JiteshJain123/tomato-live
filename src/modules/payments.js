import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { ApiError } from '../errors.js';

const hmac = (t, raw) => createHmac('sha256', config.webhookSecret).update(`${t}.`).update(raw).digest();

export const signPayload = (raw, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${hmac(t, raw).toString('hex')}`;

const reject = (message) => new ApiError(401, 'INVALID_SIGNATURE', message);

/** Header format: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")> */
export function verifySignature(header, raw, now = Date.now()) {
  const parts = Object.fromEntries((header ?? '').split(',').map((p) => p.trim().split('=')));
  if (!/^\d{1,12}$/.test(parts.t ?? '') || !/^[0-9a-f]{64}$/i.test(parts.v1 ?? '')) throw reject('X-Signature header is missing or malformed');
  // Compare in constant time, so response timing reveals nothing about the right signature.
  if (!timingSafeEqual(hmac(parts.t, raw), Buffer.from(parts.v1, 'hex'))) throw reject('Signature does not match');
  // The timestamp is signed too, so an old captured request cannot be given a new time.
  if (Math.abs(now / 1000 - Number(parts.t)) > config.webhookToleranceSeconds) throw reject('Signature timestamp is outside the allowed window');
}

/** The mock provider: signs an event and delivers it over HTTP, like a real provider would. */
export async function sendMockPayment(order) {
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: Number(order.total) } });
  const res = await fetch(`http://127.0.0.1:${config.port}/api/payments/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature': signPayload(raw) }, body: raw,
  });
  if (!res.ok) throw new ApiError(502, 'PAYMENT_PROVIDER_ERROR', 'The mock payment provider could not deliver its webhook');
}
