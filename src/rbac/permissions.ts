// Shipping authorization. Permissions are "resource:action" strings.
// - Platform permissions arrive as explicit claims (gateway-signed).
// - Store permissions come from the actor's role IN A SPECIFIC STORE
//   (store-scope check): staff of store A has no rights in store B.
// The service re-checks scope locally before every write (defense in depth);
// the gateway's field-permission map is only the first gate.

export type StoreRole = "owner" | "manager" | "staff" | "delivery";

export interface StoreMembershipClaim {
  storeId: string;
  role: StoreRole;
}

export type ShippingPermission =
  | "shipping:manage_zones" // zones + platform default charges (platform)
                           // and per-store charge overrides (store-scoped)
  | "shipping:assign"      // assign a delivery person to a shipment
  | "shipping:read"        // read shipments (store-scoped for sellers)
  | "shipping:create"      // create shipments (order-service system actor)
  | "shipping:update_status"
  | "delivery:read_own"
  | "delivery:update_status";

const STORE_ROLE_PERMISSIONS: Record<StoreRole, readonly ShippingPermission[]> = {
  owner: [
    "shipping:manage_zones", "shipping:assign", "shipping:create",
    "shipping:read", "shipping:update_status",
  ],
  manager: [
    "shipping:manage_zones", "shipping:assign", "shipping:create",
    "shipping:read", "shipping:update_status",
  ],
  staff: ["shipping:assign", "shipping:create", "shipping:read", "shipping:update_status"],
  // Store delivery staff act only on shipments assigned to them; the
  // own-only check lives in the service, not in this role map.
  delivery: ["shipping:read", "shipping:update_status", "delivery:read_own", "delivery:update_status"],
};

/** Who is calling. Built from gateway-signed claims / gRPC metadata. */
export interface Actor {
  userId: string;
  /** Explicit platform "resource:action" permissions from the token. */
  permissions: readonly string[];
  memberships: readonly StoreMembershipClaim[];
  /** Store ids from identity metadata (x-store-ids). */
  storeIds?: readonly string[];
  /** Roles from identity metadata (x-roles). */
  roles?: readonly string[];
  /** True for platform delivery persons (not tied to one store). */
  isDeliveryPerson?: boolean;
}

export function isPlatformActor(actor: Actor): boolean {
  return Boolean(
    actor.roles?.some((r) => r === "admin" || r === "super_admin" || r === "system"),
  );
}

export class ForbiddenError extends Error {
  readonly code = "FORBIDDEN";
  constructor(message = "Forbidden") {
    super(message);
    this.name = "ForbiddenError";
  }
}

export function hasPlatformPermission(actor: Actor, permission: ShippingPermission): boolean {
  return actor.permissions.includes(permission);
}

export function hasStorePermission(
  actor: Actor,
  storeId: string,
  permission: ShippingPermission,
): boolean {
  const member = actor.memberships.find((m) => m.storeId === storeId);
  if (member && STORE_ROLE_PERMISSIONS[member.role].includes(permission)) return true;
  // Identity-metadata path: member of this store (x-store-ids) plus the
  // explicit permission grant (x-permissions).
  return Boolean(
    actor.storeIds?.includes(storeId) && actor.permissions.includes(permission),
  );
}

/** Platform-level check (zones / platform default charges). */
export function assertPlatformPermission(actor: Actor, permission: ShippingPermission): void {
  if (!hasPlatformPermission(actor, permission)) {
    throw new ForbiddenError(`Missing platform permission '${permission}'`);
  }
}

/** Store-scoped check (charge overrides, assignment, seller reads/writes). */
export function assertStorePermission(
  actor: Actor,
  storeId: string,
  permission: ShippingPermission,
): void {
  if (isPlatformActor(actor)) return;
  // Platform permission without store membership is the admin path; a
  // seller token (x-store-ids present) stays scoped to its own stores.
  if (
    hasPlatformPermission(actor, permission) &&
    (!actor.storeIds?.length || actor.storeIds.includes(storeId))
  ) {
    return;
  }
  if (!hasStorePermission(actor, storeId, permission)) {
    throw new ForbiddenError(
      `Missing permission '${permission}' in this store`,
    );
  }
}
