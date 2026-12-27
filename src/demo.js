import { randomUUID } from 'node:crypto';
import { hashPassword } from './auth.js';
import { tx } from './db.js';

/**
 * Public demo logins, listed in the README so reviewers can try /api/auth/login.
 * The password is public on purpose, so these are only created where the test hooks are on.
 * There is no demo admin: the admin comes from ADMIN_EMAIL and ADMIN_PASSWORD.
 */
export const DEMO_PASSWORD = 'tomato-demo-123';
const DEMO_USERS = [
  { role: 'customer', email: 'customer@demo.tomato.test', name: 'Demo Customer', lat: 19.0810, lng: 72.8840 },
  { role: 'restaurant', email: 'restaurant@demo.tomato.test', name: 'Demo Kitchen', lat: 19.0760, lng: 72.8777 },
  { role: 'rider', email: 'rider@demo.tomato.test', name: 'Demo Rider' },
];
const MENU = [['Paneer Butter Masala', 240], ['Veg Biryani', 180], ['Masala Dosa', 90]];

export async function ensureDemoUsers() {
  const hash = await hashPassword(DEMO_PASSWORD);
  await tx(async (c) => {
    for (const u of DEMO_USERS) {
      const id = randomUUID();
      const { rowCount } = await c.query(
        'INSERT INTO users (id, role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (email) DO NOTHING',
        [id, u.role, u.name, u.email, hash, u.lat, u.lng]);
      if (!rowCount) continue; // already there from an earlier boot
      if (u.role === 'rider') await c.query('INSERT INTO riders (id, capacity) VALUES ($1, 2)', [id]);
      if (u.role === 'restaurant') {
        for (const [name, price] of MENU) await c.query('INSERT INTO menu_items (id, restaurant_id, name, price) VALUES ($1,$2,$3,$4)', [randomUUID(), id, name, price]);
      }
    }
  });
}
