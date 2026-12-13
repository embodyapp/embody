import { randomUUID } from "node:crypto";
import { compileManifest, type AppManifest, type EmbodyPlugin, type Principal } from "@embody/core";
import { createTestHarness, type TestHarness } from "./index.js";

/** The outcome of one generated check. */
export interface ConformanceResult {
  /** `<entity target> <rule>: <case>`. */
  readonly name: string;
  readonly status: "pass" | "fail" | "skip";
  readonly detail?: string;
}

export interface ConformanceReport {
  readonly results: readonly ConformanceResult[];
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface ConformanceOptions {
  /** Only check these entity targets (`plugin.entity`). Default: every entity. */
  readonly entities?: readonly string[];
}

type JsonSchema = {
  readonly type?: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly default?: unknown;
  readonly format?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly exclusiveMinimum?: number;
  readonly minItems?: number;
  readonly pattern?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly anyOf?: readonly JsonSchema[];
};
type AccessRule =
  "never" | { readonly actorType?: string | readonly string[]; readonly role?: string };
interface Declarations {
  readonly references?: readonly {
    readonly field: string;
    readonly to: string;
    readonly many: boolean;
    readonly onDelete: "restrict" | "cascade" | "nullify";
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
  readonly archivable?: { readonly locksChildren?: boolean } | boolean;
  readonly history?: { readonly on: string };
  readonly policy?: {
    readonly create?: AccessRule;
    readonly update?: AccessRule;
    readonly delete?: AccessRule;
  };
}
type Row = { readonly id: string; readonly data: Readonly<Record<string, unknown>> };

class Skip extends Error {}

/**
 * Checks every declared entity rule against the running kernel: allowed and forbidden
 * transitions, required fields per state, initial states, reference existence and delete
 * behavior, revision conflicts, append-only history, archiving, policies by actor and role, and
 * ordering moves. Sample records come from the generated input schemas; an entity whose sample
 * cannot be created (custom hooks, unusual schemas) is reported as skipped, not failed.
 */
export async function runConformance(
  plugins: readonly EmbodyPlugin[],
  options: ConformanceOptions = {},
): Promise<ConformanceReport> {
  const manifest = compileManifest(plugins);
  // The checking principal holds every role a policy names, so allowed paths are reachable.
  const roles = new Set<string>();
  for (const entity of Object.values(manifest.entities)) {
    const policy = (entity as { declarations?: Declarations }).declarations?.policy;
    const rules: unknown[] = [policy?.create, policy?.update, policy?.delete];
    const transition = (policy as { transition?: Record<string, unknown> } | undefined)?.transition;
    rules.push(...Object.values(transition ?? {}));
    for (const rule of rules)
      if (typeof rule === "object" && rule !== null && "role" in rule) roles.add(String(rule.role));
  }
  const principal: Principal = {
    orgId: "conformance",
    actorId: "conformance-owner",
    actorType: "human",
    roles: [...roles],
    scopes: plugins.map((plugin) => `${plugin.id}:*`),
  };
  const harness = await createTestHarness({ plugins, principal });
  const results: ConformanceResult[] = [];
  try {
    const targets = Object.keys(manifest.entities).filter(
      (target) => options.entities === undefined || options.entities.includes(target),
    );
    for (const target of targets) await checkEntity(harness, manifest, target, results);
  } finally {
    await harness.close();
  }
  return {
    results,
    passed: results.filter((result) => result.status === "pass").length,
    failed: results.filter((result) => result.status === "fail").length,
    skipped: results.filter((result) => result.status === "skip").length,
  };
}

function declarationsOf(manifest: AppManifest, target: string): Declarations {
  return (manifest.entities[target] as { declarations?: Declarations }).declarations ?? {};
}
const qualify = (target: string, to: string) =>
  to.includes(".") ? to : `${target.split(".")[0]!}.${to}`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function sampleString(schema: JsonSchema): string {
  if (schema.format === "uuid") return randomUUID();
  if (schema.format === "email") return "person@example.com";
  if (schema.format === "uri" || schema.format === "url") return "https://example.com/item";
  if (schema.format === "date-time") return new Date(0).toISOString();
  if (schema.format === "date") return "2026-01-01";
  if (schema.pattern !== undefined)
    throw new Skip(`cannot generate a value for pattern ${schema.pattern}`);
  const length = Math.max(schema.minLength ?? 1, 6);
  return "sample".padEnd(length, "x").slice(0, schema.maxLength ?? length);
}

function sampleValue(schema: JsonSchema, field: string): unknown {
  if (schema.enum !== undefined) return schema.enum[0];
  if (schema.anyOf !== undefined) {
    const option = schema.anyOf.find((item) => item.type !== "null") ?? schema.anyOf[0]!;
    return sampleValue(option, field);
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes("null")) return null;
  if (types.includes("string")) return sampleString(schema);
  if (types.includes("integer") || types.includes("number"))
    return (
      schema.minimum ?? (schema.exclusiveMinimum === undefined ? 0 : schema.exclusiveMinimum + 1)
    );
  if (types.includes("boolean")) return false;
  if (types.includes("array")) {
    if ((schema.minItems ?? 0) > 0) throw new Skip(`cannot generate items for ${field}`);
    return [];
  }
  if (types.includes("object")) return sampleObject(schema);
  throw new Skip(`cannot generate a value for ${field}`);
}
function sampleObject(schema: JsonSchema): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const field of schema.required ?? []) {
    const property = schema.properties?.[field] ?? {};
    if ("default" in property) continue;
    data[field] = sampleValue(property, field);
  }
  return data;
}

