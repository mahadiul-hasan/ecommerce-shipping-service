-- shipping-service migration 002: gRPC + events wiring.
-- Zone geography/store ownership (shipping.proto DeliveryZone), shipment
-- delivery charge / tracking code / assignment time, address division+area,
-- and the cancelled shipment status. Additive only; run after 001_init.sql.
ALTER TABLE delivery_zones
  ADD COLUMN IF NOT EXISTS store_id UUID,
  ADD COLUMN IF NOT EXISTS divisions JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS districts JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS estimated_days_min INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS estimated_days_max INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

ALTER TABLE shipments
  ADD COLUMN IF NOT EXISTS division TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS area TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS delivery_charge_minor BIGINT NOT NULL DEFAULT 0
    CHECK (delivery_charge_minor >= 0),
  ADD COLUMN IF NOT EXISTS tracking_code TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;

-- One shipment per order (idempotent CreateShipment).
CREATE UNIQUE INDEX IF NOT EXISTS uq_shipments_order ON shipments (order_id);

-- Allow the cancelled shipment status (proto SHIPMENT_STATUS_CANCELLED).
ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_status_check;
ALTER TABLE shipments
  ADD CONSTRAINT shipments_status_check
  CHECK (status IN ('created','picked_up','in_transit','out_for_delivery',
                    'delivered','failed','returned','cancelled'));

ALTER TABLE shipment_history DROP CONSTRAINT IF EXISTS shipment_history_to_status_check;
ALTER TABLE shipment_history
  ADD CONSTRAINT shipment_history_to_status_check
  CHECK (to_status IN ('created','picked_up','in_transit','out_for_delivery',
                       'delivered','failed','returned','cancelled'));
ALTER TABLE shipment_history DROP CONSTRAINT IF EXISTS shipment_history_from_status_check;
ALTER TABLE shipment_history
  ADD CONSTRAINT shipment_history_from_status_check
  CHECK (from_status IN ('created','picked_up','in_transit','out_for_delivery',
                         'delivered','failed','returned','cancelled'));
