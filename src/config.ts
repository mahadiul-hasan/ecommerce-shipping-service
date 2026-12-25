// Environment configuration. No secrets in code: every value comes from the
// environment (see .env.example). DATABASE_URL is optional: without it the
// service boots with the in-memory repository (standalone dev / tests only;
// data is lost on restart). With it, the Postgres repository is used.
//
// Peer services: a peer is "configured" ONLY when its address env var is
// explicitly set. Unset = standalone stub provider for that peer (logged
// at boot). The defaults below are the conventional local addresses, shown
// in .env.example, but they are NOT used unless the variable is set.
export interface PeerConfig {
  address: string;
  configured: boolean;
}

function peer(envName: string, defaultAddress: string): PeerConfig {
  const value = process.env[envName];
  return value
    ? { address: value, configured: true }
    : { address: defaultAddress, configured: false };
}

export interface Config {
  port: number;
  grpcPort: number;
  databaseUrl: string | null;
  serviceName: string;
  defaultCurrency: string;
  rabbitmqUrl: string | null;
  outboxPollMs: number;
  grpcDeadlineMs: number;
  peers: {
    order: PeerConfig;
  };
}

export function loadConfig(serviceName: string, defaultPort: number): Config {

  return {
    serviceName,
    port: Number(process.env.HEALTH_PORT ?? process.env.PORT ?? defaultPort),
    grpcPort: Number(process.env.GRPC_PORT ?? 50060),
    databaseUrl: process.env.DATABASE_URL || null,
    defaultCurrency: process.env.DEFAULT_CURRENCY ?? "BDT",
    rabbitmqUrl: process.env.RABBITMQ_URL || null,
    outboxPollMs: Number(process.env.OUTBOX_POLL_MS ?? 2000),
    grpcDeadlineMs: Number(process.env.GRPC_DEADLINE_MS ?? 5000),
    peers: {
      order: peer("ORDER_SERVICE_ADDR", "localhost:50058"),
    },
  };
}
