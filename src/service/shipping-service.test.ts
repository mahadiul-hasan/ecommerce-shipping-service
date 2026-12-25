import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { InvalidTransitionError, maskPhone } from "../domain/shipping.js";
import { ForbiddenError, type Actor } from "../rbac/permissions.js";
import { InMemoryShippingStore } from "../repository/in-memory.js";
import { ShippingService } from "./shipping-service.js";

// Unit tests over the in-memory store: charge quoting, status transitions,
// assignment + own-only visibility, and the phone-masking privacy rule.

const STORE = "store-1";
const OTHER_STORE = "store-2";

const platformAdmin: Actor = {
  userId: "admin-1",
  permissions: ["shipping:manage_zones", "shipping:assign", "shipping:read"],
  memberships: [],
};
const seller: Actor = {
  userId: "seller-1",
  permissions: [],
  memberships: [{ storeId: STORE, role: "owner" }],
};
const otherSeller: Actor = {
  userId: "seller-2",
  permissions: [],
  memberships: [{ storeId: OTHER_STORE, role: "owner" }],
};
const customer: Actor = { userId: "customer-1", permissions: [], memberships: [] };
const rider: Actor = {
  userId: "rider-1", permissions: [], memberships: [], isDeliveryPerson: true,
};
const otherRider: Actor = {
  userId: "rider-2", permissions: [], memberships: [], isDeliveryPerson: true,
};

async function setup() {
  const store = new InMemoryShippingStore();
  const svc = new ShippingService(store, "BDT");
  const zone = await svc.createZone(platformAdmin, {
    name: "Dhaka",
    areas: ["Dhaka", "Mirpur", "Uttara"],
  });
  // Platform default: 60.00 BDT, free at/above 1000.00 BDT subtotal.
  await svc.setCharge(platformAdmin, {
    zoneId: zone.id, storeId: null,
    chargeMinor: 6000, freeDeliveryThresholdMinor: 100000,
  });
  return { store, svc, zone };
}

async function makeShipment(svc: ShippingService, zoneId: string) {
  return svc.createShipment(seller, {
    orderId: "order-1",
    storeId: STORE,
    customerId: customer.userId,
    zoneId,
    address: {
      recipientName: "Test Customer",
      phone: "01712345678",
      line1: "House 1, Road 2",
      line2: null,
      city: "Dhaka",
      district: "Mirpur",
      postalCode: "1216",
    },
    codAmountMinor: 129900, // server-side order total, minor units
  });
}