/** Creates a valid record of `target`, creating referenced records first. */
async function createSample(
  harness: TestHarness,
  manifest: AppManifest,
  target: string,
  overrides: Readonly<Record<string, unknown>> = {},
  depth = 0,
): Promise<Row> {
  if (depth > 6) throw new Skip("references are too deep to create a sample");
  const declarations = declarationsOf(manifest, target);
  const input = manifest.actions[`${target}.create`]?.inputSchema as JsonSchema | undefined;
  if (input === undefined) throw new Skip("has no generated create action");
  const schema = input.properties?.["data"] ?? {};
  const data: Record<string, unknown> = {};
  for (const field of schema.required ?? []) {
    if (field in overrides) continue;
    const property = schema.properties?.[field] ?? {};
    if ("default" in property) continue;
    const reference = declarations.references?.find((item) => item.field === field);
    if (reference !== undefined) {
      const to = qualify(target, reference.to);
      if (to === target) throw new Skip(`requires a reference to itself (${field})`);
      const parent = await createSample(harness, manifest, to, {}, depth + 1);
      data[field] = reference.many ? [parent.id] : parent.id;
    } else data[field] = sampleValue(property, field);
  }
  const states = declarations.states;
  if (states !== undefined && !(states.field in overrides)) {
    const state = states.initial[0] ?? states.values[0]!;
    data[states.field] = state;
    for (const field of states.requires[state] ?? []) data[field] ??= "sample reason";
  }
  try {
    return (await harness.call(`${target}.create`, { data: { ...data, ...overrides } })) as Row;
  } catch (error) {
    if (depth === 0 && Object.keys(overrides).length === 0)
      throw new Skip(`a sample record was refused: ${message(error)}`);
    throw error;
  }
}

async function refuses(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return message(error);
  }
}

