import { z } from "zod";

import type {
  ActionDefinition,
  EntityDefinition,
  EntityListAllOptions,
  EntityListOptions,
  EntityRecord,
  EntityStoreAccessor,
  KernelContext,
} from "./contracts.js";
import {
  accessRuleText,
  compileDeclarations,
  moveRecord,
  prepareCreate,
  prepareUpdate,
  type CompiledDeclarations,
  type EntityActor,
} from "./declarations.js";
import { ConflictError, NotFoundError, ValidationError } from "./errors.js";
import { formatTarget } from "./target.js";
import type { WorkflowRepositoryPort } from "./workflows.js";

/** The portion of a storage transaction used by contextual entity stores. */
export interface EntityLifecycle {
  beforeCreate?(payload: unknown): Promise<void>;
  afterCreate?(payload: unknown): Promise<void>;
  beforeUpdate?(payload: unknown): Promise<void>;
  afterUpdate?(payload: unknown): Promise<void>;
  beforeDelete?(payload: unknown): Promise<void>;
  afterDelete?(payload: unknown): Promise<void>;
  publish?(eventName: string, payload: unknown): Promise<void>;
  /** The caller, used to attribute history records. */
  readonly actor?: EntityActor;
}

/** The outbox fields dead-letter controls read; never the payload. */
export interface DeadLetterRow {
  readonly id: string;
  readonly orgId: string;
  readonly eventName: string;
  readonly occurredAt: string;
  readonly attempts: number;
  readonly status: string;
  readonly lastError?: string;
}

export interface EntityTransaction {
  readonly entities: {
    create<TData>(
      orgId: string,
      entityType: string,
      input: { readonly data: TData },
    ): Promise<EntityRecord<TData>>;
    get<TData>(orgId: string, entityType: string, id: string): Promise<EntityRecord<TData> | null>;
    list<TData>(
      orgId: string,
      entityType: string,
      options?: {
        readonly filter?: Readonly<Record<string, unknown>>;
        readonly sort?: { readonly field: string; readonly direction: "asc" | "desc" };
        readonly limit?: number;
        readonly offset?: number;
      },
    ): Promise<readonly EntityRecord<TData>[]>;
    update<TData>(
      orgId: string,
      entityType: string,
      id: string,
      update: { readonly data: TData; readonly expectedUpdatedAt?: string },
    ): Promise<EntityRecord<TData> | null>;
    delete<TData>(
      orgId: string,
      entityType: string,
      id: string,
    ): Promise<EntityRecord<TData> | null>;
  };
  readonly outbox?: {
    enqueue(
      orgId: string,
      input: {
        readonly id?: string;
        readonly eventName: string;
        readonly payload: unknown;
        readonly occurredAt?: string;
        readonly correlationId?: string;
        readonly causationId?: string;
        readonly producerPluginId?: string;
        readonly schemaVersion?: string;
      },
    ): Promise<unknown>;
    /** M15 dead-letter resolution (see `@embody/storage` `OutboxRepository`). */
    list?(options?: {
      readonly status?: "dead_letter";
      readonly limit?: number;
    }): Promise<readonly DeadLetterRow[]>;
    retryDeadLetter?(id: string, now: string): Promise<DeadLetterRow | null>;
    purgeDeadLetter?(id: string): Promise<DeadLetterRow | null>;
  };
  readonly workflows?: WorkflowRepositoryPort;
  readonly inbox?: {
    reserve(eventId: string, handlerId: string): Promise<{ readonly state: string }>;
    complete(eventId: string, handlerId: string): Promise<void>;
    fail(eventId: string, handlerId: string, error: string): Promise<void>;
  };
  /** Runtime lifecycle supplied by the kernel; omitted for standalone stores. */
  readonly lifecycle?: EntityLifecycle;
}

export interface CompiledEntity<TData extends Record<string, unknown> = Record<string, unknown>> {
  readonly target: string;
  readonly entityType: string;
  readonly definition: EntityDefinition<z.ZodObject>;
  /** Normalized declarations, including the stored schema with server-owned fields. */
  readonly declarations: CompiledDeclarations;
  createStore(orgId: string, transaction: EntityTransaction): EntityStoreAccessor<TData>;
}

