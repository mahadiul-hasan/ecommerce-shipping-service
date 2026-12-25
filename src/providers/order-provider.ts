// Order snapshot lookup for shipment creation. CreateShipmentRequest only
// carries order_id + store_id; the address snapshot, customer, delivery
// charge and COD amount are read from the order server-side - never from
// the client. gRPC implementation is used when ORDER_SERVICE_ADDR is
// explicitly set; otherwise the in-memory stub (standalone/tests).
import * as grpc from "@grpc/grpc-js";
import type { AddressSnapshot } from "../domain/shipping.js";
import {
  SYSTEM_IDENTITY,
  createGrpcClient,
  moneyMinor,
  type GrpcClient,
  type Identity,
} from "../grpc/common.js";

export interface OrderSnapshot {
  orderId: string;
  storeId: string;
  customerId: string;
  address: AddressSnapshot;
  /** Order grand total = COD amount to collect, minor units. */
  codAmountMinor: number;
  deliveryChargeMinor: number;
  currency: string;
  status: string;
}

export interface OrderSnapshotProvider {
  getOrderSnapshot(
    orderId: string,
    storeId?: string,
    identity?: Identity,
  ): Promise<OrderSnapshot | null>;
}

/** Standalone stub: snapshots seeded in memory (dev/tests). */
export class InMemoryOrderSnapshotProvider implements OrderSnapshotProvider {
  private readonly orders = new Map<string, OrderSnapshot>();

  setOrder(order: OrderSnapshot): void {
    this.orders.set(order.orderId, order);
  }

  async getOrderSnapshot(orderId: string): Promise<OrderSnapshot | null> {
    return this.orders.get(orderId) ?? null;
  }
}

const STATUS_FROM_PROTO: Record<string, string> = {
  ORDER_STATUS_PENDING: "pending",
  ORDER_STATUS_CONFIRMED: "confirmed",
  ORDER_STATUS_PACKED: "packed",
  ORDER_STATUS_SHIPPED: "shipped",
  ORDER_STATUS_DELIVERED: "delivered",
  ORDER_STATUS_CANCELLED: "cancelled",
  ORDER_STATUS_RETURNED: "returned",
};

export class GrpcOrderSnapshotProvider implements OrderSnapshotProvider {
  private readonly client: GrpcClient;

  constructor(address: string, deadlineMs?: number) {
    this.client = createGrpcClient({
      protoFiles: ["order.proto"],
      serviceName: "OrderService",
      address,
      callerService: "shipping-service",
      deadlineMs,
    });
  }

  async getOrderSnapshot(
    orderId: string,
    storeId?: string,
    _identity?: Identity,
  ): Promise<OrderSnapshot | null> {
    let order: any;
    try {
      order = await this.client.call(
        "GetOrder",
        { actorUserId: "", orderId, storeId: storeId ?? "" },
        SYSTEM_IDENTITY("shipping-service", ["order:read"]),
      );
    } catch (err) {
      if ((err as { code?: number })?.code === grpc.status.NOT_FOUND) return null;
      throw err;
    }
    const a = order.deliveryAddress ?? {};
    return {
      orderId: order.orderId,
      storeId: order.storeId,
      customerId: order.customerUserId,
      address: {
        recipientName: a.recipientName ?? "",
        phone: a.phone ?? "",
        line1: a.streetAddress ?? "",
        line2: null,
        city: a.area || a.district || "",
        district: a.district ?? "",
        postalCode: a.postalCode || null,
        division: a.division ?? "",
        area: a.area ?? "",
      },
      codAmountMinor: moneyMinor(order.grandTotal),
      deliveryChargeMinor: moneyMinor(order.deliveryCharge),
      currency: order.grandTotal?.currency || "BDT",
      status: STATUS_FROM_PROTO[order.status as string] ?? "pending",
    };
  }

  close(): void {
    this.client.close();
  }
}
