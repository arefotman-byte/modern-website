-- Orders, stock and abuse-control tables. Stripe stays the catalog the owner
-- edits; this database is the single source of truth for stock and for every
-- order, because Stripe has no atomic stock counter and cash-on-delivery
-- orders never pass through Stripe at all (docs/security.md, gaps G1 and G2).

-- Catalog mirror, refreshed from the payment provider on product/price events.
CREATE TABLE products (
  product_id   text PRIMARY KEY,
  price_id     text NOT NULL,
  name         text NOT NULL,
  description  text,
  images       jsonb NOT NULL DEFAULT '[]'::jsonb,
  attributes   jsonb NOT NULL DEFAULT '{}'::jsonb,
  unit_amount  integer NOT NULL CHECK (unit_amount > 0),
  currency     text NOT NULL,
  sellable     boolean NOT NULL,
  synced_at    timestamptz NOT NULL DEFAULT now()
);

-- Invariant I2: stock can never go below zero, enforced by the database itself.
-- available = bottles that can be reserved now; reserved = held by unpaid
-- checkouts or unverified cash orders. Unsold bottles = available + reserved.
CREATE TABLE inventory (
  product_id       text PRIMARY KEY REFERENCES products(product_id),
  available        integer NOT NULL CHECK (available >= 0),
  reserved         integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  dashboard_value  text,             -- the stock value the dashboard shows, as last seen or written by us
  needs_writeback  boolean NOT NULL DEFAULT false,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  id                   uuid PRIMARY KEY,
  method               text NOT NULL CHECK (method IN ('card', 'cod')),
  status               text NOT NULL CHECK (status IN (
                         'awaiting_payment', 'cod_unverified', 'paid', 'cod_confirmed',
                         'shipped', 'delivered', 'refused', 'canceled', 'expired',
                         'refunded', 'disputed', 'dispute_won', 'dispute_lost', 'needs_review')),
  currency             text NOT NULL,
  amount_total         integer NOT NULL CHECK (amount_total > 0),
  provider_session_id  text UNIQUE,
  provider_payment_id  text UNIQUE,
  customer             jsonb,
  client_ip            text,
  review_reason        text,
  expires_at           timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_status_expires_idx ON orders (status, expires_at);

-- listing_snapshot keeps what the buyer saw at purchase time: dispute
-- evidence for "counterfeit" / "not as described" claims (Visa 13.3, 13.4).
CREATE TABLE order_items (
  order_id          uuid NOT NULL REFERENCES orders(id),
  product_id        text NOT NULL REFERENCES products(product_id),
  price_id          text NOT NULL,
  quantity          integer NOT NULL CHECK (quantity > 0),
  unit_amount       integer NOT NULL CHECK (unit_amount > 0),
  listing_snapshot  jsonb NOT NULL,
  PRIMARY KEY (order_id, product_id)
);

-- Append-only audit trail of every status change and why.
CREATE TABLE order_events (
  id               bigserial PRIMARY KEY,
  order_id         uuid NOT NULL REFERENCES orders(id),
  from_status      text,
  to_status        text NOT NULL,
  reason           text NOT NULL,
  source_event_id  text,
  at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id);

-- Webhook de-duplication (Stripe: "Webhook endpoints might occasionally
-- receive the same event more than once").
CREATE TABLE webhook_events (
  event_id     text PRIMARY KEY,
  type         text NOT NULL,
  object_id    text,
  received_at  timestamptz NOT NULL DEFAULT now()
);

-- Cash-on-delivery phone codes. Only an HMAC of the code is stored.
CREATE TABLE otp_challenges (
  order_id     uuid PRIMARY KEY REFERENCES orders(id),
  phone        text NOT NULL,
  code_hash    text NOT NULL,
  expires_at   timestamptz NOT NULL,
  attempts     integer NOT NULL DEFAULT 0,
  consumed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rate_limits (
  key           text NOT NULL,
  window_start  timestamptz NOT NULL,
  count         integer NOT NULL,
  PRIMARY KEY (key, window_start)
);
