import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { definePlugin, defineWorkflow, z } from "@embody/core";
import { SqliteStorage } from "@embody/storage";
import { defineApp } from "../src/index.js";
import {
  DEFAULT_GATEWAY_ISSUER,
  MANIFEST_PATH,
  loadAppServerEnv,
  manifestAudience,
  queueTransactions,
  readAppServerConfig,
  retrySerializable,
  runtimeDatabaseConfig,
  startAppServer,
} from "../src/app-server.js";

// One code app as its own service (for example one Cloud Run service per app), behind a gateway
// that runs no app itself. Keys here are made up: the app's own key and an unrelated key standing
// in for the gateway's.
const ws = "ws_test0001";
const appKey = new Uint8Array(32).fill(3);
const gatewayKey = new Uint8Array(32).fill(7);
const otherAppKey = new Uint8Array(32).fill(9);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const step of cleanup.splice(0).reverse()) await step();
});

function notesApp(handled: string[]) {
  return defineApp({
    appId: "notes",
    version: "1.2.3",
    plugins: [
      definePlugin(
        {
          id: "notes",
          version: "1.2.3",
          entities: {},
          events: {
            "notes.published": (event) => {
              handled.push((event.payload as { noteId: string }).noteId);
            },
          },
        },
        (define) => ({
          actions: {
            publish: define.action({
              input: z.object({ noteId: z.string() }),
              handler: async (input, context) => {
                await context.events.publish("notes.published", { noteId: input.noteId });
                return { published: true };
              },
            }),
          },
        }),
      ),
    ],
  });
}

async function notesService() {
  const dir = await mkdtemp(join(tmpdir(), "app-server-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const storage = new SqliteStorage({ filename: join(dir, "notes.sqlite") });
  await storage.ensureSchema();
  cleanup.push(() => storage.close());
  const handled: string[] = [];
  const server = await startAppServer({
    definition: notesApp(handled),
    storage,
    issuer: "test-gateway",
    key: appKey,
    port: 0,
  });
  cleanup.push(() => server.stop());
  return { server, storage, handled };
}

/** A gateway call token as the gateway issues it (HS256, 60 s). */
const token = (key: Uint8Array, audience: string, orgId = ws) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    orgId,
    actorId: "owner",
    actorType: "human",
    roles: [],
    scopes: ["notes:*"],
    requestId: `t-${randomUUID()}`,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("test-gateway")
    .setAudience(audience)
    .setJti(randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(key);
};

describe("startAppServer", () => {
  it("accepts only gateway tokens signed with its own key, and serves its manifest only to the deployer's token", async () => {
    const { server } = await notesService();
    const execute = (headers: Record<string, string>) =>
      fetch(`${server.url}/execute`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({
          protocolVersion: 1,
          target: "notes.publish",
          input: { noteId: "n1" },
        }),
      });
    expect((await execute({})).status).toBe(401);
    // Signed with the gateway's key (not this app's), or for another app: refused.
    expect(
      (await execute({ "x-gateway-auth": `Bearer ${await token(gatewayKey, "notes")}` })).status,
    ).toBe(401);
    expect(
      (await execute({ "x-gateway-auth": `Bearer ${await token(otherAppKey, "other")}` })).status,
    ).toBe(401);
    // `authorization` is Cloud Run's IAM header, never the app token.
    expect(
      (await execute({ authorization: `Bearer ${await token(appKey, "notes")}` })).status,
    ).toBe(401);
    expect(
      (await execute({ "x-gateway-auth": `Bearer ${await token(appKey, "notes")}` })).status,
    ).toBe(200);

    const manifest = (headers: Record<string, string>) =>
      fetch(`${server.url}${MANIFEST_PATH}`, { headers });
    expect((await manifest({})).status).toBe(401);
    expect(
      (await manifest({ "x-gateway-auth": `Bearer ${await token(appKey, "notes")}` })).status,
    ).toBe(401);
    const served = await manifest({
      "x-gateway-auth": `Bearer ${await token(appKey, manifestAudience("notes"))}`,
    });
    expect(served.status).toBe(200);
    const body = (await served.json()) as { manifestHash: string };
    expect(body).toMatchObject({
      appId: "notes",
      version: "1.2.3",
      manifest: JSON.parse(JSON.stringify(server.manifest)) as unknown,
    });
    expect(body.manifestHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((await fetch(`${server.url}/health`)).status).toBe(200);
    expect(server.registration()).toMatchObject({
      protocolVersion: 1,
      appId: "notes",
      version: "1.2.3",
      endpoint: server.url,
      healthCheckUrl: `${server.url}/health`,
    });
  });

  it("runs its outbox during requests: the event an action published is handled when the call returns", async () => {
    const { server, storage, handled } = await notesService();
    const response = await fetch(`${server.url}/execute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gateway-auth": `Bearer ${await token(appKey, "notes")}`,
      },
      body: JSON.stringify({
        protocolVersion: 1,
        target: "notes.publish",
        input: { noteId: "n1" },
      }),
    });
    expect(response.status).toBe(200);
    await response.json();
    // No timer, no second request: the event ran before the response ended.
    expect(handled).toEqual(["n1"]);
    await storage.transaction(ws, async (tx) => {
      expect(await tx.outbox.list({ status: "pending" })).toHaveLength(0);
    });
  });

  it("runs no outbox work for an unverified call", async () => {
    const { server, storage, handled } = await notesService();
    await storage.transaction(ws, (tx) =>
      tx.outbox.enqueue(ws, {
        id: randomUUID(),
        eventName: "notes.published",
        payload: { noteId: "queued" },
        occurredAt: new Date().toISOString(),
        scheduledAt: new Date().toISOString(),
      }),
    );
    const response = await fetch(`${server.url}/execute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gateway-auth": `Bearer ${await token(gatewayKey, "notes")}`,
      },
      body: JSON.stringify({ protocolVersion: 1, target: "notes.publish", input: { noteId: "n" } }),
    });
    expect(response.status).toBe(401);
    expect(handled).toEqual([]);
    await server.drain(ws);
    expect(handled).toEqual(["queued"]);
  });

  it("refuses apps with workflows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "app-server-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const storage = new SqliteStorage({ filename: join(dir, "wf.sqlite") });
    await storage.ensureSchema();
    const definition = defineApp({
      appId: "flows",
      version: "1.0.0",
      plugins: [
        definePlugin({
          id: "flows",
          version: "1.0.0",
          workflows: {
            run: defineWorkflow(z.object({}))({
              version: "1.0.0",
              resultStep: "only",
              steps: { only: { handler: () => Promise.resolve({}) } },
            }),
          },
        }),
      ],
    });
    await expect(
      startAppServer({ definition, storage, issuer: "test-gateway", key: appKey, port: 0 }),
    ).rejects.toThrow(/request-bound workflow runner/);
  });
});

