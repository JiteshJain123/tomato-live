import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { config } from '../config.js';
import { hashPassword, signToken, verifyPassword } from '../auth.js';
import { query, tx } from '../db.js';
import { conflict, unauthorized } from '../errors.js';
import { rateLimit } from '../ratelimit.js';
import { loginBody, registerBody } from '../schemas.js';

export const authRoutes = Router();
const limit = rateLimit('auth', config.rateLimit.authPerMinute);

authRoutes.post('/register', limit, async (req, res) => {
  const b = registerBody.parse(req.body);
  const user = { id: randomUUID(), role: b.role, name: b.name };
  const hash = await hashPassword(b.password);
  await tx(async (c) => {
    const { rowCount } = await c.query(
      `INSERT INTO users (id, role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (email) DO NOTHING`,
      [user.id, b.role, b.name, b.email, hash, b.location?.lat, b.location?.lng]);
    if (!rowCount) throw conflict('EMAIL_TAKEN', 'This email is already registered');
    if (b.role === 'rider') await c.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [user.id, b.capacity]);
  });
  res.status(201).json({ user, token: signToken(user) });
});

authRoutes.post('/login', limit, async (req, res) => {
  const { email, password } = loginBody.parse(req.body);
  const { rows: [row] } = await query('SELECT id, role, name, password_hash FROM users WHERE email = $1', [email]);
  if (!row || !(await verifyPassword(password, row.password_hash))) throw unauthorized('Wrong email or password');
  const user = { id: row.id, role: row.role, name: row.name };
  res.json({ user, token: signToken(user) });
});

/** The only way to get an admin: environment variables read at boot. */
export async function ensureAdmin() {
  const { email, password } = config.admin;
  if (!email || !password) return;
  await query(
    `INSERT INTO users (id, role, name, email, password_hash) VALUES ($1,'admin','Admin',$2,$3)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`,
    [randomUUID(), email.toLowerCase(), await hashPassword(password)]);
}
