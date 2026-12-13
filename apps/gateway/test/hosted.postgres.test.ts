// The workspace gateway against a real PostgreSQL platform store and per-app schemas, as the
// operator provisions them (provisionPlatform, provisionDatabase, renameOrg). Needs a disposable
// loopback database and its administrator connection:
//   EMBODY_GATEWAY_TEST_DATABASE_URL=postgresql://postgres:…@127.0.0.1:<port>/<db> pnpm --filter @embody/app-gateway test:postgres
// The schemas embody_platform, embody_notes and embody_tasks in it are dropped first.
// `pnpm test:gateway-service` runs this suite with zero skips allowed.
import { expect, it } from "vitest";
import pg from "pg";
import { newCredential, openPlatformStore, type GatewayStore } from "@embody/gateway";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { openRuntimeStorage, runtimeDatabaseConfig } from "@embody/host/app-server";
import { resolveAppDefinition } from "@embody/host";
import { startWorkspaceGateway } from "../src/runtime.js";
import { provisionDatabase, provisionPlatform, renameOrg } from "../src/provision.js";
import { notesApp } from "./fixtures.js";
import { adminConnection, requirePostgres } from "./postgres.js";

const adminUrl = requirePostgres();
const ws = "ws_test0001";
const CATALOG = { notes: "app_notes00001", tasks: "app_tasks00001" } as const;
const definitions = [notesApp("notes"), notesApp("tasks")];

