// gRPC server for ShippingService (contracts/shipping.proto, port 50060).
// Thin adapter: proto <-> domain mapping + identity. Phone masking and
// all authorization live in ShippingService; this layer only translates.
//
// Status mapping: domain "created" is proto PENDING, or ASSIGNED once a
// delivery person is set; domain "failed" is proto FAILED_ATTEMPT.
import type * as grpc from "@grpc/grpc-js";
import {
  ConflictError,
  ValidationError,
  type ShipmentStatus,
} from "../domain/shipping.js";
import type { Actor } from "../rbac/permissions.js";
import type {
  ShipmentView,
  ShippingService,
  ZoneView,
} from "../service/shipping-service.js";
import {
  assertIdentityMatches,
  loadPlatformPackage,
  money,
  moneyMinor,
  pageOf,
  paginationResponse,
  startGrpcServer,
  unary,
  unixSeconds,
  type Identity,
} from "./common.js";

export function shipmentStatusToProto(view: ShipmentView): string {
  switch (view.status) {
    case "created":
      return view.deliveryPersonId
        ? "SHIPMENT_STATUS_ASSIGNED"
        : "SHIPMENT_STATUS_PENDING";
    case "picked_up":
      return "SHIPMENT_STATUS_PICKED_UP";
    case "in_transit":
      return "SHIPMENT_STATUS_IN_TRANSIT";
    case "out_for_delivery":
      return "SHIPMENT_STATUS_OUT_FOR_DELIVERY";
    case "delivered":
      return "SHIPMENT_STATUS_DELIVERED";
    case "failed":
      return "SHIPMENT_STATUS_FAILED_ATTEMPT";
    case "returned":
      return "SHIPMENT_STATUS_RETURNED";
    case "cancelled":
      return "SHIPMENT_STATUS_CANCELLED";
  }
}

const STATUS_FROM_PROTO: Record<string, ShipmentStatus | undefined> = {
  SHIPMENT_STATUS_PENDING: "created",
  SHIPMENT_STATUS_PICKED_UP: "picked_up",
  SHIPMENT_STATUS_IN_TRANSIT: "in_transit",
  SHIPMENT_STATUS_OUT_FOR_DELIVERY: "out_for_delivery",
  SHIPMENT_STATUS_DELIVERED: "delivered",
  SHIPMENT_STATUS_FAILED_ATTEMPT: "failed",
  SHIPMENT_STATUS_RETURNED: "returned",
  SHIPMENT_STATUS_CANCELLED: "cancelled",
  // SHIPMENT_STATUS_ASSIGNED has no direct transition: use
  // AssignDeliveryPerson so a rider is actually recorded.
};

export function actorFromIdentity(identity: Identity, actorUserId: string): Actor {
  return {
    userId: actorUserId || identity.userId,
    permissions: identity.permissions,
    storeIds: identity.storeIds,
    roles: identity.roles,
    memberships: [],
    isDeliveryPerson: identity.roles.includes("delivery_person"),
  };
}

export function zoneToProto(view: ZoneView) {
  const { zone, charge } = view;
  return {
    zoneId: zone.id,
    storeId: view.chargeStoreId ?? zone.storeId ?? "",
    name: zone.name,
    divisions: zone.divisions,
    districts: zone.districts,
    areas: zone.areas,
    baseCharge: money(charge?.chargeMinor ?? 0, charge?.currency ?? "BDT"),
    freeDeliveryThreshold: money(
      charge?.freeDeliveryThresholdMinor ?? 0,
      charge?.currency ?? "BDT",
    ),
    estimatedDaysMin: zone.estimatedDaysMin,
    estimatedDaysMax: zone.estimatedDaysMax,
    isActive: zone.isActive,
    sortOrder: zone.sortOrder,
    createdAt: unixSeconds(zone.createdAt),
    updatedAt: unixSeconds(zone.updatedAt),
  };
}

