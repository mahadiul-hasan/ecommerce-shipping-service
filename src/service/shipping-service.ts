import { randomUUID } from "node:crypto";
import {
  assertTransition,
  assertValidMoneyMinor,
  computeQuote,
  maskPhone,
  zoneCoversArea,
  type AddressSnapshot,
  type ChargeQuote,
  type DeliveryCharge,
  type DeliveryZone,
  type Shipment,
  type ShipmentHistoryEntry,
  type ShipmentStatus,
} from "../domain/shipping.js";
import {
  ForbiddenError,
  assertPlatformPermission,
  assertStorePermission,
  hasPlatformPermission,
  hasStorePermission,
  type Actor,
} from "../rbac/permissions.js";
import type { ShippingStore } from "../repository/shipping-repository.js";

// Business logic for shipping-service. Transport (gRPC, planned on
// GRPC_PORT) stays a thin adapter over this class; all authorization,
// transition guards and privacy rules are enforced here so no caller
// can bypass them.

export interface CreateShipmentInput {
  orderId: string;
  storeId: string;
  customerId: string;
  zoneId?: string | null;
  address: AddressSnapshot;
  /**
   * COD amount to collect, integer minor units. Supplied by the ORDER
   * flow (server-side order total), never by the customer/frontend.
   */
  codAmountMinor: number;
  currency?: string;
}

/** Shipment as a given actor may see it (phone masking applied). */
export interface ShipmentView extends Omit<Shipment, "address"> {
  address: AddressSnapshot;
  /** True when address.phone has been masked for this actor. */
  phoneMasked: boolean;
}

const ASSIGNABLE_STATUSES: readonly ShipmentStatus[] = [
  "created",
  "picked_up",
  "in_transit",
];

export class ShippingService {
  constructor(
    private readonly store: ShippingStore,
    private readonly defaultCurrency = "BDT",
  ) {}

  // --- Zones & charges ----------------------------------------------------

