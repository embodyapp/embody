import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Kernel, type Principal } from "@embody/core";
import { SqliteStorage } from "@embody/storage";
import { appMetadataOf } from "@embody/host";
import {
  documentViewResource,
  VIEWS_PLUGIN_ID,
  withDeclaredViews,
  type DocumentViewProps,
} from "@embody/genui";
import { renderGenUiText } from "@embody/genui/text";
import type { LoadedApp } from "./config.js";

/** Fixture files `embody preview` reads when `--fixtures` is not given, in order. */
export const FIXTURE_FILES = ["embody.fixtures.json", "fixtures.json"] as const;

/**
 * Seed data: entity (`plugin.entity` or just `entity` when unambiguous) to the records created,
 * in order, through the entity's own `create` action. A record's `$id` names it; later string
 * values `"@name"` become the created record's ID, so fixtures can reference each other.
 */
export type Fixtures = Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** Reads the fixtures file given, or the app's default one; `undefined` when there is none. */
export async function readFixtures(app: LoadedApp, path?: string): Promise<Fixtures | undefined> {
  let file = path === undefined ? undefined : resolve(path);
  if (file === undefined)
    for (const name of FIXTURE_FILES)
      if (await exists(join(app.directory, name))) {
        file = join(app.directory, name);
        break;
      }
  if (file === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read fixtures ${file}: ${(error as Error).message}`);
  }
  const valid =
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (records) =>
        Array.isArray(records) &&
        records.every((r) => r !== null && typeof r === "object" && !Array.isArray(r)),
    );
  if (!valid)
    throw new Error(
      `Fixtures ${file} must map each entity to a list of records ({ "deal": [{…}] })`,
    );
  return value as Fixtures;
}

const developer = (app: LoadedApp): Principal => ({
  orgId: "preview",
  actorId: "preview-developer",
  actorType: "human",
  roles: ["developer"],
  scopes: app.plugins.map((plugin) => `${plugin.id}:*`),
});

function resolveAliases(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string" && value.startsWith("@") && ids.has(value.slice(1)))
    return ids.get(value.slice(1));
  if (Array.isArray(value)) return value.map((item) => resolveAliases(item, ids));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveAliases(item, ids)]),
    );
  return value;
}

/** What the app can preview: declared and generated views, as `embody preview` names them. */
export function previewableViews(app: LoadedApp): readonly string[] {
  const full = withDeclaredViews({ ...app, views: app.views ?? {} });
  return full.plugins
    .filter((plugin) => plugin.id === VIEWS_PLUGIN_ID)
    .flatMap((plugin) => Object.keys(plugin.actions ?? {}))
    .sort();
}

export interface PreviewResult {
  /** The props the view's read action returned: document, bindings and targets. */
  readonly props: DocumentViewProps;
  readonly text: string;
  readonly html: string;
}

/**
 * Renders a view of an app against fixture data on a throwaway in-memory database. Apps that
 * declare no `views` still preview their default entity views.
 */
export async function previewView(
  app: LoadedApp,
  options: {
    readonly view: string;
    readonly fixtures?: Fixtures | undefined;
    readonly input?: Readonly<Record<string, unknown>>;
    readonly width?: number;
  },
): Promise<PreviewResult> {
  const names = previewableViews(app);
  const name = options.view.startsWith(`${VIEWS_PLUGIN_ID}.`)
    ? options.view.slice(VIEWS_PLUGIN_ID.length + 1)
    : options.view;
  if (!names.includes(name))
    throw new Error(`Unknown view ${options.view}. Previewable views: ${names.join(", ")}`);
  const full = withDeclaredViews({ ...app, views: app.views ?? {} });
  const storage = new SqliteStorage({ filename: ":memory:" });
  const metadata = appMetadataOf(full);
  const kernel = new Kernel({
    plugins: full.plugins,
    storage,
    ...(metadata === undefined ? {} : { app: metadata }),
  });
  await kernel.boot();
  try {
    const principal = developer(full);
    const entities = Object.keys(kernel.manifest.entities);
    const ids = new Map<string, string>();
    for (const [key, records] of Object.entries(options.fixtures ?? {})) {
      const targets = entities.filter((target) => target === key || target.endsWith(`.${key}`));
      if (targets.length !== 1)
        throw new Error(
          targets.length === 0
            ? `Fixture entity ${key} is not an entity of this app (${entities.join(", ")})`
            : `Fixture entity ${key} is ambiguous: ${targets.join(", ")}`,
        );
      for (const [index, record] of records.entries()) {
        const { $id: alias, ...data } = record as { $id?: unknown };
        try {
          const created = (await kernel.execute(
            `${targets[0]}.create`,
            { data: resolveAliases(data, ids) },
            {
              principal,
            },
          )) as { id?: unknown };
          if (typeof alias === "string" && typeof created.id === "string")
            ids.set(alias, created.id);
        } catch (error) {
          throw new Error(`Fixture ${key}[${index}] was refused: ${describeError(error)}`);
        }
      }
    }
    const props = (await kernel.execute(
      `${VIEWS_PLUGIN_ID}.${name}`,
      resolveAliases(options.input ?? {}, ids),
      { principal },
    )) as DocumentViewProps;
    return {
      props,
      text: renderGenUiText(props.document, { width: options.width ?? 100 }),
      html: await previewHtml(props, app.theme, name),
    };
  } finally {
    await kernel.stop();
  }
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const details = (error as { details?: readonly { path: readonly string[]; message: string }[] })
    .details;
  return details?.length
    ? `${error.message} (${details.map((d) => `${d.path.join(".") || "input"}: ${d.message}`).join("; ")})`
    : error.message;
}

const escapeText = (value: string) => value.replace(/[<>&"]/g, "");

/**
 * A self-contained page showing the document with GenUI's standard renderer and the app's
 * theme. Its CSP admits only the two inline scripts, by hash, and no network. Controls are
 * inert: using one lists the action it would call.
 */
export async function previewHtml(
  props: DocumentViewProps,
  theme: Parameters<typeof documentViewResource>[0],
  title: string,
): Promise<string> {
  const renderer = await readFile(
    new URL(import.meta.resolve("@embody/genui/renderer-global.js")),
    "utf8",
  );
  const themeCss = /<style>([\s\S]*?)<\/style>/.exec(documentViewResource(theme).text)?.[1] ?? "";
  const data = JSON.stringify({ document: props.document, targets: props.targets }).replace(
    /</g,
    "\\u003c",
  );
  const boot = `const data=JSON.parse(document.getElementById("data").textContent);const log=document.getElementById("log");EmbodyGenUi.mountGenUiWeb(document.querySelector("main"),data.document,{callableTargets:data.targets,onEvent(event){if(event.intent==="change")return;log.textContent="Preview only. "+(event.target?event.target+" would be called with ":"Event ")+JSON.stringify(event.payload);return{status:"rejected"};}});`;
  const safe = (script: string) => script.replace(/<\/script/gi, "<\\/script");
  const scripts = [safe(renderer), safe(boot)];
  const hashes = scripts
    .map((script) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`)
    .join(" ");
  const label = `Preview: ${escapeText(title)}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${hashes}; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"><title>${label}</title><style>${themeCss.replace(/<\/style/gi, "<\\/style")}</style></head><body><main aria-label="${label}"></main><p id="log" role="status"></p><script type="application/json" id="data">${data}</script><script>${scripts[0]}</script><script>${scripts[1]}</script></body></html>`;
}
