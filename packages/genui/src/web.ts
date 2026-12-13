import { z } from "zod";
import {
  GenUiDocumentError,
  parseGenUiDocument,
  parseGenUiEvent,
  type GenUiNode,
  type GenUiEventSchema,
} from "./document.js";

// Standard views must work with script-src policies that forbid unsafe-eval.
z.config({ jitless: true });
export interface GenUiWebEvent {
  readonly nodeId: string;
  readonly intent: "change" | "invoke" | "submit";
  readonly target?: string;
  readonly payload: unknown;
  readonly signal: AbortSignal;
}
export interface GenUiWebOutcome {
  readonly status: "confirmed" | "rejected" | "uncertain";
  readonly reconciled?: boolean;
}
export interface GenUiWebOptions {
  readonly callableTargets: readonly string[];
  readonly resolveAction?: (nodeId: string, values: Readonly<Record<string, string>>) => unknown;
  readonly onEvent: (
    event: GenUiWebEvent,
  ) => void | GenUiWebOutcome | Promise<void | GenUiWebOutcome>;
}
export interface GenUiWebView {
  /** Disable actions after a failed authoritative read; preserve editable drafts. */
  markStale(): void;
  update(
    document: unknown,
    options?: { readonly discardDraft?: boolean },
  ): "updated" | "review-required" | "busy" | "disposed";
  dispose(): void;
}
// Keep forwarding facades pointed at one active leaf, not a recursive chain of disposed views.
const activeReplacement = new WeakMap<GenUiWebView, GenUiWebView>();
function fixedPayload(schema: GenUiEventSchema): unknown {
  if (schema.type === "object")
    return Object.fromEntries(
      schema.required.map((key) => [key, fixedPayload(schema.properties[key]!)]),
    );
  if (schema.type === "string" && schema.enum?.length === 1) return schema.enum[0];
  throw new GenUiDocumentError("GenUI action requires a payload resolver");
}

