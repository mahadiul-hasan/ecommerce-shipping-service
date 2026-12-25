import type pg from "pg";
import type {
  DeliveryCharge,
  DeliveryZone,
  Shipment,
  ShipmentHistoryEntry,
  ShipmentStatus,
} from "../domain/shipping.js";
import { publishEvent, type DomainEvent } from "../events/outbox.js";

// Repository layer: parameterized SQL only ($1, $2, ...), never interpolation.
// The ShippingStore interface is implemented by Postgres (production) and by
// an in-memory store (dev fallback + unit tests) with identical semantics.

export interface ShipmentFilter {
  customerId?: string;
  deliveryPersonId?: string;
  storeId?: string;
  limit: number;
  offset: number;
}

export interface ShippingStore {
  createZone(zone: DeliveryZone): Promise<DeliveryZone>;
  listZones(): Promise<DeliveryZone[]>;
  getZone(zoneId: string): Promise<DeliveryZone | null>;
  /** Insert or replace the charge row for (zone, store|null). */
  upsertCharge(charge: DeliveryCharge): Promise<DeliveryCharge>;
  listCharges(zoneId: string): Promise<DeliveryCharge[]>;
  /** Shipment + creation history + outbox event, atomically. */
  createShipment(
    shipment: Shipment,
    history: ShipmentHistoryEntry,
    event: DomainEvent,
  ): Promise<Shipment>;
  getShipment(shipmentId: string): Promise<Shipment | null>;
  listShipments(filter: ShipmentFilter): Promise<Shipment[]>;
  /** Shipment update + audit history + optional outbox event, atomically. */
  updateShipment(
    shipment: Shipment,
    history: ShipmentHistoryEntry,
    event: DomainEvent | null,
  ): Promise<Shipment>;
  listHistory(shipmentId: string): Promise<ShipmentHistoryEntry[]>;
}

type Row = Record<string, unknown>;

function toZone(r: Row): DeliveryZone {
  return {
    id: r.id as string,
    name: r.name as string,
    areas: (r.areas as string[]) ?? [],
    isActive: r.is_active as boolean,
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  };
}

function toCharge(r: Row): DeliveryCharge {
  return {
    id: r.id as string,
    zoneId: r.zone_id as string,
    storeId: (r.store_id as string | null) ?? null,
    chargeMinor: Number(r.charge_minor),
    freeDeliveryThresholdMinor:
      r.free_delivery_threshold_minor == null
        ? null
        : Number(r.free_delivery_threshold_minor),
    currency: r.currency as string,
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  };
}

function toShipment(r: Row): Shipment {
  return {
    id: r.id as string,
    orderId: r.order_id as string,
    storeId: r.store_id as string,
    customerId: r.customer_id as string,
    zoneId: (r.zone_id as string | null) ?? null,
    address: {
      recipientName: r.recipient_name as string,
      phone: r.phone as string,
      line1: r.line1 as string,
      line2: (r.line2 as string | null) ?? null,
      city: r.city as string,
      district: r.district as string,
      postalCode: (r.postal_code as string | null) ?? null,
    },
    codAmountMinor: Number(r.cod_amount_minor),
    currency: r.currency as string,
    status: r.status as ShipmentStatus,
    deliveryPersonId: (r.delivery_person_id as string | null) ?? null,
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
    deliveredAt: (r.delivered_at as Date | null) ?? null,
  };
}

function toHistory(r: Row): ShipmentHistoryEntry {
  return {
    id: r.id as string,
    shipmentId: r.shipment_id as string,
    fromStatus: (r.from_status as ShipmentStatus | null) ?? null,
    toStatus: r.to_status as ShipmentStatus,
    actorId: r.actor_id as string,
    note: (r.note as string | null) ?? null,
    createdAt: r.created_at as Date,
  };
}

const ZONE_COLUMNS = "id, name, areas, is_active, created_at, updated_at";
const CHARGE_COLUMNS =
  "id, zone_id, store_id, charge_minor, free_delivery_threshold_minor, " +
  "currency, created_at, updated_at";
const SHIPMENT_COLUMNS =
  "id, order_id, store_id, customer_id, zone_id, recipient_name, phone, " +
  "line1, line2, city, district, postal_code, cod_amount_minor, currency, " +
  "status, delivery_person_id, created_at, updated_at, delivered_at";
const HISTORY_COLUMNS =
  "id, shipment_id, from_status, to_status, actor_id, note, created_at";

export class PostgresShippingRepository implements ShippingStore {
  constructor(private readonly pool: pg.Pool) {}

  async createZone(zone: DeliveryZone): Promise<DeliveryZone> {
    const { rows } = await this.pool.query(
      `INSERT INTO delivery_zones (id, name, areas, is_active)
       VALUES ($1, $2, $3::jsonb, $4)
       RETURNING ${ZONE_COLUMNS}`,
      [zone.id, zone.name, JSON.stringify(zone.areas), zone.isActive],
    );
    return toZone(rows[0]);
  }

  async listZones(): Promise<DeliveryZone[]> {
    const { rows } = await this.pool.query(
      `SELECT ${ZONE_COLUMNS} FROM delivery_zones
        WHERE is_active ORDER BY name ASC`,
    );
    return rows.map(toZone);
  }

