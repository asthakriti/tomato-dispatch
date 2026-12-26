-- Idempotent: applied on every start under an advisory lock.
CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,   -- restaurant address / customer default address
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- load = accepted undelivered orders + offers awaiting an answer.
-- The CHECK is the last line of defence for "never more than capacity".
CREATE TABLE IF NOT EXISTS riders (
  id       uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  load     int NOT NULL DEFAULT 0,
  CONSTRAINT rider_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES users(id),
  restaurant_id    uuid NOT NULL REFERENCES users(id),
  rider_id         uuid REFERENCES riders(id),
  status           text NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status   text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','REFUND_DUE')),
  items            jsonb NOT NULL,
  total            numeric(12,2) NOT NULL CHECK (total > 0),
  pickup_lat       double precision NOT NULL,
  pickup_lng       double precision NOT NULL,
  dropoff_lat      double precision NOT NULL,
  dropoff_lng      double precision NOT NULL,
  idempotency_key  text NOT NULL,
  request_hash     text NOT NULL,
  cancel_reason    text,
  promised_at      timestamptz,
  placed_at        timestamptz NOT NULL DEFAULT now(),
  accepted_at      timestamptz,
  ready_at         timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  cancelled_at     timestamptz,
  next_dispatch_at timestamptz,
  UNIQUE (customer_id, idempotency_key),
  CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders (restaurant_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (next_dispatch_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_placed ON orders (placed_at DESC);

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','REJECTED','EXPIRED','WITHDRAWN')),
  distance_m   int NOT NULL,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- One live offer and one winning offer per order, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending  ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id, created_at);
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_due ON offers (expires_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS payment_events (
  id           text PRIMARY KEY,     -- provider event id: the replay guard
  order_id     uuid NOT NULL REFERENCES orders(id),
  amount       numeric(12,2) NOT NULL,
  payload_hash text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_id    uuid,
  actor_role  text NOT NULL,
  at          timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id, id);