function validationFromZod(error: z.ZodError): ValidationError {
  return new ValidationError(
    "Entity data is invalid",
    error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
  );
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw validationFromZod(result.error);
}

function objectShape(schema: z.ZodType): Readonly<Record<string, z.ZodType>> | undefined {
  if (schema instanceof z.ZodObject) return schema.shape;
  const definition = schema._zod.def as { readonly type?: string; readonly innerType?: z.ZodType };
  if (
    definition.type === "optional" ||
    definition.type === "nullable" ||
    definition.type === "default"
  )
    return definition.innerType === undefined ? undefined : objectShape(definition.innerType);
  return undefined;
}

function validateFilter(
  filter: Readonly<Record<string, unknown>>,
  schema: z.ZodType,
  path: readonly string[] = [],
): void {
  const shape = objectShape(schema);
  if (shape === undefined)
    throw new ValidationError("Filter path is not declared", [
      { path, message: "Expected an object field" },
    ]);
  for (const [key, value] of Object.entries(filter)) {
    const field = shape[key];
    const fieldPath = [...path, key];
    if (field === undefined)
      throw new ValidationError("Filter path is not declared", [
        { path: fieldPath, message: "Unknown field" },
      ]);
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      validateFilter(value as Readonly<Record<string, unknown>>, field, fieldPath);
  }
}

function validateListOptions<TData extends Record<string, unknown>>(
  options: EntityListOptions<TData>,
  schema: z.ZodObject,
  defaultSort: EntityDefinition["defaultSort"],
): {
  readonly filter?: Readonly<Record<string, unknown>>;
  readonly sort?: { readonly field: string; readonly direction: "asc" | "desc" };
  readonly limit: number;
  readonly offset: number;
} {
  const filter = options.filter as Readonly<Record<string, unknown>> | undefined;
  if (filter !== undefined) validateFilter(filter, schema);
  const sort = options.sort ?? defaultSort;
  if (sort !== undefined && schema.shape[sort.field] === undefined)
    throw new ValidationError("Sort field is not declared", [
      { path: ["sort", "field"], message: "Unknown field" },
    ]);
  const limit = options.limit ?? 20;
  const offset = options.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new ValidationError("Limit must be an integer from 1 to 100", [
      { path: ["limit"], message: "Out of range" },
    ]);
  if (!Number.isInteger(offset) || offset < 0)
    throw new ValidationError("Offset must be a non-negative integer", [
      { path: ["offset"], message: "Out of range" },
    ]);
  return {
    ...(filter === undefined ? {} : { filter }),
    ...(sort === undefined ? {} : { sort }),
    limit,
    offset,
  };
}

class Store<TData extends Record<string, unknown>> implements EntityStoreAccessor<TData> {
  public constructor(
    private readonly entity: CompiledEntity<TData>,
    private readonly orgId: string,
    private readonly transaction: EntityTransaction,
  ) {}

