import assert from "node:assert/strict";
import { test } from "node:test";
import * as grpc from "@grpc/grpc-js";
import { handleOrderStatusChanged } from "../events/handlers.js";
import {
  EventPublisher,
  FakeEventTransport,
  buildEnvelope,
} from "../events/publisher.js";
import {
  createGrpcClient,
  loadPlatformPackage,
  startGrpcServer,
  stopGrpcServer,
  unary,
  type Identity,
} from "../grpc/common.js";
import { startShippingGrpcServer } from "../grpc/shipping-grpc.js";
import {
  GrpcOrderSnapshotProvider,
  InMemoryOrderSnapshotProvider,
  type OrderSnapshot,
} from "../providers/order-provider.js";
import { InMemoryShippingStore } from "../repository/in-memory.js";
import { ShippingService } from "../service/shipping-service.js";

// gRPC handler tests (ephemeral port, real client), order snapshot
// provider against a fake order-service, consumer safety net and event
// normalization. No live broker / database involved.

const admin: Identity = {
  userId: "admin-1",
  permissions: ["shipping:manage_zones", "shipping:assign", "shipping:read"],
  storeIds: [],
  roles: ["admin"],
};
const seller: Identity = {
  userId: "seller-1",
  permissions: ["shipping:read", "shipping:assign", "shipping:update_status", "shipping:manage_zones"],
  storeIds: ["store-1"],
  roles: ["seller"],
};
const rider: Identity = {
  userId: "rider-1",
  permissions: ["delivery:read_own", "delivery:update_status"],
  storeIds: [],
  roles: ["delivery_person"],
};
const customer: Identity = {
  userId: "customer-1",
  permissions: [],
  storeIds: [],
  roles: ["customer"],
};
const system: Identity = {
  userId: "order-service",
  permissions: ["shipping:read", "shipping:create"],
  storeIds: [],
  roles: ["system"],
};

const orderSnapshot: OrderSnapshot = {
  orderId: "order-1",
  storeId: "store-1",
  customerId: "customer-1",
  address: {
    recipientName: "Test Customer",
    phone: "01712345678",
    line1: "House 1, Road 2",
    line2: null,
    city: "Mirpur",
    district: "Dhaka",
    postalCode: "1216",
    division: "Dhaka",
    area: "Mirpur",
  },
  codAmountMinor: 129900,
  deliveryChargeMinor: 6000,
  currency: "BDT",
  status: "confirmed",
};

function makeService(orderProvider?: InMemoryOrderSnapshotProvider | GrpcOrderSnapshotProvider) {
  const store = new InMemoryShippingStore();
  const orders = orderProvider ?? new InMemoryOrderSnapshotProvider();
  if (orders instanceof InMemoryOrderSnapshotProvider) orders.setOrder(orderSnapshot);
  const service = new ShippingService(store, "BDT", { orderProvider: orders });
  return { store, service };
}

async function withShippingServer<T>(
  service: ShippingService,
  fn: (client: ReturnType<typeof createGrpcClient>) => Promise<T>,
): Promise<T> {
  const { server, port } = await startShippingGrpcServer(service, 0);
  const client = createGrpcClient({
    protoFiles: ["shipping.proto"],
    serviceName: "ShippingService",
    address: `localhost:${port}`,
    callerService: "test",
  });
  try {
    return await fn(client);
  } finally {
    client.close();
    await stopGrpcServer(server);
  }
}

async function seedZone(client: ReturnType<typeof createGrpcClient>) {
  return client.call(
    "CreateDeliveryZone",
    {
      actorUserId: "admin-1",
      storeId: "",
      name: "Inside Dhaka",
      divisions: ["Dhaka"],
      districts: ["Dhaka"],
      areas: ["Mirpur", "Uttara"],
      baseCharge: { amountMinor: "6000", currency: "BDT" },
      freeDeliveryThreshold: { amountMinor: "100000", currency: "BDT" },
      estimatedDaysMin: 1,
      estimatedDaysMax: 2,
      sortOrder: 0,
    },
    admin,
  );
}

