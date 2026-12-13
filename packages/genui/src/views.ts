import { readFileSync } from "node:fs";
import {
  compileManifest,
  z,
  type ActionDefinition,
  type AppManifest,
  type EmbodyPlugin,
  type EntityRecord,
  type EntityStoreAccessor,
  type KernelContext,
} from "@embody/core";
import { parseGenUiDocument, type GenUiDocument, type GenUiNode } from "./document.js";
import type { GenUiEventSchema } from "./event-schema.js";
import type { GenUiPayloadBinding } from "./payload.js";
import type { GenUiDefinition, GenUiResourceDefinition, GenUiViewDefinition } from "./index.js";

// ---------------------------------------------------------------------------------------------
// Public declarations
// ---------------------------------------------------------------------------------------------

/** A configurable view over one entity's records: a board, a pipeline, a table or a list. */
export interface CollectionView {
  readonly kind: "collection";
  /** `plugin.entity`, or a bare entity name when it is unique in the app. */
  readonly entity: string;
  /** `columns` shows each group as a column, `table` and `list` stack the groups. */
  readonly layout: "columns" | "table" | "list";
  /**
   * A reference field (groups are the referenced records), the `states` field (groups are its
   * states) or an enum field. Moving an item between groups calls the generated `move`
   * (ordered within that field), `transition` (states) or `update`.
   */
  readonly groupBy?: string;
  /** Fields shown for each item in the `table` layout. */
  readonly columns?: readonly string[];
  readonly title?: string;
  readonly description?: string;
  /** Item hints: a title field, a subtitle field, fields shown as badges and as key/value pairs. */
  readonly card?: {
    readonly title?: string;
    readonly subtitle?: string;
    readonly badges?: readonly string[];
    readonly meta?: readonly string[];
  };
}

/** Declares a collection view; see {@link CollectionView}. */
export function collection(view: Omit<CollectionView, "kind">): CollectionView {
  return { kind: "collection", ...view };
}

/**
 * Design tokens for the generated views. Values are checked: colours are hex, lengths are
 * `rem`/`px`, and fonts are family names, so a theme cannot inject CSS.
 */
export interface GenUiTheme {
  readonly accent?: string;
  readonly accentText?: string;
  readonly background?: string;
  readonly text?: string;
  readonly muted?: string;
  readonly border?: string;
  readonly radius?: string;
  readonly font?: string;
}

/** Props every generated view receives: the document, its bindings and how to refresh it. */
export const documentViewPropsSchema = z.strictObject({
  appId: z.string().max(63),
  document: z.unknown(),
  bindings: z.record(z.string(), z.unknown()),
  read: z.strictObject({ target: z.string().max(200), input: z.record(z.string(), z.unknown()) }),
  targets: z.array(z.string().max(200)).max(100),
  readTargets: z.array(z.string().max(200)).max(100),
});
export type DocumentViewProps = z.output<typeof documentViewPropsSchema>;

// ---------------------------------------------------------------------------------------------
// The shared resource
// ---------------------------------------------------------------------------------------------