describe("queueTransactions", () => {
  it("runs SQLite transactions one at a time and leaves other storages unchanged", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const base = {
      dialect: "sqlite" as const,
      ensureSchema: () => Promise.resolve(),
      close: () => Promise.resolve(),
      transaction: async <T>(orgId: string, callback: (tx: never) => Promise<T>) => {
        order.push(`start ${orgId}`);
        const value = await callback(undefined as never);
        order.push(`end ${orgId}`);
        return value;
      },
    };
    const queued = queueTransactions(base);
    const first = queued.transaction("a", () => gate);
    const second = queued.transaction("b", () => Promise.resolve());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["start a"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["start a", "end a", "start b", "end b"]);
    // A failed transaction does not block the next one.
    await expect(queued.transaction("c", () => Promise.reject(new Error("no")))).rejects.toThrow(
      "no",
    );
    await queued.transaction("d", () => Promise.resolve());
    const postgres = { ...base, dialect: "postgres" as const };
    expect(queueTransactions(postgres)).toBe(postgres);
  });
});

describe("runtime database settings", () => {
  it("pins the schema and serializable isolation, and verifies TLS for any non-local host", async () => {
    const local = runtimeDatabaseConfig(
      "postgresql://app_runtime:x@127.0.0.1:5432/apps?sslmode=disable&options=-c%20search_path%3Dpublic",
      "embody_notes",
    );
    expect(local).toMatchObject({
      connectionString: "postgresql://app_runtime:x@127.0.0.1:5432/apps",
      max: 1,
      options:
        "-c search_path=embody_notes,pg_catalog -c default_transaction_isolation=serializable",
      ssl: false,
    });
    expect(
      runtimeDatabaseConfig("postgresql://u:x@db.example.com/apps", "embody_notes").ssl,
    ).toEqual({ rejectUnauthorized: true });
    const dir = await mkdtemp(join(tmpdir(), "app-server-ca-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, "ca.pem"), "FILE CA");
    const caFile = join(dir, "ca.pem");
    expect(
      runtimeDatabaseConfig("postgresql://u:x@db.example.com/apps", "embody_notes", { caFile }).ssl,
    ).toEqual({ rejectUnauthorized: true, ca: "FILE CA" });
    expect(
      runtimeDatabaseConfig("postgresql://u:x@db.example.com/apps", "embody_notes", {
        caFile,
        caText: "TEXT CA",
      }).ssl,
    ).toEqual({ rejectUnauthorized: true, ca: "TEXT CA" });
    for (const schema of ["", "Embody", "a;b", "a,public", `a${"b".repeat(63)}`])
      expect(() => runtimeDatabaseConfig("postgresql://u:x@127.0.0.1/apps", schema)).toThrow(
        "Invalid database schema name",
      );
  });

  it("retries only serialization failures and deadlocks, at most three attempts", async () => {
    const failing = (code: string, times: number) => {
      let calls = 0;
      const run = vi.fn(() =>
        ++calls <= times
          ? Promise.reject(Object.assign(new Error(code), { code }))
          : Promise.resolve("ok"),
      );
      return run;
    };
    const serialization = failing("40001", 2);
    await expect(retrySerializable(serialization)).resolves.toBe("ok");
    expect(serialization).toHaveBeenCalledTimes(3);
    const deadlock = failing("40P01", 3);
    await expect(retrySerializable(deadlock)).rejects.toThrow("40P01");
    expect(deadlock).toHaveBeenCalledTimes(3);
    const other = failing("23505", 1);
    await expect(retrySerializable(other)).rejects.toThrow("23505");
    expect(other).toHaveBeenCalledTimes(1);
  });
});

describe("app server configuration", () => {
  const base = {
    GATEWAY_JWT_SECRET: "s".repeat(32),
    DATABASE_URL: "postgresql://app_runtime:x@127.0.0.1/apps",
  };

  it("reads the issuer, the app's key, the database and the port from the environment", () => {
    const config = readAppServerConfig(base, { schema: "embody_notes" });
    expect(config).toMatchObject({
      issuer: DEFAULT_GATEWAY_ISSUER,
      databaseUrl: base.DATABASE_URL,
      schema: "embody_notes",
      caText: undefined,
      port: 8080,
    });
    expect(Buffer.from(config.key).toString()).toBe("s".repeat(32));
    expect(
      readAppServerConfig(
        { ...base, GATEWAY_JWT_ISSUER: " test-gateway ", DATABASE_CA: "PEM", PORT: "9000" },
        { schema: "embody_notes" },
      ),
    ).toMatchObject({ issuer: "test-gateway", caText: "PEM", port: 9000 });
  });

  it("refuses a missing or short key, a missing database URL and a different schema", () => {
    expect(() => readAppServerConfig({ DATABASE_URL: base.DATABASE_URL }, { schema: "s" })).toThrow(
      "GATEWAY_JWT_SECRET is required",
    );
    expect(() =>
      readAppServerConfig({ ...base, GATEWAY_JWT_SECRET: "short" }, { schema: "s" }),
    ).toThrow("at least 32 bytes");
    expect(() =>
      readAppServerConfig({ GATEWAY_JWT_SECRET: base.GATEWAY_JWT_SECRET }, { schema: "s" }),
    ).toThrow("DATABASE_URL is required");
    expect(() =>
      readAppServerConfig({ ...base, DATABASE_SCHEMA: "embody_other" }, { schema: "embody_notes" }),
    ).toThrow("DATABASE_SCHEMA must be embody_notes");
    expect(() => readAppServerConfig(base)).toThrow("DATABASE_SCHEMA is required");
    expect(readAppServerConfig({ ...base, DATABASE_SCHEMA: "embody_any" }).schema).toBe(
      "embody_any",
    );
  });

  it("merges a JSON config file over the environment", async () => {
    const dir = await mkdtemp(join(tmpdir(), "app-server-env-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "config.json");
    await writeFile(file, JSON.stringify({ PORT: "9100", DATABASE_URL: "postgresql://file" }));
    expect(loadAppServerEnv({ EMBODY_CONFIG_FILE: file, PORT: "8000", A: "b" })).toMatchObject({
      PORT: "9100",
      DATABASE_URL: "postgresql://file",
      A: "b",
    });
    expect(loadAppServerEnv({ A: "b" })).toEqual({ A: "b" });
  });
});
