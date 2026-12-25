// Environment configuration. No secrets in code: every value comes from the
// environment (see .env.example). DATABASE_URL is optional: without it the
// service boots with an in-memory store for local development / smoke tests.
export interface Config {
  port: number;
  grpcPort: number;
  databaseUrl: string | null;
  serviceName: string;
  defaultCurrency: string;
}

export function loadConfig(serviceName: string, defaultPort: number): Config {
  return {
    serviceName,
    port: Number(process.env.HEALTH_PORT ?? process.env.PORT ?? defaultPort),
    grpcPort: Number(process.env.GRPC_PORT ?? 50060),
    databaseUrl: process.env.DATABASE_URL ? process.env.DATABASE_URL : null,
    defaultCurrency: process.env.DEFAULT_CURRENCY ?? "BDT",
  };
}
