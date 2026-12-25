import type {
  DeliveryCharge,
  DeliveryZone,
  Shipment,
  ShipmentHistoryEntry,
} from "../domain/shipping.js";
import type { DomainEvent } from "../events/outbox.js";
import type { ShipmentFilter, ShippingStore } from "./shipping-repository.js";

// In-memory ShippingStore: dev fallback when DATABASE_URL is unset, and the
// store behind the unit tests. NOT for production - data dies with the
// process and nothing is shared between replicas. Events that would go to
// the transactional outbox are collected in `events` for inspection.
export class InMemoryShippingStore implements ShippingStore {
  readonly events: DomainEvent[] = [];
  private readonly zones = new Map<string, DeliveryZone>();
  private readonly charges = new Map<string, DeliveryCharge>();
  private readonly shipments = new Map<string, Shipment>();
  private readonly history: ShipmentHistoryEntry[] = [];

  async createZone(zone: DeliveryZone): Promise<DeliveryZone> {
    this.zones.set(zone.id, zone);
    return zone;
  }

  async updateZone(zone: DeliveryZone): Promise<DeliveryZone> {
    if (!this.zones.has(zone.id)) {
      throw new Error(`Delivery zone not found: ${zone.id}`);
    }
    const saved = { ...zone, updatedAt: new Date() };
    this.zones.set(zone.id, saved);
    return saved;
  }

  async deleteZone(zoneId: string): Promise<void> {
    this.zones.delete(zoneId);
    for (const [key, charge] of this.charges) {
      if (charge.zoneId === zoneId) this.charges.delete(key);
    }
  }

  async listZones(): Promise<DeliveryZone[]> {
    return [...this.zones.values()].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
    );
  }

  async getZone(zoneId: string): Promise<DeliveryZone | null> {
    return this.zones.get(zoneId) ?? null;
  }

  async upsertCharge(charge: DeliveryCharge): Promise<DeliveryCharge> {
    const key = `${charge.zoneId}:${charge.storeId ?? "platform"}`;
    const existing = this.charges.get(key);
    const saved = existing
      ? { ...charge, id: existing.id, createdAt: existing.createdAt, updatedAt: new Date() }
      : charge;
    this.charges.set(key, saved);
    return saved;
  }

  async listCharges(zoneId: string): Promise<DeliveryCharge[]> {
    return [...this.charges.values()].filter((c) => c.zoneId === zoneId);
  }

  async createShipment(
    shipment: Shipment,
    history: ShipmentHistoryEntry,
    event: DomainEvent,
  ): Promise<Shipment> {
    this.shipments.set(shipment.id, shipment);
    this.history.push(history);
    this.events.push(event);
    return shipment;
  }

  async getShipment(shipmentId: string): Promise<Shipment | null> {
    return this.shipments.get(shipmentId) ?? null;
  }

  async getShipmentByOrderId(orderId: string): Promise<Shipment | null> {
    const matches = [...this.shipments.values()]
      .filter((s) => s.orderId === orderId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return matches[0] ?? null;
  }

  private filterShipments(
    filter: Omit<ShipmentFilter, "limit" | "offset">,
  ): Shipment[] {
    return [...this.shipments.values()]
      .filter((s) => !filter.customerId || s.customerId === filter.customerId)
      .filter(
        (s) => !filter.deliveryPersonId || s.deliveryPersonId === filter.deliveryPersonId,
      )
      .filter((s) => !filter.storeId || s.storeId === filter.storeId)
      .filter((s) => !filter.orderId || s.orderId === filter.orderId)
      .filter((s) => !filter.status || s.status === filter.status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async listShipments(filter: ShipmentFilter): Promise<Shipment[]> {
    return this.filterShipments(filter).slice(
      Math.max(filter.offset, 0),
      Math.max(filter.offset, 0) + Math.min(filter.limit, 100),
    );
  }

  async countShipments(
    filter: Omit<ShipmentFilter, "limit" | "offset">,
  ): Promise<number> {
    return this.filterShipments(filter).length;
  }

  async updateShipment(
    shipment: Shipment,
    history: ShipmentHistoryEntry,
    event: DomainEvent | null,
  ): Promise<Shipment> {
    if (!this.shipments.has(shipment.id)) {
      throw new Error(`Shipment not found: ${shipment.id}`);
    }
    this.shipments.set(shipment.id, shipment);
    this.history.push(history);
    if (event) this.events.push(event);
    return shipment;
  }

  async listHistory(shipmentId: string): Promise<ShipmentHistoryEntry[]> {
    return this.history.filter((h) => h.shipmentId === shipmentId);
  }
}