  public async create(data: TData): Promise<EntityRecord<TData>> {
    const normalized = parse(this.entity.declarations.schema, data) as TData;
    await prepareCreate(
      this.entity.declarations,
      data,
      normalized,
      this,
      this.transaction.lifecycle?.actor,
    );
    await this.transaction.lifecycle?.beforeCreate?.({ data: normalized });
    const created = await this.transaction.entities.create(this.orgId, this.entity.entityType, {
      data: normalized,
    });
    await this.transaction.lifecycle?.afterCreate?.({ record: created });
    await this.transaction.lifecycle?.publish?.(`${this.entity.target}.created`, created);
    return created;
  }
  public async get(id: string): Promise<EntityRecord<TData>> {
    const record = await this.transaction.entities.get<TData>(
      this.orgId,
      this.entity.entityType,
      id,
    );
    if (record === null) throw new NotFoundError("Entity was not found");
    return record;
  }
  public async getMany(ids: readonly string[]): Promise<readonly EntityRecord<TData>[]> {
    return Promise.all(ids.map((id) => this.get(id)));
  }
  public async list(
    options: EntityListOptions<TData> = {},
  ): Promise<readonly EntityRecord<TData>[]> {
    return this.transaction.entities.list<TData>(
      this.orgId,
      this.entity.entityType,
      validateListOptions(
        options,
        this.entity.declarations.schema,
        this.entity.declarations.defaultSort,
      ),
    );
  }
  public async listAll(
    options: EntityListAllOptions<TData> = {},
  ): Promise<readonly EntityRecord<TData>[]> {
    const max = options.max ?? 1000;
    if (!Number.isInteger(max) || max < 1 || max > 10000)
      throw new ValidationError("max must be an integer from 1 to 10000", [
        { path: ["max"], message: "Out of range" },
      ]);
    const rows: EntityRecord<TData>[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = await this.list({
        ...(options.filter === undefined ? {} : { filter: options.filter }),
        ...(options.sort === undefined ? {} : { sort: options.sort }),
        limit: 100,
        offset,
      });
      rows.push(...page);
      if (rows.length > max)
        throw new ConflictError(
          `More than ${max} ${this.entity.entityType} records match; narrow the filter`,
        );
      if (page.length < 100) return rows;
    }
  }
  public async update(id: string, patch: Partial<TData>): Promise<EntityRecord<TData>> {
    const current = await this.get(id);
    const { effective, data } = await this.validateUpdate(current, patch);
    return this.applyUpdate(current, effective, data);
  }
  public async updateMany(
    updates: readonly { readonly id: string; readonly data: Partial<TData> }[],
  ): Promise<readonly EntityRecord<TData>[]> {
    if (updates.length === 0)
      throw new ValidationError("Bulk entity update must contain at least one item");
    if (new Set(updates.map(({ id }) => id)).size !== updates.length)
      throw new ValidationError("Bulk entity update IDs must be unique");

    // Resolve ownership/existence and validate every merged record before the first mutation.
    const current = await this.getMany(updates.map(({ id }) => id));
    const prepared: { effective: Partial<TData>; data: TData }[] = [];
    for (const [index, update] of updates.entries())
      prepared.push(await this.validateUpdate(current[index]!, update.data));
    const result: EntityRecord<TData>[] = [];
    for (let index = 0; index < updates.length; index++)
      result.push(
        await this.applyUpdate(current[index]!, prepared[index]!.effective, prepared[index]!.data),
      );
    return result;
  }
  private async validateUpdate(
    current: EntityRecord<TData>,
    patch: Partial<TData>,
  ): Promise<{ effective: Partial<TData>; data: TData }> {
    if (Object.keys(patch).length === 0)
      throw new ValidationError("Entity patch must not be empty");
    const effective = (await prepareUpdate(
      this.entity.declarations,
      current,
      patch,
      this,
    )) as Partial<TData>;
    return {
      effective,
      data: parse(this.entity.declarations.schema, { ...current.data, ...effective }) as TData,
    };
  }
  private async applyUpdate(
    current: EntityRecord<TData>,
    patch: Partial<TData>,
    data: TData,
  ): Promise<EntityRecord<TData>> {
    await this.transaction.lifecycle?.beforeUpdate?.({ current, patch });
    const updated = await this.transaction.entities.update<TData>(
      this.orgId,
      this.entity.entityType,
      current.id,
      { data, expectedUpdatedAt: current.updatedAt },
    );
    if (updated === null) throw new NotFoundError("Entity was not found");
    await this.transaction.lifecycle?.afterUpdate?.({ current, updated });
    await this.transaction.lifecycle?.publish?.(`${this.entity.target}.updated`, updated);
    return updated;
  }
  public async delete(id: string): Promise<EntityRecord<TData>> {
    const current = await this.get(id);
    await this.transaction.lifecycle?.beforeDelete?.({ current });
    const deleted = await this.transaction.entities.delete<TData>(
      this.orgId,
      this.entity.entityType,
      id,
    );
    if (deleted === null) throw new NotFoundError("Entity was not found");
    await this.transaction.lifecycle?.afterDelete?.({ deleted });
    await this.transaction.lifecycle?.publish?.(`${this.entity.target}.deleted`, deleted);
    return deleted;
  }
}

