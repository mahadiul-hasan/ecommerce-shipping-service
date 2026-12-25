import { randomUUID } from "node:crypto";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  assertTransition,
  assertValidMoneyMinor,
  computeQuote,
  maskPhone,
  zoneCoversArea,
  zoneCoversDestination,
  type AddressSnapshot,
  type ChargeQuote,
  type DeliveryCharge,
  type DeliveryZone,
  type Shipment,
  type ShipmentHistoryEntry,
  type ShipmentStatus,
} from "../domain/shipping.js";
import type { DomainEvent } from "../events/outbox.js";
import type { Identity } from "../grpc/common.js";
import type { OrderSnapshotProvider } from "../providers/order-provider.js";
import { InMemoryOrderSnapshotProvider } from "../providers/order-provider.js";
import {
  ForbiddenError,
  assertPlatformPermission,
  assertStorePermission,
  hasPlatformPermission,
  hasStorePermission,
  isPlatformActor,
  type Actor,
} from "../rbac/permissions.js";
import type { ShippingStore } from "../repository/shipping-repository.js";

// Business logic for shipping-service. Transport (gRPC on GRPC_PORT) is a
// thin adapter over this class; all authorization, transition guards and
// privacy rules are enforced here so no caller can bypass them.
//
// Zone model: a zone is geography (divisions/districts/areas); charges are
// per (zone, store|null) rows - platform default plus per-store override.
// The proto DeliveryZone merges both: CreateDeliveryZone with a store_id
// creates/updates that store's charge for the zone, and
// ListDeliveryZones(store_id) resolves override -> platform default.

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
  deliveryChargeMinor?: number;
  currency?: string;
}

/** Shipment as a given actor may see it (phone masking applied). */
export interface ShipmentView extends Omit<Shipment, "address"> {
  address: AddressSnapshot;
  /** True when address.phone has been masked for this actor. */
  phoneMasked: boolean;
}

/** Zone + resolved charge, as the proto DeliveryZone presents it. */
export interface ZoneView {
  zone: DeliveryZone;
  charge: DeliveryCharge | null;
  /** Store the charge belongs to; null = platform default. */
  chargeStoreId: string | null;
}

export interface ZoneInput {
  name: string;
  areas?: string[];
  storeId?: string | null;
  divisions?: string[];
  districts?: string[];
  estimatedDaysMin?: number;
  estimatedDaysMax?: number;
  sortOrder?: number;
  isActive?: boolean;
}

const ASSIGNABLE_STATUSES: readonly ShipmentStatus[] = [
  "created",
  "picked_up",
  "in_transit",
];

export class ShippingService {
  private readonly orderProvider: OrderSnapshotProvider;
  private readonly eventSink?: (events: DomainEvent[]) => Promise<void>;

  constructor(
    private readonly store: ShippingStore,
    private readonly defaultCurrency = "BDT",
    options: {
      orderProvider?: OrderSnapshotProvider;
      /** Direct event publish for in-memory mode (Postgres uses the relay). */
      eventSink?: (events: DomainEvent[]) => Promise<void>;
    } = {},
  ) {
    this.orderProvider = options.orderProvider ?? new InMemoryOrderSnapshotProvider();
    this.eventSink = options.eventSink;
  }

  private async emit(events: DomainEvent[]): Promise<void> {
    if (this.eventSink && events.length) await this.eventSink(events);
  }

  // --- Zones & charges ----------------------------------------------------

  /**
   * Create a zone. Platform zones (storeId null) need the platform
   * shipping:manage_zones permission; a store zone needs it in that store.
   */
  async createZone(actor: Actor, input: ZoneInput): Promise<DeliveryZone> {
    const storeId = input.storeId ?? null;
    if (storeId === null) {
      if (!isPlatformActor(actor)) assertPlatformPermission(actor, "shipping:manage_zones");
    } else {
      assertStorePermission(actor, storeId, "shipping:manage_zones");
    }
    if (!input.name?.trim()) throw new ValidationError("zone name is required");
    const now = new Date();
    const areas = [
      ...new Set([
        ...(input.areas ?? []),
        ...(input.divisions ?? []),
        ...(input.districts ?? []),
      ]),
    ];
    return this.store.createZone({
      id: randomUUID(),
      name: input.name,
      areas,
      isActive: input.isActive ?? true,
      storeId,
      divisions: input.divisions ?? [],
      districts: input.districts ?? [],
      estimatedDaysMin: input.estimatedDaysMin ?? 0,
      estimatedDaysMax: input.estimatedDaysMax ?? 0,
      sortOrder: input.sortOrder ?? 0,
      createdAt: now,
      updatedAt: now,
    });
  }

