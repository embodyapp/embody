import { z } from "zod";

import type {
  ActorType,
  EntityAccessRule,
  EntityDefinition,
  EntityPolicyDefinition,
  EntityRecord,
  EntityStoreAccessor,
  HookHandler,
  KernelContext,
  Principal,
} from "./contracts.js";
import {
  ConflictError,
  DependencyError,
  HookVetoError,
  NotFoundError,
  ValidationError,
} from "./errors.js";

// ---------------------------------------------------------------------------------------------
// Reference markers
// ---------------------------------------------------------------------------------------------

/** What happens to referencing records when the referenced record is deleted. */
export type ReferenceDeleteBehavior = "restrict" | "cascade" | "nullify";

interface ReferenceMarker {
  readonly to: string;
  readonly many: boolean;
  readonly onDelete: ReferenceDeleteBehavior;
}

const MARKER = "embodyReference";

function mark<T extends z.ZodType>(schema: T, marker: ReferenceMarker): T {
  // Zod copies `def` when a schema is refined, wrapped or given checks, so the marker survives
  // `.max()`, `.nullable()` and `.default()`. A registry keyed by instance would not.
  (schema._zod.def as unknown as Record<string, unknown>)[MARKER] = marker;
  return schema;
}

/**
 * A field holding the ID of another record. `to` names an entity of the same plugin (`"list"`)
 * or of another plugin (`"tracker.list"`). Writes are refused unless the record exists in the
 * caller's organization. `onDelete` defaults to `restrict`; `nullify` needs a nullable field.
 */
export function ref(
  to: string,
  options: { readonly onDelete?: ReferenceDeleteBehavior } = {},
): z.ZodUUID {
  return mark(z.uuid(), { to, many: false, onDelete: options.onDelete ?? "restrict" });
}

/**
 * A field holding a list of record IDs. Deleting a referenced record is refused (`restrict`,
 * the default) or removes its ID from the list (`nullify`). Duplicate IDs are refused.
 */
export function refs(
  to: string,
  options: { readonly onDelete?: "restrict" | "nullify" } = {},
): z.ZodArray<z.ZodUUID> {
  return mark(z.array(z.uuid()), { to, many: true, onDelete: options.onDelete ?? "restrict" });
}

const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch"]);

function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (;;) {
    const def = current._zod.def as { readonly type: string; readonly innerType?: z.ZodType };
    if ((def as unknown as Record<string, unknown>)[MARKER] !== undefined) return current;
    if (!WRAPPERS.has(def.type) || def.innerType === undefined) return current;
    current = def.innerType;
  }
}

function markerOf(schema: z.ZodType): ReferenceMarker | undefined {
  return (unwrap(schema)._zod.def as unknown as Record<string, ReferenceMarker | undefined>)[
    MARKER
  ];
}

function enumValues(schema: z.ZodType): readonly string[] | undefined {
  const inner = unwrap(schema);
  if (!(inner instanceof z.ZodEnum)) return undefined;
  const values = inner.options as readonly unknown[];
  return values.every((value) => typeof value === "string") ? values : undefined;
}

/** Removes `default`/`prefault` so an omitted patch field stays omitted. */
function withoutDefault(schema: z.ZodType): z.ZodType {
  const def = schema._zod.def as { readonly type: string; readonly innerType?: z.ZodType };
  if ((def.type === "default" || def.type === "prefault") && def.innerType !== undefined)
    return withoutDefault(def.innerType);
  return schema;
}

// ---------------------------------------------------------------------------------------------
// Compilation
// ---------------------------------------------------------------------------------------------

export interface CompiledReference {
  readonly field: string;
  readonly to: string;
  readonly many: boolean;
  readonly onDelete: ReferenceDeleteBehavior;
  readonly nullable: boolean;
}

