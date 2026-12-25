// Shared gRPC plumbing (duplicated per service on purpose - no shared
// files between services). Proto loading, caller identity metadata,
// error mapping, and a small promisified client helper.
//
// Caller identity travels in gRPC metadata, set by the API gateway after
// it verifies the JWT (service-to-service callers set it explicitly):
//   x-user-id      the acting user id (or "<service>-service" for system)
//   x-permissions  comma-separated "resource:action" permissions
//   x-store-ids    comma-separated store ids the actor is a member of
//   x-roles        comma-separated roles (customer, seller, admin,
//                  super_admin, delivery_person, system, ...)
// Outbound client calls forward this identity (see identityMetadata).
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

export interface Identity {
  userId: string;
  permissions: string[];
  storeIds: string[];
  roles: string[];
}

export const SYSTEM_IDENTITY = (serviceName: string, permissions: string[] = []): Identity => ({
  userId: `${serviceName}`,
  permissions,
  storeIds: [],
  roles: ["system"],
});

function contractsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url)); // src/grpc or dist/grpc
  const candidates = [
    process.env.CONTRACTS_DIR,
    path.resolve(here, "../../contracts"),
    path.resolve(process.cwd(), "contracts"),
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "common.proto"))) return candidate;
  }
  throw new Error(
    `Vendored proto contracts not found (looked in: ${candidates.join(", ")}). ` +
      "Set CONTRACTS_DIR or run from the service root.",
  );
}

const packageCache = new Map<string, Record<string, any>>();

/** Load vendored .proto files (contracts/) as the platform.v1 package. */
export function loadPlatformPackage(protoFiles: string[]): Record<string, any> {
  const key = protoFiles.join(",");
  const cached = packageCache.get(key);
  if (cached) return cached;
  const dir = contractsDir();
  const definition = protoLoader.loadSync(
    protoFiles.map((f) => path.join(dir, f)),
    {
      keepCase: false,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
      includeDirs: [dir],
    },
  );
  const pkg = (grpc.loadPackageDefinition(definition) as any).platform.v1 as Record<string, any>;
  packageCache.set(key, pkg);
  return pkg;
}

