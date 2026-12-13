import { ref, z, type EmbodyPlugin, type EntityDefinition } from "@embody/core";
import { attachedName, attachingPlugin, attachTargets, type AttachOptions } from "./attach.js";

/**
 * Checklists on records of other plugins. For each target `plugin.entity` it adds an ordered
 * `<entity>ChecklistItem` entity (`<entity>Id`, `text`, `done`) with a generated `move`, deleted
 * with its record.
 */
export function checklists(options: AttachOptions): EmbodyPlugin {
  const targets = attachTargets("checklists", options.on);
  const entities: Record<string, EntityDefinition> = {};
  for (const target of targets)
    entities[attachedName(target, "checklistItem")] = {
      description: `A checklist item on a ${target.entity}, in manual order.`,
      schema: z.object({
        [target.field]: ref(target.target, { onDelete: "cascade" }),
        text: z.string().trim().min(1).max(500),
        done: z.boolean().default(false),
      }),
      display: { title: "text" },
      ordered: { within: target.field },
    };
  return attachingPlugin({ id: options.id ?? "checklists", targets, entities });
}