export async function shipmentToProto(
  service: ShippingService,
  actor: Actor,
  view: ShipmentView,
) {
  const history = await service.listHistory(actor, view.id).catch(() => []);
  return {
    shipmentId: view.id,
    orderId: view.orderId,
    storeId: view.storeId,
    customerUserId: view.customerId,
    deliveryPersonUserId: view.deliveryPersonId ?? "",
    status: shipmentStatusToProto(view),
    zoneId: view.zoneId ?? "",
    deliveryCharge: money(view.deliveryChargeMinor, view.currency),
    trackingCode: view.trackingCode,
    recipientName: view.address.recipientName,
    // Already masked by the service layer when the actor must not see it.
    customerPhone: view.address.phone,
    division: view.address.division ?? "",
    district: view.address.district,
    area: view.address.area ?? view.address.city,
    streetAddress: [view.address.line1, view.address.line2]
      .filter(Boolean)
      .join(", "),
    postalCode: view.address.postalCode ?? "",
    statusHistory: history.map((h) => ({
      status:
        h.toStatus === "created"
          ? "SHIPMENT_STATUS_PENDING"
          : h.toStatus === "failed"
            ? "SHIPMENT_STATUS_FAILED_ATTEMPT"
            : `SHIPMENT_STATUS_${h.toStatus.toUpperCase()}`,
      note: h.note ?? "",
      actorUserId: h.actorId,
      createdAt: unixSeconds(h.createdAt),
    })),
    assignedAt: unixSeconds(view.assignedAt),
    deliveredAt: unixSeconds(view.deliveredAt),
    createdAt: unixSeconds(view.createdAt),
    updatedAt: unixSeconds(view.updatedAt),
  };
}

