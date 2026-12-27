# Architecture

```mermaid
flowchart LR
  C[Customer] -->|orders| API
  P[Payment provider] -->|signed webhook| API
  R[Rider app] -->|ping every 5 s| API
  R -->|accept offer| API
  API -->|orders, offers, jobs| PG[(Postgres)]
  API -->|positions| RD[(Redis)]
  W[Dispatch worker] -->|claim jobs, make offers| PG
  W -->|nearest riders| RD
  API -.->|wake signal| RD -.-> W
  RD -.->|pub/sub| SSE[SSE gateway] -->|status, location, ETA| C
```

One deployable with separate modules. `PROCESS_ROLE` splits the API and the worker into different processes with no code change.

| Data | Lives in | Why |
|---|---|---|
| Orders, offers, rider load, payments, dispatch queue | Postgres | must be correct and survive a crash |
| Rider positions, last-seen times | Redis | written constantly, worthless after a minute |
| Live events | Redis pub/sub | the stream repairs itself from Postgres if one is lost |

If Redis loses its data, the next pings rebuild it within about 5 seconds.

## Data model

```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o{ menu_items : "restaurant sells"
  users ||--o{ orders : "places or cooks"
  riders |o--o{ orders : carries
  orders ||--o{ offers : "is offered as"
  riders ||--o{ offers : receives
  orders ||--o| dispatch_jobs : "queued as"
  orders ||--o{ order_events : logs
  orders ||--o{ payment_events : "paid by"
```

| Table | Holds | Rules the database enforces |
|---|---|---|
| `users` | every role, with an address for customers and restaurants | unique email, known role |
| `riders` | capacity, active orders, open offers | `active_orders + open_offers <= capacity` |
| `menu_items` | a restaurant's dishes and prices | price above zero |
| `orders` | status, payment status, items, total, pickup, drop, stage times | unique `(customer_id, idempotency_key)`, known statuses |
| `offers` | one offer of one order to one rider, with expiry | one `PENDING` and one `ACCEPTED` offer per order |
| `dispatch_jobs` | the queue: what to do next for a ready order, and when | one job per order |
| `order_events` | history of each order | |
| `payment_events` | webhook events already handled | the provider's event id is the primary key |

The full schema is in [db/schema.sql](db/schema.sql). Rider positions are not in Postgres; they live in Redis.

## How double assignment is prevented

Each layer is enough for its own rule. The last two are enforced by the database even if the code had a bug.

1. **One change at a time per order.** Offer, accept, decline, expire and status changes all start with `SELECT ... FOR UPDATE` on the order row.
2. **Atomic slot reservation.** An offer takes a slot from the rider the moment it is made:
   `UPDATE riders SET open_offers = open_offers + 1 WHERE id = $1 AND active_orders + open_offers < capacity`.
   The check and the write are one statement. If two workers want the last slot, the second waits, re-checks, and matches no row.
3. **Unique indexes.** At most one `PENDING` and one `ACCEPTED` offer per order.
4. **A CHECK constraint.** `active_orders + open_offers <= capacity`.

**Deadlocks.** Locks are always taken in the order: order row, offer row, one rider row. No transaction waits for a second rider row while holding one. That is why expiring an old offer and making the next one are separate transactions.

## The dispatch queue

`dispatch_jobs` is a Postgres table. The job is inserted in the *same transaction* that marks the order `READY`, so an order cannot be ready but forgotten. With a separate broker, a crash between the two writes would lose it.

- Workers claim jobs with `FOR UPDATE SKIP LOCKED`, so many can run in parallel.
- A claimed job is locked for 15 seconds. If its worker dies, another takes over.
- After an offer is made, the job's `run_at` becomes the offer's expiry. The same row is therefore the 30-second timer, and it survives restarts.
- The worker does not poll. It sleeps until the earliest `run_at` or a wake signal over Redis. A lost signal can delay a job, not lose it.

Processing a job: close the offer if it expired, find online riders in the radius nearest first, drop those without a free slot or already asked in this round, and offer to the first. If nobody is free, retry after 1 to 5 seconds with a wider radius. When a rider delivers or comes online, waiting orders near them are retried immediately. After an hour without a rider the order is cancelled and flagged for refund.

## A rider accepts after the timeout

They get `409 OFFER_EXPIRED`. The check compares `expires_at` with the database's `clock_timestamp()` while holding the order lock, so it does not depend on the worker having run or on any server's clock. `now()` would be wrong here: it is the time the transaction began, which can be before a long lock wait.

If the accept and the expiry arrive together, the lock picks one. Repeating a successful accept returns 200, so a retry after a lost response is safe.

## How location writes scale

A ping is one Redis pipeline: `GEOADD`, `ZADD` (last seen), and a `PUBLISH` for whoever is tracking. It never touches Postgres and stores only the latest position, so memory grows with riders, not with pings.