function splitHeader(value: string | string[] | undefined): string[] {
  if (!value) return [];
  const raw = Array.isArray(value) ? value.join(",") : value;
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Read caller identity from inbound gRPC metadata. */
export function identityFromMetadata(metadata: grpc.Metadata): Identity {
  const get = (name: string) => metadata.get(name)[0] as string | undefined;
  return {
    userId: get("x-user-id") ?? "",
    permissions: splitHeader(get("x-permissions")),
    storeIds: splitHeader(get("x-store-ids")),
    roles: splitHeader(get("x-roles")),
  };
}

/** Build outbound metadata forwarding the caller identity. */
export function identityMetadata(identity: Identity, callerService?: string): grpc.Metadata {
  const metadata = new grpc.Metadata();
  if (identity.userId) metadata.set("x-user-id", identity.userId);
  if (identity.permissions.length) metadata.set("x-permissions", identity.permissions.join(","));
  if (identity.storeIds.length) metadata.set("x-store-ids", identity.storeIds.join(","));
  if (identity.roles.length) metadata.set("x-roles", identity.roles.join(","));
  if (callerService) metadata.set("x-caller-service", callerService);
  return metadata;
}

/**
 * If both the request body and the metadata name an actor, they must agree
 * (unless the caller is a system/admin caller acting for someone else).
 * This stops a caller from putting another user's id in the body while
 * presenting its own identity in metadata.
 */
export function assertIdentityMatches(identity: Identity, actorUserId: string): void {
  if (!identity.userId || !actorUserId) return;
  if (identity.userId === actorUserId) return;
  if (identity.roles.some((r) => ["system", "admin", "super_admin"].includes(r))) return;
  throw new GrpcError(
    grpc.status.PERMISSION_DENIED,
    "Request actor does not match the authenticated caller identity",
  );
}

// --- Errors ---------------------------------------------------------------

export class GrpcError extends Error {
  constructor(
    readonly grpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "GrpcError";
  }
}

/** A configured peer service could not be reached / timed out. */
export class PeerUnavailableError extends Error {
  readonly code = "PEER_UNAVAILABLE";
  constructor(peer: string) {
    super(`${peer} is unavailable`);
    this.name = "PeerUnavailableError";
  }
}

export class ConflictError extends Error {
  readonly code = "CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

const CODE_MAP: Record<string, number> = {
  NOT_FOUND: grpc.status.NOT_FOUND,
  VALIDATION_ERROR: grpc.status.INVALID_ARGUMENT,
  FORBIDDEN: grpc.status.PERMISSION_DENIED,
  INVALID_TRANSITION: grpc.status.FAILED_PRECONDITION,
  INVALID_PAYMENT_STATE: grpc.status.FAILED_PRECONDITION,
  INVALID_SHIPMENT_TRANSITION: grpc.status.FAILED_PRECONDITION,
  CONFLICT: grpc.status.FAILED_PRECONDITION,
  ALREADY_EXISTS: grpc.status.ALREADY_EXISTS,
  DUPLICATE_ADAPTER: grpc.status.ALREADY_EXISTS,
  UNKNOWN_ADAPTER: grpc.status.FAILED_PRECONDITION,
  PEER_UNAVAILABLE: grpc.status.UNAVAILABLE,
};

/** Map a domain/service error to a gRPC status error with a safe message. */
export function toGrpcError(err: unknown): GrpcError & { code: number } {
  if (err instanceof GrpcError) {
    return Object.assign(err, { code: err.grpcCode });
  }
  const e = err as { code?: unknown; message?: string; name?: string };
  const message = e?.message ?? "Internal error";
  if (typeof e?.code === "string" && CODE_MAP[e.code] !== undefined) {
    return Object.assign(new GrpcError(CODE_MAP[e.code], message), { code: CODE_MAP[e.code] });
  }
  // Peer gRPC errors that bubbled up unwrapped: never leak peer internals.
  if (typeof e?.code === "number") {
    if (e.code === grpc.status.UNAVAILABLE || e.code === grpc.status.DEADLINE_EXCEEDED) {
      return Object.assign(new GrpcError(grpc.status.UNAVAILABLE, "A required service is unavailable"), {
        code: grpc.status.UNAVAILABLE,
      });
    }
    if (Object.values(grpc.status).includes(e.code as grpc.status)) {
      return Object.assign(new GrpcError(e.code, message), { code: e.code });
    }
  }
  if (/not found/i.test(message)) {
    return Object.assign(new GrpcError(grpc.status.NOT_FOUND, message), {
      code: grpc.status.NOT_FOUND,
    });
  }
  if (/minor units|must be|is required/i.test(message)) {
    return Object.assign(new GrpcError(grpc.status.INVALID_ARGUMENT, message), {
      code: grpc.status.INVALID_ARGUMENT,
    });
  }
  if (/already exists|duplicate/i.test(message)) {
    return Object.assign(new GrpcError(grpc.status.ALREADY_EXISTS, message), {
      code: grpc.status.ALREADY_EXISTS,
    });
  }
  console.error("[grpc] internal error:", err);
  return Object.assign(new GrpcError(grpc.status.INTERNAL, "Internal error"), {
    code: grpc.status.INTERNAL,
  });
}

/** Wrap a unary handler implementation with error mapping. */
export function unary<Req, Res>(
  impl: (request: Req, identity: Identity) => Promise<Res>,
): grpc.handleUnaryCall<Req, Res> {
  return (call, callback) => {
    const identity = identityFromMetadata(call.metadata);
    impl(call.request, identity).then(
      (res) => callback(null, res),
      (err) => callback(toGrpcError(err) as any, null as any),
    );
  };
}

// --- Client helper ----------------------------------------------------------

export interface GrpcClient {
  call<T = any>(method: string, request: Record<string, unknown>, identity?: Identity): Promise<T>;
  close(): void;
}

/**
 * Promisified unary client for a peer service. Every call carries the
 * forwarded identity metadata and a deadline (GRPC_DEADLINE_MS, 5s default).
 * UNAVAILABLE / DEADLINE_EXCEEDED become PeerUnavailableError.
 */
export function createGrpcClient(options: {
  protoFiles: string[];
  serviceName: string; // e.g. "ProductService"
  address: string;
  callerService: string;
  deadlineMs?: number;
  defaultIdentity?: Identity;
}): GrpcClient {
  const pkg = loadPlatformPackage(options.protoFiles);
  const Ctor = pkg[options.serviceName];
  if (!Ctor) throw new Error(`Service ${options.serviceName} not in ${options.protoFiles.join(", ")}`);
  const client = new Ctor(options.address, grpc.credentials.createInsecure());
  const deadlineMs = options.deadlineMs ?? Number(process.env.GRPC_DEADLINE_MS ?? 5000);
  return {
    call<T = any>(method: string, request: Record<string, unknown>, identity?: Identity): Promise<T> {
      const fn = client[method];
      if (typeof fn !== "function") {
        return Promise.reject(new Error(`No rpc ${method} on ${options.serviceName}`));
      }
      const metadata = identityMetadata(
        identity ?? options.defaultIdentity ?? SYSTEM_IDENTITY(options.callerService),
        options.callerService,
      );
      return new Promise<T>((resolve, reject) => {
        fn.call(
          client,
          request,
          metadata,
          { deadline: Date.now() + deadlineMs },
          (err: any, res: T) => {
            if (err) {
              if (err.code === grpc.status.UNAVAILABLE || err.code === grpc.status.DEADLINE_EXCEEDED) {
                reject(new PeerUnavailableError(options.serviceName));
              } else {
                reject(err);
              }
            } else {
              resolve(res);
            }
          },
        );
      });
    },
    close() {
      client.close();
    },
  };
}

/** Start a gRPC server bound to 0.0.0.0:port (0 = ephemeral, for tests). */
export function startGrpcServer(
  serviceDefinition: grpc.ServiceDefinition,
  handlers: Record<string, grpc.handleUnaryCall<any, any>>,
  port: number,
): Promise<{ server: grpc.Server; port: number }> {
  const server = new grpc.Server();
  server.addService(serviceDefinition, handlers as any);
  return new Promise((resolve, reject) => {
    server.bindAsync(
      `0.0.0.0:${port}`,
      grpc.ServerCredentials.createInsecure(),
      (err, boundPort) => {
        if (err) reject(err);
        else resolve({ server, port: boundPort });
      },
    );
  });
}

export function stopGrpcServer(server: grpc.Server): Promise<void> {
  return new Promise((resolve) => {
    server.tryShutdown(() => resolve());
    // Do not hang shutdown on a stuck call.
    setTimeout(() => {
      server.forceShutdown();
      resolve();
    }, 2000).unref();
  });
}

// --- Small mapping helpers --------------------------------------------------

export function money(amountMinor: number, currency: string): { amountMinor: string; currency: string } {
  return { amountMinor: String(amountMinor), currency };
}

export function moneyMinor(value: { amountMinor?: string | number } | undefined | null): number {
  if (!value || value.amountMinor === undefined) return 0;
  const n = Number(value.amountMinor);
  if (!Number.isInteger(n)) throw new GrpcError(grpc.status.INVALID_ARGUMENT, "Money amount must be integer minor units");
  return n;
}

export function unixSeconds(date: Date | null | undefined): string {
  return date ? String(Math.floor(date.getTime() / 1000)) : "0";
}

export interface Page {
  page: number;
  pageSize: number;
  limit: number;
  offset: number;
}

/** Normalize PaginationRequest: page 1-based, page_size default 10, max 100. */
export function pageOf(pagination: { page?: number; pageSize?: number } | undefined): Page {
  const page = Math.max(1, pagination?.page || 1);
  const pageSize = Math.min(100, Math.max(1, pagination?.pageSize || 10));
  return { page, pageSize, limit: pageSize, offset: (page - 1) * pageSize };
}

export function paginationResponse(page: Page, totalItems: number) {
  return {
    page: page.page,
    pageSize: page.pageSize,
    totalItems: String(totalItems),
    totalPages: Math.max(1, Math.ceil(totalItems / page.pageSize)),
  };
}
