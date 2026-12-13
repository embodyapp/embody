import { ref, z, type EmbodyPlugin, type EntityDefinition } from "@embody/core";
import { attachedName, attachingPlugin, attachTargets, type AttachOptions } from "./attach.js";

/**
 * Comments on records of other plugins. For each target `plugin.entity` it adds an append-only
 * `<entity>Comment` entity (`<entity>Id`, `body`): authors and order are set by the server,
 * comments cannot be edited or deleted, and they are deleted with their record.
 *
 * ```ts
 * plugins: [tracker, comments({ on: ["tracker.card"] })]
 * ```
 */
export function comments(options: AttachOptions & { readonly maxLength?: number }): EmbodyPlugin {
  const targets = attachTargets("comments", options.on);
  const entities: Record<string, EntityDefinition> = {};
  for (const target of targets)
    entities[attachedName(target, "comment")] = {
      description: `A comment on a ${target.entity}. Append-only: comments cannot be edited or deleted.`,
      schema: z.object({
        [target.field]: ref(target.target, { onDelete: "cascade" }),
        body: z
          .string()
          .trim()
          .min(1)
          .max(options.maxLength ?? 10_000),
      }),
      display: { title: "body" },
      history: { on: target.field },
    };
  return attachingPlugin({ id: options.id ?? "comments", targets, entities });
}
