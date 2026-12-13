import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Pool } from "pg";
import { Kernel, stableStringify, type AppManifest } from "@embody/core";
import { gatewayJwtVerifier, type AppAuthVerifier } from "@embody/auth";
import {
  PostgresStorage,
  STORAGE_MIGRATIONS,
  type PoolConfig,
  type StorageConnection,
  type StorageTransaction,
} from "@embody/storage";
import { createHost, type AppDefinition } from "./index.js";
import { resolveAppDefinition } from "./conventions.js";
import { withDeclaredViews } from "@embody/genui";
import { compileHostPresentation } from "./presentation.js";

/** The route a deployer reads a running app's registration from (gateway-signed, see below). */
export const MANIFEST_PATH = "/embody/manifest";
/** Token audience for the manifest route: a call token for the app itself is not accepted there. */
export const manifestAudience = (appName: string): string => `${appName}#manifest`;
/** Token issuer used when `GATEWAY_JWT_ISSUER` is not set (local runs). */
export const DEFAULT_GATEWAY_ISSUER = "embody-gateway";

const bearer = (value: string | string[] | undefined): string =>
  /^Bearer (.+)$/.exec(typeof value === "string" ? value : "")?.[1] ?? "";
const sha256 = (text: string): string =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

/**
 * SQLite allows one transaction at a time and rejects an overlapping one. Outbox work runs inside a
 * transaction during requests, and some of it is slow (a publish step calling a cloud API), so
 * requests to the same app wait their turn instead of failing. Postgres storages are unchanged.
 */