export function shippingHandlers(service: ShippingService) {
  return {
    ListDeliveryZones: unary(async (req: any) => {
      const views = await service.listZoneViews(
        req.storeId ?? "",
        Boolean(req.onlyActive),
      );
      return { zones: views.map(zoneToProto) };
    }),

    CreateDeliveryZone: unary(async (req: any, identity: Identity) => {
      assertIdentityMatches(identity, req.actorUserId);
      const actor = actorFromIdentity(identity, req.actorUserId);
      const storeId = req.storeId || null;
      const zone = await service.createZone(actor, {
        name: req.name,
        storeId,
        divisions: req.divisions ?? [],
        districts: req.districts ?? [],
        areas: req.areas ?? [],
        estimatedDaysMin: req.estimatedDaysMin ?? 0,
        estimatedDaysMax: req.estimatedDaysMax ?? 0,
        sortOrder: req.sortOrder ?? 0,
      });
      await service.setCharge(actor, {
        zoneId: zone.id,
        storeId,
        chargeMinor: moneyMinor(req.baseCharge),
        freeDeliveryThresholdMinor:
          req.freeDeliveryThreshold && moneyMinor(req.freeDeliveryThreshold) > 0
            ? moneyMinor(req.freeDeliveryThreshold)
            : null,
        currency: req.baseCharge?.currency || undefined,
      });
      return zoneToProto(await service.getZoneView(zone.id, storeId ?? ""));
    }),

    UpdateDeliveryZone: unary(async (req: any, identity: Identity) => {
      assertIdentityMatches(identity, req.actorUserId);
      const actor = actorFromIdentity(identity, req.actorUserId);
      const zone = await service.updateZone(actor, req.zoneId, {
        name: req.name,
        divisions: req.divisions ?? [],
        districts: req.districts ?? [],
        areas: req.areas ?? [],
        estimatedDaysMin: req.estimatedDaysMin ?? 0,
        estimatedDaysMax: req.estimatedDaysMax ?? 0,
        sortOrder: req.sortOrder ?? 0,
        isActive: Boolean(req.isActive),
      });
      await service.setCharge(actor, {
        zoneId: zone.id,
        storeId: zone.storeId,
        chargeMinor: moneyMinor(req.baseCharge),
        freeDeliveryThresholdMinor:
          req.freeDeliveryThreshold && moneyMinor(req.freeDeliveryThreshold) > 0
            ? moneyMinor(req.freeDeliveryThreshold)
            : null,
        currency: req.baseCharge?.currency || undefined,
      });
      return zoneToProto(await service.getZoneView(zone.id, zone.storeId ?? ""));
    }),

    DeleteDeliveryZone: unary(async (req: any, identity: Identity) => {
      assertIdentityMatches(identity, req.actorUserId);
      const actor = actorFromIdentity(identity, req.actorUserId);
      await service.deleteZone(actor, req.zoneId);
      return {};
    }),

    QuoteDeliveryCharge: unary(async (req: any) => {
      if (!req.storeId) throw new ValidationError("store_id is required");
      const quote = await service.quoteCharge({
        storeId: req.storeId,
        division: req.division || undefined,
        district: req.district || undefined,
        area: req.area || undefined,
        subtotalMinor: req.subtotal ? moneyMinor(req.subtotal) : undefined,
      });
      return {
        deliveryCharge: money(quote.chargeMinor, quote.currency),
        zoneId: quote.zoneId,
        zoneName: quote.zoneName,
        isFreeDelivery: quote.isFreeDelivery,
        estimatedDaysMin: quote.estimatedDaysMin,
        estimatedDaysMax: quote.estimatedDaysMax,
      };
    }),

    CreateShipment: unary(async (req: any, identity: Identity) => {
      assertIdentityMatches(identity, req.actorUserId);
      if (!req.orderId) throw new ValidationError("order_id is required");
      const actor = actorFromIdentity(identity, req.actorUserId);
      const view = await service.ensureShipmentForOrder(
        actor,
        req.orderId,
        req.storeId || undefined,
        identity,
      );
      if (!view) {
        throw new ConflictError(
          "Order snapshot unavailable: unknown order, or ORDER_SERVICE_ADDR " +
            "not configured on shipping-service",
        );
      }
      return shipmentToProto(service, actor, view);
    }),

    GetShipment: unary(async (req: any, identity: Identity) => {
      assertIdentityMatches(identity, req.actorUserId);
      const actor = actorFromIdentity(identity, req.actorUserId);
      const view = await service.getShipment(actor, req.shipmentId);
      return shipmentToProto(service, actor, view);
    }),

    ListStoreShipments: unary(async (req: any, identity: Identity) => {
      assertIdentityMatches(identity, req.actorUserId);
      const actor = actorFromIdentity(identity, req.actorUserId);
      const page = pageOf(req.pagination);
      const status = STATUS_FROM_PROTO[req.status as string];
      const [shipments, total] = await Promise.all([
        service.listStoreShipments(actor, req.storeId, page.limit, page.offset, status),
        service.countStoreShipments(actor, req.storeId, status),
      ]);
      return {
        shipments: await Promise.all(
          shipments.map((s) => shipmentToProto(service, actor, s)),
        ),
        pagination: paginationResponse(page, total),
      };
    }),

    AssignDeliveryPerson: unary(async (req: any, identity: Identity) => {
      assertIdentityMatches(identity, req.actorUserId);
      const actor = actorFromIdentity(identity, req.actorUserId);
      const view = await service.assignDeliveryPerson(
        actor,
        req.shipmentId,
        req.deliveryPersonUserId,
      );
      return shipmentToProto(service, actor, view);
    }),

    UpdateShipmentStatus: unary(async (req: any, identity: Identity) => {
      assertIdentityMatches(identity, req.actorUserId);
      const to = STATUS_FROM_PROTO[req.newStatus as string];
      if (!to) {
        throw new ValidationError(
          req.newStatus === "SHIPMENT_STATUS_ASSIGNED"
            ? "Use AssignDeliveryPerson to assign a shipment"
            : "new_status is required",
        );
      }
      const actor = actorFromIdentity(identity, req.actorUserId);
      const view = await service.updateStatus(actor, req.shipmentId, to, req.note || undefined);
      return shipmentToProto(service, actor, view);
    }),

    ListMyDeliveries: unary(async (req: any, identity: Identity) => {
      assertIdentityMatches(identity, req.deliveryPersonUserId);
      const actor = actorFromIdentity(identity, req.deliveryPersonUserId);
      const page = pageOf(req.pagination);
      const status = STATUS_FROM_PROTO[req.status as string];
      const [shipments, total] = await Promise.all([
        service.listMyDeliveries(actor, page.limit, page.offset, status),
        service.countMyDeliveries(actor, status),
      ]);
      return {
        shipments: await Promise.all(
          shipments.map((s) => shipmentToProto(service, actor, s)),
        ),
        pagination: paginationResponse(page, total),
      };
    }),
  };
}

export async function startShippingGrpcServer(
  service: ShippingService,
  port: number,
): Promise<{ server: grpc.Server; port: number }> {
  const pkg = loadPlatformPackage(["shipping.proto"]);
  return startGrpcServer(pkg.ShippingService.service, shippingHandlers(service), port);
}
