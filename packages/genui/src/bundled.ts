import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { GenUiResourceDefinition, GenUiViewDefinition } from "./index.js";

/** Marker of a bundled view whose resource has not been built yet. */
export const UNBUILT_VIEW_MARKER = "data-embody-unbuilt-view";

/** Where `embody build` reads and writes a bundled view. */
export interface ViewBundle {
  /** Absolute path of the browser entry. */
  readonly entry: string;
  /** Absolute path of the built HTML resource. */
  readonly output: string;
  readonly title: string;
  /** Stylesheet text inlined in the page head (for example a design system's theme). */
  readonly css?: string;
}

function packageRoot(start: string): string {
  for (let directory = dirname(start); ; directory = dirname(directory)) {
    try {
      if (statSync(join(directory, "package.json")).isFile()) return directory;
    } catch {
      // Keep looking upwards.
    }
    if (dirname(directory) === directory) return dirname(start);
  }
}

/**
 * A `custom` view whose browser code `embody build` (and `embody dev`) bundles into one HTML
 * resource with a hash-pinned CSP, written to `dist/views/` of the entry's package. The app
 * needs no bundler script of its own.
 *
 * ```ts
 * board: bundledView({ entry: new URL("./src/board.mjs", import.meta.url), version: "1.0.0",
 *   props: boardSchema, callableTargets: ["tracker.moveCard"], fallback: "text" })
 * ```
 */
export function bundledView<const TView extends Omit<GenUiViewDefinition, "kind" | "resource">>(
  view: TView & {
    readonly entry: URL | string;
    readonly title?: string;
    /**
     * Stylesheet text inlined in the page head, such as a design system's theme. Read it in the
     * config (`readFileSync`); CSS cannot reach the network under the view's CSP.
     */
    readonly css?: string;
    readonly metadata?: GenUiResourceDefinition["metadata"];
  },
): TView & {
  readonly kind: "custom";
  readonly resource: GenUiResourceDefinition;
  readonly bundle: ViewBundle;
} {
  const { entry, title, metadata, css, ...rest } = view;
  const path = resolve(typeof entry === "string" ? entry : fileURLToPath(entry));
  const root = packageRoot(path);
  const name = relative(root, path)
    .replace(/\.[^.]+$/, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const bundle: ViewBundle = {
    entry: path,
    output: join(root, "dist", "views", `${name || basename(path)}.html`),
    title: title ?? "Embody view",
    ...(css === undefined ? {} : { css }),
  };
  return {
    ...(rest as unknown as TView),
    kind: "custom",
    bundle,
    get resource(): GenUiResourceDefinition {
      let text: string;
      try {
        text = readFileSync(bundle.output, "utf8");
      } catch {
        // Loading the config must work before the first build; hosts refuse to serve this.
        text = `<!doctype html><html ${UNBUILT_VIEW_MARKER}><body>Run embody build to bundle ${basename(path)}.</body></html>`;
      }
      return { text, ...(metadata === undefined ? {} : { metadata }) };
    },
  };
}

/** The HTML resource for a bundled browser script, with a CSP that admits only that script. */
export function viewHtml(script: string, digest: string, title: string, css = ""): string {
  const safeTitle = title.replace(/[<>&"]/g, "");
  // A stylesheet cannot close its own element.
  const style = css ? `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"><title>${safeTitle}</title>${style}</head><body><main aria-label="${safeTitle}"></main><p id="connection" role="status">Connecting…</p><script>${script}</script></body></html>`;
}
