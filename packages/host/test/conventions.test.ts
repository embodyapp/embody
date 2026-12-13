import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { definePlugin, z } from "@embody/core";
import { appIdFromName, createAppHost, defineApp, resolveAppDefinition } from "../src/index.js";

const cleanup: string[] = [];
afterEach(async () =>
  Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))),
);
const plugin = definePlugin({
  id: "app",
  version: "1.0.0",
  actions: { ping: { effect: "read", input: z.object({}), handler: () => ({ ok: true }) } },
});
async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "embody-conventions-"));
  cleanup.push(path);
  return path;
}

it("derives app IDs from package and directory names", () => {
  expect(appIdFromName("@embody-apps/kanban")).toBe("kanban");
  expect(appIdFromName("My_App")).toBe("my-app");
  expect(appIdFromName("2fa")).toBe("fa");
  expect(appIdFromName("@scope/123")).toBeUndefined();
});

it("defaults the app ID and version from the nearest package.json", async () => {
  const root = await directory();
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "@acme/order-desk", version: "2.3.4" }),
  );
  await mkdir(join(root, "src"));
  const resolved = resolveAppDefinition(defineApp({ plugins: [plugin] }), {
    directory: join(root, "src"),
  });
  expect(resolved).toMatchObject({ appId: "order-desk", version: "2.3.4" });
  expect(
    resolveAppDefinition({ appId: "explicit", plugins: [plugin] }, { directory: root }),
  ).toMatchObject({ appId: "explicit", version: "2.3.4" });
  expect(() => resolveAppDefinition({ appId: "Bad", version: "1.0.0", plugins: [plugin] })).toThrow(
    /appId/,
  );
});

it("falls back to the directory name and version 0.0.0 without a package.json name", async () => {
  const root = await directory();
  const app = join(root, "notes");
  await mkdir(app);
  await writeFile(join(app, "package.json"), "{}");
  expect(resolveAppDefinition({ plugins: [plugin] }, { directory: app })).toMatchObject({
    appId: "notes",
    version: "0.0.0",
  });
});

it("uses the declared port and SQLite path when the environment sets neither", async () => {
  const root = await directory();
  const sqlitePath = join(root, "data", "custom.sqlite");
  const runtime = await createAppHost(
    defineApp({ appId: "conventions", version: "1.0.0", plugins: [plugin], port: 0, sqlitePath }),
    { env: { NODE_ENV: "development" } },
  );
  try {
    expect(runtime.environment.PORT).toBe(0);
    expect(runtime.environment.DATABASE_FILE).toBe(sqlitePath);
    await runtime.start();
    expect((await stat(sqlitePath)).isFile()).toBe(true);
    expect(runtime.manifest).toBeDefined();
  } finally {
    await runtime.stop();
  }
  const overridden = await createAppHost(
    defineApp({ appId: "conventions", version: "1.0.0", plugins: [plugin], port: 1234 }),
    { env: { NODE_ENV: "development", PORT: "0", DATABASE_FILE: ":memory:" } },
  );
  try {
    expect(overridden.environment.PORT).toBe(0);
  } finally {
    await overridden.stop();
  }
});