export interface CompiledStates {
  readonly field: string;
  readonly values: readonly string[];
  readonly transitions: ReadonlyMap<string, ReadonlySet<string>>;
  readonly initial: ReadonlySet<string>;
  readonly requires: Readonly<Record<string, readonly string[]>>;
  readonly clears: Readonly<Record<string, readonly (readonly [string, unknown])[]>>;
}

export interface CompiledDeclarations {
  readonly references: readonly CompiledReference[];
  readonly states?: CompiledStates;
  readonly concurrency: boolean;
  readonly ordered?: { readonly within?: string };
  readonly archivable?: { readonly locksChildren: boolean };
  readonly history?: { readonly on: string };
  readonly policy: EntityPolicyDefinition;
  /** Fields the framework owns; generated inputs omit them. */
  readonly serverFields: readonly string[];
  /** Stored shape: the declared schema plus server fields. */
  readonly schema: z.ZodObject;
  /** Generated `create` input. */
  readonly createInput: z.ZodObject;
  /** Generated `update` patch: no defaults, no server fields, no state field. */
  readonly patchInput: z.ZodObject;
  readonly indexes: readonly string[];
  readonly defaultSort?: { readonly field: string; readonly direction: "asc" | "desc" };
}

const SERVER_FIELD_SCHEMAS = {
  revision: z.number().int().nonnegative().default(0),
  position: z.number().finite().default(0),
  archived: z.boolean().default(false),
  sequence: z.number().int().nonnegative().default(0),
  authorId: z.string().default(""),
  authorType: z.enum(["agent", "human", "system"]).default("system"),
} as const;
type ServerField = keyof typeof SERVER_FIELD_SCHEMAS;

function fail(target: string, message: string): never {
  throw new ValidationError(`Entity ${target} ${message}`);
}

function emptyValue(target: string, field: string, schema: z.ZodType): unknown {
  const fromDefault = schema.safeParse(undefined);
  if (fromDefault.success) return fromDefault.data;
  if (schema.safeParse(null).success) return null;
  return fail(target, `cannot clear ${field}: give it a default or make it nullable`);
}

