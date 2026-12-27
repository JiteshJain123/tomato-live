import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { forbidden, unauthorized } from './errors.js';

const scryptAsync = promisify(scrypt);

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  return timingSafeEqual(await scryptAsync(password, salt, 32), hash);
}

export const signToken = (user) =>
  jwt.sign({ role: user.role }, config.jwtSecret, { subject: user.id, expiresIn: '24h', algorithm: 'HS256' });

function authenticate(token) {
  if (!token) throw unauthorized('Missing bearer token');
  try {
    const claims = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    return { id: claims.sub, role: claims.role };
  } catch {
    throw unauthorized('Invalid or expired token');
  }
}

/** Require a valid token and, when roles are given, one of those roles. */
export const requireAuth = (...roles) => (req, _res, next) => {
  const [scheme, token] = (req.get('authorization') ?? '').split(' ');
  req.user = authenticate(scheme?.toLowerCase() === 'bearer' ? token : undefined);
  if (roles.length && !roles.includes(req.user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
  next();
};

/** Browsers' EventSource cannot set headers, so the tracking stream also accepts ?token=. */
export const requireStreamAuth = (req, res, next) => {
  if (!req.get('authorization') && typeof req.query.token === 'string') {
    req.user = authenticate(req.query.token);
    return next();
  }
  return requireAuth()(req, res, next);
};