  async updateZone(
    actor: Actor,
    zoneId: string,
    input: Partial<ZoneInput>,
  ): Promise<DeliveryZone> {
    const zone = await this.store.getZone(zoneId);
    if (!zone) throw new NotFoundError(`Delivery zone not found: ${zoneId}`);
    if (zone.storeId === null) {
      if (!isPlatformActor(actor)) assertPlatformPermission(actor, "shipping:manage_zones");
    } else {
      assertStorePermission(actor, zone.storeId, "shipping:manage_zones");
    }
    const divisions = input.divisions ?? zone.divisions;
    const districts = input.districts ?? zone.districts;
    const areas = input.areas
      ? [...new Set([...input.areas, ...divisions, ...districts])]
      : zone.areas;
    return this.store.updateZone({
      ...zone,
      name: input.name?.trim() ? input.name : zone.name,
      areas,
      divisions,
      districts,
      estimatedDaysMin: input.estimatedDaysMin ?? zone.estimatedDaysMin,
      estimatedDaysMax: input.estimatedDaysMax ?? zone.estimatedDaysMax,
      sortOrder: input.sortOrder ?? zone.sortOrder,
      isActive: input.isActive ?? zone.isActive,
      updatedAt: new Date(),
    });
  }

  async deleteZone(actor: Actor, zoneId: string): Promise<void> {
    const zone = await this.store.getZone(zoneId);
    if (!zone) throw new NotFoundError(`Delivery zone not found: ${zoneId}`);
    if (zone.storeId === null) {
      if (!isPlatformActor(actor)) assertPlatformPermission(actor, "shipping:manage_zones");
    } else {
      assertStorePermission(actor, zone.storeId, "shipping:manage_zones");
    }
    await this.store.deleteZone(zoneId);
  }

  async listZones(): Promise<DeliveryZone[]> {
    return (await this.store.listZones()).filter((z) => z.isActive);
  }

  /**
   * Zones with charges resolved for a store: the store's own zones and
   * platform zones, each with store-override charge when present, else
   * the platform default. Empty storeId = platform defaults only.
   */
  async listZoneViews(storeId: string, onlyActive: boolean): Promise<ZoneView[]> {
    const zones = await this.store.listZones();
    const views: ZoneView[] = [];
    for (const zone of zones) {
      if (onlyActive && !zone.isActive) continue;
      if (zone.storeId !== null && zone.storeId !== storeId) continue;
      if (!storeId && zone.storeId !== null) continue;
      const charges = await this.store.listCharges(zone.id);
      const storeCharge = storeId
        ? (charges.find((c) => c.storeId === storeId) ?? null)
        : null;
      const platformCharge = charges.find((c) => c.storeId === null) ?? null;
      const charge = storeCharge ?? platformCharge;
      views.push({ zone, charge, chargeStoreId: charge?.storeId ?? null });
    }
    return views;
  }