test("gRPC zones: create/list/update/delete + quote with free threshold", async () => {
  const { service } = makeService();
  await withShippingServer(service, async (client) => {
    const zone = await seedZone(client);
    assert.equal(zone.name, "Inside Dhaka");
    assert.equal(zone.baseCharge.amountMinor, "6000");
    assert.equal(zone.freeDeliveryThreshold.amountMinor, "100000");
    assert.equal(zone.isActive, true);

    const list = await client.call(
      "ListDeliveryZones",
      { storeId: "store-1", onlyActive: true },
      customer,
    );
    assert.equal(list.zones.length, 1);

    const quote = await client.call(
      "QuoteDeliveryCharge",
      {
        storeId: "store-1",
        division: "Dhaka",
        district: "Dhaka",
        area: "Mirpur",
        subtotal: { amountMinor: "50000", currency: "BDT" },
        itemCount: 1,
      },
      system,
    );
    assert.equal(quote.deliveryCharge.amountMinor, "6000");
    assert.equal(quote.zoneId, zone.zoneId);
    assert.equal(quote.isFreeDelivery, false);
    assert.equal(quote.estimatedDaysMax, 2);

    const freeQuote = await client.call(
      "QuoteDeliveryCharge",
      {
        storeId: "store-1",
        division: "Dhaka",
        district: "Dhaka",
        area: "Mirpur",
        subtotal: { amountMinor: "100000", currency: "BDT" },
        itemCount: 1,
      },
      system,
    );
    assert.equal(freeQuote.deliveryCharge.amountMinor, "0");
    assert.equal(freeQuote.isFreeDelivery, true);

    // Uncovered destination -> FAILED_PRECONDITION.
    await assert.rejects(
      client.call(
        "QuoteDeliveryCharge",
        {
          storeId: "store-1",
          division: "Khulna",
          district: "Khulna",
          area: "Sonadanga",
          subtotal: { amountMinor: "50000", currency: "BDT" },
          itemCount: 1,
        },
        system,
      ),
      (err: any) => err.code === grpc.status.FAILED_PRECONDITION,
    );

    // Customer cannot manage zones.
    await assert.rejects(
      client.call(
        "CreateDeliveryZone",
        { actorUserId: "customer-1", storeId: "", name: "Nope", baseCharge: { amountMinor: "100", currency: "BDT" } },
        customer,
      ),
      (err: any) => err.code === grpc.status.PERMISSION_DENIED,
    );

    const updated = await client.call(
      "UpdateDeliveryZone",
      {
        actorUserId: "admin-1",
        zoneId: zone.zoneId,
        name: "Inside Dhaka City",
        divisions: ["Dhaka"],
        districts: ["Dhaka"],
        areas: ["Mirpur", "Uttara", "Banani"],
        baseCharge: { amountMinor: "7000", currency: "BDT" },
        freeDeliveryThreshold: { amountMinor: "100000", currency: "BDT" },
        estimatedDaysMin: 1,
        estimatedDaysMax: 3,
        isActive: true,
        sortOrder: 0,
      },
      admin,
    );
    assert.equal(updated.name, "Inside Dhaka City");
    assert.equal(updated.baseCharge.amountMinor, "7000");

    await client.call(
      "DeleteDeliveryZone",
      { actorUserId: "admin-1", zoneId: zone.zoneId },
      admin,
    );
    const afterDelete = await client.call(
      "ListDeliveryZones",
      { storeId: "", onlyActive: false },
      admin,
    );
    assert.equal(afterDelete.zones.length, 0);
  });
});