  async getZone(zoneId: string): Promise<DeliveryZone | null> {
    const { rows } = await this.pool.query(
      `SELECT ${ZONE_COLUMNS} FROM delivery_zones WHERE id = $1`,
      [zoneId],
    );
    return rows[0] ? toZone(rows[0]) : null;
  }

  async upsertCharge(charge: DeliveryCharge): Promise<DeliveryCharge> {
    // Partial unique indexes (platform row / per-store row) back these
    // two ON CONFLICT targets - see migrations/001_init.sql.
    const conflictTarget =
      charge.storeId === null
        ? "(zone_id) WHERE store_id IS NULL"
        : "(zone_id, store_id) WHERE store_id IS NOT NULL";
    const { rows } = await this.pool.query(
      `INSERT INTO delivery_charges
         (id, zone_id, store_id, charge_minor, free_delivery_threshold_minor, currency)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ${conflictTarget} DO UPDATE SET
         charge_minor = EXCLUDED.charge_minor,
         free_delivery_threshold_minor = EXCLUDED.free_delivery_threshold_minor,
         currency = EXCLUDED.currency,
         updated_at = now()
       RETURNING ${CHARGE_COLUMNS}`,
      [
        charge.id, charge.zoneId, charge.storeId, charge.chargeMinor,
        charge.freeDeliveryThresholdMinor, charge.currency,
      ],
    );
    return toCharge(rows[0]);
  }

  async listCharges(zoneId: string): Promise<DeliveryCharge[]> {
    const { rows } = await this.pool.query(
      `SELECT ${CHARGE_COLUMNS} FROM delivery_charges WHERE zone_id = $1`,
      [zoneId],
    );
    return rows.map(toCharge);
  }

  async createShipment(
    shipment: Shipment,
    history: ShipmentHistoryEntry,
    event: DomainEvent,
  ): Promise<Shipment> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO shipments
           (id, order_id, store_id, customer_id, zone_id, recipient_name,
            phone, line1, line2, city, district, postal_code,
            cod_amount_minor, currency, status, delivery_person_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING ${SHIPMENT_COLUMNS}`,
        [
          shipment.id, shipment.orderId, shipment.storeId, shipment.customerId,
          shipment.zoneId, shipment.address.recipientName, shipment.address.phone,
          shipment.address.line1, shipment.address.line2, shipment.address.city,
          shipment.address.district, shipment.address.postalCode,
          shipment.codAmountMinor, shipment.currency, shipment.status,
          shipment.deliveryPersonId,
        ],
      );
      await this.insertHistory(client, history);
      await publishEvent(client, event);
      await client.query("COMMIT");
      return toShipment(rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getShipment(shipmentId: string): Promise<Shipment | null> {
    const { rows } = await this.pool.query(
      `SELECT ${SHIPMENT_COLUMNS} FROM shipments WHERE id = $1`,
      [shipmentId],
    );
    return rows[0] ? toShipment(rows[0]) : null;
  }

  async listShipments(filter: ShipmentFilter): Promise<Shipment[]> {
    const { rows } = await this.pool.query(
      `SELECT ${SHIPMENT_COLUMNS} FROM shipments
        WHERE ($1::uuid IS NULL OR customer_id = $1)
          AND ($2::uuid IS NULL OR delivery_person_id = $2)
          AND ($3::uuid IS NULL OR store_id = $3)
        ORDER BY created_at DESC
        LIMIT $4 OFFSET $5`,
      [
        filter.customerId ?? null,
        filter.deliveryPersonId ?? null,
        filter.storeId ?? null,
        Math.min(filter.limit, 50),
        Math.max(filter.offset, 0),
      ],
    );
    return rows.map(toShipment);
  }

  async updateShipment(
    shipment: Shipment,
    history: ShipmentHistoryEntry,
    event: DomainEvent | null,
  ): Promise<Shipment> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `UPDATE shipments SET
           status = $2,
           delivery_person_id = $3,
           delivered_at = $4,
           updated_at = now()
         WHERE id = $1
         RETURNING ${SHIPMENT_COLUMNS}`,
        [shipment.id, shipment.status, shipment.deliveryPersonId, shipment.deliveredAt],
      );
      if (!rows[0]) throw new Error(`Shipment not found: ${shipment.id}`);
      await this.insertHistory(client, history);
      if (event) await publishEvent(client, event);
      await client.query("COMMIT");
      return toShipment(rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listHistory(shipmentId: string): Promise<ShipmentHistoryEntry[]> {
    const { rows } = await this.pool.query(
      `SELECT ${HISTORY_COLUMNS} FROM shipment_history
        WHERE shipment_id = $1 ORDER BY created_at ASC`,
      [shipmentId],
    );
    return rows.map(toHistory);
  }

  private async insertHistory(
    client: pg.PoolClient,
    history: ShipmentHistoryEntry,
  ): Promise<void> {
    await client.query(
      `INSERT INTO shipment_history
         (id, shipment_id, from_status, to_status, actor_id, note)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        history.id, history.shipmentId, history.fromStatus,
        history.toStatus, history.actorId, history.note,
      ],
    );
  }
}
