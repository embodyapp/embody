// Runs INSIDE the no-network sandbox, after the customer's own install and build. It imports
// the customer's compiled config, so everything it writes is untrusted: the gateway re-validates
// the output and derives the profile from the catalog itself.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const APP = "/app";
async function importPackage(name, subpath = ".") {
  const root = join(APP, "node_modules", ...name.split("/"));
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const entry =
    manifest.exports?.[subpath]?.import ??
    manifest.exports?.[subpath] ??
    (subpath === "." ? manifest.main : undefined);
  if (typeof entry !== "string") throw new Error(`Cannot resolve ${name}`);
  return import(pathToFileURL(join(root, entry)).href);
}
// The recipe is a claim of this (customer-controlled) tree; admission checks it against the one
// the trusted prepare step derived from the same package.json.
const appPackage = JSON.parse(await readFile(join(APP, "package.json"), "utf8"));
const v2 = typeof appPackage.dependencies?.embody === "string";
const RECIPE = v2 ? "embody-node24-pnpm-v2" : "embody-node24-pnpm-v1";
let core;
let host;
let config;
if (v2) {
  // Recipe v2: the `embody` umbrella and the app's own TypeScript config, loaded exactly as
  // `embody start` loads it (Node 24 strips the types), then given its generated views.
  const umbrella = await importPackage("embody");
  const cli = await importPackage("embody", "./cli");
  core = umbrella;
  host = umbrella;
  const loaded = await cli.loadApp(join(APP, "embody.config.ts"));
  config = umbrella.withDeclaredViews(loaded);
} else {
  core = await importPackage("@embody/core");
  host = await importPackage("@embody/host");
  config = (await import(pathToFileURL(join(APP, "dist/embody.config.js")).href)).default;
}
if (!config || !Array.isArray(config.plugins))
  throw new Error("embody.config default export must be defineApp(...)");
const passes = (check) => {
  try {
    check(config.plugins);
    return true;
  } catch {
    return false;
  }
};
const output = {
  format: "embody-build-output-v1",
  recipe: RECIPE,
  nodeVersion: process.version,
  appId: config.appId,
  appVersion: config.version,
  preflight: {
    requestOnly: passes(core.assertRequestOnlyPlugins),
    durable: passes(core.assertDurablePlugins),
  },
  publishes: Array.isArray(config.publishes) ? config.publishes : [],
  catalog: core.compileManifest(config.plugins, { app: host.appMetadataOf(config) }),
};
await writeFile("/out/manifest.json", `${JSON.stringify(output)}\n`, { flag: "w" });
console.log("embody: manifest extracted");