const COLOR = /^#[0-9a-fA-F]{3,8}$/;
const LENGTH = /^\d{1,3}(?:\.\d{1,3})?(?:rem|px)$/;
const FONT = /^[A-Za-z0-9 ,'-]{1,120}$/;

function themeCss(theme: GenUiTheme): string {
  const check = (name: keyof GenUiTheme, pattern: RegExp) => {
    const value = theme[name];
    if (value !== undefined && !pattern.test(value))
      throw new Error(`Theme ${name} is not a valid value`);
    return value;
  };
  const accent = check("accent", COLOR);
  const accentText = check("accentText", COLOR);
  const background = check("background", COLOR);
  const text = check("text", COLOR);
  const muted = check("muted", COLOR);
  const border = check("border", COLOR);
  const radius = check("radius", LENGTH);
  const font = check("font", FONT);
  const rules: string[] = [];
  const view = [
    background && `background:${background}`,
    text && `color:${text}`,
    font && `font-family:${font}`,
  ].filter(Boolean);
  if (view.length) rules.push(`main .genui-view{${view.join(";")}}`);
  const control = [border && `border-color:${border}`, radius && `border-radius:${radius}`].filter(
    Boolean,
  );
  if (control.length)
    rules.push(`main .genui-view input,main .genui-view select{${control.join(";")}}`);
  const button = [
    accent && `background:${accent}`,
    accentText && `color:${accentText}`,
    (border ?? accent) && `border-color:${border ?? accent}`,
    radius && `border-radius:${radius}`,
  ].filter(Boolean);
  if (button.length) rules.push(`main .genui-view button{${button.join(";")}}`);
  if (muted || radius)
    rules.push(
      `main .genui-badge{${[muted && `border-color:${muted}`, radius && `border-radius:${radius}`].filter(Boolean).join(";")}}`,
    );
  return rules.join("");
}

let template: string | undefined;
/**
 * The prebuilt HTML every generated view uses: the standard renderer plus a runtime that takes
 * the document, bindings and targets from the tool result. A theme adds checked CSS only.
 */
export function documentViewResource(theme: GenUiTheme = {}): GenUiResourceDefinition {
  // `../dist/` resolves from both the compiled module (dist/) and the source (src/, tests).
  template ??= readFileSync(new URL("../dist/document-view.html", import.meta.url), "utf8");
  const css = themeCss(theme);
  return {
    text: css ? template.replace("</head>", `<style>${css}</style></head>`) : template,
  };
}

// ---------------------------------------------------------------------------------------------
// Entity introspection (from the compiled manifest, so it matches the generated actions)
// ---------------------------------------------------------------------------------------------

type JsonSchema = {
  readonly type?: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly default?: unknown;
  readonly format?: string;
  readonly maxLength?: number;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
};
interface Declarations {
  readonly references?: readonly {
    readonly field: string;
    readonly to: string;
    readonly many: boolean;
  }[];
  readonly states?: {
    readonly field: string;
    readonly values: readonly string[];
    readonly transitions: Readonly<Record<string, readonly string[]>>;
    readonly initial: readonly string[];
    readonly requires: Readonly<Record<string, readonly string[]>>;
  };
  readonly concurrency?: "revision";
  readonly ordered?: { readonly within?: string };
  readonly archivable?: unknown;
  readonly history?: { readonly on: string };
  readonly display?: { readonly title?: string; readonly subtitle?: string };
  readonly serverFields?: readonly string[];
}
type FieldKind = "string" | "enum" | "ref" | "other";
interface FieldInfo {
  readonly name: string;
  readonly kind: FieldKind;
  readonly options?: readonly string[];
  /** Referenced entity target for `ref`. */
  readonly to?: string;
  readonly many: boolean;
  readonly required: boolean;
  readonly maxLength: number;
  readonly server: boolean;
}
interface EntityInfo {
  readonly target: string;
  readonly name: string;
  readonly fields: readonly FieldInfo[];
  readonly declarations: Declarations;
  readonly title?: string;
  readonly subtitle?: string;
  readonly actions: ReadonlySet<string>;
}

const label = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]/g, " ")
    .replace(/^./, (first) => first.toUpperCase());
const kebab = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/_/g, "-")
    .toLowerCase();

function entityInfo(manifest: AppManifest, target: string): EntityInfo {
  const entity = manifest.entities[target]!;
  const schema = entity.schema as JsonSchema;
  const declarations = (entity as { declarations?: Declarations }).declarations ?? {};
  const plugin = target.split(".")[0]!;
  const server = new Set(declarations.serverFields ?? []);
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties ?? {}).map(([name, property]): FieldInfo => {
    const reference = declarations.references?.find((item) => item.field === name);
    const types = Array.isArray(property.type) ? property.type : [property.type];
    const base = {
      name,
      many: reference?.many ?? false,
      required: required.has(name) && !("default" in property) && !types.includes("null"),
      maxLength: Math.min(property.maxLength ?? 8_192, 8_192),
      server: server.has(name),
    };
    if (reference)
      return {
        ...base,
        kind: reference.many ? "other" : "ref",
        to: reference.to.includes(".") ? reference.to : `${plugin}.${reference.to}`,
      };
    if (property.enum?.every((value) => typeof value === "string"))
      return { ...base, kind: "enum", options: property.enum };
    if (types.includes("string")) return { ...base, kind: "string" };
    return { ...base, kind: "other" };
  });
  const names = new Set(fields.map((field) => field.name));
  const pick = (...candidates: (string | undefined)[]) =>
    candidates.find((candidate) => candidate !== undefined && names.has(candidate));
  const title = pick(declarations.display?.title, "title", "name");
  const subtitle = pick(declarations.display?.subtitle);
  const actions = new Set(
    Object.keys(manifest.actions)
      .filter((action) => action.startsWith(`${target}.`))
      .map((action) => action.slice(target.length + 1)),
  );
  return {
    target,
    name: target.split(".")[1]!,
    fields,
    declarations,
    ...(title === undefined ? {} : { title }),
    ...(subtitle === undefined ? {} : { subtitle }),
    actions,
  };
}

// ---------------------------------------------------------------------------------------------
// Document building
// ---------------------------------------------------------------------------------------------

type Data = Readonly<Record<string, unknown>>;
type RecordOf = EntityRecord<Data>;

