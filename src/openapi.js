import { z } from 'zod';
import * as s from './schemas.js';

// Request bodies come from the same zod schemas that validate requests, so docs cannot drift.
const body = (schema) => ({ required: true, content: { 'application/json': { schema: strip(z.toJSONSchema(schema, { io: 'input' })) } } });
const strip = ({ $schema, ...rest }) => rest;

const auth = [{ bearer: [] }];
const ok = (description) => ({ description });
const ERRORS = {
  400: 'Validation failed', 401: 'Missing or invalid credentials', 403: 'Not allowed', 404: 'Not found',
  409: 'Conflicts with the current state', 422: 'Amount does not match', 429: 'Rate limited',
};
const responses = (success, ...codes) => ({
  ...success,
  ...Object.fromEntries(codes.map((c) => [c, { description: ERRORS[c], content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }])),
});
const pathId = (name, what) => ({ name, in: 'path', required: true, schema: { type: 'string', format: 'uuid' }, description: what });
const orderId = pathId('id', 'Order id');
const riderId = pathId('id', 'Rider id (must be the signed-in rider)');
const offerId = pathId('offerId', 'Offer id');
const order = (description) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } });

const num = { type: 'number' };
const str = { type: 'string' };
const time = { type: ['string', 'null'], format: 'date-time' };
const place = { type: ['object', 'null'], properties: { lat: num, lng: num } };

