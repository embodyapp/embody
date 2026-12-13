/* Browser entry of the prebuilt document view (dist/document-view.html). The props of a
 * generated view carry the document, its payload bindings and the targets it may call, so the
 * same static resource serves every generated view. */
import { startGenUiApp } from "./app-runtime.js";
import { parseGenUiDocument, type GenUiDocument } from "./document.js";
import type { GenUiPayloadBinding } from "./payload.js";

interface Props {
  readonly appId: string;
  readonly document: unknown;
  readonly bindings: Readonly<Record<string, GenUiPayloadBinding>>;
  readonly read: { readonly target: string; readonly input: Readonly<Record<string, unknown>> };
  readonly targets: readonly string[];
  readonly readTargets: readonly string[];
}

const snake = (segment: string) =>
  segment
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
const scoped = (target: string) => target.split(".").map(snake).join("_");
function props(value: unknown): Props {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("View props are invalid");
  return value as Props;
}

// Bindings belong to the document they were sent with; keep the last few by content.
const recent = new Map<string, Readonly<Record<string, GenUiPayloadBinding>>>();
function remember(document: GenUiDocument, bindings: Props["bindings"]) {
  const key = JSON.stringify(document);
  recent.delete(key);
  recent.set(key, bindings);
  while (recent.size > 20) recent.delete(recent.keys().next().value!);
}

void startGenUiApp({
  container: document.querySelector("main")!,
  status: document.querySelector("#connection")!,
  fromResult(value, toolName) {
    const initial = props(value);
    // Tool names are `<plugin>_<…>` on an app's own MCP endpoint and `<app>__<plugin>_<…>` on
    // the workspace gateway: keep whatever prefix the host's tool name has.
    const own = scoped(initial.read.target);
    const prefix =
      toolName !== undefined && toolName.endsWith(own)
        ? toolName.slice(0, toolName.length - own.length)
        : `${snake(initial.appId)}__`;
    return {
      readTarget: initial.read.target,
      readInput: initial.read.input,
      readTargets: initial.readTargets,
      tools: Object.fromEntries(
        initial.targets.map((target) => [target, `${prefix}${scoped(target)}`]),
      ),
    };
  },
  present(_target, value) {
    const current = props(value);
    const parsed = parseGenUiDocument(current.document);
    remember(parsed, current.bindings);
    return parsed;
  },
  bindings: (shown) => recent.get(JSON.stringify(shown)) ?? {},
});