class DocumentBuilder {
  private next = 0;
  readonly bindings: Record<string, GenUiPayloadBinding> = {};
  readonly targets = new Set<string>();
  id(): string {
    this.next += 1;
    return `n${this.next}`;
  }
  text(text: string): GenUiNode {
    return { version: 1, type: "text", text: text.slice(0, 8_000) };
  }
  section(title: string, children: GenUiNode[]): GenUiNode {
    return { version: 1, type: "section", title: title.slice(0, 200) || "—", children };
  }
  stack(children: GenUiNode[]): GenUiNode {
    return { version: 1, type: "stack", children };
  }
  badge(text: string): GenUiNode {
    return { version: 1, type: "badge", text };
  }
  pair(name: string, value: string): GenUiNode {
    return { version: 1, type: "keyValue", label: label(name), value: value.slice(0, 2_000) };
  }
  /** Buttons that call targets with fixed input. */
  buttons(
    items: readonly {
      readonly label: string;
      readonly effect: string;
      readonly target: string;
      readonly input: Readonly<Record<string, string | number | null>>;
    }[],
  ): GenUiNode | undefined {
    if (items.length === 0) return undefined;
    return {
      version: 1,
      type: "actions",
      actions: items.map((item) => {
        const id = this.id();
        this.targets.add(item.target);
        this.bindings[id] = objectBinding(item.input, {});
        return {
          id,
          label: item.label,
          effect: item.effect,
          event: {
            intent: "invoke" as const,
            target: item.target,
            schema: objectSchema(item.input, {}),
          },
        };
      }),
    };
  }
  /** A form whose inputs fill `fields` of the payload next to the fixed `input`. */
  form(options: {
    readonly label: string;
    readonly effect: string;
    readonly target: string;
    readonly input: Readonly<Record<string, string | number | null>>;
    /** Payload key holding the form fields, such as `data`; top level when omitted. */
    readonly into?: string;
    /** Fixed values placed next to the form fields (for example the parent's ID). */
    readonly fixed?: Readonly<Record<string, string>>;
    readonly fields: readonly {
      readonly field: FieldInfo;
      readonly options?: readonly { value: string; label: string }[];
      readonly value?: string;
    }[];
  }): GenUiNode {
    const id = this.id();
    this.targets.add(options.target);
    const children: GenUiNode[] = [];
    const bound: Record<string, { id: string; schema: GenUiEventSchema; required: boolean }> = {};
    for (const { field, options: choices, value } of options.fields) {
      const nodeId = this.id();
      const required = field.required;
      const values = choices?.map((choice) => choice.value);
      const schema: GenUiEventSchema = {
        type: "string",
        maxLength: field.maxLength,
        ...(values === undefined ? {} : { enum: required ? values : ["", ...values] }),
      };
      const change = {
        intent: "change" as const,
        schema: {
          type: "object" as const,
          additionalProperties: false as const,
          properties: { value: schema },
          required: ["value"],
        },
      };
      children.push(
        choices === undefined
          ? {
              version: 1,
              type: "field",
              id: nodeId,
              label: label(field.name),
              value: value ?? "",
              event: change,
            }
          : {
              version: 1,
              type: "select",
              id: nodeId,
              label: label(field.name),
              value: value ?? (required ? (choices[0]?.value ?? "") : ""),
              options: [...(required ? [] : [{ value: "", label: "—" }]), ...choices].slice(0, 100),
              event: change,
            },
      );
      bound[field.name] = { id: nodeId, schema, required };
    }
    const fixed = options.fixed ?? {};
    const fieldBindings: Record<string, GenUiPayloadBinding> = {
      ...Object.fromEntries(
        Object.entries(bound).map(([name, item]) => [
          name,
          { kind: "field" as const, id: item.id, omitEmpty: !item.required },
        ]),
      ),
      ...Object.fromEntries(
        Object.entries(fixed).map(([name, value]) => [name, { kind: "literal" as const, value }]),
      ),
    };
    const fieldSchema: GenUiEventSchema = {
      type: "object",
      additionalProperties: false,
      properties: {
        ...Object.fromEntries(Object.entries(bound).map(([name, item]) => [name, item.schema])),
        ...Object.fromEntries(
          Object.entries(fixed).map(([name, value]) => [name, literalSchema(value)]),
        ),
      },
      required: [
        ...Object.entries(bound)
          .filter(([, item]) => item.required)
          .map(([name]) => name),
        ...Object.keys(fixed),
      ],
    };
    const extra =
      options.into === undefined
        ? { bindings: fieldBindings, schema: fieldSchema }
        : {
            bindings: { [options.into]: { kind: "object" as const, fields: fieldBindings } },
            schema: {
              type: "object" as const,
              additionalProperties: false as const,
              properties: { [options.into]: fieldSchema },
              required: [options.into],
            },
          };
    this.bindings[id] = objectBinding(options.input, extra.bindings);
    return {
      version: 1,
      type: "form",
      id,
      label: options.label,
      effect: options.effect,
      children,
      event: {
        intent: "submit",
        target: options.target,
        schema: mergeSchema(objectSchema(options.input, {}), extra.schema),
      },
    };
  }
}

