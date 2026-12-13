import {
  ref,
  z,
  type EmbodyPlugin,
  type EntityDefinition,
  type EntityStoreAccessor,
  type HookHandler,
} from "@embody/core";
import {
  attachedName,
  attachingPlugin,
  attachTargets,
  veto,
  type AttachOptions,
} from "./attach.js";

export const LABEL_COLORS = [
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "blue",
  "purple",
  "pink",
] as const;

/**
 * Labels for records of other plugins: one `label` entity (`name`, `color`) and, for each target
 * `plugin.entity`, an `<entity>Label` link (`<entity>Id`, `labelId`). A label is applied to a
 * record at most once; links go when either side is deleted. Filter links by `<entity>Id` or
 * `labelId` to list a record's labels or a label's records.
 */
export function labels(options: AttachOptions): EmbodyPlugin {
  const id = options.id ?? "labels";
  const targets = attachTargets("labels", options.on);
  const entities: Record<string, EntityDefinition> = {
    label: {
      description: "A named, coloured label that can be applied to records.",
      schema: z.object({
        name: z.string().trim().min(1).max(50),
        color: z.enum(LABEL_COLORS).default("gray"),
      }),
      display: { title: "name", subtitle: "color" },
      indexes: ["name"],
    },
  };
  const hooks: Record<string, HookHandler> = {
    [`${id}.label.beforeCreate`]: async (payload, ctx) => {
      const { data } = payload as { readonly data: { readonly name: string } };
      const store = ctx.entities["label"] as unknown as EntityStoreAccessor<{ name: string }>;
      if ((await store.list({ filter: { name: data.name }, limit: 1 })).length > 0)
        veto(`A label named ${data.name} already exists.`);
    },
  };
  for (const target of targets) {
    const name = attachedName(target, "label");
    entities[name] = {
      description: `Applies a label to a ${target.entity}. Each label applies to a ${target.entity} at most once.`,
      schema: z.object({
        [target.field]: ref(target.target, { onDelete: "cascade" }),
        labelId: ref("label", { onDelete: "cascade" }),
      }),
    };
    hooks[`${id}.${name}.beforeCreate`] = async (payload, ctx) => {
      const { data } = payload as { readonly data: Record<string, string> };
      const store = ctx.entities[name] as unknown as EntityStoreAccessor<Record<string, string>>;
      const existing = await store.list({
        filter: { [target.field]: data[target.field]!, labelId: data["labelId"]! },
        limit: 1,
      });
      if (existing.length > 0) veto(`That label is already on this ${target.entity}.`);
    };
    hooks[`${id}.${name}.beforeUpdate`] = () =>
      veto(`Label links cannot be changed; delete the link and add a new one.`);
  }
  return attachingPlugin({ id, targets, entities, hooks });
}