export function compileDeclarations(
  target: string,
  definition: EntityDefinition<z.ZodObject>,
): CompiledDeclarations {
  const shape = definition.schema.shape as Readonly<Record<string, z.ZodType>>;
  const field = (name: string, purpose: string): z.ZodType =>
    shape[name] ?? fail(target, `${purpose} is not a declared field: ${name}`);

  const references: CompiledReference[] = [];
  for (const [name, schema] of Object.entries(shape)) {
    const marker = markerOf(schema);
    if (marker === undefined) continue;
    const nullable = schema.safeParse(null).success;
    if (marker.onDelete === "nullify" && !marker.many && !nullable)
      fail(target, `reference ${name} uses onDelete "nullify" but is not nullable`);
    references.push({ field: name, ...marker, nullable });
  }

  let states: CompiledStates | undefined;
  if (definition.states !== undefined) {
    const declared = definition.states;
    const values = enumValues(field(declared.field, "State field"));
    if (values === undefined) fail(target, `state field ${declared.field} must be a string enum`);
    const known = new Set(values);
    const check = (state: string, where: string): string =>
      known.has(state) ? state : fail(target, `${where} names unknown state ${state}`);
    const transitions = new Map<string, Set<string>>();
    for (const value of values) transitions.set(value, new Set());
    for (const [from, to] of Object.entries(declared.transitions))
      for (const next of to)
        transitions.get(check(from, "transitions"))!.add(check(next, "transitions"));
    const fieldsIn = (
      map: Readonly<Record<string, readonly string[]>> | undefined,
      where: string,
    ): Record<string, readonly string[]> => {
      const result: Record<string, readonly string[]> = {};
      for (const [state, names] of Object.entries(map ?? {})) {
        check(state, where);
        for (const name of names) {
          field(name, `${where} field`);
          if (name === declared.field) fail(target, `${where} cannot name the state field`);
        }
        result[state] = [...names];
      }
      return result;
    };
    const requires = fieldsIn(declared.requires, "requires");
    const clears: Record<string, (readonly [string, unknown])[]> = {};
    for (const [state, names] of Object.entries(fieldsIn(declared.clears, "clears")))
      clears[state] = names.map((name) => [name, emptyValue(target, name, shape[name]!)] as const);
    states = {
      field: declared.field,
      values,
      transitions,
      initial: new Set((declared.initial ?? values).map((state) => check(state, "initial"))),
      requires,
      clears,
    };
  }

  const ordered =
    definition.ordered === undefined
      ? undefined
      : definition.ordered === true || definition.ordered.within === undefined
        ? {}
        : {
            within: (field(definition.ordered.within, "Ordering group"), definition.ordered.within),
          };
  const archivable =
    definition.archivable === undefined || definition.archivable === false
      ? undefined
      : {
          locksChildren:
            definition.archivable !== true && definition.archivable.locksChildren === true,
        };
  const history =
    definition.history === undefined
      ? undefined
      : { on: (field(definition.history.on, "History parent"), definition.history.on) };
  if (history !== undefined) {
    if (definition.concurrency !== undefined || archivable !== undefined || states !== undefined)
      fail(
        target,
        "is append-only history; it cannot also declare concurrency, archivable or states",
      );
  }
  const policy = definition.policy ?? {};
  for (const state of Object.keys(policy.transition ?? {})) {
    if (states === undefined) fail(target, "declares transition policy without states");
    if (!states.values.includes(state))
      fail(target, `transition policy names unknown state ${state}`);
  }
  for (const key of ["title", "subtitle"] as const) {
    const name = definition.display?.[key];
    if (name !== undefined) field(name, `Display ${key}`);
  }

  const serverFields: ServerField[] = [];
  if (definition.concurrency === "revision") serverFields.push("revision");
  if (ordered !== undefined) serverFields.push("position");
  if (archivable !== undefined) serverFields.push("archived");
  if (history !== undefined) serverFields.push("sequence", "authorId", "authorType");
  for (const name of serverFields)
    if (shape[name] !== undefined)
      fail(target, `declares ${name}, which its declarations make server-owned; remove the field`);

  const schema =
    serverFields.length === 0
      ? definition.schema
      : definition.schema.extend(
          Object.fromEntries(serverFields.map((name) => [name, SERVER_FIELD_SCHEMAS[name]])),
        );
  const patchShape: Record<string, z.ZodType> = {};
  for (const [name, schemaField] of Object.entries(shape))
    if (name !== states?.field) patchShape[name] = withoutDefault(schemaField).optional();

  const indexes = new Set<string>(definition.indexes ?? []);
  for (const reference of references) if (!reference.many) indexes.add(reference.field);
  if (states !== undefined) indexes.add(states.field);
  if (ordered?.within !== undefined) indexes.add(ordered.within);
  if (history !== undefined) indexes.add(history.on).add("sequence");

  const defaultSort =
    definition.defaultSort ??
    (history !== undefined
      ? ({ field: "sequence", direction: "asc" } as const)
      : ordered !== undefined
        ? ({ field: "position", direction: "asc" } as const)
        : undefined);

  return {
    references,
    ...(states === undefined ? {} : { states }),
    concurrency: definition.concurrency === "revision",
    ...(ordered === undefined ? {} : { ordered }),
    ...(archivable === undefined ? {} : { archivable }),
    ...(history === undefined ? {} : { history }),
    policy,
    serverFields,
    schema,
    createInput: definition.schema,
    patchInput: z.object(patchShape).strict(),
    indexes: [...indexes].sort(),
    ...(defaultSort === undefined ? {} : { defaultSort }),
  };
}

// ---------------------------------------------------------------------------------------------
// Field maintenance (runs inside the entity store, before hooks)
// ---------------------------------------------------------------------------------------------

export interface EntityActor {
  readonly actorId: string;
  readonly actorType: ActorType;
}