  async getZoneView(zoneId: string, storeId: string): Promise<ZoneView> {
    const zone = await this.store.getZone(zoneId);
    if (!zone) throw new NotFoundError(`Delivery zone not found: ${zoneId}`);
    const charges = await this.store.listCharges(zone.id);
    const charge =
      charges.find((c) => c.storeId === (storeId || null)) ??
      charges.find((c) => c.storeId === null) ??
      null;
    return { zone, charge, chargeStoreId: charge?.storeId ?? null };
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
      if (!isPlatformActor(actor)) assertPlatformPermission(actor, "shipping:manage_zones");
    } else {
      assertStorePermission(actor, input.storeId, "shipping:manage_zones");
    }
    const zone = await this.store.getZone(input.zoneId);
    if (!zone) throw new NotFoundError(`Delivery zone not found: ${input.zoneId}`);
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
   * zoneId, an area/district name, or division/district/area candidates
   * matched against zone geography (store zones win over platform zones,
   * then lowest sort_order). Store override beats platform default;
   * subtotal at/above the free-delivery threshold makes the charge 0.
   */
  async quoteCharge(input: {
    storeId: string;
    zoneId?: string;
    area?: string;
    division?: string;
    district?: string;
    subtotalMinor?: number;
  }): Promise<ChargeQuote & { estimatedDaysMin: number; estimatedDaysMax: number }> {
    let zone: DeliveryZone | null = null;
    if (input.zoneId) {
      zone = await this.store.getZone(input.zoneId);
    } else if (input.area || input.district || input.division) {
      const zones = (await this.store.listZones()).filter(
        (z) => z.isActive && (z.storeId === null || z.storeId === input.storeId),
      );
      const matching = zones.filter((z) =>
        input.area && !input.district && !input.division
          ? zoneCoversArea(z, input.area) || zoneCoversDestination(z, input)
          : zoneCoversDestination(z, input),
      );
      matching.sort((a, b) => {
        const aStore = a.storeId === input.storeId ? 0 : 1;
        const bStore = b.storeId === input.storeId ? 0 : 1;
        return aStore - bStore || a.sortOrder - b.sortOrder;
      });
      zone = matching[0] ?? null;
    } else {
      throw new ValidationError("quoteCharge needs a zoneId or a destination");
    }
    if (!zone || !zone.isActive) {
      throw new ConflictError("No active delivery zone covers this destination");
    }
    const charges = await this.store.listCharges(zone.id);
    const quote = computeQuote({
      zone,
      platformCharge: charges.find((c) => c.storeId === null) ?? null,
      storeCharge: charges.find((c) => c.storeId === input.storeId) ?? null,
      subtotalMinor: input.subtotalMinor,
    });
    return {
      ...quote,
      estimatedDaysMin: zone.estimatedDaysMin,
      estimatedDaysMax: zone.estimatedDaysMax,
    };
  }

  // --- Shipments ----------------------------------------------------------

  /**
   * Create a shipment from an order. Called by the order flow
   * (service-to-service), not by customers: the COD amount is the
   * server-side order total. Idempotent by order: creating again for the
   * same order returns the existing shipment. Emits shipment.created.
   */
  async createShipment(
    actor: Actor,
    input: CreateShipmentInput,
  ): Promise<ShipmentView> {
    assertValidMoneyMinor(input.codAmountMinor, "codAmountMinor");
    if (input.deliveryChargeMinor !== undefined) {
      assertValidMoneyMinor(input.deliveryChargeMinor, "deliveryChargeMinor");
    }
    // Seller of the store, or a platform/system caller (order-service),
    // may create the shipment.
    if (
      !isPlatformActor(actor) &&
      !hasPlatformPermission(actor, "shipping:read") &&
      !hasPlatformPermission(actor, "shipping:create")
    ) {
      assertStorePermission(actor, input.storeId, "shipping:read");
    }
    const existing = await this.store.getShipmentByOrderId(input.orderId);
    if (existing) {
      if (existing.storeId !== input.storeId) {
        throw new ConflictError(
          `Order ${input.orderId} already has a shipment for a different store`,
        );
      }
      return this.toView(existing, actor);
    }
    const now = new Date();
    const shipment: Shipment = {
      id: randomUUID(),
      orderId: input.orderId,
      storeId: input.storeId,
      customerId: input.customerId,
      zoneId: input.zoneId ?? null,
      address: { ...input.address, division: input.address.division ?? "", area: input.address.area ?? "" },
      codAmountMinor: input.codAmountMinor,
      deliveryChargeMinor: input.deliveryChargeMinor ?? 0,
      trackingCode: `TRK-${randomUUID().slice(0, 8).toUpperCase()}`,
      currency: input.currency ?? this.defaultCurrency,
      status: "created",
      deliveryPersonId: null,
      assignedAt: null,
      createdAt: now,
      updatedAt: now,
      deliveredAt: null,
    };
    const event: DomainEvent = {
      id: randomUUID(),
      type: "shipment.created",
      aggregateId: shipment.id,
      payload: {
        shipmentId: shipment.id,
        orderId: shipment.orderId,
        storeId: shipment.storeId,
        customerUserId: shipment.customerId,
        status: "pending",
        ...(shipment.zoneId ? { zoneId: shipment.zoneId } : {}),
        deliveryChargeMinor: shipment.deliveryChargeMinor,
        currency: shipment.currency,
        trackingCode: shipment.trackingCode,
      },
      occurredAt: now,
    };
    const saved = await this.store.createShipment(
      shipment,
      this.history(shipment.id, null, "created", actor.userId, "Shipment created"),
      event,
    );
    await this.emit([event]);
    return this.toView(saved, actor);
  }