- 5,000 riders at one ping per 5 s is 1,000 pings a second, or a few thousand simple Redis commands a second. That is comfortable for one instance.
- API processes hold no state, so more can be added.
- Beyond that, use one GEO key per city. Dispatch never searches across cities.

**Offline detection.** A sorted set holds each rider's last ping time. Searches filter on it directly, so a silent rider stops getting offers at exactly 60 seconds. A sweeper removes old entries every 5 seconds using a Lua script, so a ping arriving mid-sweep is not lost.

A rider silent for 15 seconds has missed about three pings and probably will not answer, so dispatch asks them only after everyone heard from recently. Without this, riders who vanish keep absorbing offers for up to a minute, at 30 seconds each.

## Live tracking

The gateway listens to `order:<id>` and, once a rider is assigned, `rider:<id>`. It subscribes *before* it reads the snapshot, so a change in between is not missed. Pub/sub can drop messages, so each stream also re-reads the order every 15 seconds. This works across servers because every process gets the events from Redis.

SSE instead of WebSocket: the data flows one way, it is plain HTTP, and browsers reconnect on their own.

**ETA** = remaining preparation + time to find a rider + ride to the restaurant + ride to the customer + handover. Rides use straight-line distance × 1.3 at 20 km/h. A routing API would be more accurate.

## Payments

The HMAC covers `<timestamp>.<raw body>`, is checked on the exact bytes received, and is compared in constant time.

| Attack or failure | Result |
|---|---|
| Forged or altered event | 401 |
| Captured request replayed later than 5 minutes | 401 (the timestamp is signed, so it cannot be refreshed) |
| Same event again within 5 minutes | 200 `duplicate`, no effect (event id is a primary key) |
| Wrong amount | 422, and the event id is not used up |
| Payment for a cancelled order | recorded as `REFUND_PENDING` |

A duplicate returns 200 rather than an error because providers keep retrying until they get one.

## Idempotent orders

`UNIQUE (customer_id, idempotency_key)` with `INSERT ... ON CONFLICT DO NOTHING`. Of 20 parallel requests with one key, one inserts and the rest return that order. The same key with a different body is a 409.

## AI support

The model (Gemini if `GEMINI_API_KEY` is set, otherwise Claude) gets two tools, `get_order_status` and `get_delay_reason`. Both are bound on the server to the signed-in user and one order, so no prompt can reach another customer's data.

Its answer is then checked in code: it must have used a tool, must not claim a status that contradicts the data, and must not quote minutes that no tool returned. If a check or the API fails, the customer gets a sentence built directly from the data. The response includes the facts and `source` (`gemini`, `claude` or `data`). The check is pattern matching, so it catches the common wrong claims, not every possible one.

**Delay reasons** are computed, not generated: each stage has an expected length, and the one that overran the most is the cause. `GET /api/ops/delays` groups them for ops.

## Bonus features

- **Batching:** if a rider is already collecting from the same restaurant and the drops are within 1.5 km, they are preferred, as long as they are at most 500 m farther than the nearest rider.
- **Surge:** when waiting orders outnumber free slots, dispatch searches the maximum radius at once and serves the longest-waiting order first. See `GET /api/ops/surge`.
- **Rate limiting:** per user, in Redis, so the limit is shared by all servers. Location pings are exempt to keep them cheap.

## Trade-offs

| Choice | Gained | Given up |
|---|---|---|
| Queue in Postgres, not Kafka or a broker | the job is written in the same transaction as the order, and there is one less service to run | lower peak throughput |
| Row locks and constraints, not Redis locks | correctness does not depend on lock expiry or clocks | work on one order is serialised |
| Slot reserved when the offer is made, not on accept | a rider can never accept more than they can carry | a slot is held for up to 30 s while they decide |
| Offer one rider at a time, not broadcast | no race between riders, clear fairness | slower when riders ignore offers |
| Greedy nearest rider, not batch matching | a rider in about a second, simple to reason about | more total distance at peak |
| Only the latest position, in Redis | cheap writes, small memory | no location history or route replay |
| SSE, not WebSocket | plain HTTP, automatic reconnect | one direction only |
| Straight-line ETA, not a routing API | no external dependency or cost | less accurate in real streets |
| One process for API and worker on the free server | costs nothing | they share a small CPU |

## Known limits

- An order whose rider disappears after accepting is reported as `RIDER_OFFLINE`, but it is not reassigned automatically.
- Dispatch is greedy, one order at a time. Matching many orders to many riders together would lower total distance at peak.
- Tokens last 24 hours and cannot be revoked early.
- `?token=` on the tracking stream can end up in proxy logs. A short-lived, single-order token would be better.
- Refunds are flagged, not executed.
