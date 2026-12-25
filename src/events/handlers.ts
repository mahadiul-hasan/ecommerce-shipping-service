// Event consumer handlers (unit-tested with fake envelopes; the broker
// plumbing is in consumer.ts and starts only when RABBITMQ_URL is set).
import type { Actor } from "../rbac/permissions.js";
import type { ShippingService } from "../service/shipping-service.js";
import type { EventEnvelope } from "./publisher.js";

const SYSTEM_ACTOR: Actor = {
  userId: "shipping-service",
  permissions: ["shipping:read", "shipping:create"],
  memberships: [],
  roles: ["system"],
};

/**
 * order.status_changed (shipped) -> safety net: ensure a shipment exists
 * for the order. Normally order-service creates the shipment when the
 * order is confirmed; if that was missed (peer down, shipment deleted),
 * this creates it late rather than leaving a shipped order untracked.
 * Idempotent by order id. Other statuses are ignored. Returns true when
 * a shipment exists after handling.
 */
export async function handleOrderStatusChanged(
  service: ShippingService,
  envelope: EventEnvelope,
): Promise<boolean> {
  const { orderId, storeId, newStatus } = envelope.payload as {
    orderId?: string;
    storeId?: string;
    newStatus?: string;
  };
  if (newStatus !== "shipped") return false;
  if (!orderId) {
    console.error("[shipping] order.status_changed without orderId; dropping", envelope.eventId);
    return false;
  }
  const view = await service.ensureShipmentForOrder(SYSTEM_ACTOR, orderId, storeId);
  if (!view) {
    console.error(
      `[shipping] cannot ensure shipment for shipped order ${orderId}: ` +
        "order snapshot unavailable (ORDER_SERVICE_ADDR not configured?)",
    );
    return false;
  }
  return true;
}

export function shippingEventHandler(service: ShippingService) {
  return async (envelope: EventEnvelope): Promise<void> => {
    if (envelope.eventType === "order.status_changed") {
      await handleOrderStatusChanged(service, envelope);
    }
  };
}
