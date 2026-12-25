-- shipping-service initial schema. Own database; order_id / store_id /
-- customer_id reference other services, with no cross-service foreign key.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS delivery_zones (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL UNIQUE,
  -- District / area names covered by this zone, e.g. ["Dhaka","Mirpur"].
  areas      JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active  BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS delivery_charges (
  id                             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_id                        UUID NOT NULL REFERENCES delivery_zones(id) ON DELETE CASCADE,
  -- NULL = platform default charge; non-NULL = that store's override.
  store_id                       UUID,
  -- Integer minor units (poisha). Money is never a float.
  charge_minor                   BIGINT NOT NULL CHECK (charge_minor >= 0),
  -- Free delivery when order subtotal reaches this (minor units).
  free_delivery_threshold_minor  BIGINT CHECK (free_delivery_threshold_minor >= 0),
  currency                       TEXT NOT NULL DEFAULT 'BDT',
  created_at                     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One platform row per zone, one override row per (zone, store).
CREATE UNIQUE INDEX IF NOT EXISTS uq_charge_platform
  ON delivery_charges (zone_id) WHERE store_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_charge_store
  ON delivery_charges (zone_id, store_id) WHERE store_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS shipments (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id           UUID NOT NULL,
  store_id           UUID NOT NULL,
  customer_id        UUID NOT NULL,
  zone_id            UUID REFERENCES delivery_zones(id) ON DELETE SET NULL,
  -- Address snapshot copied from the order at creation time.
  recipient_name     TEXT NOT NULL,
  phone              TEXT NOT NULL,
  line1              TEXT NOT NULL,
  line2              TEXT,
  city               TEXT NOT NULL,
  district           TEXT NOT NULL,
  postal_code        TEXT,
  -- COD amount to collect at the door, integer minor units, set by the
  -- order flow server-side - never by the client.
  cod_amount_minor   BIGINT NOT NULL CHECK (cod_amount_minor >= 0),
  currency           TEXT NOT NULL DEFAULT 'BDT',
  status             TEXT NOT NULL DEFAULT 'created'
                     CHECK (status IN ('created','picked_up','in_transit',
                                       'out_for_delivery','delivered',
                                       'failed','returned')),
  delivery_person_id UUID,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_shipments_order ON shipments (order_id);
CREATE INDEX IF NOT EXISTS idx_shipments_store ON shipments (store_id, status);
CREATE INDEX IF NOT EXISTS idx_shipments_customer ON shipments (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shipments_delivery
  ON shipments (delivery_person_id, status) WHERE delivery_person_id IS NOT NULL;

-- Append-only audit history for every status change (and assignment).
CREATE TABLE IF NOT EXISTS shipment_history (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id UUID NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  from_status TEXT CHECK (from_status IN ('created','picked_up','in_transit',
                                          'out_for_delivery','delivered',
                                          'failed','returned')),
  to_status   TEXT NOT NULL
              CHECK (to_status IN ('created','picked_up','in_transit',
                                    'out_for_delivery','delivered',
                                    'failed','returned')),
  actor_id    UUID NOT NULL,
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shipment_history_shipment
  ON shipment_history (shipment_id, created_at ASC);

-- Transactional outbox (see src/events/outbox.ts).
CREATE TABLE IF NOT EXISTS outbox_events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type   TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload      JSONB NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_outbox_unpublished
  ON outbox_events (occurred_at) WHERE published_at IS NULL;
