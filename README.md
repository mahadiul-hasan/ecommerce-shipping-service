# shipping-service

Phase 2 service of the multi-vendor microservice e-commerce platform.
Independent repo / independent database / independent deploy.
Health port **8090**, gRPC port **50060** (planned; contracts in master repo).

## Responsibilities
- **Delivery zones** (name + areas/districts list) and **delivery charges**:
  a platform default charge per zone, plus optional per-store overrides.
  Zones and platform charges need platform permission
  `shipping:manage_zones`; a store override needs `shipping:manage_zones`
  in that store (owner/manager). `quoteCharge(storeId, zoneId|area,
  subtotalMinor?)` resolves store override → platform default, and returns
  0 when the subtotal reaches the free-delivery threshold (threshold from
  the override row if set, else the platform row).
- **Shipments** created from an order: order/store/customer IDs, address
  snapshot, and the COD amount to collect in integer minor units — set by
  the order flow server-side, never by the client and never editable by
  the delivery person. Status flow with transition guards + audit history:
  `created → picked_up → in_transit → out_for_delivery → delivered`, with
  `failed` (retry via `failed → out_for_delivery`) and `returned` paths;
  `delivered`/`returned` are terminal.
- **Delivery-person assignment** (`shipping:assign`, store-scoped;
  reassignable until `out_for_delivery`). Privacy: a delivery person lists
  and sees **only shipments assigned to them**, and sees the customer's
  full phone **only while the shipment is `out_for_delivery`** — masked
  (last 3 digits) before and after. Customer and store members with
  `shipping:read` see their own shipment unmasked.
- Events via transactional outbox: `shipment.created`,
  `shipment.status_changed` (assignment is audit-history only in Phase 2).

## Run locally
```bash
cp .env.example .env   # or leave DATABASE_URL unset for in-memory dev mode
npm install
psql "$DATABASE_URL" -f migrations/001_init.sql
npm run dev            # health: GET http://localhost:8090/healthz
npm test               # node:test unit suite (in-memory store)
```

## Rules
- Parameterized SQL only (`$1` placeholders).
- Money is integer minor units; client never supplies price/total/amount.
- RBAC permissions are `resource:action`; store-scope re-checked locally
  before every write (defense in depth behind the gateway).
- No secrets in code; configuration via environment only.

## Limitations (Phase 2 sandbox)
- gRPC server not wired yet (interface/service layer only, like Phase 1);
  the outbox relay worker is still TODO. In-memory mode loses data on
  restart and is for dev/tests only.
