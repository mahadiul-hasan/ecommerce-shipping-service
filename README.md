# shipping-service

Phase 2 service of the multi-vendor microservice e-commerce platform.
Independent repo / independent database / independent deploy.
Health port **8090**, gRPC port **50060** (`ShippingService`, contracts/shipping.proto).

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
  Payloads match `master/contracts/events/*.json` (domain `created` ->
  `pending`, `failed` -> `failed_attempt`). Consumes
  `order.status_changed`: when an order is shipped, a shipment is ensured
  to exist (safety net; normally order-service creates it on order
  confirmation via `CreateShipment`, which is idempotent by order).

## gRPC + events wiring

- Proto contracts are vendored in `contracts/` (master repo is the source
  of truth - see `contracts/README.md`), loaded with `@grpc/proto-loader`
  (`keepCase: false, longs: String, enums: String, defaults: true,
  oneofs: true`) and served with `@grpc/grpc-js` on `0.0.0.0:GRPC_PORT`.
  Every rpc in `shipping.proto` is implemented: `ListDeliveryZones`,
  `CreateDeliveryZone`, `UpdateDeliveryZone`, `DeleteDeliveryZone`,
  `QuoteDeliveryCharge`, `CreateShipment`, `GetShipment`,
  `ListStoreShipments`, `AssignDeliveryPerson`, `UpdateShipmentStatus`,
  `ListMyDeliveries`. The proto `DeliveryZone` merges zone geography with
  the resolved charge (store override -> platform default); creating a
  zone with a `store_id` sets that store's charge. Domain status
  `created` maps to proto `PENDING` (or `ASSIGNED` once a rider is set);
  `failed` maps to `FAILED_ATTEMPT`. `UpdateShipmentStatus` to `ASSIGNED`
  is rejected - use `AssignDeliveryPerson`.
- **Caller identity** arrives in gRPC metadata: `x-user-id`,
  `x-permissions`, `x-store-ids`, `x-roles` (comma-separated). Deadline
  `GRPC_DEADLINE_MS` (default 5000) for outbound calls. Error mapping:
  NOT_FOUND / INVALID_ARGUMENT / PERMISSION_DENIED / FAILED_PRECONDITION /
  ALREADY_EXISTS / UNAVAILABLE (peer down, safe message) / INTERNAL.
- **Peers are opt-in by env**: `ORDER_SERVICE_ADDR` (default
  `localhost:50058`) is used only when explicitly set. `CreateShipment`
  reads the address/charge/COD snapshot from order-service `GetOrder`;
  without it (standalone stub), creation for an unknown order fails with
  FAILED_PRECONDITION explaining the missing configuration - the snapshot
  is never taken from the client.
- **Events**: envelope `{eventId, eventType, occurredAt, version: 1,
  producer, payload}`, RabbitMQ topic exchange `platform.events`, routing
  key = event type, persistent, publisher confirms. Postgres mode uses
  the outbox relay (`OUTBOX_POLL_MS`, default 2000); in-memory mode
  publishes directly; without `RABBITMQ_URL` publishing is a no-op logger
  (outbox rows accumulate). The `order.status_changed` consumer (queue
  `shipping-service.events`) starts only when `RABBITMQ_URL` is set.
  **Not verified against a live RabbitMQ broker** - tested with fakes.

## Run locally
```bash
cp .env.example .env   # or leave DATABASE_URL unset for in-memory dev mode
npm install
psql "$DATABASE_URL" -f migrations/001_init.sql
psql "$DATABASE_URL" -f migrations/002_grpc_events.sql
npm run dev            # health: GET http://localhost:8090/healthz
npm test               # unit + gRPC handler/provider/consumer tests
```

## Rules
- Parameterized SQL only (`$1` placeholders).
- Money is integer minor units; client never supplies price/total/amount.
- RBAC permissions are `resource:action`; store-scope re-checked locally
  before every write (defense in depth behind the gateway).
- No secrets in code; configuration via environment only.

## Limitations (Phase 2 sandbox)
- In-memory mode loses data on restart and is for dev/tests only;
  standalone `CreateShipment` needs `ORDER_SERVICE_ADDR` (or a seeded
  snapshot in tests) because the snapshot comes from the order.
- Postgres paths and the RabbitMQ publisher/consumer are typechecked and
  unit-tested with fakes, not exercised against a live database/broker
  in the sandbox.