/** DOM-only renderer. No supplied value is parsed as markup, CSS, a URL or executable code. */
export function mountGenUiWeb(
  container: HTMLElement,
  value: unknown,
  options: GenUiWebOptions,
): GenUiWebView {
  const document = parseGenUiDocument(value);
  const callableTargets = [...options.callableTargets];
  const dom = container.ownerDocument;
  const lifetime = new AbortController();
  let disposed = false;
  let busy = false;
  let dirty = false;
  let reviewRequired = false;
  let replacement: GenUiWebView | undefined;
  const cleanup: (() => void)[] = [];
  const controls: {
    element: HTMLInputElement | HTMLSelectElement | HTMLButtonElement;
    disabled: boolean;
  }[] = [];
  const fields: { id: string; input: HTMLInputElement | HTMLSelectElement; form?: string }[] = [];
  const element = (tag: string, text?: string) => {
    const result = dom.createElement(tag);
    if (text !== undefined) result.textContent = text;
    return result;
  };
  const status = element("p");
  status.setAttribute("role", "status");
  status.setAttribute("aria-label", "Presentation status");
  status.setAttribute("aria-live", "polite");
  const listen = (target: HTMLElement, name: string, handler: (event: Event) => void) => {
    target.addEventListener(name, handler);
    cleanup.push(() => target.removeEventListener(name, handler));
  };
  const register = (
    control: HTMLInputElement | HTMLSelectElement | HTMLButtonElement,
    disabled: boolean,
  ) => {
    control.disabled = disabled;
    controls.push({ element: control, disabled });
  };
  const setBusy = (pending: boolean) => {
    busy = pending;
    container.setAttribute("aria-busy", String(pending));
    for (const control of controls)
      control.element.disabled =
        pending || control.disabled || (reviewRequired && control.element.tagName === "BUTTON");
  };
  const submit = async (
    nodeId: string,
    event: { intent: "submit" | "invoke"; target: string; schema: GenUiEventSchema },
    form?: string,
  ) => {
    if (disposed || busy || reviewRequired) return;
    let payload: unknown;
    try {
      const values = Object.fromEntries(
        fields
          .filter((field) => field.form === form && !field.input.disabled)
          .map((field) => {
            parseGenUiEvent(document, field.id, { value: field.input.value }, { callableTargets });
            return [field.id, field.input.value];
          }),
      );
      payload = options.resolveAction
        ? options.resolveAction(nodeId, Object.freeze(values))
        : fixedPayload(event.schema);
      payload = parseGenUiEvent(document, nodeId, payload, { callableTargets });
    } catch {
      status.textContent = "Invalid or unavailable action";
      return;
    }
    setBusy(true);
    status.textContent = "Submitting…";
    try {
      const outcome = await options.onEvent({
        nodeId,
        intent: event.intent,
        target: event.target,
        payload,
        signal: lifetime.signal,
      });
      if (
        !disposed &&
        outcome?.status === "confirmed" &&
        outcome.reconciled !== false &&
        event.intent === "submit"
      )
        dirty = false;
      if (
        !disposed &&
        (outcome?.status === "uncertain" ||
          (outcome?.status === "confirmed" && outcome.reconciled === false))
      )
        reviewRequired = true;
      if (!disposed)
        status.textContent =
          outcome?.status === "rejected"
            ? "Action rejected"
            : outcome?.status === "uncertain"
              ? "Outcome uncertain; read current state"
              : outcome?.status === "confirmed"
                ? "Action confirmed; refresh current state"
                : "Request handled; read current state";
    } catch {
      if (!disposed) {
        reviewRequired = true;
        status.textContent = "Outcome uncertain; read current state";
      }
    } finally {
      if (!disposed) setBusy(false);
    }
  };
  const render = (
    node: GenUiNode,
    level = 1,
    inheritedDisabled = false,
    form?: string,
  ): HTMLElement => {
    const disabled =
      inheritedDisabled ||
      ("disabled" in node && !!node.disabled) ||
      ("pending" in node && !!node.pending);
    switch (node.type) {
      case "section": {
        const section = element("section");
        section.setAttribute("aria-label", node.title);
        section.append(element(`h${Math.min(level, 6)}`, node.title));
        for (const child of node.children) section.append(render(child, level + 1, disabled, form));
        return section;
      }
      case "stack":
      case "columns": {
        const layout = element("div");
        layout.className = `genui-${node.type}`;
        for (const child of node.children) layout.append(render(child, level, disabled, form));
        return layout;
      }
      case "text":
        return element("p", node.sensitive ? "[redacted]" : node.text);
      case "badge": {
        const badge = element("span", node.text);
        badge.className = "genui-badge";
        badge.dataset["tone"] = node.tone ?? "neutral";
        return badge;
      }
      case "item": {
        const item = element("article");
        item.className = "genui-item";
        item.setAttribute("aria-label", node.title);
        const head = element("div");
        head.className = "genui-item-head";
        const title = element(`h${Math.min(level, 6)}`, node.title);
        title.className = "genui-item-title";
        head.append(title);
        if (node.badge) {
          const badge = element("span", node.badge.text);
          badge.className = "genui-badge";
          badge.dataset["tone"] = node.badge.tone ?? "neutral";
          head.append(badge);
        }
        item.append(head);
        if (node.subtitle) {
          const subtitle = element("p", node.subtitle);
          subtitle.className = "genui-item-subtitle";
          item.append(subtitle);
        }
        for (const child of node.children) item.append(render(child, level + 1, disabled, form));
        return item;
      }
      case "callout":
      case "emptyState":
      case "errorState": {
        const state = element("p", node.text);
        state.setAttribute("role", node.type === "errorState" ? "alert" : "status");
        return state;
      }
      case "keyValue": {
        const list = element("dl");
        list.className = "genui-kv";
        list.append(
          element("dt", node.label),
          element("dd", node.sensitive ? "[redacted]" : node.value),
        );
        return list;
      }
      case "list": {
        const list = element("ul");
        for (const child of node.items) {
          const item = element("li");
          item.append(render(child, level, disabled, form));
          list.append(item);
        }
        return list;
      }
      case "field":
      case "select": {
        const label = element("label", node.label);
        const input =
          node.type === "field" ? dom.createElement("input") : dom.createElement("select");
        input.name = node.id;
        input.setAttribute("aria-label", node.label);
        input.dataset["genuiId"] = node.id;
        if (node.type === "field" && input instanceof dom.defaultView!.HTMLInputElement) {
          input.type = node.sensitive ? "password" : "text";
          input.autocomplete = "off";
          const schema = node.event.schema;
          if (schema.type === "object" && schema.properties["value"]?.type === "string")
            input.maxLength = schema.properties["value"].maxLength;
        }
        if (node.type === "select")
          for (const [index, option] of node.options.entries()) {
            const choice = dom.createElement("option");
            choice.value = option.value;
            choice.textContent = node.sensitive ? `Option ${index + 1}` : option.label;
            input.append(choice);
          }
        input.value = node.value;
        register(input, disabled);
        fields.push({ id: node.id, input, ...(form === undefined ? {} : { form }) });
        label.append(input);
        listen(input, node.type === "field" ? "input" : "change", () => {
          if (disposed || busy || input.disabled) return;
          dirty = true;
          let payload: unknown;
          try {
            payload = parseGenUiEvent(
              document,
              node.id,
              { value: input.value },
              { callableTargets },
            );
            input.removeAttribute("aria-invalid");
          } catch {
            input.setAttribute("aria-invalid", "true");
            status.textContent = "Invalid input";
            return;
          }
          void Promise.resolve()
            .then(() =>
              disposed
                ? undefined
                : options.onEvent({
                    nodeId: node.id,
                    intent: "change",
                    payload,
                    signal: lifetime.signal,
                  }),
            )
            .catch(() => {
              if (!disposed) status.textContent = "Input was not accepted";
            });
        });
        return label;
      }
      case "form": {
        if (form !== undefined) throw new GenUiDocumentError("GenUI nested forms are unavailable");
        const result = dom.createElement("form");
        result.setAttribute("aria-label", node.label);
        result.setAttribute("aria-description", node.effect);
        for (const child of node.children) result.append(render(child, level, disabled, node.id));
        const button = dom.createElement("button");
        // Native form submission is suppressed by opaque iframe sandboxing. Use declared events only.
        button.type = "button";
        button.textContent = node.label;
        register(button, disabled || !callableTargets.includes(node.event.target));
        result.append(button);
        listen(button, "click", () => {
          if (!button.disabled) void submit(node.id, node.event, node.id);
        });
        listen(result, "keydown", (input) => {
          if (
            input instanceof dom.defaultView!.KeyboardEvent &&
            input.key === "Enter" &&
            !input.isComposing &&
            input.target instanceof dom.defaultView!.HTMLInputElement
          ) {
            input.preventDefault();
            if (!button.disabled) void submit(node.id, node.event, node.id);
          }
        });
        listen(result, "submit", (input) => {
          input.preventDefault();
          if (!button.disabled) void submit(node.id, node.event, node.id);
        });
        return result;
      }
      case "actions": {
        const group = element("div");
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", "Actions");
        group.className = "genui-actions";
        for (const action of node.actions) {
          const button = dom.createElement("button");
          button.type = "button";
          button.textContent = action.label;
          button.dataset["variant"] = action.variant ?? "secondary";
          button.setAttribute("aria-description", action.effect);
          register(
            button,
            disabled ||
              !!action.disabled ||
              !!action.pending ||
              !callableTargets.includes(action.event.target),
          );
          listen(button, "click", () => {
            if (!button.disabled) void submit(action.id, action.event, form);
          });
          group.append(button);
        }
        return group;
      }
    }
  };
  const root = element("div");
  root.className = "genui-view";
  const style = dom.createElement("style");
  style.textContent = `.genui-view{color-scheme:light dark;color:CanvasText;background:Canvas;font:inherit;line-height:1.45;padding:1rem;box-sizing:border-box;overflow-wrap:anywhere;--genui-muted:color-mix(in srgb,CanvasText 62%,Canvas);--genui-line:color-mix(in srgb,CanvasText 14%,Canvas)}.genui-view *{box-sizing:border-box;min-width:0}.genui-view :is(h1,h2,h3,h4,h5,h6){margin:0;font-size:1rem;line-height:1.3}.genui-view p{white-space:pre-wrap;margin:0}.genui-view section{display:grid;gap:.75rem}.genui-view section section>:is(h2,h3,h4,h5,h6):first-child{font-size:.75rem;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--genui-muted)}.genui-stack,.genui-view form,.genui-view article{display:grid;gap:.75rem}.genui-columns{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr));gap:1rem}.genui-view ul{list-style:none;margin:0;padding:0;display:grid}.genui-view li{padding:.75rem 0}.genui-view li:first-child{padding-top:0}.genui-view li:last-child{padding-bottom:0}.genui-view li+li{border-top:1px solid var(--genui-line)}.genui-view article.genui-item{gap:.4rem}.genui-item-head{display:flex;align-items:flex-start;justify-content:space-between;gap:.75rem}.genui-view .genui-item-title{font-size:.95rem;font-weight:600}.genui-item-subtitle{color:var(--genui-muted);font-size:.875rem}.genui-kv{display:grid;grid-template-columns:7.5rem 1fr;gap:1rem;margin:0;font-size:.875rem}.genui-kv dt{color:var(--genui-muted)}.genui-kv dd{margin:0}.genui-view label{display:grid;gap:.25rem;font-size:.875rem}.genui-view input,.genui-view select{width:100%;font:inherit;color:CanvasText;background:Canvas;padding:.45rem .6rem;border:1px solid var(--genui-line);border-radius:.4rem}.genui-actions{display:flex;flex-wrap:wrap;gap:.5rem;padding-top:.25rem}.genui-view button{font:inherit;font-size:.875rem;line-height:1.2;padding:.45rem .85rem;margin:0;border-radius:.45rem;color:CanvasText;background:Canvas;border:1px solid var(--genui-line);cursor:pointer}.genui-view button[data-variant=primary]{color:Canvas;background:CanvasText;border-color:CanvasText}.genui-view button[data-variant=destructive]{color:light-dark(#b42318,#fda29b)}.genui-view button:disabled{opacity:.45;cursor:default}.genui-view :focus-visible{outline:3px solid Highlight;outline-offset:2px}.genui-badge{display:inline-flex;align-items:center;white-space:nowrap;font-size:.75rem;font-weight:600;line-height:1;padding:.3rem .55rem;border-radius:999px;color:CanvasText;background:var(--genui-line)}.genui-badge[data-tone=info]{color:light-dark(#175cd3,#b2ddff);background:light-dark(#eff8ff,#102a56)}.genui-badge[data-tone=success]{color:light-dark(#067647,#a6f4c5);background:light-dark(#ecfdf3,#053321)}.genui-badge[data-tone=warning]{color:light-dark(#b54708,#fedf89);background:light-dark(#fffaeb,#4e1d09)}.genui-badge[data-tone=danger]{color:light-dark(#b42318,#fecdca);background:light-dark(#fef3f2,#55160c)}.genui-view [aria-invalid=true]{outline:2px solid MarkText}@media(prefers-reduced-motion:reduce){.genui-view *{animation:none!important;transition:none!important}}@media(forced-colors:active){.genui-view :focus-visible{outline-color:Highlight}.genui-badge{border:1px solid CanvasText}}`;
  root.append(style, render(document.root), status);
  container.replaceChildren(root);
  const view: GenUiWebView = {
    markStale() {
      if (replacement) return replacement.markStale();
      if (disposed) return;
      reviewRequired = true;
      setBusy(busy);
      status.textContent = "Snapshot stale; read current state before submitting";
    },
    update(next, updateOptions = {}) {
      if (replacement) {
        const result = replacement.update(next, updateOptions);
        replacement = activeReplacement.get(replacement) ?? replacement;
        activeReplacement.set(view, replacement);
        return result;
      }
      if (disposed) return "disposed";
      const parsed = parseGenUiDocument(next);
      if (busy) return "busy";
      if (dirty && !updateOptions.discardDraft) {
        reviewRequired = true;
        setBusy(false);
        status.textContent = "Data changed; review or discard your draft";
        return "review-required";
      }
      view.dispose();
      replacement = mountGenUiWeb(container, parsed, { ...options, callableTargets });
      activeReplacement.set(view, replacement);
      return "updated";
    },
    dispose() {
      if (replacement) replacement.dispose();
      if (disposed) return;
      disposed = true;
      lifetime.abort();
      for (const remove of cleanup) remove();
      container.removeAttribute("aria-busy");
      root.remove();
    },
  };
  return view;
}