function literalSchema(value: string | number | null): GenUiEventSchema {
  if (typeof value === "number") return { type: "integer", minimum: value, maximum: value };
  return {
    type: "string",
    maxLength: Math.max(1, String(value ?? "").length),
    enum: [String(value ?? "")],
  };
}
function objectSchema(
  input: Readonly<Record<string, string | number | null>>,
  extra: Readonly<Record<string, GenUiEventSchema>>,
): GenUiEventSchema {
  const properties: Record<string, GenUiEventSchema> = { ...extra };
  for (const [key, value] of Object.entries(input))
    if (value !== null) properties[key] = literalSchema(value);
  return {
    type: "object",
    additionalProperties: false,
    properties,
    required: Object.keys(properties),
  };
}
function mergeSchema(left: GenUiEventSchema, right: GenUiEventSchema): GenUiEventSchema {
  if (left.type !== "object" || right.type !== "object") return left;
  return {
    type: "object",
    additionalProperties: false,
    properties: { ...left.properties, ...right.properties },
    required: [...left.required, ...right.required],
  };
}
function objectBinding(
  input: Readonly<Record<string, string | number | null>>,
  extra: Readonly<Record<string, GenUiPayloadBinding>>,
): GenUiPayloadBinding {
  // `null` literals are not part of the event schema subset; they are left out of the payload.
  return {
    kind: "object",
    fields: {
      ...Object.fromEntries(
        Object.entries(input)
          .filter(([, value]) => value !== null)
          .map(([key, value]) => [key, { kind: "literal" as const, value }]),
      ),
      ...extra,
    },
  };
}

