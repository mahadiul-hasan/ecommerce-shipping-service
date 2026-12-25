import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { EventConsumer } from "./events/consumer.js";
import { shippingEventHandler } from "./events/handlers.js";
import { EventPublisher } from "./events/publisher.js";
import { stopGrpcServer } from "./grpc/common.js";
import { startShippingGrpcServer } from "./grpc/shipping-grpc.js";
import {
  GrpcOrderSnapshotProvider,
  InMemoryOrderSnapshotProvider,
} from "./providers/order-provider.js";
import { InMemoryShippingStore } from "./repository/in-memory.js";
import { PostgresShippingRepository } from "./repository/shipping-repository.js";
import { ShippingService } from "./service/shipping-service.js";

// shipping-service - Phase 2, gRPC + events wired.
// - gRPC ShippingService on GRPC_PORT (50060); HTTP only for health probes.
// - Order snapshots for CreateShipment come from order-service GetOrder
//   when ORDER_SERVICE_ADDR is explicitly set; otherwise the in-memory
//   stub (standalone dev/tests, logged at boot).
// - Events: Postgres outbox relay with DATABASE_URL + RABBITMQ_URL;
//   direct publish in in-memory mode; no-op logger without RABBITMQ_URL.
//   Consumes order.status_changed (shipped safety net) with RABBITMQ_URL.
// - Without DATABASE_URL the service boots on an in-memory store (dev only).
const config = loadConfig("shipping-service", 8090);
const pool = config.databaseUrl ? createPool(config.databaseUrl) : null;
const store = pool
  ? new PostgresShippingRepository(pool)
  : new InMemoryShippingStore();
const publisher = EventPublisher.fromEnv(config.serviceName, config.rabbitmqUrl);

console.log(
  `[shipping] peer order: ${
    config.peers.order.configured
      ? "gRPC (env configured)"
      : "standalone stub (in-memory order snapshots)"
  }`,
);

export const shippingService = new ShippingService(store, config.defaultCurrency, {
  orderProvider: config.peers.order.configured
    ? new GrpcOrderSnapshotProvider(config.peers.order.address, config.grpcDeadlineMs)
    : new InMemoryOrderSnapshotProvider(),
  eventSink: pool ? undefined : (events) => publisher.publishAll(events),
});

const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (req.url === "/healthz" || req.url === "/health") {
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

const grpcServer = await startShippingGrpcServer(shippingService, config.grpcPort);
console.log(`[shipping] gRPC ShippingService listening on 0.0.0.0:${grpcServer.port}`);

if (pool && config.rabbitmqUrl) {
  publisher.startOutboxRelay(pool, config.outboxPollMs);
} else {
  console.log(
    `[shipping] events: ${pool ? "outbox rows accumulate (no RABBITMQ_URL relay)" : "direct publish"}; ` +
      `broker ${config.rabbitmqUrl ? "configured" : "not configured (no-op logger)"}`,
  );
}

let consumer: EventConsumer | null = null;
if (config.rabbitmqUrl) {
  consumer = new EventConsumer({
    url: config.rabbitmqUrl,
    queue: "shipping-service.events",
    bindings: ["order.status_changed"],
    handler: shippingEventHandler(shippingService),
  });
  consumer.start().catch((err) => console.error("[shipping] consumer failed to start:", err));
}

server.listen(config.port, () => {
  console.log(
    `${config.serviceName} listening on :${config.port} (health: /healthz, ` +
      `grpc :${config.grpcPort}, mode: ${pool ? "postgres" : "in-memory"})`,
  );
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void (async () => {
      await consumer?.stop().catch(() => undefined);
      await publisher.stop().catch(() => undefined);
      await stopGrpcServer(grpcServer.server);
      server.close(() => {
        if (pool) void pool.end().then(() => process.exit(0));
        else process.exit(0);
      });
    })();
  });
}
