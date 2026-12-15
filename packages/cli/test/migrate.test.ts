import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { Kernel, definePlugin, z } from "@embody/core";
import { SqliteStorage } from "@embody/storage";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const bin = join(packageRoot, "dist", "bin.js");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const principal = (orgId: string) => ({
  orgId,
  actorId: "dev",
  actorType: "human" as const,
  roles: [],
  scopes: ["board:*"],
});

async function run(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd,
    env: { ...process.env, NODE_ENV: "development", ...env },
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += String(chunk)));
  child.stderr.on("data", (chunk) => (out += String(chunk)));
  const [code] = (await once(child, "exit")) as [number | null];
  return { code, out };
}

async function boardApp(): Promise<string> {
  const root = join(packageRoot, "temp", `migrate-${randomUUID()}`);
  await mkdir(join(root, ".embody"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "@acme/board", version: "1.0.0", type: "module" }),
  );
  await writeFile(
    join(root, "embody.config.ts"),
    'import { defineApp } from "@embody/host";\nimport board from "./src/board.js";\n\nexport default defineApp({ plugins: [board] });\n',
  );
  // The app now declares concurrency, archiving and ordering ...
  await writeFile(
    join(root, "src", "board.ts"),
    'import { definePlugin, z } from "@embody/core";\n\nexport default definePlugin({\n  id: "board",\n  version: "2.0.0",\n  entities: { card: { schema: z.object({ title: z.string() }), concurrency: "revision", archivable: true, ordered: {} } },\n});\n',
  );
  // ... over records the previous, undeclared version wrote to the app's SQLite file.
  const legacy = new Kernel({
    plugins: [
      definePlugin({
        id: "board",
        version: "1.0.0",
        entities: { card: { schema: z.object({ title: z.string() }) } },
      }),
    ],
    storage: new SqliteStorage({ filename: join(root, ".embody", "app.sqlite") }),
  });
  await legacy.boot();
  for (const title of ["a", "b"]) {
    await legacy.execute("board.card.create", { data: { title } }, principal("local"));
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await legacy.stop();
  return root;
}

it("embody migrate backfills server-owned fields after an app adopts declarations", async () => {
  const root = await boardApp();
  const first = await run(["migrate"], root);
  expect(first.code).toBe(0);
  expect(first.out).toContain("board.card: 2 records, 2 updated");
  const second = await run(["migrate"], root);
  expect(second.code).toBe(0);
  expect(second.out).toContain("board.card: 2 records, 0 updated");
  // Another organization is only touched when asked for.
  const other = await run(["migrate", "--org", "someone-else"], root);
  expect(other.out).toContain("board.card: 0 records, 0 updated");
});

it("embody migrate rejects a stray argument", async () => {
  const root = await boardApp();
  const result = await run(["migrate", "--nope"], root);
  expect(result.code).toBe(2);
  expect(result.out).toContain("Usage: embody migrate");
});