export function queueTransactions(storage: StorageConnection): StorageConnection {
  if (storage.dialect !== "sqlite") return storage;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    dialect: storage.dialect,
    ensureSchema: () => storage.ensureSchema(),
    close: () => storage.close(),
    transaction: (orgId, callback) => {
      const run = tail.then(() => storage.transaction(orgId, callback));
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

/** Options of {@link startAppServer}. */
export interface AppServerOptions {
  readonly definition: AppDefinition;
  readonly storage: StorageConnection;
  /** The gateway's token issuer. */
  readonly issuer: string;
  /**
   * This app's own HS256 key, derived by the gateway for this app (never the gateway's own key).
   * The derivation lives with the gateway; the app server only receives the result.
   */
  readonly key: Uint8Array;
  readonly port?: number;
  readonly host?: string;
  /** Endpoint the registration names; defaults to the listening URL (Cloud Run: the service URL). */
  readonly publicUrl?: string;
}

/** A running one-app server. */
export interface AppServer {
  readonly url: string;
  readonly name: string;
  readonly version: string;
  readonly manifest: AppManifest;
  /** Runs due outbox events of one workspace, in one transaction. Failures are retried later. */
  drain(orgId: string): Promise<void>;
  /** The registration the gateway should hold for this build. */
  registration(): {
    protocolVersion: 1;
    appId: string;
    version: string;
    endpoint: string;
    healthCheckUrl: string;
    manifest: AppManifest;
  };
  /** Stops the server, the host and the kernel (which closes the app's storage). */
  stop(): Promise<void>;
}

/**
 * One code app as its own service, behind a workspace gateway it does not share a process with
 * (for example one Cloud Run service per app):
 *
 * - Only the gateway's short-lived tokens for this app are accepted (`gatewayJwtVerifier`, audience =
 *   the app name, key = this app's own derived key). On Cloud Run the `authorization` header carries
 *   the gateway's Google ID token (IAM), and the app token travels in `x-gateway-auth`.
 * - The outbox runs during requests, never on an idle timer (Cloud Run throttles CPU between
 *   requests): before each action, and again after it and before its response ends, so events
 *   are handled before the caller sees the result. Each drain runs for the caller's workspace (the
 *   verified token's org), with RLS as always.
 * - `GET /embody/manifest` returns the registration the gateway should hold for this build
 *   (gateway-signed token with audience `<app>#manifest`), so a deployer registers exactly what runs.
 */
export async function startAppServer(input: AppServerOptions): Promise<AppServer> {
  // The same conventions as createAppHost: package.json defaults, then declared views.
  const options = {
    ...input,
    definition: withDeclaredViews(resolveAppDefinition(input.definition)),
  };
  const storage = queueTransactions(options.storage);
  const kernel = new Kernel({ plugins: options.definition.plugins, storage });
  await kernel.boot();
  if (Object.keys(kernel.manifest.workflows ?? {}).length) {
    await kernel.stop();
    throw new Error(
      "Standalone app hosts need a request-bound workflow runner before enabling workflows",
    );
  }
  const name = options.definition.appId;
  const version = options.definition.version;
  const presentation = compileHostPresentation(options.definition, kernel.manifest);
  const verifier = (audience: string): AppAuthVerifier =>
    gatewayJwtVerifier({
      issuer: options.issuer,
      audience,
      key: options.key,
      algorithms: ["HS256"],
      maxTokenAgeSeconds: 60,
    });
  const calls = verifier(name);
  const manifestCalls = verifier(manifestAudience(name));
  const host = createHost({
    kernel,
    appId: name,
    version,
    environment: "production",
    presentation,
    verifier: calls,
  });
  host.app.get(MANIFEST_PATH, async (request, reply) => {
    try {
      await manifestCalls.verify(bearer(request.headers["x-gateway-auth"]));
    } catch {
      return reply.code(401).send({ error: { message: "Not allowed" } });
    }
    return {
      appId: name,
      version,
      manifest: presentation.manifest,
      manifestHash: sha256(stableStringify(presentation.manifest)),
    };
  });

  async function drain(orgId: string): Promise<void> {
    await storage.transaction(orgId, async (tx) => {
      const pending = await tx.outbox.list({ status: "pending", limit: 100 });
      for (const event of pending) {
        if (Date.parse(event.scheduledAt) > Date.now()) continue;
        await kernel.handleEvent(
          {
            id: event.id,
            name: event.eventName,
            orgId: event.orgId,
            payload: event.payload,
            occurredAt: event.occurredAt,
          },
          tx,
        );
        await tx.outbox.complete(event.id);
      }
    });
  }
  const drainQuietly = (orgId: string): Promise<void> =>
    drain(orgId).catch((error: unknown) => {
      console.error(
        `${name}: outbox drain failed, retried on a later request: ${(error as Error).message}`,
      );
    });

  await host.start();
  await host.app.ready();
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = (request.url ?? "").split("?")[0];
    const executing =
      request.method === "POST" && (path === "/execute" || path === "/execute/stream");
    if (!executing) return host.app.routing(request, response);
    void (async () => {
      // Only a verified gateway call runs outbox work; the host verifies the same token again.
      const orgId = await calls.verify(bearer(request.headers["x-gateway-auth"])).then(
        (principal) => principal.orgId,
        () => null,
      );
      if (!orgId) return host.app.routing(request, response);
      await drainQuietly(orgId);
      // Hold the end of the response until the events this action produced have run.
      const end = response.end.bind(response) as (...args: unknown[]) => ServerResponse;
      response.end = ((...args: unknown[]) => {
        void drainQuietly(orgId).finally(() => end(...args));
        return response;
      }) as typeof response.end;
      host.app.routing(request, response);
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 8080, options.host ?? "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (options.port ?? 8080);
  const url =
    options.publicUrl ??
    `http://${!options.host || options.host === "0.0.0.0" ? "127.0.0.1" : options.host}:${port}`;
  let stopped = false;
  return {
    url,
    name,
    version,
    manifest: presentation.manifest,
    drain,
    registration: () => ({
      protocolVersion: 1 as const,
      appId: name,
      version,
      endpoint: url,
      healthCheckUrl: `${url}/health`,
      manifest: presentation.manifest,
    }),
    async stop() {
      if (stopped) return;
      stopped = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      try {
        await host.stop();
      } finally {
        await kernel.stop();
      }
    },
  };
}

/** TLS trust for a non-local database: `caText` (PEM, e.g. from a secret) wins over `caFile`. */
export interface RuntimeDatabaseCa {
  /** Path of a PEM file with the database CA. */
  readonly caFile?: string | undefined;
  /** PEM text of the database CA. */
  readonly caText?: string | undefined;
}

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Pool settings for an app's runtime role: one connection, the app's schema first on the search
 * path, serializable transactions, and verified TLS for any non-loopback host. SSL settings in the
 * URL are ignored in favour of these.
 */
export function runtimeDatabaseConfig(
  connectionString: string,
  schema: string,
  ca: RuntimeDatabaseCa = {},
): PoolConfig {
  if (!SCHEMA_NAME.test(schema)) throw new Error("Invalid database schema name");
  const url = new URL(connectionString);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  for (const key of ["sslmode", "sslcert", "sslkey", "sslrootcert", "options"])
    url.searchParams.delete(key);
  return {
    connectionString: url.toString(),
    max: 1,
    connectionTimeoutMillis: 15_000,
    idleTimeoutMillis: 10_000,
    options: `-c search_path=${schema},pg_catalog -c default_transaction_isolation=serializable`,
    ssl: local
      ? false
      : {
          rejectUnauthorized: true,
          ...(ca.caText
            ? { ca: ca.caText }
            : ca.caFile
              ? { ca: readFileSync(ca.caFile, "utf8") }
              : {}),
        },
  };
}

/**
 * Retries a transaction aborted by a serialization failure or deadlock (at most three attempts).
 * Only for transactional database work: no external side effects may run inside `run`.
 */
export async function retrySerializable<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (attempt >= 2 || !["40001", "40P01"].includes(code ?? "")) throw error;
    }
  }
}

/**
 * Opens an app's storage as its runtime role in its own schema. Before serving it checks that the
 * role is not a superuser and cannot bypass RLS, that the schema and serializable isolation are in
 * effect, that every storage migration was applied (by a separate owner role), and that the
 * runtime role owns no tables in the schema. Aborted serializable transactions are retried.
 */
export async function openRuntimeStorage(
  connectionString: string,
  schema: string,
  ca: RuntimeDatabaseCa = {},
): Promise<StorageConnection> {
  const config = runtimeDatabaseConfig(connectionString, schema, ca);
  const check = new Pool(config);
  try {
    const {
      rows: [role],
    } = await check.query<{
      schema: string | null;
      isolation: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(`SELECT current_schema() AS schema,
      current_setting('default_transaction_isolation') AS isolation, rolsuper, rolbypassrls
      FROM pg_roles WHERE rolname = current_user`);
    if (
      !role ||
      role.schema !== schema ||
      role.isolation !== "serializable" ||
      role.rolsuper ||
      role.rolbypassrls
    )
      throw new Error("Database runtime role/schema/isolation is unsafe");
    const { rows } = await check.query<{ version: number }>(
      "SELECT version FROM embody_schema_migrations",
    );
    if (STORAGE_MIGRATIONS.some((m) => !rows.some((row) => row.version === m.version)))
      throw new Error("Run the app schema migrations before starting");
    const owned = await check.query(
      "SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tableowner = current_user",
      [schema],
    );
    if (owned.rowCount) throw new Error("Runtime role must not own application tables");
  } finally {
    await check.end();
  }
  const adapter = new PostgresStorage(config);
  return {
    dialect: "postgres",
    ensureSchema: async () => {},
    close: () => adapter.close(),
    transaction: <T>(orgId: string, callback: (tx: StorageTransaction) => Promise<T>) =>
      retrySerializable(() => adapter.transaction(orgId, callback)),
  };
}

/**
 * The process environment, merged with the JSON object in `EMBODY_CONFIG_FILE` when set (for
 * example a mounted secret). Values from the file win.
 */
export function loadAppServerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const file = env["EMBODY_CONFIG_FILE"];
  return {
    ...env,
    ...(file ? (JSON.parse(readFileSync(file, "utf8")) as NodeJS.ProcessEnv) : {}),
  };
}

/** What {@link serveApp} needs, read from the environment by {@link readAppServerConfig}. */
export interface AppServerConfig {
  readonly issuer: string;
  readonly key: Uint8Array;
  readonly databaseUrl: string;
  readonly schema: string;
  readonly caText?: string | undefined;
  readonly port: number;
}

/**
 * Reads the app server's settings:
 *
 * - `GATEWAY_JWT_ISSUER`: the gateway's token issuer (default {@link DEFAULT_GATEWAY_ISSUER}).
 * - `GATEWAY_JWT_SECRET`: this app's own derived key, at least 32 bytes; never the gateway's key.
 * - `DATABASE_URL`: the app's LOGIN runtime role (DML only).
 * - `DATABASE_SCHEMA`: the app's schema; when `schema` is given it defaults to it and must equal it.
 * - `DATABASE_CA`: PEM of the database CA (optional; wins over `serveApp`'s `caFile`).
 * - `PORT`: listening port (default 8080).
 */
export function readAppServerConfig(
  env: NodeJS.ProcessEnv,
  options: { readonly schema?: string } = {},
): AppServerConfig {
  const required = (key: string): string => {
    const value = env[key];
    if (!value) throw new Error(`${key} is required`);
    return value;
  };
  const issuer = env["GATEWAY_JWT_ISSUER"]?.trim() || DEFAULT_GATEWAY_ISSUER;
  const key = Buffer.from(required("GATEWAY_JWT_SECRET"));
  if (key.byteLength < 32) throw new Error("GATEWAY_JWT_SECRET must contain at least 32 bytes");
  const schema = env["DATABASE_SCHEMA"] ?? options.schema;
  if (!schema) throw new Error("DATABASE_SCHEMA is required");
  if (options.schema !== undefined && schema !== options.schema)
    throw new Error(`DATABASE_SCHEMA must be ${options.schema}`);
  return {
    issuer,
    key,
    databaseUrl: required("DATABASE_URL"),
    schema,
    caText: env["DATABASE_CA"] || undefined,
    port: Number(env["PORT"] ?? 8080),
  };
}

/** Options of {@link serveApp}. */
export interface ServeAppOptions {
  /** CA file used when the config has no `caText` (for example a CA bundled with the image). */
  readonly caFile?: string;
  /** Listening interface; defaults to all interfaces (`0.0.0.0`). */
  readonly host?: string;
  /** Runs after the server stopped on SIGTERM/SIGINT, for resources the caller opened. */
  readonly onStop?: () => Promise<unknown>;
  /** Install SIGTERM/SIGINT handlers that stop the server (default true). */
  readonly signals?: boolean;
}

/**
 * The whole per-app process: opens the app's runtime storage, starts {@link startAppServer} and
 * stops it on SIGTERM/SIGINT. Stopping the kernel closes the app's storage.
 */
export async function serveApp(
  definition: AppDefinition,
  config: AppServerConfig,
  options: ServeAppOptions = {},
): Promise<AppServer> {
  const storage = await openRuntimeStorage(config.databaseUrl, config.schema, {
    caFile: options.caFile,
    caText: config.caText,
  });
  let server: AppServer;
  try {
    server = await startAppServer({
      definition,
      storage,
      issuer: config.issuer,
      key: config.key,
      host: options.host ?? "0.0.0.0",
      port: config.port,
    });
  } catch (error) {
    await storage.close().catch(() => undefined);
    throw error;
  }
  console.log(`${server.name} ${server.version} listening on ${server.url}`);
  if (options.signals ?? true) {
    let closing = false;
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => {
        if (closing) return;
        closing = true;
        void server
          .stop()
          .then(() => options.onStop?.())
          .catch((error: unknown) => {
            console.error(`${server.name} shutdown failed: ${(error as Error).message}`);
            process.exitCode = 1;
          });
      });
  }
  return server;
}
