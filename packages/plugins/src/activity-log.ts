import {
  z,
  type EmbodyPlugin,
  type EntityRecord,
  type EntityStoreAccessor,
  type HookHandler,
  type KernelContext,
} from "@embody/core";
import {
  attachingPlugin,
  attachTargets,
  internalWrites,
  veto,
  type AttachOptions,
} from "./attach.js";

export interface ActivityLogOptions extends AttachOptions {
  /** Field holding each target's display title, by target. Default: `title`, then `name`. */
  readonly titles?: Readonly<Record<string, string>>;
  /** Fields never listed as changed. `revision` and `position` are always ignored. */
  readonly ignore?: readonly string[];
}

type Data = Readonly<Record<string, unknown>>;
interface ActivityData {
  readonly target: string;
  readonly recordId: string;
  readonly change: "created" | "updated" | "deleted";
  readonly fields: readonly string[];
  readonly title: string | null;
}

/**
 * Records who changed what. One append-only `activity` entity: for every create, update and
 * delete of a target `plugin.entity` it stores the target, record ID, kind of change, changed
 * fields and the record's title, attributed to the caller. Entries are written only by the
 * plugin's own hooks, in the same transaction as the change; callers cannot add or edit them.
 * List a record's history with `activity.list` filtered by `recordId`.
 */
export function activityLog(options: ActivityLogOptions): EmbodyPlugin {
  const id = options.id ?? "activity";
  const targets = attachTargets("activityLog", options.on);
  const ignored = new Set(["revision", "position", ...(options.ignore ?? [])]);
  const internal = internalWrites();
  const titleOf = (target: string, data: Data): string | null => {
    const field = options.titles?.[target];
    const value = field === undefined ? (data["title"] ?? data["name"]) : data[field];
    return typeof value === "string" ? value.slice(0, 200) : null;
  };
  const record = (ctx: KernelContext, entry: ActivityData) =>
    internal.run(() =>
      (ctx.entities["activity"] as unknown as EntityStoreAccessor<ActivityData>).create(entry),
    );
  const hooks: Record<string, HookHandler> = {
    [`${id}.activity.beforeCreate`]: () => {
      if (!internal.active())
        veto("Activity is recorded automatically; it cannot be added by hand.");
    },
  };
  for (const { target } of targets) {
    hooks[`${target}.afterCreate`] = async (payload, ctx) => {
      const created = (payload as { readonly record: EntityRecord<Data> }).record;
      await record(ctx, {
        target,
        recordId: created.id,
        change: "created",
        fields: [],
        title: titleOf(target, created.data),
      });
    };
    hooks[`${target}.afterUpdate`] = async (payload, ctx) => {
      const { current, updated } = payload as {
        readonly current: EntityRecord<Data>;
        readonly updated: EntityRecord<Data>;
      };
      const fields = Object.keys({ ...current.data, ...updated.data })
        .filter((field) => !ignored.has(field))
        .filter(
          (field) => JSON.stringify(current.data[field]) !== JSON.stringify(updated.data[field]),
        )
        .sort();
      if (fields.length === 0) return;
      await record(ctx, {
        target,
        recordId: updated.id,
        change: "updated",
        fields,
        title: titleOf(target, updated.data),
      });
    };
    hooks[`${target}.afterDelete`] = async (payload, ctx) => {
      const deleted = (payload as { readonly deleted: EntityRecord<Data> }).deleted;
      await record(ctx, {
        target,
        recordId: deleted.id,
        change: "deleted",
        fields: [],
        title: titleOf(target, deleted.data),
      });
    };
  }
  return attachingPlugin({
    id,
    targets,
    entities: {
      activity: {
        description: `Who created, changed or deleted ${targets.map((item) => item.target).join(", ")} records. Append-only and written automatically.`,
        schema: z.object({
          target: z.enum(targets.map((item) => item.target) as [string, ...string[]]),
          recordId: z.uuid(),
          change: z.enum(["created", "updated", "deleted"]),
          fields: z.array(z.string().max(100)).max(200).default([]),
          title: z.string().max(200).nullable().default(null),
        }),
        display: { title: "title", subtitle: "change" },
        indexes: ["target"],
        history: { on: "recordId" },
      },
    },
    hooks,
  });
}
