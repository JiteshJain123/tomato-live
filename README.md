# Tomato Live

Order dispatch and live tracking backend. When food is ready, the nearest free rider gets an offer within about a second.

**Live:** https://tomato-live-ox39.onrender.com (free server: the first visit after a quiet spell can take about a minute)  
**API docs:** https://tomato-live-ox39.onrender.com/docs  
**GitHub:** https://github.com/JiteshJain123/tomato-live
No order goes to two riders, no rider is loaded past capacity, and customers watch the rider move with a live ETA.

- Website: `/` (a demo client of the API: order food and watch the rider live; needs `EVAL_ENABLED=true`)
- API docs: `/docs` (OpenAPI JSON at `/openapi.json`)
- Design and trade-offs: [ARCHITECTURE.md](ARCHITECTURE.md)

**Stack:** Node.js 22, Express 5, Postgres 17 (source of truth and job queue), Redis 7 (rider positions, pub/sub, rate limits), Claude (support answers, optional).

## Run it

```sh
docker compose up --build        # http://localhost:3000
```

For development:

```sh
cp .env.example .env
docker compose up -d postgres redis
npm install
npm run dev
```

The schema is applied on boot.

## The flow

| Step | Call | Who |
|---|---|---|
| 1 | `POST /api/orders` with `Idempotency-Key` → `PLACED` | customer |
| 2 | `POST /api/payments/webhook`, signed → `ACCEPTED` | payment provider |
| 3 | `POST /api/orders/:id/status` `{"status":"READY"}` → queued for dispatch | restaurant |
| 4 | `GET /api/riders/:id/offers`, then `POST /api/riders/:id/offers/:offerId/accept` within 30 s | rider |
| 5 | `POST /api/orders/:id/status` `PICKED_UP`, then `DELIVERED` | assigned rider |
| any time | `GET /api/orders/:id/track` | customer |

A successful payment accepts the order automatically. A restaurant that also sends `ACCEPTED` gets a harmless 200; sending it before payment gets `409 PAYMENT_REQUIRED`.
To pay without signing anything yourself, call `POST /api/orders/:id/pay`: the built-in mock provider sends a signed webhook.

Create an order:

```json
{
  "restaurant_id": "<uuid>",
  "items": [{ "name": "Veg Biryani", "quantity": 2 }],
  "drop": { "lat": 12.98, "lng": 77.60 }
}
```

Menu prices always win. An item that is not on the menu must carry its own `price`. Without `drop`, the customer's saved address is used.

### Who can cancel

| Status | Customer | Restaurant | Admin |
|---|---|---|---|
| `PLACED`, `ACCEPTED` | yes | yes | yes |
| `READY` | no | yes | yes |
| `PICKED_UP` onwards | no | no | no |

Cancelling a paid order sets `payment_status` to `REFUND_PENDING`.

## Live tracking (SSE)

```sh
curl -N -H "Authorization: Bearer $TOKEN" http://localhost:3000/api/orders/$ID/track
```

Browsers can use `new EventSource('/api/orders/ID/track?token=TOKEN')`.

| Event | Sent when |
|---|---|
| `snapshot` | on connect |
| `status` | the status changed or a rider was assigned |
| `location` | the rider moved (also has top-level `lat`, `lng`) |
| `eta` | every 15 s |
| `end` | delivered or cancelled; the server closes the stream, so call `close()` on your EventSource |

Every event carries `order_id`, `status`, `rider_id`, `rider_location`, `eta_seconds`, `eta_minutes`, `eta_at`.

## Errors

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "...", "details": {}, "request_id": "..." } }
```

## Test hooks

With `EVAL_ENABLED=true`, `POST /api/eval/actors` creates riders, restaurants and customers and returns their tokens.
Restaurants are placed exactly at `near`. Riders start at a random point within 2 km and count as online for 60 seconds, but any rider with a real ping is preferred over them.
**Turn this off in a real deployment: it gives out tokens without a login.**

## Tests and simulator

```sh
docker compose up -d postgres redis
docker compose exec postgres createdb -U tomato tomato_test
TEST_DATABASE_URL=postgres://tomato:tomato@localhost:5433/tomato_test TEST_REDIS_URL=redis://localhost:6380/1 npm test

npm run simulate -- --url http://localhost:3000 --orders 200 --riders 100 --seconds 60
```

The dispatch tests start two server processes on one database and race them. The simulator moves the riders, ignores 3% of offers, double-submits some orders, and checks every order from the outside.

### Measured

300 orders in 120 seconds, 100 riders, capacity 2, app container limited to 0.5 CPU and 512 MB, Postgres and Redis on the same laptop:

| | |
|---|---|
| Delivered | 300 of 300 |
| Orders given to two riders | 0 |
| Most orders carried by one rider | 2 |
| Ready to accepted | p50 0.7 s, p95 2.5 s (includes riders polling once a second) |
| Slowest | 31 s (the first rider ignored the offer) |
| Requests | 20,993, no errors, p50 12 ms, p95 119 ms |

The same load against the live deployment (Render free instance, Neon Postgres, 27 Dec 2026), sent from a laptop in India:

| | |
|---|---|
| Delivered | 300 of 300 |
| Orders given to two riders | 0 |
| Most orders carried by one rider | 2 |
| Ready to accepted | p50 4.0 s, p95 10.0 s |
| Slowest | 38 s |
| Requests | 14,545, no errors, p50 336 ms, p95 2.2 s |

An earlier local run limited to 0.1 CPU could not keep up, so expect less headroom on the free instance than these single runs suggest. No order was duplicated or double-assigned in that run either.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL`, `REDIS_URL` | local | connections |
| `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET` | dev values; required when `NODE_ENV=production` | secrets |
| `EVAL_ENABLED` | `false` | mounts `/api/eval` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | unset | admin account, created on boot |
| `ANTHROPIC_API_KEY` | unset | lets Claude word the support answers; without it they are built directly from the data |
| `SUPPORT_MODEL` | `claude-opus-5-6` | model for support |
| `PROCESS_ROLE` | `all` | `web`, `worker` or `all` |
| `OFFER_TTL_SECONDS` | `30` | time to accept an offer |
| `RIDER_OFFLINE_SECONDS` | `60` | silence before a rider is offline |
| `RIDER_QUIET_SECONDS` | `15` | silence before a rider is only used as a fallback |
| `DISPATCH_RADIUS_KM`, `DISPATCH_MAX_RADIUS_KM` | `5`, `10` | search radius; grows after each failed search |
| `DISPATCH_GIVE_UP_MINUTES` | `60` | a ready order with no rider for this long is cancelled for refund |
| `RATE_LIMIT_WRITES`, `RATE_LIMIT_SUPPORT`, `RATE_LIMIT_AUTH` | `1200`, `30`, `30` | requests per minute |

## Deploy (Render and Neon)

1. Create a Postgres project on [Neon](https://neon.com) in Singapore and copy the connection string.
2. On Render choose **New → Blueprint** and select this repository. `render.yaml` creates the web service and Redis.
3. Fill in `DATABASE_URL`, `ADMIN_EMAIL` and `ADMIN_PASSWORD`. `ANTHROPIC_API_KEY` is optional.
4. `render.yaml` uses the free instance so the demo costs nothing. It sleeps after 15 idle minutes, which pauses the dispatch worker until the next request, and it is much slower than the 0.5 CPU run above. For real load use `plan: 0.5c-512mb` ($7/month). To keep the free one awake, have an uptime monitor request `/health` every 10 minutes.