/** Generated actions for one entity, shared by the kernel and the manifest. */
export function generatedEntityActions(
  entity: CompiledEntity,
): Readonly<Record<string, ActionDefinition>> {
  const declarations = entity.declarations;
  const noun = entity.definition.description ?? entity.entityType;
  const id = z.uuid();
  const expectedRevision = declarations.concurrency
    ? { expectedRevision: z.number().int().nonnegative() }
    : {};
  const store = (context: KernelContext): EntityStoreAccessor => {
    const value = context.entities[entity.entityType];
    if (value === undefined)
      throw new ValidationError(`Entity store is unavailable: ${entity.target}`);
    return value;
  };
  const describe = (text: string, ...rules: (string | undefined)[]): string =>
    [text, ...rules.filter((rule) => rule !== undefined)].join(" ");
  const revisionText = declarations.concurrency
    ? "Pass the revision you last read as expectedRevision; if it changed, read again and retry."
    : undefined;
  const current = async (
    context: KernelContext,
    recordId: string,
    revision: number | undefined,
  ): Promise<EntityRecord> => {
    const record = await store(context).get(recordId);
    if (revision !== undefined && record.data["revision"] !== revision)
      throw new ConflictError(
        `This ${entity.entityType} changed since you read it (now revision ${String(record.data["revision"])}). Read it again and retry.`,
      );
    return record;
  };

  const actions: Record<string, ActionDefinition> = {
    create: {
      description: describe(
        `Create ${noun}`,
        accessRuleText(declarations.policy.create),
        declarations.states === undefined ||
          declarations.states.initial.size === declarations.states.values.length
          ? undefined
          : `New records start in ${[...declarations.states.initial].join(" or ")}.`,
      ),
      effect: "write",
      input: z.object({ data: declarations.createInput }),
      // After-hooks may change the record again (for example a counter); return what is stored.
      handler: async ({ data }, context) => {
        const created = await store(context).create(data);
        return store(context).get(created.id);
      },
    },
    get: {
      description: `Get ${noun}`,
      effect: "read",
      input: z.object({ id }),
      handler: ({ id: recordId }, context) => store(context).get(recordId),
    },
    list: {
      description: describe(
        `List ${noun}`,
        declarations.archivable === undefined
          ? undefined
          : "Archived records are hidden unless includeArchived is true.",
      ),
      effect: "read",
      input: z.object({
        filter: z.record(z.string(), z.unknown()).optional(),
        sort: z.object({ field: z.string(), direction: z.enum(["asc", "desc"]) }).optional(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
        ...(declarations.archivable === undefined
          ? {}
          : { includeArchived: z.boolean().default(false) }),
      }),
      handler: (input, context) => {
        const { includeArchived, filter, ...options } = input as {
          includeArchived?: boolean;
          filter?: Record<string, unknown>;
          sort?: { field: string; direction: "asc" | "desc" };
          limit: number;
          offset: number;
        };
        const hideArchived =
          declarations.archivable !== undefined &&
          includeArchived !== true &&
          filter?.["archived"] === undefined;
        const merged = hideArchived ? { ...filter, archived: false } : filter;
        return store(context).list({
          ...options,
          ...(merged === undefined ? {} : { filter: merged }),
        });
      },
    },
  };
  if (declarations.history === undefined) {
    actions["update"] = {
      description: describe(
        `Update ${noun}`,
        declarations.states === undefined
          ? undefined
          : `Change ${declarations.states.field} with transition.`,
        accessRuleText(declarations.policy.update),
        revisionText,
      ),
      // Identical patches still run hooks and publish events; no retry-safety claim.
      effect: "write",
      input: z.object({ id, data: declarations.patchInput, ...expectedRevision }),
      handler: async (input, context) => {
        const {
          id: recordId,
          data,
          expectedRevision: revision,
        } = input as {
          id: string;
          data: Record<string, unknown>;
          expectedRevision?: number;
        };
        await current(context, recordId, revision);
        await store(context).update(recordId, data);
        return store(context).get(recordId);
      },
    };
    if (declarations.policy.delete !== "never")
      actions["delete"] = {
        description: describe(`Delete ${noun}`, accessRuleText(declarations.policy.delete)),
        effect: "destructive",
        input: z.object({ id }),
        handler: ({ id: recordId }, context) => store(context).delete(recordId),
      };
  }

  const states = declarations.states;
  if (states !== undefined) {
    const requiredFields = [...new Set(Object.values(states.requires).flat())];
    const shape = declarations.patchInput.shape as Record<string, z.ZodType>;
    const transitionText = [...states.transitions.entries()]
      .map(([from, to]) => `${from} → ${to.size ? [...to].join(", ") : "(final)"}`)
      .join("; ");
    const requiredText = Object.entries(states.requires)
      .map(([state, names]) => `${state} requires ${names.join(", ")}`)
      .join("; ");
    actions["transition"] = {
      description: describe(
        `Move ${noun} to another ${states.field}. Allowed: ${transitionText}.`,
        requiredText ? `${requiredText}; pass them in data.` : undefined,
        revisionText,
      ),
      effect: "write",
      input: z.object({
        id,
        to: z.enum(states.values as [string, ...string[]]),
        ...expectedRevision,
        ...(requiredFields.length === 0
          ? {}
          : {
              data: z
                .object(Object.fromEntries(requiredFields.map((name) => [name, shape[name]!])))
                .strict()
                .optional(),
            }),
      }),
      handler: async (input, context) => {
        const {
          id: recordId,
          to,
          data,
          expectedRevision: revision,
        } = input as {
          id: string;
          to: string;
          data?: Record<string, unknown>;
          expectedRevision?: number;
        };
        const record = await current(context, recordId, revision);
        if (record.data[states.field] === to)
          throw new ConflictError(`This ${entity.entityType} is already ${to}`);
        await store(context).update(recordId, { ...data, [states.field]: to });
        return store(context).get(recordId);
      },
    };
  }

  const ordered = declarations.ordered;
  if (ordered !== undefined) {
    const within = ordered.within;
    actions["move"] = {
      description: describe(
        `Reorder ${noun}: place it before beforeId, or at the end when beforeId is null or omitted.`,
        within === undefined ? undefined : `Pass ${within} to move it to another group.`,
        revisionText,
      ),
      effect: "write",
      input: z.object({
        id,
        beforeId: z.uuid().nullable().default(null),
        ...expectedRevision,
        ...(within === undefined
          ? {}
          : { [within]: (declarations.patchInput.shape as Record<string, z.ZodType>)[within]! }),
      }),
      handler: async (input, context) => {
        const values = input as Record<string, unknown> & {
          id: string;
          beforeId: string | null;
          expectedRevision?: number;
        };
        const record = await current(context, values.id, values.expectedRevision);
        await moveRecord(
          declarations,
          store(context),
          record,
          values.beforeId,
          within === undefined ? undefined : values[within],
        );
        return store(context).get(values.id);
      },
    };
  }

  if (declarations.archivable !== undefined) {
    const toggle =
      (archived: boolean) =>
      async (input: unknown, context: KernelContext): Promise<EntityRecord> => {
        const { id: recordId, expectedRevision: revision } = input as {
          id: string;
          expectedRevision?: number;
        };
        const record = await current(context, recordId, revision);
        if (record.data["archived"] === archived)
          throw new ConflictError(
            `This ${entity.entityType} is already ${archived ? "archived" : "active"}`,
          );
        await store(context).update(recordId, { archived });
        return store(context).get(recordId);
      };
    actions["archive"] = {
      description: describe(
        `Archive ${noun}. Archived records stay readable and can be restored.`,
        declarations.archivable.locksChildren
          ? "Records that reference it cannot change while it is archived."
          : undefined,
        revisionText,
      ),
      effect: "write",
      input: z.object({ id, ...expectedRevision }),
      handler: toggle(true),
    };
    actions["restore"] = {
      description: describe(`Restore an archived ${noun}.`, revisionText),
      effect: "write",
      input: z.object({ id, ...expectedRevision }),
      handler: toggle(false),
    };
  }
  return actions;
}

export function compileEntity<TData extends Record<string, unknown>>(
  pluginId: string,
  entityType: string,
  definition: EntityDefinition<z.ZodObject>,
): CompiledEntity<TData> {
  const target = formatTarget([pluginId, entityType]);
  if (!(definition.schema instanceof z.ZodObject))
    throw new ValidationError(`Entity ${target} schema must be a Zod object`);
  for (const index of definition.indexes ?? [])
    if (definition.schema.shape[index] === undefined)
      throw new ValidationError(`Entity ${target} index is not a declared field: ${index}`);
  if (
    definition.defaultSort !== undefined &&
    definition.schema.shape[definition.defaultSort.field] === undefined
  )
    throw new ValidationError(
      `Entity ${target} default sort is not a declared field: ${definition.defaultSort.field}`,
    );
  const compiled: CompiledEntity<TData> = {
    target,
    entityType,
    definition,
    declarations: compileDeclarations(target, definition),
    createStore: (orgId, transaction) => new Store(compiled, orgId, transaction),
  };
  return compiled;
}

/** What {@link backfillServerFields} did for one entity. */
export interface BackfillCounts {
  readonly scanned: number;
  readonly updated: number;
}

const BACKFILL_MAX_RECORDS = 100_000;
const BACKFILL_POSITION_GAP = 1024;

/**
 * Gives records stored before an entity declared `concurrency`, `archivable`, `ordered` or
 * `history` the server-owned fields they lack: `revision` 0, `archived` false, an author of
 * `system`, a `position` after the group's existing ones and a `sequence` after the parent's,
 * both in creation order. Records that already have a field keep it, so it is idempotent. It
 * writes through the storage port directly: no hooks run and no events are published.
 */
export async function backfillServerFields(
  entity: CompiledEntity,
  orgId: string,
  transaction: EntityTransaction,
): Promise<BackfillCounts> {
  const declarations = entity.declarations;
  if (declarations.serverFields.length === 0) return { scanned: 0, updated: 0 };
  const rows: EntityRecord<Record<string, unknown>>[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await transaction.entities.list<Record<string, unknown>>(
      orgId,
      entity.entityType,
      { limit: 100, offset },
    );
    rows.push(...page);
    if (rows.length > BACKFILL_MAX_RECORDS)
      throw new ConflictError(
        `More than ${BACKFILL_MAX_RECORDS} ${entity.entityType} records; backfill in batches`,
      );
    if (page.length < 100) break;
  }
  rows.sort((a, b) =>
    a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1,
  );
  const group = (row: EntityRecord<Record<string, unknown>>, field: string | undefined) =>
    field === undefined ? "" : JSON.stringify(row.data[field] ?? null);
  const counters = (field: string, within: string | undefined, step: number) => {
    const highest = new Map<string, number>();
    for (const row of rows) {
      const value = row.data[field];
      if (typeof value === "number")
        highest.set(group(row, within), Math.max(highest.get(group(row, within)) ?? 0, value));
    }
    return (row: EntityRecord<Record<string, unknown>>): number => {
      const key = group(row, within);
      const next = (highest.get(key) ?? 0) + step;
      highest.set(key, next);
      return next;
    };
  };
  const nextPosition = counters("position", declarations.ordered?.within, BACKFILL_POSITION_GAP);
  const nextSequence = counters("sequence", declarations.history?.on, 1);
  let updated = 0;
  for (const row of rows) {
    const filled: Record<string, unknown> = {};
    for (const field of declarations.serverFields) {
      if (row.data[field] !== undefined) continue;
      if (field === "position") filled[field] = nextPosition(row);
      else if (field === "sequence") filled[field] = nextSequence(row);
      else {
        const fieldSchema = declarations.schema.shape[field] as z.ZodType | undefined;
        const result = fieldSchema?.safeParse(undefined);
        if (result?.success) filled[field] = result.data;
      }
    }
    if (Object.keys(filled).length === 0) continue;
    const saved = await transaction.entities.update<Record<string, unknown>>(
      orgId,
      entity.entityType,
      row.id,
      { data: { ...row.data, ...filled }, expectedUpdatedAt: row.updatedAt },
    );
    if (saved === null)
      throw new ConflictError(`${entity.entityType} ${row.id} changed during the backfill`);
    updated += 1;
  }
  return { scanned: rows.length, updated };
}