describe("charge quote", () => {
  test("platform default applies when the store has no override", async () => {
    const { svc, zone } = await setup();
    const quote = await svc.quoteCharge({ storeId: STORE, zoneId: zone.id });
    assert.equal(quote.chargeMinor, 6000);
    assert.equal(quote.appliedRule, "platform_default");
    assert.equal(quote.isFreeDelivery, false);
  });

  test("area/district name resolves to its zone (case-insensitive)", async () => {
    const { svc } = await setup();
    const quote = await svc.quoteCharge({ storeId: STORE, area: "mirpur" });
    assert.equal(quote.zoneName, "Dhaka");
    assert.equal(quote.chargeMinor, 6000);
  });

  test("store override beats the platform default", async () => {
    const { svc, zone } = await setup();
    await svc.setCharge(seller, {
      zoneId: zone.id, storeId: STORE, chargeMinor: 4000,
    });
    const own = await svc.quoteCharge({ storeId: STORE, zoneId: zone.id });
    assert.equal(own.chargeMinor, 4000);
    assert.equal(own.appliedRule, "store_override");
    // Another store still gets the platform default.
    const other = await svc.quoteCharge({ storeId: OTHER_STORE, zoneId: zone.id });
    assert.equal(other.chargeMinor, 6000);
    assert.equal(other.appliedRule, "platform_default");
  });

  test("free delivery at/above the threshold, charged below it", async () => {
    const { svc, zone } = await setup();
    const below = await svc.quoteCharge({
      storeId: STORE, zoneId: zone.id, subtotalMinor: 99999,
    });
    assert.equal(below.chargeMinor, 6000);
    const at = await svc.quoteCharge({
      storeId: STORE, zoneId: zone.id, subtotalMinor: 100000,
    });
    assert.equal(at.chargeMinor, 0);
    assert.equal(at.isFreeDelivery, true);
    assert.equal(at.appliedRule, "free_threshold");
  });

  test("store override without threshold inherits the platform threshold", async () => {
    const { svc, zone } = await setup();
    await svc.setCharge(seller, {
      zoneId: zone.id, storeId: STORE, chargeMinor: 4000,
    });
    const quote = await svc.quoteCharge({
      storeId: STORE, zoneId: zone.id, subtotalMinor: 150000,
    });
    assert.equal(quote.chargeMinor, 0);
    assert.equal(quote.appliedRule, "free_threshold");
  });

  test("only the store's own owner/manager may set its override", async () => {
    const { svc, zone } = await setup();
    await assert.rejects(
      svc.setCharge(otherSeller, {
        zoneId: zone.id, storeId: STORE, chargeMinor: 1000,
      }),
      ForbiddenError,
    );
    await assert.rejects(
      svc.setCharge(seller, {
        zoneId: zone.id, storeId: null, chargeMinor: 1000,
      }),
      ForbiddenError, // platform default needs the platform permission
    );
  });

  test("float / negative money is rejected", async () => {
    const { svc, zone } = await setup();
    await assert.rejects(
      svc.setCharge(platformAdmin, {
        zoneId: zone.id, storeId: null, chargeMinor: 60.5,
      }),
      /minor units/,
    );
    await assert.rejects(
      svc.quoteCharge({ storeId: STORE, zoneId: zone.id, subtotalMinor: -1 }),
      /minor units/,
    );
  });
});

describe("shipment lifecycle", () => {
  test("happy path with audit history and outbox events", async () => {
    const { store, svc, zone } = await setup();
    const shipment = await makeShipment(svc, zone.id);
    assert.equal(shipment.status, "created");
    assert.equal(shipment.codAmountMinor, 129900);

    await svc.assignDeliveryPerson(seller, shipment.id, rider.userId);
    for (const next of ["picked_up", "in_transit", "out_for_delivery", "delivered"] as const) {
      const view = await svc.updateStatus(rider, shipment.id, next);
      assert.equal(view.status, next);
    }
    const done = await svc.getShipment(customer, shipment.id);
    assert.ok(done.deliveredAt instanceof Date);

    const history = await svc.listHistory(seller, shipment.id);
    assert.deepEqual(
      history.map((h) => h.toStatus),
      ["created", "created", "picked_up", "in_transit", "out_for_delivery", "delivered"],
    );
    assert.deepEqual(
      store.events.map((e) => e.type),
      [
        "shipment.created",
        "shipment.status_changed",
        "shipment.status_changed",
        "shipment.status_changed",
        "shipment.status_changed",
      ],
    );
  });

  test("invalid transitions are rejected (skip, backwards, terminal)", async () => {
    const { svc, zone } = await setup();
    const shipment = await makeShipment(svc, zone.id);
    await svc.assignDeliveryPerson(seller, shipment.id, rider.userId);
    // created -> delivered skips the flow.
    await assert.rejects(
      svc.updateStatus(rider, shipment.id, "delivered"),
      InvalidTransitionError,
    );
    await svc.updateStatus(rider, shipment.id, "picked_up");
    // picked_up -> created goes backwards.
    await assert.rejects(
      svc.updateStatus(rider, shipment.id, "created"),
      InvalidTransitionError,
    );
    await svc.updateStatus(rider, shipment.id, "in_transit");
    await svc.updateStatus(rider, shipment.id, "out_for_delivery");
    await svc.updateStatus(rider, shipment.id, "failed");
    // failed -> out_for_delivery is the retry path, then delivered is terminal.
    await svc.updateStatus(rider, shipment.id, "out_for_delivery");
    await svc.updateStatus(rider, shipment.id, "delivered");
    await assert.rejects(
      svc.updateStatus(rider, shipment.id, "returned"),
      InvalidTransitionError,
    );
  });
});