type Data = Record<string, unknown>;
type Store = EntityStoreAccessor<Data>;

const POSITION_GAP = 1024;

async function lastPosition(
  store: Store,
  within: string | undefined,
  group: unknown,
): Promise<number> {
  if (within !== undefined && group === null) {
    // SQL equality never matches null, so null groups are scanned.
    const rows = await store.listAll({ max: 10000 });
    return rows
      .filter((row) => row.data[within] === null)
      .reduce((max, row) => Math.max(max, row.data["position"] as number), 0);
  }
  const [last] = await store.list({
    ...(within === undefined ? {} : { filter: { [within]: group } }),
    sort: { field: "position", direction: "desc" },
    limit: 1,
  });
  return (last?.data["position"] as number | undefined) ?? 0;
}

/** Fills server-owned fields of a record about to be created. */
export async function prepareCreate(
  declarations: CompiledDeclarations,
  input: Data,
  data: Data,
  store: Store,
  actor: EntityActor | undefined,
): Promise<void> {
  if (declarations.concurrency) data["revision"] = 0;
  if (declarations.archivable !== undefined) data["archived"] = false;
  if (declarations.ordered !== undefined && input["position"] === undefined) {
    const within = declarations.ordered.within;
    data["position"] =
      (await lastPosition(store, within, within === undefined ? undefined : data[within])) +
      POSITION_GAP;
  }
  if (declarations.history !== undefined) {
    const on = declarations.history.on;
    const [last] = await store.list({
      filter: { [on]: data[on] },
      sort: { field: "sequence", direction: "desc" },
      limit: 1,
    });
    data["sequence"] = ((last?.data["sequence"] as number | undefined) ?? 0) + 1;
    if (actor !== undefined) {
      data["authorId"] = actor.actorId;
      data["authorType"] = actor.actorType;
    }
  }
}

/** Returns the patch actually applied: bumps revision, applies state clears, regroups order. */
export async function prepareUpdate(
  declarations: CompiledDeclarations,
  current: EntityRecord<Data>,
  patch: Data,
  store: Store,
): Promise<Data> {
  const effective: Data = { ...patch };
  if (declarations.concurrency) effective["revision"] = (current.data["revision"] as number) + 1;
  const states = declarations.states;
  if (states !== undefined) {
    const next = effective[states.field];
    if (next !== undefined && next !== current.data[states.field])
      for (const [name, value] of states.clears[next as string] ?? [])
        if (!(name in patch)) effective[name] = value;
  }
  const within = declarations.ordered?.within;
  if (
    within !== undefined &&
    effective[within] !== undefined &&
    effective[within] !== current.data[within] &&
    effective["position"] === undefined
  )
    effective["position"] = (await lastPosition(store, within, effective[within])) + POSITION_GAP;
  return effective;
}

/** Moves a record before `beforeId` (or to the end) within its group, rebalancing if needed. */
export async function moveRecord(
  declarations: CompiledDeclarations,
  store: Store,
  current: EntityRecord<Data>,
  beforeId: string | null,
  group: unknown,
): Promise<EntityRecord<Data>> {
  const within = declarations.ordered?.within;
  const target =
    within === undefined ? undefined : group === undefined ? current.data[within] : group;
  const all = await store.listAll({
    ...(within === undefined || target === null ? {} : { filter: { [within]: target } }),
    sort: { field: "position", direction: "asc" },
    max: 10000,
  });
  let rows = all.filter(
    (row) => row.id !== current.id && (within === undefined || row.data[within] === target),
  );
  const regroup =
    within !== undefined && target !== current.data[within] ? { [within]: target } : {};
  if (beforeId === current.id) return current;
  const positionBefore = (): number | undefined => {
    if (beforeId === null)
      return ((rows.at(-1)?.data["position"] as number | undefined) ?? 0) + POSITION_GAP;
    const index = rows.findIndex((row) => row.id === beforeId);
    if (index < 0) throw new ValidationError("beforeId is not a record in the destination group");
    const next = rows[index]!.data["position"] as number;
    const previous =
      (rows[index - 1]?.data["position"] as number | undefined) ?? next - 2 * POSITION_GAP;
    const value = (previous + next) / 2;
    return value > previous && value < next ? value : undefined;
  };
  let position = positionBefore();
  if (position === undefined) {
    // Gaps are exhausted: spread the group out again, then place the record.
    const respaced: EntityRecord<Data>[] = [];
    for (const [index, row] of rows.entries())
      respaced.push(await store.update(row.id, { position: (index + 1) * POSITION_GAP * 2 }));
    rows = respaced;
    position = positionBefore()!;
  }
  return store.update(current.id, { ...regroup, position });
}

