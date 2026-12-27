<div align="center">

# 🍅 Tomato Live

**Order dispatch and live tracking for food delivery.**<br>
When food is ready, the nearest free rider gets an offer, and the customer watches them ride over on a live map.

[![test](https://github.com/JiteshJain123/tomato-live/actions/workflows/test.yml/badge.svg)](https://github.com/JiteshJain123/tomato-live/actions/workflows/test.yml)
![Node.js 22](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![Express 5](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![Postgres 17](https://img.shields.io/badge/Postgres-17-4169E1?logo=postgresql&logoColor=white)
![Redis 7](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white)

### [🚀 Live demo](https://tomato-live-ox39.onrender.com) &nbsp;·&nbsp; [📘 API docs](https://tomato-live-ox39.onrender.com/docs) &nbsp;·&nbsp; [🏗️ Architecture](ARCHITECTURE.md)

<sub>The demo runs on a free server, so the first visit after a quiet spell can take about a minute.</sub>

<img src="docs/tracking.jpg" alt="Live tracking: ETA, order timeline, rider on the map and support chat" width="900">

</div>

## ✨ What it does

| | |
|---|---|
| 🛵 **Smart dispatch** | Nearest free rider, 30 seconds to accept, then the next one |
| 🔒 **No double assignment** | One rider per order and never past capacity, enforced in the database |
| 📍 **Live tracking** | Rider position, status and ETA streamed over SSE |
| 💳 **Safe payments** | Signed webhooks; forged, stale and repeated messages cannot pay twice |
| 💬 **Grounded support** | "Where is my order?" answered from real order data |
| ⚡ **Bonus** | Two-order batching, surge handling and rate limiting |

## 📊 Tested on the live server

**300 orders · 100 riders · 2 minutes → 300 delivered, 0 given to two riders.** [Full numbers](#measured)

## 👀 Try it in one minute

1. Open the [live demo](https://tomato-live-ox39.onrender.com).
2. Add a dish. Tick **Make the first rider say no** to see the order move to another rider.
3. Pay (no real money) and watch the scooter.
4. Under **Ask AI about your order**, type a question such as *What did I order?*

<div align="center">
<img src="docs/home.jpg" alt="Menu and map with riders around the kitchen" width="900">
</div>

## 🧩 How it fits together

```mermaid
flowchart LR
    U["Customer · Restaurant · Rider"] -->|REST| API[API]
    P[Payment provider] -->|signed webhook| API
    API -->|orders, offers, job queue| PG[(Postgres)]
    API -->|rider positions| R[(Redis)]
    PG -->|claim jobs| W[Dispatch worker]
    R -->|nearest riders, wake-up| W
    W -->|offers| PG
    R -->|pub/sub| SSE[Tracking stream]
    SSE -->|live events| U
```

Dispatch never runs inside an HTTP request. Details are in [ARCHITECTURE.md](ARCHITECTURE.md).

**Stack:** Node.js 22, Express 5, Postgres 17 (source of truth and job queue), Redis 7 (rider positions, pub/sub, rate limits), Gemini or Claude (AI support).

## 🔑 Test logins

Use them with `POST /api/auth/login` on the [live API docs](https://tomato-live-ox39.onrender.com/docs), then paste the returned `token` into **Authorize**.

| Role | Email | Password |
|---|---|---|
| Customer | `customer@demo.tomato.test` | `tomato-demo-123` |
| Restaurant | `restaurant@demo.tomato.test` | `tomato-demo-123` |
| Rider | `rider@demo.tomato.test` | `tomato-demo-123` |

- These are public demo accounts, created on boot only when `EVAL_ENABLED=true`.
- The demo rider counts as online only after sending its location (`POST /api/riders/:id/location`).
- There is no public admin login. The admin is set with `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
- For many test actors at once, use `POST /api/eval/actors` (see [Test hooks](#-test-hooks)).

## 📋 Feature status

| Requirement | Status | Notes |
|---|---|---|
| M1 Auth, roles, validation, errors | ✅ Done | |
| M2 State machine, idempotent orders | ✅ Done | |
| M3 Rider locations, offline after 60 s | ✅ Done | Redis GEO |
| M4 Dispatch with 30 s offers | ✅ Done | tested with parallel servers |
| M5 Live tracking and ETA | ✅ Done | SSE; ETA uses straight-line distance, not roads |
| M6 Signed payment webhook | ✅ Done | the payment provider is a mock |
| M7 AI support and delay reasons | ✅ Done | Gemini (or Claude) with tool calls when a key is set, order data otherwise. Automated tests use a stand-in API |
| G1 Race tests | ✅ Done | |
| G2 Simulator | ✅ Done | |
| Bonus: batching, surge, rate limiting | ✅ Done | |

**Not built:** reassigning an order when a rider vanishes after accepting, executing refunds (they are only flagged), and separate screens for restaurants and riders (the website plays those roles itself).

## 🛠️ Run it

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

## 🔄 The flow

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

## 📡 Live tracking (SSE)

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

## ⚠️ Errors

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "...", "details": {}, "request_id": "..." } }
```

## 🧪 Test hooks

With `EVAL_ENABLED=true`, `POST /api/eval/actors` creates riders, restaurants and customers and returns their tokens.
Restaurants are placed exactly at `near`. Riders start at a random point within 2 km and count as online for 60 seconds, but any rider with a real ping is preferred over them.
**Turn this off in a real deployment: it gives out tokens without a login.**

## ✅ Tests and simulator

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

## ⚙️ Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL`, `REDIS_URL` | local | connections |
| `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET` | dev values; required when `NODE_ENV=production` | secrets |
| `EVAL_ENABLED` | `false` | mounts `/api/eval` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | unset | admin account, created on boot |
| `GEMINI_API_KEY` | unset | AI support through Gemini; without a key, answers are built directly from the data |
| `GEMINI_MODEL`, `GEMINI_BACKUP_MODEL` | `gemini-3.5-flash-lite`, `gemini-4-hydrogen` | the backup is tried if the first fails or takes over 12 s |
| `ANTHROPIC_API_KEY` | unset | the same through Claude, used when there is no Gemini key |
| `SUPPORT_MODEL` | `claude-opus-5-6` | model for support |
| `PROCESS_ROLE` | `all` | `web`, `worker` or `all` |
| `OFFER_TTL_SECONDS` | `30` | time to accept an offer |
| `RIDER_OFFLINE_SECONDS` | `60` | silence before a rider is offline |
| `RIDER_QUIET_SECONDS` | `15` | silence before a rider is only used as a fallback |
| `DISPATCH_RADIUS_KM`, `DISPATCH_MAX_RADIUS_KM` | `5`, `10` | search radius; grows after each failed search |
| `DISPATCH_GIVE_UP_MINUTES` | `60` | a ready order with no rider for this long is cancelled for refund |
| `RATE_LIMIT_WRITES`, `RATE_LIMIT_SUPPORT`, `RATE_LIMIT_AUTH` | `1200`, `30`, `30` | requests per minute |

## ☁️ Deploy (Render and Neon)

1. Create a Postgres project on [Neon](https://neon.com) in Singapore and copy the connection string.
2. On Render choose **New → Blueprint** and select this repository. `render.yaml` creates the web service and Redis.
3. Fill in `DATABASE_URL`, `ADMIN_EMAIL` and `ADMIN_PASSWORD`. `ANTHROPIC_API_KEY` is optional.
4. `render.yaml` uses the free instance so the demo costs nothing. It sleeps after 15 idle minutes, which pauses the dispatch worker until the next request, and it is much slower than the 0.5 CPU run above. For real load use `plan: 0.5c-512mb` ($7/month). To keep the free one awake, have an uptime monitor request `/health` every 10 minutes.

## 🤖 AI usage log

This project was built with an AI coding assistant, **Claude** (Anthropic's Claude Code), on 27 December 2026. The commits carry no AI co-author line, so this log is the record.

| Area | Claude | Me (Jitesh Jain) |
|---|---|---|
| Design and code (API, dispatch, tracking, payments, support) | wrote it | gave it the problem statement |
| Tests, simulator, load tests | wrote and ran them | |
| Demo website | designed and wrote it | asked for it and tried it |
| README and ARCHITECTURE.md | wrote them | asked for the changes |
| Git | wrote the commits and ran the pushes | created the GitHub repo and signed in |
| Deployment | wrote the config and diagnosed a failed deploy | created the Neon and Render accounts, entered the secrets, deployed |

AI is also part of the product: customers ask questions about their order, and Gemini (`GEMINI_API_KEY`) or Claude (`ANTHROPIC_API_KEY`) answers through two read-only tools.