describe("assignment and own-only visibility", () => {
  test("delivery person sees ONLY own assigned shipments", async () => {
    const { svc, zone } = await setup();
    const mine = await makeShipment(svc, zone.id);
    const theirs = await svc.createShipment(seller, {
      orderId: "order-2", storeId: STORE, customerId: "customer-2",
      zoneId: zone.id,
      address: {
        recipientName: "Other", phone: "01812345678", line1: "House 9",
        line2: null, city: "Dhaka", district: "Uttara", postalCode: null,
      },
      codAmountMinor: 50000,
    });
    await svc.assignDeliveryPerson(seller, mine.id, rider.userId);
    await svc.assignDeliveryPerson(seller, theirs.id, otherRider.userId);

    const myDeliveries = await svc.listMyDeliveries(rider);
    assert.deepEqual(myDeliveries.map((s) => s.id), [mine.id]);
    // Direct access to someone else's shipment is forbidden, and a
    // non-assigned rider cannot update its status either.
    await assert.rejects(svc.getShipment(rider, theirs.id), ForbiddenError);
    await assert.rejects(
      svc.updateStatus(rider, theirs.id, "picked_up"),
      ForbiddenError,
    );
    // Customer sees own shipments only; other store's seller sees nothing.
    assert.deepEqual(
      (await svc.listMyShipments(customer)).map((s) => s.id),
      [mine.id],
    );
    await assert.rejects(svc.getShipment(otherSeller, mine.id), ForbiddenError);
    await assert.rejects(
      svc.listStoreShipments(otherSeller, STORE),
      ForbiddenError,
    );
  });

  test("assignment needs shipping:assign and an assignable status", async () => {
    const { svc, zone } = await setup();
    const shipment = await makeShipment(svc, zone.id);
    await assert.rejects(
      svc.assignDeliveryPerson(customer, shipment.id, rider.userId),
      ForbiddenError,
    );
    await svc.assignDeliveryPerson(seller, shipment.id, rider.userId);
    await svc.updateStatus(rider, shipment.id, "picked_up");
    await svc.updateStatus(rider, shipment.id, "in_transit");
    await svc.updateStatus(rider, shipment.id, "out_for_delivery");
    // Too late to reassign once out for delivery.
    await assert.rejects(
      svc.assignDeliveryPerson(seller, shipment.id, otherRider.userId),
      /Cannot assign/,
    );
  });
});

describe("customer phone privacy", () => {
  test("maskPhone keeps only the last 3 digits", () => {
    assert.equal(maskPhone("01712345678"), "********678");
    assert.equal(maskPhone("123"), "***");
  });

  test("rider sees the full phone ONLY while out_for_delivery", async () => {
    const { svc, zone } = await setup();
    const shipment = await makeShipment(svc, zone.id);
    await svc.assignDeliveryPerson(seller, shipment.id, rider.userId);

    // Before out_for_delivery: masked for the rider, full for customer/seller.
    let riderView = await svc.getShipment(rider, shipment.id);
    assert.equal(riderView.address.phone, "********678");
    assert.equal(riderView.phoneMasked, true);
    assert.equal(
      (await svc.getShipment(customer, shipment.id)).address.phone,
      "01712345678",
    );
    assert.equal(
      (await svc.getShipment(seller, shipment.id)).address.phone,
      "01712345678",
    );

    await svc.updateStatus(rider, shipment.id, "picked_up");
    await svc.updateStatus(rider, shipment.id, "in_transit");
    riderView = (await svc.listMyDeliveries(rider))[0];
    assert.equal(riderView.address.phone, "********678");

    // Out for delivery: full number (they need to call the customer).
    const outView = await svc.updateStatus(rider, shipment.id, "out_for_delivery");
    assert.equal(outView.address.phone, "01712345678");
    assert.equal(outView.phoneMasked, false);

    // After delivery: masked again.
    const doneView = await svc.updateStatus(rider, shipment.id, "delivered");
    assert.equal(doneView.address.phone, "********678");
    assert.equal(doneView.phoneMasked, true);
  });
});