// ---------------------------------------------------------------------------------------------
// Vetoes (compiled to ordinary hooks)
// ---------------------------------------------------------------------------------------------

/** The part of a compiled entity the declaration hooks need. */
export interface DeclaredEntity {
  readonly target: string;
  readonly entityType: string;
  readonly declarations: CompiledDeclarations;
}

const veto = (message: string): never => {
  throw new HookVetoError(message);
};

const isEmpty = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

function describeRule(rule: Exclude<EntityAccessRule, "never">): string {
  const types = rule.actorType === undefined ? [] : ([] as ActorType[]).concat(rule.actorType);
  const who = types.length === 0 ? "callers" : types.map((type) => `${type}s`).join(" or ");
  return rule.role === undefined ? who : `${who} with the ${rule.role} role`;
}

/** A sentence for tool descriptions, or undefined when anyone may act. */
export function accessRuleText(rule: EntityAccessRule | undefined): string | undefined {
  if (rule === undefined) return undefined;
  if (rule === "never") return "Not allowed for any caller.";
  return `Only ${describeRule(rule)} may do this.`;
}

function allows(rule: EntityAccessRule | undefined, principal: Principal): boolean {
  if (rule === undefined) return true;
  if (rule === "never") return false;
  if (
    rule.actorType !== undefined &&
    !([] as ActorType[]).concat(rule.actorType).includes(principal.actorType)
  )
    return false;
  return rule.role === undefined || principal.roles.includes(rule.role);
}

function enforce(rule: EntityAccessRule | undefined, principal: Principal, action: string): void {
  if (allows(rule, principal)) return;
  veto(
    rule === "never"
      ? `${action} is not allowed.`
      : `${action} is limited to ${describeRule(rule as Exclude<EntityAccessRule, "never">)}.`,
  );
}

function label(target: string): string {
  return target.split(".").at(-1)!;
}

interface ResolvedReference extends CompiledReference {
  readonly source: DeclaredEntity;
  readonly referenced: DeclaredEntity;
}

/** Resolves every reference target. Throws at boot when a target is missing or ambiguous. */
export function resolveReferences(
  entities: readonly DeclaredEntity[],
): readonly ResolvedReference[] {
  const byTarget = new Map(entities.map((entity) => [entity.target, entity]));
  const typeCount = new Map<string, number>();
  for (const entity of entities)
    typeCount.set(entity.entityType, (typeCount.get(entity.entityType) ?? 0) + 1);
  const resolved: ResolvedReference[] = [];
  for (const source of entities)
    for (const reference of source.declarations.references) {
      const pluginId = source.target.split(".")[0]!;
      const name = reference.to.includes(".") ? reference.to : `${pluginId}.${reference.to}`;
      const referenced = byTarget.get(name);
      if (referenced === undefined)
        throw new DependencyError(
          `Entity ${source.target} field ${reference.field} references unknown entity ${reference.to}`,
        );
      if ((typeCount.get(referenced.entityType) ?? 0) > 1)
        throw new DependencyError(
          `Entity ${source.target} references ${referenced.target}, but more than one plugin declares an entity named ${referenced.entityType}`,
        );
      resolved.push({ ...reference, source, referenced });
    }
  return resolved;
}