export const openapi = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Live',
    version: '1.0.0',
    description: 'Order dispatch and live tracking. Flow: create order, payment webhook (moves it to ACCEPTED), restaurant marks READY, '
      + 'nearest rider gets an offer for 30 seconds, rider accepts, PICKED_UP, DELIVERED.',
  },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'object', properties: { code: str, message: str, details: {}, request_id: str } } } },
      Order: {
        type: 'object',
        properties: {
          id: str, status: { type: 'string', enum: s.STATUSES }, total: num,
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED', 'REFUND_PENDING'] },
          customer_id: str, restaurant_id: str, rider_id: { type: ['string', 'null'] },
          items: { type: 'array', items: { type: 'object' } }, pickup: place, drop: place, rider_location: place,
          eta_seconds: { type: ['number', 'null'] }, eta_minutes: { type: ['number', 'null'] }, eta_at: time, promised_at: time,
          placed_at: time, accepted_at: time, ready_at: time, assigned_at: time, picked_up_at: time, delivered_at: time, cancelled_at: time,
        },
      },
    },
  },
  paths: {
    '/api/auth/register': { post: { tags: ['Auth'], summary: 'Create an account', requestBody: body(s.registerBody), responses: responses({ 201: ok('User and token') }, 400, 409, 429) } },
    '/api/auth/login': { post: { tags: ['Auth'], summary: 'Get a token', requestBody: body(s.loginBody), responses: responses({ 200: ok('User and token') }, 400, 401, 429) } },
    '/api/restaurants': { get: { tags: ['Restaurants'], summary: 'List restaurants', responses: { 200: ok('Restaurants') } } },
    '/api/restaurants/{id}/menu': { get: { tags: ['Restaurants'], summary: 'Menu', parameters: [pathId('id', 'Restaurant id')], responses: responses({ 200: ok('Menu items') }, 404) } },
    '/api/restaurants/menu': { post: { tags: ['Restaurants'], summary: 'Add an item to your menu (restaurant)', security: auth, requestBody: body(s.menuBody), responses: responses({ 201: ok('Item') }, 400, 401, 403) } },
    '/api/orders': {
      post: {
        tags: ['Orders'], summary: 'Create an order (customer)', security: auth, requestBody: body(s.orderBody),
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: str, description: 'Same key and body: the original order comes back with 200. Same key, other body: 409.' }],
        responses: responses({ 201: order('Created'), 200: order('Replay of an earlier request') }, 400, 401, 403, 404, 409, 429),
      },
      get: { tags: ['Orders'], summary: 'Your 50 latest orders', security: auth, responses: responses({ 200: ok('Orders') }, 401) },
    },
    '/api/orders/{id}': { get: { tags: ['Orders'], summary: 'Get an order', security: auth, parameters: [orderId], responses: responses({ 200: order('Order') }, 401, 403, 404) } },
    '/api/orders/{id}/events': { get: { tags: ['Orders'], summary: 'Audit trail', security: auth, parameters: [orderId], responses: responses({ 200: ok('Events') }, 401, 403, 404) } },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'], summary: 'Change status', security: auth, parameters: [orderId], requestBody: body(s.statusBody),
        description: 'PLACED to ACCEPTED (restaurant, after payment), ACCEPTED to READY (restaurant), READY to PICKED_UP and PICKED_UP to DELIVERED (assigned rider). '
          + 'Cancel: customer until READY, restaurant until PICKED_UP. Admin may do any legal transition.',
        responses: responses({ 200: order('Updated order') }, 400, 401, 403, 404, 409),
      },
    },
    '/api/orders/{id}/pay': { post: { tags: ['Payments'], summary: 'Ask the mock provider to pay (customer)', security: auth, parameters: [orderId], responses: responses({ 202: ok('Submitted') }, 401, 403, 404, 409) } },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'], summary: 'Live tracking (Server-Sent Events)', security: auth,
        description: 'Events: snapshot, status, location, eta, end. Each data line is JSON with status, rider_location and eta_seconds. Browsers using EventSource can pass ?token=.',
        parameters: [orderId, { name: 'token', in: 'query', schema: str }],
        responses: responses({ 200: { description: 'Event stream', content: { 'text/event-stream': { schema: str } } } }, 401, 403, 404),
      },
    },
    '/api/riders/{id}': { get: { tags: ['Riders'], summary: 'Load, online flag and position', security: auth, parameters: [riderId], responses: responses({ 200: ok('Rider') }, 401, 403, 404) } },
    '/api/riders/{id}/location': { post: { tags: ['Riders'], summary: 'Location ping, every 5 seconds', security: auth, parameters: [riderId], requestBody: body(s.point), responses: responses({ 200: ok('Stored') }, 400, 401, 403) } },
    '/api/riders/{id}/offers': { get: { tags: ['Riders'], summary: 'Offers waiting for an answer', security: auth, parameters: [riderId], responses: responses({ 200: ok('Offers') }, 401, 403) } },
    '/api/riders/{id}/offers/{offerId}/accept': { post: { tags: ['Riders'], summary: 'Accept an offer within 30 seconds', security: auth, parameters: [riderId, offerId], responses: responses({ 200: ok('Assigned') }, 401, 403, 404, 409) } },
    '/api/riders/{id}/offers/{offerId}/decline': { post: { tags: ['Riders'], summary: 'Decline an offer', security: auth, parameters: [riderId, offerId], responses: responses({ 200: ok('Declined') }, 401, 403, 404, 409) } },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'], summary: 'Signed provider webhook', requestBody: body(s.webhookEvent),
        parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: str, description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. Valid for 5 minutes.' }],
        responses: responses({ 200: ok('Processed, or a duplicate that changed nothing') }, 400, 401, 404, 422),
      },
    },
    '/api/support/ask': { post: { tags: ['Support'], summary: 'Ask about an order', security: auth, requestBody: body(s.supportBody), responses: responses({ 200: ok('Answer with the facts behind it') }, 400, 401, 403, 404, 429) } },
    '/api/ops/delays': { get: { tags: ['Ops'], summary: 'Late orders classified by reason (admin)', security: auth, responses: responses({ 200: ok('Report') }, 401, 403) } },
    '/api/ops/surge': { get: { tags: ['Ops'], summary: 'Current demand vs free rider slots (admin)', security: auth, responses: responses({ 200: ok('Surge') }, 401, 403) } },
    '/api/eval/actors': { post: { tags: ['Eval'], summary: 'Create test actors (only when EVAL_ENABLED=true)', requestBody: body(s.evalActorsBody), responses: responses({ 200: ok('Actors with tokens') }, 400) } },
  },
};
