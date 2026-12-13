import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { definePlugin, z } from "@embody/core";
import { defineApp } from "../src/index.js";
import { openRuntimeStorage, startAppServer } from "../src/app-server.js";

// The test database's runtime role works in `public`, migrated by the separate maintenance role
// (scripts/prepare-postgres.mjs), the same split a per-app schema has in a hosted deployment.
const runtimeUrl = process.env["EMBODY_POSTGRES_URL"];
const migrationUrl = process.env["EMBODY_POSTGRES_MIGRATION_URL"];
if (process.env["EMBODY_POSTGRES_REQUIRED"] === "true" && (!runtimeUrl || !migrationUrl))
  throw new Error("App server PostgreSQL proof requires EMBODY_POSTGRES_URL and _MIGRATION_URL");
const suite = runtimeUrl && migrationUrl ? describe : describe.skip;

const ws = `ws_test${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const key = new Uint8Array(32).fill(5);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

suite("app server on PostgreSQL", () => {
  it("serves calls as the runtime role and handles the events they publish before responding", async () => {
    const storage = await openRuntimeStorage(runtimeUrl!, "public");
    const handled: string[] = [];
    const definition = defineApp({
      appId: "notes",
      version: "1.0.0",
      plugins: [
        definePlugin(
          {
            id: "notes",
            version: "1.0.0",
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
    const server = await startAppServer({
      definition,
      storage,
      issuer: "test-gateway",
      key,
      port: 0,
    });
    cleanup.push(() => server.stop());
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      orgId: ws,
      actorId: "owner",
      actorType: "human",
      roles: [],
      scopes: ["notes:*"],
      requestId: randomUUID(),
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("test-gateway")
      .setAudience("notes")
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + 60)
      .sign(key);
    const noteId = randomUUID();
    const response = await fetch(`${server.url}/execute`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-gateway-auth": `Bearer ${token}` },
      body: JSON.stringify({ protocolVersion: 1, target: "notes.publish", input: { noteId } }),
    });
    expect(response.status).toBe(200);
    await response.json();
    expect(handled).toEqual([noteId]);
    await storage.transaction(ws, async (tx) => {
      expect(await tx.outbox.list({ status: "pending" })).toHaveLength(0);
    });
  });

  it("refuses a role that owns the app's tables", async () => {
    await expect(openRuntimeStorage(migrationUrl!, "public")).rejects.toThrow(
      "Runtime role must not own application tables",
    );
  });

  it("refuses a schema the role does not work in", async () => {
    await expect(openRuntimeStorage(runtimeUrl!, "embody_missing")).rejects.toThrow(
      "Database runtime role/schema/isolation is unsafe",
    );
  });
});