export interface DeclarationHook {
  readonly key: string;
  readonly id: string;
  readonly handler: HookHandler;
}

const store = (ctx: KernelContext, entity: DeclaredEntity): Store =>
  ctx.entities[entity.entityType] as unknown as Store;

/** Records being deleted by a cascade, so history vetoes let the cascade through. */
const cascading = new WeakMap<KernelContext, Set<string>>();

async function checkReferences(
  ctx: KernelContext,
  references: readonly ResolvedReference[],
  data: Data,
  changed: (field: string) => boolean,
): Promise<void> {
  for (const reference of references) {
    const value = data[reference.field];
    const locks = reference.referenced.declarations.archivable?.locksChildren === true;
    if (!changed(reference.field) && !locks) continue;
    const ids = reference.many
      ? ((value as readonly string[] | undefined) ?? [])
      : value == null
        ? []
        : [value as string];
    if (reference.many && new Set(ids).size !== ids.length)
      veto(
        `${reference.field} lists the same ${label(reference.referenced.target)} more than once.`,
      );
    for (const id of ids) {
      let record: EntityRecord<Data>;
      try {
        record = await store(ctx, reference.referenced).get(id);
      } catch (error) {
        if (error instanceof NotFoundError)
          return veto(
            `${reference.field}: ${label(reference.referenced.target)} ${id} was not found in this organization.`,
          );
        throw error;
      }
      if (locks && record.data["archived"] === true)
        veto(
          `${label(reference.referenced.target)} ${id} is archived. Restore it before changing its ${label(reference.source.target)} records.`,
        );
    }
  }
}

function checkRequired(entity: DeclaredEntity, data: Data): void {
  const states = entity.declarations.states;
  if (states === undefined) return;
  const state = data[states.field] as string;
  const missing = (states.requires[state] ?? []).filter((name) => isEmpty(data[name]));
  if (missing.length > 0)
    veto(`A ${label(entity.target)} in state ${state} requires ${missing.join(", ")}.`);
}

