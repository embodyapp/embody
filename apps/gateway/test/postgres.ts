import type pg from "pg";

/**
 * The administrator URL of a disposable loopback PostgreSQL database for the gateway service's
 * Postgres suites (EMBODY_GATEWAY_TEST_DATABASE_URL). Without it the suites skip, unless
 * EMBODY_GATEWAY_POSTGRES_REQUIRED=true (CI), where a missing database is a failure.
 */
export function requirePostgres(): string | undefined {
  const value = process.env["EMBODY_GATEWAY_TEST_DATABASE_URL"]?.trim();
  if (!value) {
    if (process.env["EMBODY_GATEWAY_POSTGRES_REQUIRED"] === "true")
      throw new Error("EMBODY_GATEWAY_TEST_DATABASE_URL is required");
    return undefined;
  }
  const url = new URL(value);
  if (!["127.0.0.1", "localhost"].includes(url.hostname))
    throw new Error("Gateway Postgres tests require a disposable loopback PostgreSQL database");
  return value;
}

export const adminConnection = (url: string): pg.PoolConfig => ({
  connectionString: url,
  ssl: false,
});