test("gRPC shipment flow: create (idempotent), assign, status, phone masking", async () => {
  const { service } = makeService();
  await withShippingServer(service, async (client) => {
    await seedZone(client);

    const created = await client.call(
      "CreateShipment",
      { actorUserId: "", orderId: "order-1", storeId: "store-1" },
      system,
    );
    assert.equal(created.status, "SHIPMENT_STATUS_PENDING");
    assert.equal(created.deliveryCharge.amountMinor, "6000");
    assert.equal(created.customerPhone, "01712345678"); // system/store view
    assert.match(created.trackingCode, /^TRK-/);
    assert.equal(created.recipientName, "Test Customer");

    // Idempotent: same order returns the same shipment.
    const again = await client.call(
      "CreateShipment",
      { actorUserId: "", orderId: "order-1", storeId: "store-1" },
      system,
    );
    assert.equal(again.shipmentId, created.shipmentId);

    // Unknown order in standalone mode -> FAILED_PRECONDITION with guidance.
    await assert.rejects(
      client.call(
        "CreateShipment",
        { actorUserId: "", orderId: "missing-order", storeId: "store-1" },
        system,
      ),
      (err: any) =>
        err.code === grpc.status.FAILED_PRECONDITION &&
        /ORDER_SERVICE_ADDR/.test(err.details ?? err.message),
    );

    const assigned = await client.call(
      "AssignDeliveryPerson",
      { actorUserId: "seller-1", shipmentId: created.shipmentId, deliveryPersonUserId: "rider-1" },
      seller,
    );
    assert.equal(assigned.status, "SHIPMENT_STATUS_ASSIGNED");
    assert.equal(assigned.deliveryPersonUserId, "rider-1");
    assert.notEqual(assigned.assignedAt, "0");

    // Rider view before out_for_delivery: phone masked.
    const riderView = await client.call(
      "GetShipment",
      { actorUserId: "rider-1", shipmentId: created.shipmentId },
      rider,
    );
    assert.equal(riderView.customerPhone, "********678");

    const deliveries = await client.call(
      "ListMyDeliveries",
      {
        pagination: { page: 1, pageSize: 10 },
        deliveryPersonUserId: "rider-1",
        status: "SHIPMENT_STATUS_UNSPECIFIED",
      },
      rider,
    );
    assert.equal(deliveries.shipments.length, 1);
    assert.equal(deliveries.pagination.totalItems, "1");

    for (const status of [
      "SHIPMENT_STATUS_PICKED_UP",
      "SHIPMENT_STATUS_IN_TRANSIT",
      "SHIPMENT_STATUS_OUT_FOR_DELIVERY",
    ]) {
      const view = await client.call(
        "UpdateShipmentStatus",
        { actorUserId: "rider-1", shipmentId: created.shipmentId, newStatus: status, note: "" },
        rider,
      );
      assert.equal(view.status, status);
      if (status === "SHIPMENT_STATUS_OUT_FOR_DELIVERY") {
        assert.equal(view.customerPhone, "01712345678"); // full only now
      }
    }

    const delivered = await client.call(
      "UpdateShipmentStatus",
      { actorUserId: "rider-1", shipmentId: created.shipmentId, newStatus: "SHIPMENT_STATUS_DELIVERED" },
      rider,
    );
    assert.equal(delivered.status, "SHIPMENT_STATUS_DELIVERED");
    assert.equal(delivered.customerPhone, "********678"); // masked again
    assert.notEqual(delivered.deliveredAt, "0");
    assert.ok(delivered.statusHistory.length >= 5);

    const storeShipments = await client.call(
      "ListStoreShipments",
      {
        pagination: { page: 1, pageSize: 10 },
        actorUserId: "seller-1",
        storeId: "store-1",
        status: "SHIPMENT_STATUS_DELIVERED",
      },
      seller,
    );
    assert.equal(storeShipments.shipments.length, 1);

    // ASSIGNED is not a direct transition.
    await assert.rejects(
      client.call(
        "UpdateShipmentStatus",
        { actorUserId: "seller-1", shipmentId: created.shipmentId, newStatus: "SHIPMENT_STATUS_ASSIGNED" },
        seller,
      ),
      (err: any) => err.code === grpc.status.INVALID_ARGUMENT,
    );
  });
});

