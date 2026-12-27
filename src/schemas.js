import { z } from 'zod';

// Redis GEO only supports latitudes within the Web Mercator limits.
const lat = z.number().min(-85.05).max(85.05);
const lng = z.number().min(-180).max(180);
export const point = z.object({ lat, lng });
export const uuid = z.uuid();
export const MAX_AMOUNT = 1_000_000;

export const registerBody = z.object({
  email: z.email().max(200).transform((v) => v.toLowerCase()),
  password: z.string().min(8).max(200),
  name: z.string().trim().min(1).max(100),
  role: z.enum(['customer', 'restaurant', 'rider']),
  location: point.optional().describe('Required for restaurants. Default delivery address for customers.'),
  capacity: z.number().int().min(1).max(5).default(2).describe('Riders only'),
}).refine((b) => b.role !== 'restaurant' || b.location, { path: ['location'], message: 'Restaurants need a location' });

export const loginBody = z.object({ email: z.string().max(200).transform((v) => v.toLowerCase()), password: z.string().max(200) });

export const menuBody = z.object({ name: z.string().trim().min(1).max(100), price: z.number().min(0.01).max(100_000) });

export const orderBody = z.object({
  restaurant_id: uuid,
  items: z.array(z.object({
    menu_item_id: z.string().max(100).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    quantity: z.number().int().min(1).max(50).default(1),
    price: z.number().min(0.01).max(100_000).optional().describe('Only used when the item is not on the menu. Menu prices always win.'),
  }).refine((i) => i.menu_item_id || i.name, 'Each item needs menu_item_id or name')).min(1).max(50),
  drop: point.optional().describe('Delivery location. Defaults to the customer\'s saved address.'),
  drop_address: z.string().max(500).optional(),
});

/** Accept common spellings (restaurantId, qty, delivery_location, latitude...) before validating. */
export function normalizeOrder(body) {
  if (!body || typeof body !== 'object') return body;
  const place = body.drop ?? body.dropoff ?? body.drop_location ?? body.dropLocation ?? body.delivery_location
    ?? body.deliveryLocation ?? body.delivery_address ?? body.deliveryAddress ?? body.address ?? body.location;
  const isText = typeof place === 'string';
  return {
    restaurant_id: body.restaurant_id ?? body.restaurantId,
    items: Array.isArray(body.items) ? body.items.map((i) => (i && typeof i === 'object' ? {
      menu_item_id: i.menu_item_id ?? i.menuItemId ?? i.item_id ?? i.id,
      name: i.name,
      quantity: i.quantity ?? i.qty,
      price: i.price ?? i.unit_price ?? i.unitPrice,
    } : i)) : body.items,
    drop: isText ? undefined : place && normalizePoint(place),
    drop_address: body.drop_address ?? (isText ? place : undefined),
  };
}

export function normalizePoint(p) {
  if (!p || typeof p !== 'object') return p;
  return { lat: p.lat ?? p.latitude, lng: p.lng ?? p.lon ?? p.longitude };
}

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
export const statusBody = z.object({ status: z.enum(STATUSES), reason: z.string().max(300).optional() });

export const webhookEvent = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({ order_id: uuid, amount: z.number().positive().max(MAX_AMOUNT) }),
});

export const supportBody = z.object({
  question: z.string().trim().min(1).max(1000),
  order_id: uuid.optional(),
});

export const evalActorsBody = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(1000).default(0),
  near: point.default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});
