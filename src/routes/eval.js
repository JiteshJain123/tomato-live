import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { signToken } from '../auth.js';
import { tx } from '../db.js';
import { seedPositions } from '../modules/locations.js';
import { evalActorsBody, normalizePoint } from '../schemas.js';

/** Test hook. Mounted only when EVAL_ENABLED=true, because it hands out tokens without a login. */
export const evalRoutes = Router();

const MENU = [['Paneer Butter Masala', 240], ['Veg Biryani', 180], ['Masala Dosa', 90]];

// A random point up to `km` away (one degree of latitude is about 111 km).
function scatter({ lat, lng }, km) {
  const distance = km * Math.sqrt(Math.random());
  const angle = Math.random() * 2 * Math.PI;
  return {
    lat: lat + (distance * Math.cos(angle)) / 111,
    lng: lng + (distance * Math.sin(angle)) / (111 * Math.cos((lat * Math.PI) / 180)),
  };
}

evalRoutes.post('/actors', async (req, res) => {
  const b = evalActorsBody.parse({ ...req.body, near: req.body?.near && normalizePoint(req.body.near) });
  const make = (role, n, place) => Array.from({ length: n }, (_, i) => ({ id: randomUUID(), role, name: `Eval ${role} ${i + 1}`, ...place() }));
  // Restaurants sit exactly at `near`, so a test can reason about which rider is closest.
  const restaurants = make('restaurant', b.restaurants, () => b.near);
  const customers = make('customer', b.customers, () => scatter(b.near, 3));
  const riders = make('rider', b.riders, () => scatter(b.near, 2));
  const all = [...restaurants, ...customers, ...riders];

  await tx(async (c) => {
    const col = (key) => all.map((u) => u[key]);
    await c.query(
      'INSERT INTO users (id, role, name, lat, lng) SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::float8[], $5::float8[])',
      [col('id'), col('role'), col('name'), col('lat'), col('lng')]);
    await c.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [riders.map((r) => r.id), b.rider_capacity]);
    const menu = restaurants.flatMap((r) => MENU.map(([name, price]) => ({ id: randomUUID(), r: r.id, name, price })));
    await c.query(
      'INSERT INTO menu_items (id, restaurant_id, name, price) SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::numeric[])',
      [menu.map((m) => m.id), menu.map((m) => m.r), menu.map((m) => m.name), menu.map((m) => m.price)]);
  });
  await seedPositions(riders);

  const actor = (u) => ({ id: u.id, token: signToken(u) });
  res.json({
    riders: riders.map((r) => ({ ...actor(r), capacity: b.rider_capacity })),
    restaurants: restaurants.map(actor),
    customers: customers.map(actor),
  });
});