it.skipIf(!adminUrl)(
  "hosted store: provisioning, org rename, MCP, disable/revoke, denials, events and restart persistence",
  async () => {
    const admin = adminConnection(adminUrl!);
    const reset = new pg.Pool(admin);
    try {
      await reset.query(
        "DROP SCHEMA IF EXISTS embody_notes CASCADE; DROP SCHEMA IF EXISTS embody_tasks CASCADE; DROP SCHEMA IF EXISTS embody_platform CASCADE",
      );
    } finally {
      await reset.end();
    }
    await provisionDatabase(admin, { notes: "notes-disposable", tasks: "tasks-disposable" });
    await provisionPlatform(admin, "platform-disposable");
    const connection = (name: string) => {
      const url = new URL(adminUrl!);
      url.username = `embody_${name}_runtime`;
      url.password = `${name}-disposable`;
      return url.toString();
    };
    const openApps = async () =>
      Promise.all(
        definitions.map(async (definition) => ({
          definition,
          storage: await openRuntimeStorage(
            connection(resolveAppDefinition(definition).appId),
            `embody_${resolveAppDefinition(definition).appId}`,
          ),
        })),
      );

    // Data written under a legacy org id before workspaces must survive the rename.
    const legacyStorage = await openRuntimeStorage(connection("notes"), "embody_notes");
    const legacy = await legacyStorage.transaction("legacy", (tx) =>
      tx.entities.create("legacy", "note", { data: { title: "Legacy note", status: "draft" } }),
    );
    await legacyStorage.close();
    const report = await renameOrg(admin, "legacy", ws, ["embody_notes", "embody_tasks"]);
    expect(report["embody_notes"]?.["embody_entities"]).toBe(1);
    // Nothing left to move; no clash on an empty source.
    await expect(renameOrg(admin, "legacy", ws, ["embody_notes"])).resolves.toBeDefined();

    const store: GatewayStore = await openPlatformStore(connection("platform"));
    await store.createWorkspace(ws);
    const issue = async (
      actorId: string,
      roles: ("app-caller" | "operator")[],
      scopes: string[],
    ) => {
      const { token, credential } = newCredential({
        workspaceId: ws,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        grants: Object.values(CATALOG).flatMap((appId) =>
          roles.map((role) => ({ workspaceId: ws, appId, role })),
        ),
        principal: { orgId: ws, actorId, actorType: "human", roles: [], scopes },
      });
      await store.putCredential(credential, null);
      return token;
    };
    const ownerScopes = ["notes:*", "tasks:*"];
    const ownerToken = await issue("owner", ["app-caller", "operator"], ownerScopes);
    const readerToken = await issue(
      "reader",
      ["app-caller"],
      ["notes:notes.note.list", "notes:note:list"],
    );
    const owner = {
      orgId: ws,
      actorId: "owner",
      actorType: "human" as const,
      roles: [],
      scopes: ownerScopes,
    };

    const start = async () =>
      startWorkspaceGateway({
        workspaceId: ws,
        store,
        signingKey: Buffer.alloc(32, 7),
        port: 0,
        host: "127.0.0.1",
        catalogIds: CATALOG,
        apps: await openApps(),
      });
    let gateway = await start();
    const clients: Client[] = [];
    const connect = async (token: string) => {
      const client = new Client({ name: "gateway-test", version: "1.0.0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${gateway.workspaceUrl}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }) as unknown as Transport,
      );
      return client;
    };
    // Control-plane changes (what an operator or control-plane app does) go straight to the store.
    const setState = async (appId: string, state: "idle" | "disabled") => {
      const app = (await store.snapshot(ws))!.apps.find((a) => a.appId === appId)!;
      return store.putApp(
        {
          workspaceId: ws,
          appId,
          registration: app.registration,
          activeRelease: app.activeRelease,
          state,
        },
        app.revision,
      );
    };
    const states = async () =>
      (await store.snapshot(ws))!.apps.map((a) => [a.registration!.appId, a.state]).sort();
    try {
      expect((await fetch(`${gateway.workspaceUrl}/api/catalog`)).status).toBe(401);
      // Only workspace-prefixed routes work.
      expect([401, 404]).toContain((await fetch(`${gateway.url}/mcp`, { method: "POST" })).status);
      expect(
        (
          await fetch(`${gateway.workspaceUrl}/mcp`, {
            headers: { Authorization: `Bearer ${ownerToken}` },
          })
        ).status,
      ).toBe(405);
      // A bundled host accepts only the gateway's signed calls.
      expect(
        (
          await fetch(`${gateway.hosts[0]!.endpoint}/execute`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ protocolVersion: 1, target: "notes.note.list", input: {} }),
          })
        ).status,
      ).toBe(401);

      const client = await connect(ownerToken);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining(["notes__notes_note_list", "tasks__tasks_publish"]),
      );
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const result = await client.callTool({ name, arguments: args });
        if (result.isError) throw new Error(JSON.stringify(result));
        const content = result.content as { text: string }[];
        const value: unknown = result.structuredContent ?? JSON.parse(content[0]!.text);
        return value as { id: string };
      };
      // The renamed legacy row is visible through the gateway.
      expect(JSON.stringify(await call("notes__notes_note_list"))).toContain(legacy.id);

      const reader = await connect(readerToken);
      expect((await reader.listTools()).tools.map((t) => t.name)).toEqual([
        "notes__notes_note_list",
      ]);
      expect(
        (await reader.callTool({ name: "tasks__tasks_publish", arguments: { title: "Denied" } }))
          .isError,
      ).toBe(true);

      // Request-bound event drain runs under the workspace org id, before the call returns.
      const published = await call("tasks__tasks_publish", { title: "Persistent note" });
      expect(JSON.stringify(await call("tasks__tasks_receipt_list"))).toContain(published.id);

      // Disabling refuses calls on the next request; revoking ends the credential at once.
      expect(await states()).toEqual([
        ["notes", "ready"],
        ["tasks", "ready"],
      ]);
      await setState(CATALOG.tasks, "disabled");
      expect(
        (await client.callTool({ name: "tasks__tasks_note_list", arguments: {} })).isError,
      ).toBe(true);
      const readerCredential = (await store.listCredentials(ws)).find(
        (c) => c.principal.actorId === "reader",
      )!;
      const { workspaceId, id, hash, principal, grants, expiresAt } = readerCredential;
      await store.putCredential(
        { workspaceId, id, hash, principal, grants, expiresAt, revoked: true },
        readerCredential.revision,
      );
      expect(
        (
          await fetch(`${gateway.workspaceUrl}/api/catalog`, {
            headers: { Authorization: `Bearer ${readerToken}` },
          })
        ).status,
      ).toBe(401);

      // RLS and schema isolation.
      const kernel = gateway.hosts[0]!.kernel;
      expect(
        await kernel.execute("notes.note.list", {}, { principal: { ...owner, orgId: "other" } }),
      ).toEqual([]);
      const db = new pg.Pool(runtimeDatabaseConfig(connection("notes"), "embody_notes"));
      try {
        await expect(db.query("SELECT * FROM embody_tasks.embody_entities")).rejects.toThrow(
          /permission denied/,
        );
        await expect(
          db.query("SELECT * FROM embody_platform.embody_platform_credentials"),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await db.end();
      }

      // Restart: disabled state, revocation and data persist; registration sync does not re-enable.
      await Promise.all(clients.map((c) => c.close()));
      clients.length = 0;
      await gateway.stop();
      gateway = await start();
      expect(await states()).toEqual([
        ["notes", "ready"],
        ["tasks", "disabled"],
      ]);
      const fresh = await connect(ownerToken);
      expect(
        (await fresh.callTool({ name: "notes__notes_note_list", arguments: {} })).isError,
      ).toBeFalsy();
      await setState(CATALOG.tasks, "idle");
      expect(
        JSON.stringify(await fresh.callTool({ name: "tasks__tasks_note_list", arguments: {} })),
      ).toContain(published.id);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await gateway.stop();
      await store.close();
    }
  },
);
