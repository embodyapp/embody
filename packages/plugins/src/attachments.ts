import { ref, z, type EmbodyPlugin, type EntityDefinition } from "@embody/core";
import { attachedName, attachingPlugin, attachTargets, type AttachOptions } from "./attach.js";

const webUrl = z
  .url()
  .max(2_048)
  .refine((value) => /^https?:$/.test(new URL(value).protocol), "Links must use http or https");

/**
 * Links attached to records of other plugins. For each target `plugin.entity` it adds an
 * `<entity>Attachment` entity (`<entity>Id`, `title`, `url`), deleted with its record.
 */
export function attachments(options: AttachOptions): EmbodyPlugin {
  const targets = attachTargets("attachments", options.on);
  const entities: Record<string, EntityDefinition> = {};
  for (const target of targets)
    entities[attachedName(target, "attachment")] = {
      description: `A link attached to a ${target.entity}.`,
      schema: z.object({
        [target.field]: ref(target.target, { onDelete: "cascade" }),
        title: z.string().trim().min(1).max(200),
        url: webUrl,
      }),
      display: { title: "title", subtitle: "url" },
    };
  return attachingPlugin({ id: options.id ?? "attachments", targets, entities });
}
