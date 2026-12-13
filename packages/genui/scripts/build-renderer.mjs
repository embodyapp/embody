import { build } from "esbuild";
import { writeBundleLicenses } from "../../../scripts/bundle-licenses.mjs";
import { rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { URL } from "node:url";
// Remove the pre-rename classic artifact; the ESM tsc entry must remain separate from bundles.
await rm(new URL("../dist/renderer-global.js", import.meta.url), { force: true });
await rm(new URL("../dist/renderer-global.js.map", import.meta.url), { force: true });
const shared = {
  entryPoints: ["src/renderer.ts"],
  bundle: true,
  platform: "browser",
  target: "es2022",
  minify: true,
  sourcemap: true,
  legalComments: "eof",
  metafile: true,
};
await build({ ...shared, outfile: "dist/standard-renderer.js", format: "esm" });
const result = await build({
  ...shared,
  outfile: "dist/standard-renderer-global.js",
  format: "iife",
  globalName: "EmbodyGenUi",
});
writeBundleLicenses(result.metafile, "dist/THIRD-PARTY-LICENSES.txt");

// The prebuilt view every generated (declared) view uses: the runtime plus the renderer, with the
// script pinned by hash in the CSP. Generated views add only data, never code.
const view = await build({
  entryPoints: ["src/document-app.ts"],
  bundle: true,
  write: false,
  platform: "browser",
  target: "es2022",
  format: "iife",
  minify: true,
  legalComments: "eof",
});
const script = view.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const digest = createHash("sha256").update(script).digest("base64");
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"><title>Embody view</title></head><body><main aria-label="Embody view"></main><p id="connection" role="status">Connecting…</p><script>${script}</script></body></html>`;
if (Buffer.byteLength(html) > 1_048_576)
  throw new Error("The document view exceeds the resource limit");
await writeFile(new URL("../dist/document-view.html", import.meta.url), html);
