import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const bin = join(packageRoot, "dist", "bin.js");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function dealsApp(): Promise<string> {
  const root = join(packageRoot, "temp", `preview-${randomUUID()}`);
  await mkdir(join(root, "src"), { recursive: true });
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "@acme/deals", version: "1.0.0", type: "module" }),
  );
  await writeFile(
    join(root, "embody.config.ts"),
    `import { collection } from "@embody/genui";\nimport { defineApp } from "@embody/host";\nimport deals from "./src/deals.js";\n\nexport default defineApp({\n  plugins: [deals],\n  views: { pipeline: collection({ entity: "deal", groupBy: "stage", layout: "columns" }) },\n  theme: { accent: "#123456" },\n});\n`,
  );
  await writeFile(
    join(root, "src", "deals.ts"),
    `import { definePlugin, z } from "@embody/core";\n\nexport default definePlugin({\n  id: "deals",\n  version: "1.0.0",\n  entities: {\n    account: { schema: z.object({ name: z.string().min(1) }), display: { title: "name" } },\n    deal: {\n      schema: z.object({ name: z.string().min(1), stage: z.enum(["open", "won"]).default("open"), accountId: z.string().optional() }),\n      references: { accountId: { to: "account" } },\n      states: { field: "stage", transitions: { open: ["won"], won: [] }, initial: ["open"] },\n    },\n  },\n});\n`,
  );
  await writeFile(
    join(root, "fixtures.json"),
    JSON.stringify({
      account: [{ $id: "acme", name: "Acme Corp" }],
      deal: [{ name: "Renewal", accountId: "@acme" }, { name: "Expansion" }],
    }),
  );
  return root;
}

async function preview(
  args: readonly string[],
  cwd: string,
): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, [bin, "preview", ...args], { cwd });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += String(chunk)));
  child.stderr.on("data", (chunk) => (err += String(chunk)));
  const [code] = (await once(child, "exit")) as [number | null];
  return { code, out, err };
}

it("embody preview renders a declared view from fixtures as text", async () => {
  const root = await dealsApp();
  const result = await preview(["pipeline", "--fixtures", "fixtures.json"], root);
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  expect(result.out).toContain("Renewal");
  expect(result.out).toContain("Expansion");
  // The fixture's reference alias became the created account's real ID.
  expect(result.out).not.toContain("@acme");
});

it("embody preview defaults to the app's fixtures file and previews default entity views", async () => {
  const root = await dealsApp();
  await writeFile(
    join(root, "embody.fixtures.json"),
    JSON.stringify({ deal: [{ name: "From the default file" }] }),
  );
  const result = await preview(["dealList"], root);
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  expect(result.out).toContain("From the default file");
});

it("embody preview --format html writes a self-contained, hash-pinned page with the theme", async () => {
  const root = await dealsApp();
  const result = await preview(
    ["pipeline", "--fixtures", "fixtures.json", "--format", "html", "--out", "preview.html"],
    root,
  );
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  const html = await readFile(join(root, "preview.html"), "utf8");
  expect(html).toContain("Renewal");
  expect(html).toContain("#123456");
  expect(html).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+' 'sha256-[A-Za-z0-9+/=]+'/);
  expect(html).not.toMatch(/(src|href)=["']?https?:/);
  expect(html).toContain("connect-src 'none'");
  for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    const digest = (await import("node:crypto"))
      .createHash("sha256")
      .update(script!)
      .digest("base64");
    expect(html).toContain(`'sha256-${digest}'`);
  }
});

it("embody preview lists the previewable views for an unknown name and rejects bad fixtures", async () => {
  const root = await dealsApp();
  const unknown = await preview(["nope"], root);
  expect(unknown.code).toBe(1);
  expect(unknown.err).toContain("pipeline");
  expect(unknown.err).toContain("dealList");
  await writeFile(join(root, "bad.json"), JSON.stringify({ deal: [{ stage: "won" }] }));
  const bad = await preview(["pipeline", "--fixtures", "bad.json"], root);
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("deal");
});
