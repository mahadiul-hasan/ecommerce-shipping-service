// Domain models for shipping-service.
//
// Money rule (platform-wide): integer minor units only (poisha for BDT),
// never floats, and never supplied by the client. The delivery charge is
// quoted here from zone/charge rows; the COD amount to collect is set by
// the order/payment flow server-side when the shipment is created.

export interface DeliveryZone {
  id: string;
  name: string;
  /** District / area names covered by this zone (matched case-insensitively). */
  areas: string[];
  isActive: boolean;
  /** null = platform zone; set = a store's own zone (proto store_id). */
  storeId: string | null;
  divisions: string[];
  districts: string[];
  estimatedDaysMin: number;
  estimatedDaysMax: number;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

export class NotFoundError extends Error {
  readonly code = "NOT_FOUND";
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export class ValidationError extends Error {
  readonly code = "VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export class ConflictError extends Error {
  readonly code = "CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export interface DeliveryCharge {
  id: string;
  zoneId: string;
  /**
   * null = platform default charge for the zone.
   * Non-null = that store's override (store-scoped management).
   */
  storeId: string | null;
  /** Integer minor units. */
  chargeMinor: number;
  /**
   * Free delivery when the order subtotal (minor units) reaches this
   * threshold. null = no free-delivery threshold on this row.
   */
  freeDeliveryThresholdMinor: number | null;
  currency: string; // ISO 4217, e.g. "BDT"
  createdAt: Date;
  updatedAt: Date;
}

export type ShipmentStatus =
  | "created" // proto SHIPMENT_STATUS_PENDING (or ASSIGNED once a rider is set)
  | "picked_up"
  | "in_transit"
  | "out_for_delivery"
  | "delivered"
  | "failed" // proto SHIPMENT_STATUS_FAILED_ATTEMPT
  | "returned"
  | "cancelled";

/**
 * Allowed status transitions. Anything not listed is rejected.
 * - failed -> out_for_delivery is the retry-delivery path.
 * - delivered / returned are terminal.
 */
export const SHIPMENT_TRANSITIONS: Record<ShipmentStatus, readonly ShipmentStatus[]> = {
  created: ["picked_up", "cancelled"],
  picked_up: ["in_transit", "failed", "returned"],
  in_transit: ["out_for_delivery", "failed", "returned"],
  out_for_delivery: ["delivered", "failed", "returned"],
  failed: ["out_for_delivery", "returned"],
  delivered: [],
  returned: [],
  cancelled: [],
};

export function canTransition(from: ShipmentStatus, to: ShipmentStatus): boolean {
  return SHIPMENT_TRANSITIONS[from].includes(to);
}

export class InvalidTransitionError extends Error {
  readonly code = "INVALID_SHIPMENT_TRANSITION";
  constructor(from: ShipmentStatus, to: ShipmentStatus) {
    super(`Shipment cannot move from '${from}' to '${to}'`);
    this.name = "InvalidTransitionError";
  }
}

export function assertTransition(from: ShipmentStatus, to: ShipmentStatus): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

/** Address snapshot copied from the order at shipment creation time. */
export interface AddressSnapshot {
  recipientName: string;
  phone: string;
  line1: string;
  line2: string | null;
  city: string;
  district: string;
  postalCode: string | null;
  division?: string;
  area?: string;
}

export interface Shipment {
  id: string;
  orderId: string;
  storeId: string;
  customerId: string;
  zoneId: string | null;
  address: AddressSnapshot;
  /**
   * Cash-on-delivery amount to collect at the door, integer minor units.
   * Set by the system (order total) at creation - never by the client,
   * and never editable by the delivery person.
   */
  codAmountMinor: number;
  /** Delivery charge quoted server-side at order time, minor units. */
  deliveryChargeMinor: number;
  trackingCode: string;
  currency: string;
  status: ShipmentStatus;
  deliveryPersonId: string | null;
  assignedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  deliveredAt: Date | null;
}

/** Append-only audit row for every status change (incl. creation). */
export interface ShipmentHistoryEntry {
  id: string;
  shipmentId: string;
  fromStatus: ShipmentStatus | null; // null = creation
  toStatus: ShipmentStatus;
  actorId: string;
  note: string | null;
  createdAt: Date;
}

export interface ChargeQuote {
  zoneId: string;
  zoneName: string;
  /** Integer minor units; 0 when free delivery applies. */
  chargeMinor: number;
  currency: string;
  isFreeDelivery: boolean;
  appliedRule: "store_override" | "platform_default" | "free_threshold";
  freeDeliveryThresholdMinor: number | null;
}

export function assertValidMoneyMinor(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new ValidationError(`${field} must be a non-negative integer (minor units)`);
  }
}

/**
 * Mask a phone number for viewers who must not see it yet, keeping only
 * the last 3 digits: "01712345678" -> "********678".
 */
export function maskPhone(phone: string): string {
  if (phone.length <= 3) return "***";
  return "*".repeat(phone.length - 3) + phone.slice(-3);
}

/** Case-insensitive area/district match against a zone's area list. */
export function zoneCoversArea(zone: DeliveryZone, area: string): boolean {
  const needle = area.trim().toLowerCase();
  return zone.areas.some((a) => a.trim().toLowerCase() === needle);
}

/**
 * Pure charge-quote logic (unit-tested directly):
 * store override wins over the platform default; the free-delivery
 * threshold is taken from the override row when set, else from the
 * platform row; subtotal >= threshold makes the charge 0.
 */
export function computeQuote(args: {
  zone: DeliveryZone;
  platformCharge: DeliveryCharge | null;
  storeCharge: DeliveryCharge | null;
  subtotalMinor?: number;
}): ChargeQuote {
  const { zone, platformCharge, storeCharge, subtotalMinor } = args;
  const chosen = storeCharge ?? platformCharge;
  if (!chosen) {
    throw new ConflictError(`No delivery charge configured for zone '${zone.name}'`);
  }
  if (subtotalMinor !== undefined) assertValidMoneyMinor(subtotalMinor, "subtotalMinor");
  const threshold =
    storeCharge?.freeDeliveryThresholdMinor ??
    platformCharge?.freeDeliveryThresholdMinor ??
    null;
  const isFree =
    threshold !== null && subtotalMinor !== undefined && subtotalMinor >= threshold;
  return {
    zoneId: zone.id,
    zoneName: zone.name,
    chargeMinor: isFree ? 0 : chosen.chargeMinor,
    currency: chosen.currency,
    isFreeDelivery: isFree,
    appliedRule: isFree
      ? "free_threshold"
      : storeCharge
        ? "store_override"
        : "platform_default",
    freeDeliveryThresholdMinor: threshold,
  };
}


/** True when any destination candidate matches the zone's geography. */
export function zoneCoversDestination(
  zone: DeliveryZone,
  destination: { division?: string; district?: string; area?: string },
): boolean {
  const candidates = [destination.area, destination.district, destination.division]
    .map((c) => c?.trim().toLowerCase())
    .filter((c): c is string => Boolean(c));
  if (!candidates.length) return false;
  const covered = [...zone.areas, ...zone.divisions, ...zone.districts].map((a) =>
    a.trim().toLowerCase(),
  );
  // A zone with no geography listed matches every destination (proto rule:
  // empty list = matches all).
  if (!covered.length) return true;
  return candidates.some((c) => covered.includes(c));
}