  /** Zones are platform geography: platform shipping:manage_zones only. */
  async createZone(
    actor: Actor,
    input: { name: string; areas: string[] },
  ): Promise<DeliveryZone> {
    assertPlatformPermission(actor, "shipping:manage_zones");
    const now = new Date();
    return this.store.createZone({
      id: randomUUID(),
      name: input.name,
      areas: input.areas,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
  }

  async listZones(): Promise<DeliveryZone[]> {
    return this.store.listZones();
  }

  /**
   * Set a delivery charge. storeId null = platform default (platform
   * permission); storeId set = that store's override (store-scoped
   * shipping:manage_zones, i.e. store owner/manager).
   */
  async setCharge(
    actor: Actor,
    input: {
      zoneId: string;
      storeId: string | null;
      chargeMinor: number;
      freeDeliveryThresholdMinor?: number | null;
      currency?: string;
    },
  ): Promise<DeliveryCharge> {
    assertValidMoneyMinor(input.chargeMinor, "chargeMinor");
    if (input.freeDeliveryThresholdMinor != null) {
      assertValidMoneyMinor(
        input.freeDeliveryThresholdMinor,
        "freeDeliveryThresholdMinor",
      );
    }
    if (input.storeId === null) {
      assertPlatformPermission(actor, "shipping:manage_zones");
    } else {
      assertStorePermission(actor, input.storeId, "shipping:manage_zones");
    }
    const zone = await this.store.getZone(input.zoneId);
    if (!zone) throw new Error(`Delivery zone not found: ${input.zoneId}`);
    const now = new Date();
    return this.store.upsertCharge({
      id: randomUUID(),
      zoneId: input.zoneId,
      storeId: input.storeId,
      chargeMinor: input.chargeMinor,
      freeDeliveryThresholdMinor: input.freeDeliveryThresholdMinor ?? null,
      currency: input.currency ?? this.defaultCurrency,
      createdAt: now,
      updatedAt: now,
    });
  }

  /**
   * Quote the delivery charge for a store + destination. Destination is a
   * zoneId, or an area/district name matched against zone area lists.
   * Store override beats platform default; subtotal at/above the
   * free-delivery threshold makes the charge 0.
   */
  async quoteCharge(input: {
    storeId: string;
    zoneId?: string;
    area?: string;
    subtotalMinor?: number;
  }): Promise<ChargeQuote> {
    let zone: DeliveryZone | null = null;
    if (input.zoneId) {
      zone = await this.store.getZone(input.zoneId);
    } else if (input.area) {
      const zones = await this.store.listZones();
      zone = zones.find((z) => zoneCoversArea(z, input.area!)) ?? null;
    } else {
      throw new Error("quoteCharge needs a zoneId or an area/district");
    }
    if (!zone || !zone.isActive) {
      throw new Error("No active delivery zone covers this destination");
    }
    const charges = await this.store.listCharges(zone.id);
    return computeQuote({
      zone,
      platformCharge: charges.find((c) => c.storeId === null) ?? null,
      storeCharge: charges.find((c) => c.storeId === input.storeId) ?? null,
      subtotalMinor: input.subtotalMinor,
    });
  }

  // --- Shipments ----------------------------------------------------------

  /**
   * Create a shipment from an order. Called by the order flow
   * (service-to-service), not by customers: the COD amount is the
   * server-side order total. Emits shipment.created via the outbox.
   */
  async createShipment(
    actor: Actor,
    input: CreateShipmentInput,
  ): Promise<ShipmentView> {
    assertValidMoneyMinor(input.codAmountMinor, "codAmountMinor");
    // Seller of the store, or a platform caller holding shipping:read
    // (order-service system actor), may create the shipment.
    if (!hasPlatformPermission(actor, "shipping:read")) {
      assertStorePermission(actor, input.storeId, "shipping:read");
    }
    const now = new Date();
    const shipment: Shipment = {
      id: randomUUID(),
      orderId: input.orderId,
      storeId: input.storeId,
      customerId: input.customerId,
      zoneId: input.zoneId ?? null,
      address: input.address,
      codAmountMinor: input.codAmountMinor,
      currency: input.currency ?? this.defaultCurrency,
      status: "created",
      deliveryPersonId: null,
      createdAt: now,
      updatedAt: now,
      deliveredAt: null,
    };
    const saved = await this.store.createShipment(
      shipment,
      this.history(shipment.id, null, "created", actor.userId, "Shipment created"),
      {
        type: "shipment.created",
        aggregateId: shipment.id,
        payload: {
          shipmentId: shipment.id,
          orderId: shipment.orderId,
          storeId: shipment.storeId,
          customerId: shipment.customerId,
          codAmountMinor: shipment.codAmountMinor,
          currency: shipment.currency,
          status: shipment.status,
        },
      },
    );
    return this.toView(saved, actor);
  }

  /**
   * Assign (or reassign, before out_for_delivery) a delivery person.
   * Requires shipping:assign in the shipment's store (owner/manager/staff)
   * or the platform permission.
   */
  async assignDeliveryPerson(
    actor: Actor,
    shipmentId: string,
    deliveryPersonId: string,
  ): Promise<ShipmentView> {
    const shipment = await this.mustGet(shipmentId);
    assertStorePermission(actor, shipment.storeId, "shipping:assign");
    if (!ASSIGNABLE_STATUSES.includes(shipment.status)) {
      throw new Error(
        `Cannot assign a delivery person while shipment is '${shipment.status}'`,
      );
    }
    const updated: Shipment = {
      ...shipment,
      deliveryPersonId,
      updatedAt: new Date(),
    };
    const saved = await this.store.updateShipment(
      updated,
      this.history(
        shipment.id, shipment.status, shipment.status, actor.userId,
        `Assigned to delivery person ${deliveryPersonId}`,
      ),
      null, // assignment is audited in history; no broker event in Phase 2
    );
    return this.toView(saved, actor);
  }

  /**
   * Move a shipment along the status flow. Guards: transition must be in
   * SHIPMENT_TRANSITIONS; a delivery person may only update shipments
   * assigned to THEM; store members need shipping:update_status in the
   * shipment's store. Emits shipment.status_changed via the outbox.
   */
  async updateStatus(
    actor: Actor,
    shipmentId: string,
    toStatus: ShipmentStatus,
    note?: string,
  ): Promise<ShipmentView> {
    const shipment = await this.mustGet(shipmentId);
    const isAssignedDelivery = shipment.deliveryPersonId === actor.userId;
    if (!isAssignedDelivery) {
      assertStorePermission(actor, shipment.storeId, "shipping:update_status");
    }
    assertTransition(shipment.status, toStatus);
    const now = new Date();
    const updated: Shipment = {
      ...shipment,
      status: toStatus,
      updatedAt: now,
      deliveredAt: toStatus === "delivered" ? now : shipment.deliveredAt,
    };
    const saved = await this.store.updateShipment(
      updated,
      this.history(shipment.id, shipment.status, toStatus, actor.userId, note ?? null),
      {
        type: "shipment.status_changed",
        aggregateId: shipment.id,
        payload: {
          shipmentId: shipment.id,
          orderId: shipment.orderId,
          storeId: shipment.storeId,
          customerId: shipment.customerId,
          fromStatus: shipment.status,
          toStatus,
          deliveryPersonId: shipment.deliveryPersonId,
          codAmountMinor: shipment.codAmountMinor,
          currency: shipment.currency,
        },
      },
    );
    return this.toView(saved, actor);
  }

  // --- Reads (privacy-scoped) ----------------------------------------------

  async getShipment(actor: Actor, shipmentId: string): Promise<ShipmentView> {
    const shipment = await this.mustGet(shipmentId);
    this.assertCanView(actor, shipment);
    return this.toView(shipment, actor);
  }

  /** Customer: own shipments only. */
  async listMyShipments(
    actor: Actor,
    limit = 20,
    offset = 0,
  ): Promise<ShipmentView[]> {
    const rows = await this.store.listShipments({
      customerId: actor.userId,
      limit,
      offset,
    });
    return rows.map((s) => this.toView(s, actor));
  }

  /** Delivery person: ONLY shipments assigned to them, never anyone else's. */
  async listMyDeliveries(
    actor: Actor,
    limit = 20,
    offset = 0,
  ): Promise<ShipmentView[]> {
    const rows = await this.store.listShipments({
      deliveryPersonId: actor.userId,
      limit,
      offset,
    });
    return rows.map((s) => this.toView(s, actor));
  }

  /** Seller: shipments of one store, store-scoped shipping:read. */
  async listStoreShipments(
    actor: Actor,
    storeId: string,
    limit = 20,
    offset = 0,
  ): Promise<ShipmentView[]> {
    assertStorePermission(actor, storeId, "shipping:read");
    const rows = await this.store.listShipments({ storeId, limit, offset });
    return rows.map((s) => this.toView(s, actor));
  }

  async listHistory(
    actor: Actor,
    shipmentId: string,
  ): Promise<ShipmentHistoryEntry[]> {
    const shipment = await this.mustGet(shipmentId);
    this.assertCanView(actor, shipment);
    return this.store.listHistory(shipmentId);
  }

  // --- Internals ------------------------------------------------------------

  private async mustGet(shipmentId: string): Promise<Shipment> {
    const shipment = await this.store.getShipment(shipmentId);
    if (!shipment) throw new Error(`Shipment not found: ${shipmentId}`);
    return shipment;
  }

  private assertCanView(actor: Actor, shipment: Shipment): void {
    if (shipment.customerId === actor.userId) return; // own order
    if (shipment.deliveryPersonId === actor.userId) return; // own delivery
    if (hasPlatformPermission(actor, "shipping:read")) return;
    if (hasStorePermission(actor, shipment.storeId, "shipping:read")) return;
    throw new ForbiddenError("Cannot access this shipment");
  }

  /**
   * Phone-privacy rule: the assigned delivery person sees the customer's
   * full phone ONLY while the shipment is out_for_delivery (when they
   * actually need to call); before and after that it is masked. The
   * customer themselves and store members with shipping:read (who took
   * the order) see it unmasked.
   */
  private toView(shipment: Shipment, actor: Actor): ShipmentView {
    const isAssignedDelivery = shipment.deliveryPersonId === actor.userId;
    const isCustomer = shipment.customerId === actor.userId;
    const masked =
      isAssignedDelivery &&
      !isCustomer &&
      shipment.status !== "out_for_delivery";
    return {
      ...shipment,
      address: {
        ...shipment.address,
        phone: masked ? maskPhone(shipment.address.phone) : shipment.address.phone,
      },
      phoneMasked: masked,
    };
  }

  private history(
    shipmentId: string,
    fromStatus: ShipmentStatus | null,
    toStatus: ShipmentStatus,
    actorId: string,
    note: string | null,
  ): ShipmentHistoryEntry {
    return {
      id: randomUUID(),
      shipmentId,
      fromStatus,
      toStatus,
      actorId,
      note,
      createdAt: new Date(),
    };
  }
}
