import { createHash } from "node:crypto";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { viewHtml, type ViewBundle } from "@embody/genui";

/** A bundled view of an app, as built by {@link buildViews}. */
export interface BuiltView {
  readonly id: string;
  readonly output: string;
  readonly bytes: number;
}

const MAX_RESOURCE_BYTES = 1_048_576;

/** The views of an app config that `bundledView` declared. */
export function viewBundles(app: {
  readonly genui?: { readonly views: Readonly<Record<string, unknown>> };
}): readonly (ViewBundle & { readonly id: string })[] {
  return Object.entries(app.genui?.views ?? {}).flatMap(([id, view]) => {
    const bundle = (view as { readonly bundle?: ViewBundle }).bundle;
    return bundle === undefined ? [] : [{ id, ...bundle }];
  });
}

/**
 * Bundles every `bundledView` of an app with esbuild (browser, ES2022, minified IIFE) into one
 * HTML file whose CSP admits only that script by hash. Replaces the apps' own bundler scripts.
 */
export async function buildViews(app: {
  readonly genui?: { readonly views: Readonly<Record<string, unknown>> };
}): Promise<readonly BuiltView[]> {
  const bundles = viewBundles(app);
  if (bundles.length === 0) return [];
  const { build } = await import("esbuild");
  const built: BuiltView[] = [];
  for (const bundle of bundles) {
    const result = await build({
      entryPoints: [bundle.entry],
      bundle: true,
      write: false,
      format: "iife",
      platform: "browser",
      target: "es2022",
      minify: true,
      legalComments: "eof",
      logLevel: "silent",
    });
    const script = result.outputFiles[0]!.text.replace(/<\/script/gi, "<\\/script");
    const digest = createHash("sha256").update(script).digest("base64");
    const html = viewHtml(script, digest, bundle.title, bundle.css);
    const bytes = Buffer.byteLength(html);
    if (bytes > MAX_RESOURCE_BYTES)
      throw new Error(`View ${bundle.id} is ${bytes} bytes; GenUI resources are limited to 1 MB`);
    await mkdir(dirname(bundle.output), { recursive: true });
    await writeFile(bundle.output, html);
    // Views usually bundle the GenUI runtime: ship its third-party notices next to them.
    const genui = dirname(fileURLToPath(import.meta.resolve("@embody/genui")));
    for (const file of ["THIRD-PARTY-LICENSES.txt", "THIRD-PARTY-LICENSES.json"])
      await copyFile(join(genui, file), join(dirname(bundle.output), file)).catch(() => undefined);
    built.push({ id: bundle.id, output: bundle.output, bytes });
  }
  return built;
}

/** One line per built view, relative to `root`. */
export function describeBuilt(built: readonly BuiltView[], root: string): string {
  return built
    .map((view) => `  ${view.id.padEnd(20)} ${relative(root, view.output)} (${view.bytes} bytes)`)
    .join("\n");
}