function display(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------------------------
// Compilation
// ---------------------------------------------------------------------------------------------

/** Plugin ID of the generated view actions (`views.<entity>List`, `views.<name>`). */
export const VIEWS_PLUGIN_ID = "views";
const LIST_PAGE = 25;
const GROUP_ITEMS = 50;
const CHILD_ITEMS = 50;

export interface DeclaredViewsApp {
  readonly appId: string;
  readonly plugins: readonly EmbodyPlugin[];
  readonly views?: Readonly<Record<string, CollectionView>>;
  readonly theme?: GenUiTheme;
}

export interface DeclaredViews {
  /** The generated read actions, one plugin to add to the app. */
  readonly plugin: EmbodyPlugin;
  /** Views and bindings to merge into the app's GenUI definition. */
  readonly genui: GenUiDefinition;
}

/**
 * Compiles default views for every entity (a list and a detail screen with create, edit,
 * transition, archive and delete controls, and the records that reference it) and the declared
 * collection views. Each is a generated read action bound to the shared document view;
 * callable targets and payload bindings are derived from the declarations.
 */
export function compileDeclaredViews(app: DeclaredViewsApp): DeclaredViews {
  const manifest = compileManifest(app.plugins);
  const infos = new Map(
    Object.keys(manifest.entities).map((target) => [target, entityInfo(manifest, target)]),
  );
  const byName = new Map<string, EntityInfo>();
  for (const info of infos.values()) byName.set(info.name, info);
  const resolve = (entity: string, where: string): EntityInfo => {
    const found = entity.includes(".") ? infos.get(entity) : byName.get(entity);
    if (found === undefined) throw new Error(`${where}: unknown entity ${entity}`);
    return found;
  };
  const childrenOf = (parent: EntityInfo) =>
    [...infos.values()].flatMap((child) =>
      child.fields
        .filter((field) => field.kind === "ref" && field.to === parent.target)
        .map((field) => ({ child, field })),
    );
  const listTarget = (info: EntityInfo) => `${VIEWS_PLUGIN_ID}.${info.name}List`;
  const detailTarget = (info: EntityInfo) => `${VIEWS_PLUGIN_ID}.${info.name}Detail`;
  const collectionsOf = (info: EntityInfo) =>
    Object.entries(app.views ?? {})
      .filter(([, view]) => resolve(view.entity, "views").target === info.target)
      .map(([name]) => `${VIEWS_PLUGIN_ID}.${name}`);

  // Static callable targets of an entity's view (its own actions and its children's create).
  const entityTargets = (info: EntityInfo): string[] => {
    const own = ["create", "update", "transition", "move", "archive", "restore", "delete"]
      .filter((operation) => info.actions.has(operation))
      .map((operation) => `${info.target}.${operation}`);
    const kids = childrenOf(info)
      .filter(({ child }) => child.actions.has("create"))
      .map(({ child }) => `${child.target}.create`);
    return [
      ...new Set([listTarget(info), detailTarget(info), ...collectionsOf(info), ...own, ...kids]),
    ];
  };

  const store = (ctx: KernelContext, info: EntityInfo) => {
    const accessor = ctx.entities[info.name];
    if (accessor === undefined) throw new Error(`Entity ${info.target} is not available`);
    return accessor as unknown as EntityStoreAccessor<Data>;
  };
  const titleOf = (info: EntityInfo, record: RecordOf) =>
    info.title === undefined ? record.id.slice(0, 8) : display(record.data[info.title]);
  const options = async (ctx: KernelContext, to: string) => {
    const info = infos.get(to);
    if (info === undefined) return [];
    const records = await store(ctx, info).list({ limit: 100 });
    return records.map((record) => ({ value: record.id, label: titleOf(info, record) }));
  };
  const editable = (info: EntityInfo, field: FieldInfo, purpose: "create" | "update") =>
    !field.server &&
    field.kind !== "other" &&
    field.name !== info.declarations.history?.on &&
    !(purpose === "update" && field.name === info.declarations.states?.field);
  const formFields = async (
    ctx: KernelContext,
    info: EntityInfo,
    purpose: "create" | "update",
    record?: RecordOf,
    fixed: ReadonlySet<string> = new Set(),
  ) => {
    const result = [];
    for (const field of info.fields) {
      if (!editable(info, field, purpose) || fixed.has(field.name)) continue;
      const current = record?.data[field.name];
      const value = typeof current === "string" ? current : undefined;
      if (field.kind === "ref")
        result.push({
          field,
          options: await options(ctx, field.to!),
          ...(value === undefined ? {} : { value }),
        });
      else if (field.kind === "enum")
        result.push({
          field,
          options: field.options!.map((option) => ({ value: option, label: label(option) })),
          ...(value === undefined ? {} : { value }),
        });
      else
        result.push({
          field: purpose === "update" ? { ...field, required: false } : field,
          ...(value === undefined ? {} : { value }),
        });
    }
    return result;
  };
  // A create form is offered when every required field can be filled from a form or is fixed.
  const canCreate = (info: EntityInfo, fixed: ReadonlySet<string> = new Set()) =>
    info.actions.has("create") &&
    info.fields.every(
      (field) => !field.required || fixed.has(field.name) || editable(info, field, "create"),
    );
  const revision = (info: EntityInfo, record: RecordOf) =>
    info.declarations.concurrency === "revision"
      ? { expectedRevision: Number(record.data["revision"] ?? 0) }
      : {};

  /** Buttons and forms for the transitions allowed from a record's current state. */
  const transitionControls = (
    b: DocumentBuilder,
    info: EntityInfo,
    record: RecordOf,
  ): GenUiNode[] => {
    const states = info.declarations.states;
    if (states === undefined || !info.actions.has("transition")) return [];
    const current = String(record.data[states.field]);
    const next = states.transitions[current] ?? [];
    const simple = next.filter((to) => (states.requires[to] ?? []).length === 0);
    const nodes: GenUiNode[] = [];
    const buttons = b.buttons(
      simple.map((to) => ({
        label: `Move to ${label(to)}`,
        effect: `Changes the ${info.name} to ${to}`,
        target: `${info.target}.transition`,
        input: { id: record.id, to, ...revision(info, record) },
      })),
    );
    if (buttons) nodes.push(buttons);
    for (const to of next.filter((state) => !simple.includes(state))) {
      const required = new Set(states.requires[to]);
      nodes.push(
        b.form({
          label: `Move to ${label(to)}`,
          effect: `Changes the ${info.name} to ${to}`,
          target: `${info.target}.transition`,
          input: { id: record.id, to, ...revision(info, record) },
          into: "data",
          fields: info.fields
            .filter((field) => required.has(field.name) && field.kind !== "other")
            .map((field) => ({ field: { ...field, required: true } })),
        }),
      );
    }
    return nodes;
  };

  const props = (
    b: DocumentBuilder,
    root: GenUiNode,
    read: { target: string; input: Record<string, unknown> },
    targets: readonly string[],
  ): DocumentViewProps => {
    const document: GenUiDocument = parseGenUiDocument({ version: 1, root });
    return {
      appId: app.appId,
      document,
      bindings: b.bindings,
      read,
      targets: [...targets],
      readTargets: targets.filter((target) => target.startsWith(`${VIEWS_PLUGIN_ID}.`)),
    };
  };

  const actions: Record<string, ActionDefinition> = {};
  const views: Record<string, GenUiViewDefinition> = {};
  const bindings: Record<string, string> = {};
  const resource = documentViewResource(app.theme);
  const view = (id: string, description: string, targets: readonly string[]) => {
    if (views[id] !== undefined) throw new Error(`Two generated views share the ID ${id}`);
    views[id] = {
      kind: "standard",
      version: "1.0.0",
      description,
      props: documentViewPropsSchema,
      resource,
      callableTargets: targets,
      fallback: "text",
    };
  };
  const filterSchema = z.record(z.string(), z.string().max(200)).optional();

  for (const info of infos.values()) {
    const targets = entityTargets(info);
    const viewId = `${kebab(info.name)}-records`;
    view(
      viewId,
      `${label(info.name)} records: list, details and the actions allowed on them.`,
      targets,
    );
    const backTargets = [listTarget(info), ...collectionsOf(info)] as [string, ...string[]];

    actions[`${info.name}List`] = {
      title: `Show ${label(info.name)} records`,
      description: `Shows ${info.name} records as a list a person can open, create and page through.`,
      effect: "read",
      input: z.object({
        offset: z.number().int().min(0).max(100_000).default(0),
        filter: filterSchema,
      }),
      output: documentViewPropsSchema,
      handler: async (input, ctx) => {
        const { offset, filter } = input as { offset: number; filter?: Record<string, string> };
        const b = new DocumentBuilder();
        const records = await store(ctx, info).list({
          limit: LIST_PAGE + 1,
          offset,
          ...(filter === undefined ? {} : { filter }),
        });
        const page = records.slice(0, LIST_PAGE);
        const items: GenUiNode[] = page.map((record) => {
          const parts: GenUiNode[] = [b.text(titleOf(info, record))];
          if (info.subtitle !== undefined) parts.push(b.text(display(record.data[info.subtitle])));
          const state = info.declarations.states?.field;
          if (state !== undefined) parts.push(b.badge(label(display(record.data[state]))));
          const open = b.buttons([
            {
              label: "Open",
              effect: "Shows the record",
              target: detailTarget(info),
              input: { id: record.id },
            },
          ]);
          if (open) parts.push(open);
          return b.stack(parts);
        });
        const children: GenUiNode[] = [
          items.length === 0
            ? {
                version: 1,
                type: "emptyState",
                text: `No ${label(info.name).toLowerCase()} records yet.`,
              }
            : { version: 1, type: "list", items },
        ];
        const paging = b.buttons([
          ...(offset > 0
            ? [
                {
                  label: "Previous",
                  effect: "Shows the previous page",
                  target: listTarget(info),
                  input: { offset: Math.max(0, offset - LIST_PAGE) },
                },
              ]
            : []),
          ...(records.length > LIST_PAGE
            ? [
                {
                  label: "Next",
                  effect: "Shows the next page",
                  target: listTarget(info),
                  input: { offset: offset + LIST_PAGE },
                },
              ]
            : []),
        ]);
        if (paging) children.push(paging);
        if (canCreate(info))
          children.push(
            b.form({
              label: `Add ${label(info.name).toLowerCase()}`,
              effect: `Creates a ${info.name}`,
              target: `${info.target}.create`,
              input: {},
              into: "data",
              fields: await formFields(ctx, info, "create"),
            }),
          );
        return props(
          b,
          b.section(label(info.name), children),
          { target: listTarget(info), input: { offset } },
          targets,
        );
      },
    };

    actions[`${info.name}Detail`] = {
      title: `Show a ${label(info.name).toLowerCase()}`,
      description: `Shows one ${info.name} with its fields, related records and the actions allowed on it.`,
      effect: "read",
      input: z.object({ id: z.uuid(), back: z.enum(backTargets).optional() }),
      output: documentViewPropsSchema,
      handler: async (input, ctx) => {
        const { id, back } = input as { id: string; back?: string };
        const b = new DocumentBuilder();
        const record = await store(ctx, info).get(id);
        const children: GenUiNode[] = [];
        const state = info.declarations.states?.field;
        if (state !== undefined) children.push(b.badge(label(display(record.data[state]))));
        if (record.data["archived"] === true) children.push(b.badge("Archived"));
        for (const field of info.fields) {
          if (field.name === state || field.name === info.title || field.server) continue;
          const value = record.data[field.name];
          if (field.kind === "ref" && typeof value === "string") {
            const referenced = infos.get(field.to!);
            const found = referenced
              ? (
                  await store(ctx, referenced)
                    .getMany([value])
                    .catch(() => [])
                )[0]
              : undefined;
            children.push(
              b.pair(field.name, found && referenced ? titleOf(referenced, found) : value),
            );
          } else children.push(b.pair(field.name, display(value)));
        }
        children.push(...transitionControls(b, info, record));
        const controls = b.buttons([
          ...(info.actions.has("archive") && record.data["archived"] !== true
            ? [
                {
                  label: "Archive",
                  effect: `Archives the ${info.name}`,
                  target: `${info.target}.archive`,
                  input: { id, ...revision(info, record) },
                },
              ]
            : []),
          ...(info.actions.has("restore") && record.data["archived"] === true
            ? [
                {
                  label: "Restore",
                  effect: `Restores the ${info.name}`,
                  target: `${info.target}.restore`,
                  input: { id, ...revision(info, record) },
                },
              ]
            : []),
          ...(info.actions.has("delete")
            ? [
                {
                  label: "Delete",
                  effect: `Deletes the ${info.name} permanently`,
                  target: `${info.target}.delete`,
                  input: { id },
                },
              ]
            : []),
        ]);
        if (controls) children.push(controls);
        if (info.actions.has("update")) {
          const fields = await formFields(ctx, info, "update", record);
          if (fields.length)
            children.push(
              b.form({
                label: "Save changes",
                effect: `Updates the ${info.name}`,
                target: `${info.target}.update`,
                input: { id, ...revision(info, record) },
                into: "data",
                fields,
              }),
            );
        }
        for (const { child, field } of childrenOf(info)) {
          const related = await store(ctx, child).list({
            filter: { [field.name]: id },
            limit: CHILD_ITEMS,
          });
          const nodes: GenUiNode[] = related.map((item) => {
            const author = child.declarations.history ? item.data["authorId"] : undefined;
            return b.stack([
              b.text(titleOf(child, item)),
              ...(author === undefined ? [] : [b.pair("by", display(author))]),
            ]);
          });
          const section: GenUiNode[] = [
            nodes.length === 0
              ? { version: 1, type: "emptyState", text: "None yet." }
              : { version: 1, type: "list", items: nodes },
          ];
          const fixed = new Set([field.name]);
          if (canCreate(child, fixed))
            section.push(
              b.form({
                label: `Add ${label(child.name).toLowerCase()}`,
                effect: `Creates a ${child.name} on this ${info.name}`,
                target: `${child.target}.create`,
                input: {},
                into: "data",
                fixed: { [field.name]: id },
                fields: await formFields(ctx, child, "create", undefined, fixed),
              }),
            );
          children.push(b.section(label(child.name), section));
        }
        const backButton = b.buttons([
          { label: "Back", effect: "Shows the list", target: back ?? listTarget(info), input: {} },
        ]);
        if (backButton) children.push(backButton);
        return props(
          b,
          b.section(titleOf(info, record), children),
          { target: detailTarget(info), input: { id, ...(back === undefined ? {} : { back }) } },
          targets,
        );
      },
    };
    bindings[`${VIEWS_PLUGIN_ID}.${info.name}List`] = viewId;
    bindings[`${VIEWS_PLUGIN_ID}.${info.name}Detail`] = viewId;
  }

  for (const [name, declared] of Object.entries(app.views ?? {})) {
    if (!/^[a-z][A-Za-z0-9]{0,62}$/.test(name))
      throw new Error(`View name ${name} must be a camelCase identifier`);
    if (actions[name] !== undefined) throw new Error(`View ${name} collides with a generated view`);
    if (declared.kind !== "collection") throw new Error(`View ${name} has an unknown kind`);
    const info = resolve(declared.entity, `views.${name}`);
    const fieldNames = new Set(info.fields.map((field) => field.name));
    const check = (field: string | undefined, what: string) => {
      if (field !== undefined && !fieldNames.has(field))
        throw new Error(`views.${name}: ${what} ${field} is not a field of ${info.target}`);
    };
    check(declared.groupBy, "groupBy");
    for (const field of declared.columns ?? []) check(field, "column");
    check(declared.card?.title, "card title");
    check(declared.card?.subtitle, "card subtitle");
    for (const field of [...(declared.card?.badges ?? []), ...(declared.card?.meta ?? [])])
      check(field, "card field");
    const group =
      declared.groupBy === undefined
        ? undefined
        : info.fields.find((field) => field.name === declared.groupBy)!;
    const states = info.declarations.states;
    const mode =
      group === undefined
        ? "none"
        : group.kind === "ref" && info.declarations.ordered?.within === group.name
          ? "move"
          : group.name === states?.field
            ? "transition"
            : group.kind === "ref" || group.kind === "enum"
              ? "update"
              : undefined;
    if (mode === undefined)
      throw new Error(
        `views.${name}: groupBy must be a reference, the states field or an enum field`,
      );
    const target = `${VIEWS_PLUGIN_ID}.${name}`;
    const targets = [...new Set([target, ...entityTargets(info)])];
    view(
      kebab(name),
      declared.description ??
        `${declared.title ?? label(name)}: ${info.name} records by ${declared.groupBy ?? "order"}.`,
      targets,
    );
    bindings[target] = kebab(name);
    const cardTitle = declared.card?.title ?? info.title;

    actions[name] = {
      title: `Show ${declared.title ?? label(name)}`,
      description:
        declared.description ??
        `Shows ${info.name} records${declared.groupBy ? ` grouped by ${declared.groupBy}` : ""} as a ${declared.layout} view a person can work in.`,
      effect: "read",
      input: z.object({ filter: filterSchema, groupFilter: filterSchema }),
      output: documentViewPropsSchema,
      handler: async (input, ctx) => {
        const { filter, groupFilter } = input as {
          filter?: Record<string, string>;
          groupFilter?: Record<string, string>;
        };
        const b = new DocumentBuilder();
        const items = await store(ctx, info).listAll({
          ...(filter === undefined ? {} : { filter }),
          max: 500,
        });
        const visible = items.filter((item) => item.data["archived"] !== true);
        let groups: { key: string | null; title: string }[];
        if (group === undefined) groups = [{ key: null, title: declared.title ?? label(name) }];
        else if (group.kind === "ref") {
          const referenced = infos.get(group.to!)!;
          const records = await store(ctx, referenced).listAll({
            ...(groupFilter === undefined ? {} : { filter: groupFilter }),
            max: 100,
          });
          groups = records
            .filter((record) => record.data["archived"] !== true)
            .map((record) => ({ key: record.id, title: titleOf(referenced, record) }));
          if (groupFilter !== undefined) {
            const keys = new Set(groups.map((entry) => entry.key));
            for (let index = visible.length - 1; index >= 0; index -= 1)
              if (!keys.has(visible[index]!.data[group.name] as string)) visible.splice(index, 1);
          }
          if (!group.required) groups.push({ key: null, title: "None" });
        } else
          groups = (group.kind === "enum" ? group.options! : states!.values).map((value) => ({
            key: value,
            title: label(value),
          }));
        const groupChoices = groups
          .filter((entry) => entry.key !== null)
          .map((entry) => ({ value: entry.key!, label: entry.title }));
        const sections = groups.map((entry) => {
          const members = visible.filter((item) =>
            group === undefined ? true : (item.data[group.name] ?? null) === entry.key,
          );
          const shown = members.slice(0, GROUP_ITEMS);
          const nodes: GenUiNode[] = shown.map((item, index) => {
            const parts: GenUiNode[] = [
              b.text(cardTitle === undefined ? item.id.slice(0, 8) : display(item.data[cardTitle])),
            ];
            if (declared.card?.subtitle)
              parts.push(b.text(display(item.data[declared.card.subtitle])));
            for (const field of declared.card?.badges ?? [])
              parts.push(b.badge(display(item.data[field])));
            const pairs =
              declared.layout === "table" ? (declared.columns ?? []) : (declared.card?.meta ?? []);
            for (const field of pairs) parts.push(b.pair(field, display(item.data[field])));
            const controls: {
              label: string;
              effect: string;
              target: string;
              input: Record<string, string | number | null>;
            }[] = [
              {
                label: "Open",
                effect: "Shows the record",
                target: detailTarget(info),
                input: { id: item.id, back: target },
              },
            ];
            if (mode === "move" && index > 0)
              controls.push({
                label: "Move up",
                effect: `Moves the ${info.name} up`,
                target: `${info.target}.move`,
                input: { id: item.id, beforeId: shown[index - 1]!.id, ...revision(info, item) },
              });
            const buttons = b.buttons(controls);
            if (buttons) parts.push(buttons);
            if (mode === "transition") parts.push(...transitionControls(b, info, item));
            else if ((mode === "move" || mode === "update") && groupChoices.length > 1) {
              const others = groupChoices.filter((choice) => choice.value !== entry.key);
              const field = { ...group!, required: true, kind: "enum" as const };
              parts.push(
                mode === "move"
                  ? b.form({
                      label: "Move",
                      effect: `Moves the ${info.name} to another ${group!.name}`,
                      target: `${info.target}.move`,
                      input: { id: item.id, ...revision(info, item) },
                      fields: [{ field, options: others }],
                    })
                  : b.form({
                      label: "Move",
                      effect: `Moves the ${info.name} to another ${group!.name}`,
                      target: `${info.target}.update`,
                      input: { id: item.id, ...revision(info, item) },
                      into: "data",
                      fields: [{ field, options: others }],
                    }),
              );
            }
            return b.stack(parts);
          });
          const body: GenUiNode[] = [
            nodes.length === 0
              ? { version: 1, type: "emptyState", text: "Nothing here." }
              : { version: 1, type: "list", items: nodes },
          ];
          if (members.length > shown.length)
            body.push({
              version: 1,
              type: "callout",
              tone: "info",
              text: `Showing ${shown.length} of ${members.length}.`,
            });
          return b.section(entry.title, body);
        });
        const root =
          declared.layout === "columns"
            ? b.section(declared.title ?? label(name), [
                { version: 1, type: "columns", children: sections },
              ])
            : b.section(declared.title ?? label(name), sections);
        return props(
          b,
          root,
          {
            target,
            input: {
              ...(filter === undefined ? {} : { filter }),
              ...(groupFilter === undefined ? {} : { groupFilter }),
            },
          },
          targets,
        );
      },
    };
  }

  for (const [id, definition] of Object.entries(views))
    if ((definition.callableTargets?.length ?? 0) > 100)
      throw new Error(`View ${id} would need more than 100 callable targets`);
  return {
    plugin: {
      id: VIEWS_PLUGIN_ID,
      version: "1.0.0",
      dependsOn: [...new Set(app.plugins.map((plugin) => plugin.id))].sort(),
      actions,
    },
    genui: { views, actions: bindings },
  };
}

/**
 * Adds the generated views to an app that declares `views` (an empty object gives the default
 * entity views only), merged with any custom GenUI views it already has.
 */
export function withDeclaredViews<
  T extends DeclaredViewsApp & { readonly genui?: GenUiDefinition },
>(app: T): T {
  if (app.views === undefined) return app;
  if (app.plugins.some((plugin) => plugin.id === VIEWS_PLUGIN_ID)) return app; // Already applied.
  const declared = compileDeclaredViews(app);
  const custom = app.genui ?? { views: {}, actions: {} };
  for (const id of Object.keys(declared.genui.views))
    if (custom.views[id] !== undefined)
      throw new Error(`Custom view ${id} collides with a generated view`);
  return {
    ...app,
    plugins: [...app.plugins, declared.plugin],
    genui: {
      views: { ...custom.views, ...declared.genui.views },
      actions: { ...custom.actions, ...declared.genui.actions },
    },
  };
}