  /**
   * Create (or return the existing) shipment for an order, reading the
   * address/amount snapshot from order-service. Used by the
   * CreateShipment rpc and by the order.status_changed safety-net
   * consumer. Returns null when the order snapshot is unavailable
   * (standalone mode without ORDER_SERVICE_ADDR / unknown order).
   */
  async ensureShipmentForOrder(
    actor: Actor,
    orderId: string,
    storeId?: string,
    identity?: Identity,
  ): Promise<ShipmentView | null> {
    const existing = await this.store.getShipmentByOrderId(orderId);
    if (existing) return this.toView(existing, actor);
    const snapshot = await this.orderProvider.getOrderSnapshot(orderId, storeId, identity);
    if (!snapshot) return null;
    if (storeId && snapshot.storeId !== storeId) {
      throw new ConflictError("store_id does not match the order's store");
    }
    return this.createShipment(actor, {
      orderId: snapshot.orderId,
      storeId: snapshot.storeId,
      customerId: snapshot.customerId,
      address: snapshot.address,
      codAmountMinor: snapshot.codAmountMinor,
      deliveryChargeMinor: snapshot.deliveryChargeMinor,
      currency: snapshot.currency,
    });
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
    if (!deliveryPersonId) throw new ValidationError("delivery_person_user_id is required");
    const shipment = await this.mustGet(shipmentId);
    assertStorePermission(actor, shipment.storeId, "shipping:assign");
    if (!ASSIGNABLE_STATUSES.includes(shipment.status)) {
      throw new ConflictError(
        `Cannot assign a delivery person while shipment is '${shipment.status}'`,
      );
    }
    const now = new Date();
    const updated: Shipment = {
      ...shipment,
      deliveryPersonId,
      assignedAt: now,
      updatedAt: now,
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
    const event: DomainEvent = {
      id: randomUUID(),
      type: "shipment.status_changed",
      aggregateId: shipment.id,
      payload: {
        shipmentId: shipment.id,
        orderId: shipment.orderId,
        storeId: shipment.storeId,
        previousStatus: shipment.status === "created" ? "pending" : shipment.status === "failed" ? "failed_attempt" : shipment.status,
        newStatus: toStatus === "created" ? "pending" : toStatus === "failed" ? "failed_attempt" : toStatus,
        ...(shipment.deliveryPersonId
          ? { deliveryPersonUserId: shipment.deliveryPersonId }
          : {}),
        ...(actor.userId ? { actorUserId: actor.userId } : {}),
        ...(note ? { note } : {}),
      },
      occurredAt: now,
    };
    const saved = await this.store.updateShipment(
      updated,
      this.history(shipment.id, shipment.status, toStatus, actor.userId, note ?? null),
      event,
    );
    await this.emit([event]);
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
    status?: ShipmentStatus,
  ): Promise<ShipmentView[]> {
    const rows = await this.store.listShipments({
      deliveryPersonId: actor.userId,
      status,
      limit,
      offset,
    });
    return rows.map((s) => this.toView(s, actor));
  }

  async countMyDeliveries(actor: Actor, status?: ShipmentStatus): Promise<number> {
    return this.store.countShipments({ deliveryPersonId: actor.userId, status });
  }

  /** Seller: shipments of one store, store-scoped shipping:read. */
  async listStoreShipments(
    actor: Actor,
    storeId: string,
    limit = 20,
    offset = 0,
    status?: ShipmentStatus,
  ): Promise<ShipmentView[]> {
    assertStorePermission(actor, storeId, "shipping:read");
    const rows = await this.store.listShipments({ storeId, status, limit, offset });
    return rows.map((s) => this.toView(s, actor));
  }

  async countStoreShipments(
    actor: Actor,
    storeId: string,
    status?: ShipmentStatus,
  ): Promise<number> {
    assertStorePermission(actor, storeId, "shipping:read");
    return this.store.countShipments({ storeId, status });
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
    if (!shipment) throw new NotFoundError(`Shipment not found: ${shipmentId}`);
    return shipment;
  }

  private assertCanView(actor: Actor, shipment: Shipment): void {
    if (shipment.customerId === actor.userId) return; // own order
    if (shipment.deliveryPersonId === actor.userId) return; // own delivery
    if (isPlatformActor(actor)) return;
    if (hasPlatformPermission(actor, "shipping:read") && !actor.storeIds?.length) return;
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
