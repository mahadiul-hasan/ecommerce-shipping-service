import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { InMemoryShippingStore } from "./repository/in-memory.js";
import { PostgresShippingRepository } from "./repository/shipping-repository.js";
import { ShippingService } from "./service/shipping-service.js";

// shipping-service - Phase 2.
// Transport plan: gRPC server on GRPC_PORT (50060, contracts from the
// master repo) for service-to-service calls + events via the outbox.
// The HTTP server here exists only for health/readiness probes; business
// traffic never arrives over public HTTP (frontend talks GraphQL to the
// API Gateway only).
// gRPC surface (planned): QuoteCharge, CreateShipment, AssignDeliveryPerson,
// UpdateShipmentStatus, GetShipment, ListMyDeliveries, ManageZones/Charges.
// Without DATABASE_URL the service boots on an in-memory store (dev only).
const config = loadConfig("shipping-service", 8090);
const pool = config.databaseUrl ? createPool(config.databaseUrl) : null;
const store = pool
  ? new PostgresShippingRepository(pool)
  : new InMemoryShippingStore();
export const shippingService = new ShippingService(store, config.defaultCurrency);

const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (req.url === "/healthz" || req.url === "/health") {
    // Liveness: process is up. Deliberately does not touch the database.
    return send(200, { status: "ok", service: config.serviceName });
  }
  if (req.url === "/readyz") {
    if (!pool) {
      return send(200, {
        status: "ready",
        service: config.serviceName,
        mode: "in-memory",
      });
    }
    try {
      await pool.query("SELECT 1");
      return send(200, { status: "ready", service: config.serviceName });
    } catch {
      return send(503, { status: "not-ready", service: config.serviceName });
    }
  }
  return send(404, { error: "not found" });
});

server.listen(config.port, () => {
  console.log(
    `${config.serviceName} listening on :${config.port} (health: /healthz, ` +
      `grpc planned on :${config.grpcPort}, mode: ${pool ? "postgres" : "in-memory"})`,
  );
});

// TODO(phase-2): start the gRPC server here once the shipping .proto
// contracts land in the master repo, and start the outbox relay worker
// (see src/events). Seed default zones/charges via an admin call, not code.

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => {
      if (pool) void pool.end().then(() => process.exit(0));
      else process.exit(0);
    });
  });
}
