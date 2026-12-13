// Small in-repo apps for the gateway service's tests. They stand in for the apps the hosted
// gateway serves in production (which live in another repository): each is a plain AppDefinition
// with an entity (generated CRUD actions), a custom action, and an event the outbox handles.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin, z } from "@embody/core";
import { defineApp, resolveAppDefinition, type AppDefinition } from "@embody/host";
import { startAppServer } from "@embody/host/app-server";
import { appKeyBytes, newCredential, type GatewayStore } from "@embody/gateway";
import { SqliteStorage } from "@embody/storage";

export const TEST_ISSUER = "test-gateway";

/**
 * A notes app named `appId` (plugin id = app id): `<app>.note.*` generated actions,
 * `<app>.seed` (three notes), `<app>.publish` (a note plus a `published` event whose handler
 * writes a receipt) and `<app>.receipt.*`.
 */
export function notesApp(appId = "notes", version = "0.1.0"): AppDefinition {
  return defineApp({
    appId,
    version,
    plugins: [
      definePlugin(
        {
          id: appId,
          version,
          entities: {
            note: { schema: z.object({ title: z.string(), status: z.string().default("draft") }) },
            receipt: { schema: z.object({ noteId: z.string() }) },
          },
          events: {
            [`${appId}.published`]: async (event, context) => {
              const receipts = context.entities["receipt"] as unknown as
                { create(data: { noteId: string }): Promise<unknown> } | undefined;
              if (!receipts) throw new Error("receipt store missing");
              await receipts.create({ noteId: (event.payload as { noteId: string }).noteId });
            },
          },
        },
        (define) => ({
          actions: {
            seed: define.action({
              input: z.object({}),
              handler: async (_input, context) => {
                for (const title of ["First", "Second", "Third"])
                  await context.entities.note.create({ title, status: "draft" });
                return { created: 3 };
              },
            }),
            publish: define.action({
              input: z.object({ title: z.string() }),
              handler: async (input, context) => {
                const note = await context.entities.note.create({
                  title: input.title,
                  status: "published",
                });
                await context.events.publish(`${appId}.published`, { noteId: note.id });
                return { id: note.id, status: "published" };
              },
            }),
          },
        }),
      ),
    ],
  });
}

/** An app named `admin` with a `catalog.search` action: the gateway's MCP directory app. */
export function directoryApp(): AppDefinition {
  return defineApp({
    appId: "admin",
    version: "0.1.0",
    plugins: [
      definePlugin({
        id: "catalog",
        version: "0.1.0",
        actions: {
          search: { input: z.object({ q: z.string().optional() }), handler: () => ({ apps: [] }) },
        },
      }),
    ],
  });
}

export type Cleanup = (() => Promise<unknown>)[];

/** A fresh SQLite storage in a temporary directory, removed by `cleanup`. */
export async function sqliteStorage(cleanup: Cleanup, name = "app") {
  const dir = await mkdtemp(join(tmpdir(), "gateway-service-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const storage = new SqliteStorage({ filename: join(dir, `${name}.sqlite`) });
  await storage.ensureSchema();
  return storage;
}

/** `definition` as its own service (@embody/host's app server), holding its own derived key. */
export async function appService(
  cleanup: Cleanup,
  definition: AppDefinition,
  gatewayKey: Uint8Array,
) {
  const { appId } = resolveAppDefinition(definition);
  const storage = await sqliteStorage(cleanup, appId);
  const server = await startAppServer({
    definition,
    storage,
    issuer: TEST_ISSUER,
    key: appKeyBytes(gatewayKey, appId),
    port: 0,
  });
  cleanup.push(() => server.stop());
  return server;
}

/** Catalogs `registration` in `workspaceId` as `catalogId`, ready to call. */
export async function catalog(
  store: GatewayStore,
  workspaceId: string,
  catalogId: string,
  registration: NonNullable<
    NonNullable<Awaited<ReturnType<GatewayStore["snapshot"]>>>["apps"][number]["registration"]
  >,
) {
  const release = `rel_${catalogId.slice(4)}`;
  await store.putApp(
    { workspaceId, appId: catalogId, activeRelease: release, state: "ready", registration },
    null,
  );
}

/** Issues a workspace credential with the given grants and scopes; returns its bearer token. */
export async function issue(
  store: GatewayStore,
  workspaceId: string,
  options: {
    apps: readonly string[];
    scopes: string[];
    roles?: readonly ("app-caller" | "operator")[];
    actorId?: string;
    metadata?: Record<string, unknown>;
  },
) {
  const { token, credential } = newCredential({
    workspaceId,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    grants: options.apps.flatMap((appId) =>
      (options.roles ?? ["app-caller"]).map((role) => ({ workspaceId, appId, role })),
    ),
    principal: {
      orgId: workspaceId,
      actorId: options.actorId ?? "owner",
      actorType: "human",
      roles: [],
      scopes: options.scopes,
      ...(options.metadata ? { metadata: options.metadata } : {}),
    },
  });
  await store.putCredential(credential, null);
  return { token, credential };
}