/** Compiles every entity's declarations into hooks that run before plugin hooks. */
export function declarationHooks(entities: readonly DeclaredEntity[]): readonly DeclarationHook[] {
  const references = resolveReferences(entities);
  const hooks: DeclarationHook[] = [];
  const add = (entity: DeclaredEntity, phase: string, handler: HookHandler): void => {
    hooks.push({
      key: `${entity.target}.${phase}`,
      id: `embody.declarations.${entity.target}.${phase}`,
      handler,
    });
  };
  for (const entity of entities) {
    const declarations = entity.declarations;
    const name = label(entity.target);
    const outgoing = references.filter((reference) => reference.source === entity);
    const incoming = references.filter((reference) => reference.referenced === entity);
    const states = declarations.states;
    const needsCreate =
      outgoing.length > 0 || states !== undefined || declarations.policy.create !== undefined;
    const needsUpdate =
      outgoing.length > 0 ||
      states !== undefined ||
      declarations.policy.update !== undefined ||
      declarations.history !== undefined;
    const needsDelete =
      incoming.length > 0 ||
      declarations.policy.delete !== undefined ||
      declarations.history !== undefined;

    if (needsCreate)
      add(entity, "beforeCreate", async (payload, ctx) => {
        const { data } = payload as { readonly data: Data };
        enforce(declarations.policy.create, ctx.principal, `Creating a ${name}`);
        if (states !== undefined) {
          const state = data[states.field] as string;
          if (!states.initial.has(state))
            veto(
              `A ${name} cannot start in state ${state}. Allowed: ${[...states.initial].join(", ")}.`,
            );
          checkRequired(entity, data);
        }
        await checkReferences(ctx, outgoing, data, () => true);
      });

    if (needsUpdate)
      add(entity, "beforeUpdate", async (payload, ctx) => {
        const { current, patch } = payload as {
          readonly current: EntityRecord<Data>;
          readonly patch: Data;
        };
        if (declarations.history !== undefined) veto(`${name} records are append-only.`);
        enforce(declarations.policy.update, ctx.principal, `Changing a ${name}`);
        const merged = { ...current.data, ...patch };
        if (states !== undefined) {
          const from = current.data[states.field] as string;
          const to = merged[states.field] as string;
          if (from !== to) {
            if (!states.transitions.get(from)?.has(to)) {
              const allowed = [...(states.transitions.get(from) ?? [])];
              veto(
                `A ${name} cannot move from ${from} to ${to}. ${allowed.length ? `Allowed: ${allowed.join(", ")}.` : `${from} is final.`}`,
              );
            }
            enforce(
              declarations.policy.transition?.[to],
              ctx.principal,
              `Moving a ${name} to ${to}`,
            );
          }
          checkRequired(entity, merged);
        }
        await checkReferences(
          ctx,
          outgoing,
          merged,
          (field) =>
            field in patch && JSON.stringify(patch[field]) !== JSON.stringify(current.data[field]),
        );
      });

    if (needsDelete)
      add(entity, "beforeDelete", async (payload, ctx) => {
        const { current } = payload as { readonly current: EntityRecord<Data> };
        const cascade = cascading.get(ctx);
        if (cascade?.has(current.id) !== true) {
          if (declarations.history !== undefined) veto(`${name} records are append-only.`);
          enforce(declarations.policy.delete, ctx.principal, `Deleting a ${name}`);
        }
        for (const reference of incoming) {
          const source = store(ctx, reference.source);
          const sourceName = label(reference.source.target);
          const dependents = reference.many
            ? (await source.listAll({ max: 10000 })).filter((row) =>
                ((row.data[reference.field] as readonly string[] | undefined) ?? []).includes(
                  current.id,
                ),
              )
            : reference.onDelete === "restrict"
              ? await source.list({ filter: { [reference.field]: current.id }, limit: 1 })
              : await source.listAll({ filter: { [reference.field]: current.id }, max: 10000 });
          if (dependents.length === 0) continue;
          if (reference.onDelete === "restrict")
            veto(
              `This ${name} cannot be deleted while ${sourceName} records reference it through ${reference.field}.`,
            );
          for (const dependent of dependents) {
            if (reference.onDelete === "cascade") {
              const set = cascading.get(ctx) ?? new Set<string>();
              cascading.set(ctx, set.add(dependent.id));
              await source.delete(dependent.id);
            } else {
              await source.update(dependent.id, {
                [reference.field]: reference.many
                  ? (dependent.data[reference.field] as readonly string[]).filter(
                      (id) => id !== current.id,
                    )
                  : null,
              });
            }
          }
        }
      });
  }
  return hooks;
}

// ---------------------------------------------------------------------------------------------
// Helpers for hooks
// ---------------------------------------------------------------------------------------------

/**
 * Refuses a change that would create a cycle through `field` (a `ref` or `refs` field pointing
 * at the same entity), for example task dependencies or a parent hierarchy. Walks at most `max`
 * records and refuses when the graph is larger.
 */
export async function assertAcyclic(options: {
  /** Any entity store; only `get` is used. */
  readonly store: { get(id: string): Promise<{ readonly data: object }> };
  readonly id: string;
  readonly field: string;
  readonly next: string | readonly string[] | null | undefined;
  readonly max?: number;
}): Promise<void> {
  const source = options.store;
  const max = options.max ?? 1000;
  const pending = ([] as string[]).concat(options.next ?? []);
  const visited = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === options.id) veto(`${options.field} would create a cycle.`);
    if (visited.has(id)) continue;
    visited.add(id);
    if (visited.size > max)
      throw new ConflictError(`${options.field} graph exceeds ${max} records`);
    const record = await source.get(id);
    const value = (record.data as Readonly<Record<string, unknown>>)[options.field];
    pending.push(...([] as string[]).concat((value as string | string[] | null | undefined) ?? []));
  }
}