test("order snapshot provider reads fake order-service GetOrder", async () => {
  const pkg = loadPlatformPackage(["order.proto"]);
  const { server, port } = await startGrpcServer(
    pkg.OrderService.service,
    {
      GetOrder: unary(async (req: any, identity: Identity) => {
        assert.equal(identity.roles.includes("system"), true);
        if (req.orderId !== "order-1") {
          const err: any = new Error("not found");
          err.code = grpc.status.NOT_FOUND;
          throw err;
        }
        return {
          orderId: "order-1",
          customerUserId: "customer-1",
          storeId: "store-1",
          status: "ORDER_STATUS_CONFIRMED",
          grandTotal: { amountMinor: "129900", currency: "BDT" },
          deliveryCharge: { amountMinor: "6000", currency: "BDT" },
          deliveryAddress: {
            addressId: "address-1",
            recipientName: "Test Customer",
            phone: "01712345678",
            division: "Dhaka",
            district: "Dhaka",
            area: "Mirpur",
            streetAddress: "House 1, Road 2",
            postalCode: "1216",
          },
        };
      }),
    },
    0,
  );
  try {
    const provider = new GrpcOrderSnapshotProvider(`localhost:${port}`);
    const snapshot = await provider.getOrderSnapshot("order-1", "store-1");
    assert.equal(snapshot?.codAmountMinor, 129900);
    assert.equal(snapshot?.address.area, "Mirpur");
    assert.equal(await provider.getOrderSnapshot("missing"), null);

    const { service } = makeService(provider);
    const view = await service.ensureShipmentForOrder(
      { userId: "order-service", permissions: ["shipping:create"], memberships: [], roles: ["system"] },
      "order-1",
      "store-1",
    );
    assert.equal(view?.codAmountMinor, 129900);
    assert.equal(view?.deliveryChargeMinor, 6000);
    provider.close();
  } finally {
    await stopGrpcServer(server);
  }
});

test("order.status_changed shipped consumer ensures shipment idempotently", async () => {
  const { service } = makeService();
  const shipped = buildEnvelope(
    {
      type: "order.status_changed",
      aggregateId: "order-1",
      payload: {
        orderId: "order-1",
        storeId: "store-1",
        customerUserId: "customer-1",
        previousStatus: "packed",
        newStatus: "shipped",
      },
    },
    "order-service",
  );
  assert.equal(await handleOrderStatusChanged(service, shipped), true);
  // Duplicate delivery: still true, still one shipment.
  assert.equal(await handleOrderStatusChanged(service, shipped), true);
  const deliveries = await service.listStoreShipments(
    { userId: "seller-1", permissions: ["shipping:read"], memberships: [], storeIds: ["store-1"] },
    "store-1",
  );
  assert.equal(deliveries.length, 1);

  // Non-shipped statuses are ignored.
  const confirmed = buildEnvelope(
    {
      type: "order.status_changed",
      aggregateId: "order-1",
      payload: { orderId: "order-1", storeId: "store-1", newStatus: "confirmed" },
    },
    "order-service",
  );
  assert.equal(await handleOrderStatusChanged(service, confirmed), false);
});

test("shipment event payloads normalize to master schemas", async () => {
  const transport = new FakeEventTransport();
  const publisher = new EventPublisher("shipping-service", transport);
  await publisher.publish({
    type: "shipment.created",
    aggregateId: "ship-1",
    payload: {
      shipmentId: "ship-1",
      orderId: "order-1",
      storeId: "store-1",
      customerId: "customer-1",
      status: "created",
      deliveryChargeMinor: 6000,
      currency: "BDT",
      trackingCode: "TRK-ABC",
      codAmountMinor: 129900,
    },
  });
  const created = transport.published[0].envelope;
  assert.equal(created.payload.status, "pending");
  assert.equal(created.payload.customerUserId, "customer-1");
  assert.equal("codAmountMinor" in created.payload, false);

  await publisher.publish({
    type: "shipment.status_changed",
    aggregateId: "ship-1",
    payload: {
      shipmentId: "ship-1",
      orderId: "order-1",
      storeId: "store-1",
      fromStatus: "created",
      toStatus: "failed",
      deliveryPersonId: "rider-1",
      actorId: "rider-1",
    },
  });
  const changed = transport.published[1].envelope;
  assert.equal(changed.payload.previousStatus, "pending");
  assert.equal(changed.payload.newStatus, "failed_attempt");
  assert.equal(changed.payload.deliveryPersonUserId, "rider-1");
});