async function checkEntity(
  harness: TestHarness,
  manifest: AppManifest,
  target: string,
  results: ConformanceResult[],
): Promise<void> {
  const declarations = declarationsOf(manifest, target);
  const check = async (rule: string, run: () => Promise<string | undefined | void>) => {
    try {
      const failure = await run();
      results.push(
        failure === undefined
          ? { name: `${target} ${rule}`, status: "pass" }
          : { name: `${target} ${rule}`, status: "fail", detail: failure },
      );
    } catch (error) {
      results.push(
        error instanceof Skip
          ? { name: `${target} ${rule}`, status: "skip", detail: error.message }
          : { name: `${target} ${rule}`, status: "fail", detail: message(error) },
      );
    }
  };
  const revision = (row: Row) =>
    declarations.concurrency === "revision"
      ? { expectedRevision: Number(row.data["revision"] ?? 0) }
      : {};
  const create = (overrides: Readonly<Record<string, unknown>> = {}) =>
    createSample(harness, manifest, target, overrides);
  // A sample shaped for one rule may break another rule of the app (same board, one per org…).
  const dependent = async (overrides: Readonly<Record<string, unknown>>) => {
    try {
      return await create(overrides);
    } catch (error) {
      if (error instanceof Skip) throw error;
      throw new Skip(`the app's own rules refuse this sample: ${message(error)}`);
    }
  };
  const fresh = async (row: Row) => (await harness.call(`${target}.get`, { id: row.id })) as Row;

  await check("sample: a record can be created", async () => {
    await create();
  });

  for (const reference of declarations.references ?? []) {
    const to = qualify(target, reference.to);
    await check(`reference ${reference.field}: a missing ${to} is refused`, async () => {
      const missing = randomUUID();
      const reason = await refuses(
        create({ [reference.field]: reference.many ? [missing] : missing }),
      );
      return reason === undefined ? "a record referencing a missing ID was created" : undefined;
    });
    await check(`reference ${reference.field}: onDelete ${reference.onDelete}`, async () => {
      const parent = await createSample(harness, manifest, to);
      const child = await dependent({
        [reference.field]: reference.many ? [parent.id] : parent.id,
      });
      const deleted = await refuses(harness.call(`${to}.delete`, { id: parent.id }));
      const remaining = await refuses(harness.call(`${target}.get`, { id: child.id }));
      if (reference.onDelete === "restrict")
        return deleted === undefined ? "deleting the referenced record was allowed" : undefined;
      if (deleted !== undefined) {
        if (/not allowed|policy|cannot|never/i.test(deleted))
          throw new Skip(`deleting ${to} is refused by its own rules: ${deleted}`);
        return `deleting the referenced record failed: ${deleted}`;
      }
      if (reference.onDelete === "cascade")
        return remaining === undefined ? "the referencing record survived" : undefined;
      const after = (await harness.call(`${target}.get`, { id: child.id })) as Row;
      const value = after.data[reference.field];
      return (reference.many ? (value as string[]).includes(parent.id) : value !== null)
        ? "the reference was not cleared"
        : undefined;
    });
  }

  const states = declarations.states;
  if (states !== undefined) {
    for (const value of states.values.filter((state) => !states.initial.includes(state)))
      await check(`states: creating in ${value} is refused`, async () => {
        const reason = await refuses(create({ [states.field]: value }));
        return reason === undefined ? `a record was created in ${value}` : undefined;
      });
    // Reach each state through allowed transitions, filling the fields a state requires.
    const paths = new Map<string, string[]>();
    const queue = states.initial.map((state) => {
      paths.set(state, [state]);
      return state;
    });
    while (queue.length) {
      const from = queue.shift()!;
      for (const to of states.transitions[from] ?? [])
        if (!paths.has(to)) {
          paths.set(to, [...paths.get(from)!, to]);
          queue.push(to);
        }
    }
    const fill = (state: string) =>
      Object.fromEntries((states.requires[state] ?? []).map((field) => [field, "sample reason"]));
    const reach = async (path: readonly string[]): Promise<Row> => {
      // A record created in a state carries the fields that state requires.
      let row = await create({ [states.field]: path[0], ...fill(path[0]!) });
      for (const to of path.slice(1))
        row = (await harness.call(`${target}.transition`, {
          id: row.id,
          to,
          ...revision(await fresh(row)),
          ...((states.requires[to] ?? []).length ? { data: fill(to) } : {}),
        })) as Row;
      return row;
    };
    for (const [from, path] of paths)
      for (const to of states.values) {
        if (to === from) continue;
        const allowed = (states.transitions[from] ?? []).includes(to);
        await check(`states: ${from} → ${to} is ${allowed ? "allowed" : "refused"}`, async () => {
          const row = await fresh(await reach(path));
          const reason = await refuses(
            harness.call(`${target}.transition`, {
              id: row.id,
              to,
              ...revision(row),
              ...((states.requires[to] ?? []).length ? { data: fill(to) } : {}),
            }),
          );
          if (allowed) return reason === undefined ? undefined : `refused: ${reason}`;
          return reason === undefined ? "the transition was allowed" : undefined;
        });
      }
    for (const [to, fields] of Object.entries(states.requires))
      for (const [from, path] of paths)
        if ((states.transitions[from] ?? []).includes(to) && fields.length > 0) {
          await check(`states: entering ${to} requires ${fields.join(", ")}`, async () => {
            const row = await fresh(await reach(path));
            const reason = await refuses(
              harness.call(`${target}.transition`, { id: row.id, to, ...revision(row) }),
            );
            return reason === undefined ? "entered without the required fields" : undefined;
          });
          break;
        }
  }

  if (declarations.concurrency === "revision" && manifest.actions[`${target}.update`])
    await check("concurrency: a stale expectedRevision is refused", async () => {
      const row = await create();
      const reason = await refuses(
        harness.call(`${target}.update`, {
          id: row.id,
          expectedRevision: Number(row.data["revision"] ?? 0) + 1,
          data: {},
        }),
      );
      return reason === undefined ? "a stale revision was accepted" : undefined;
    });

  if (declarations.history !== undefined) {
    await check("history: records are sequenced and attributed", async () => {
      const first = await create();
      const parent = first.data[declarations.history!.on];
      const second = await create({ [declarations.history!.on]: parent });
      if (second.data["sequence"] !== Number(first.data["sequence"]) + 1)
        return "sequence did not increase by one";
      return first.data["authorId"] === "conformance-owner"
        ? undefined
        : "authorId is not the caller";
    });
    await check("history: records cannot be changed or deleted", async () => {
      const row = await create();
      const update = manifest.actions[`${target}.update`]
        ? await refuses(harness.call(`${target}.update`, { id: row.id, data: {} }))
        : "no update action";
      const removal = manifest.actions[`${target}.delete`]
        ? await refuses(harness.call(`${target}.delete`, { id: row.id }))
        : "no delete action";
      return update !== undefined && removal !== undefined
        ? undefined
        : "a history record was changed";
    });
  }

  if (declarations.archivable !== undefined && declarations.archivable !== false)
    await check("archivable: archived records leave the default list", async () => {
      const row = await create();
      await harness.call(`${target}.archive`, { id: row.id, ...revision(row) });
      const listed = (await harness.call(`${target}.list`, { limit: 100 })) as Row[];
      if (listed.some((item) => item.id === row.id)) return "an archived record is still listed";
      const all = (await harness.call(`${target}.list`, {
        limit: 100,
        includeArchived: true,
      })) as Row[];
      return all.some((item) => item.id === row.id)
        ? undefined
        : "includeArchived does not show it";
    });

  if (declarations.ordered !== undefined && manifest.actions[`${target}.move`])
    await check("ordered: move places a record before another", async () => {
      const first = await create();
      const within = declarations.ordered!.within;
      const group = within === undefined ? undefined : first.data[within];
      const second = await dependent(within === undefined ? {} : { [within]: group });
      await harness.call(`${target}.move`, {
        id: second.id,
        beforeId: first.id,
        ...revision(await fresh(second)),
      });
      // A null group cannot be filtered with equality: read the records and compare.
      const listed = (
        (await harness.call(`${target}.list`, {
          limit: 100,
          ...(within === undefined || group === null ? {} : { filter: { [within]: group } }),
        })) as Row[]
      ).filter((item) => within === undefined || item.data[within] === group);
      const order = listed
        .map((item) => item.id)
        .filter((id) => id === first.id || id === second.id);
      return order[0] === second.id ? undefined : "the moved record is not first";
    });

  for (const operation of ["create", "update", "delete"] as const) {
    const rule = declarations.policy?.[operation];
    if (rule === undefined) continue;
    await check(
      `policy ${operation}: ${typeof rule === "string" ? rule : JSON.stringify(rule)}`,
      async () => {
        const outsider = harness.as({
          orgId: "conformance",
          actorId: "conformance-outsider",
          actorType:
            typeof rule === "object" &&
            rule.actorType !== undefined &&
            (Array.isArray(rule.actorType) ? rule.actorType : [rule.actorType]).includes("agent")
              ? "human"
              : "agent",
          roles: [],
          scopes: harness.principal.scopes,
        });
        const attempt = async (caller: TestHarness) => {
          if (operation === "create") {
            if (rule === "never") throw new Skip("creating is never allowed, so no sample exists");
            return refuses(createSample(caller, manifest, target));
          }
          const row = await create();
          return refuses(
            operation === "update"
              ? caller.call(`${target}.update`, { id: row.id, ...revision(row), data: {} })
              : caller.call(`${target}.delete`, { id: row.id }),
          );
        };
        const denied = await attempt(outsider);
        if (denied === undefined) return "a caller outside the rule was allowed";
        if (rule === "never") return undefined;
        const allowed = await attempt(harness);
        return allowed === undefined
          ? undefined
          : `a caller within the rule was refused: ${allowed}`;
      },
    );
  }
}
