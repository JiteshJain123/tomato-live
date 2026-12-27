-- Tomato Live schema. Safe to run repeatedly (the server applies it on boot).

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,           -- customer home / restaurant address
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS menu_items (
  id            uuid PRIMARY KEY,
  restaurant_id uuid NOT NULL REFERENCES users(id),
  name          text NOT NULL,
  price         numeric(10,2) NOT NULL CHECK (price > 0)
);
CREATE INDEX IF NOT EXISTS menu_items_restaurant ON menu_items (restaurant_id);

-- A slot is taken by an active order OR by an offer waiting for an answer.
-- The last CHECK means Postgres itself refuses to overload a rider,
-- even if the application code had a bug.
CREATE TABLE IF NOT EXISTS riders (
  id            uuid PRIMARY KEY REFERENCES users(id),
  capacity      int NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  active_orders int NOT NULL DEFAULT 0 CHECK (active_orders >= 0),
  open_offers   int NOT NULL DEFAULT 0 CHECK (open_offers >= 0),
  CONSTRAINT rider_within_capacity CHECK (active_orders + open_offers <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY,
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES users(id),
  rider_id        uuid REFERENCES riders(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUND_PENDING')),
  items           jsonb NOT NULL,
  total           numeric(10,2) NOT NULL CHECK (total > 0),
  pickup_lat      double precision NOT NULL,
  pickup_lng      double precision NOT NULL,
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  drop_address    text,
  prep_minutes    int NOT NULL DEFAULT 15,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  dispatch_round  int NOT NULL DEFAULT 1,
  cancel_reason   text,
  promised_at     timestamptz,
  placed_at       timestamptz NOT NULL DEFAULT now(),
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_customer   ON orders (customer_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders (restaurant_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider      ON orders (rider_id, placed_at DESC);

CREATE TABLE IF NOT EXISTS order_events (
  id       bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  type     text NOT NULL,
  actor_id uuid,
  data     jsonb,
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','DECLINED','EXPIRED','CANCELLED')),
  round        int NOT NULL,
  distance_m   int NOT NULL,
  batched_with uuid, -- no foreign key on purpose: checking it would lock a second order row
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
-- At most one live offer and one accepted offer per order, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending  ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);

-- The dispatch queue. A row is inserted in the same transaction that marks an
-- order READY, so an order can never be READY without being queued.
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  order_id     uuid PRIMARY KEY REFERENCES orders(id),
  run_at       timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  waiting      boolean NOT NULL DEFAULT true,  -- true: looking for a rider, false: an offer is out
  misses       int NOT NULL DEFAULT 0,         -- searches in a row that found nobody
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dispatch_jobs_due ON dispatch_jobs (run_at);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,               -- provider event id: the idempotency guard
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  amount      numeric(10,2) NOT NULL,
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
