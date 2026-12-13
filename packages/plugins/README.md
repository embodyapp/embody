# @embody/plugins

First-party plugins that attach to other plugins' entities. Each one is built only from declarative entities (references, history, ordering) and ordinary hooks.

```ts
import { defineApp } from "embody";
import { activityLog, comments, labels, preferences } from "embody/plugins";

export default defineApp({
  plugins: [
    tracker,
    comments({ on: ["tracker.card"] }),
    activityLog({ on: ["tracker.card", "tracker.list"] }),
    labels({ on: ["tracker.card"] }),
    preferences(),
  ],
});
```

| Plugin | Adds | Rules |
| --- | --- | --- |
| `comments({ on })` | `<entity>Comment` per target (`<entity>Id`, `body`) | Append-only history: author and order set by the server; deleted with the record |
| `activityLog({ on })` | `activity` (`target`, `recordId`, `change`, `fields`, `title`) | Written by hooks in the same transaction as each create, update and delete; callers cannot add entries |
| `preferences()` | `preference` plus `preferences.get`, `set`, `remove`, `list` | Always the caller's own settings; generated writes are refused |
| `labels({ on })` | `label` (`name`, `color`) and `<entity>Label` links | Unique label names; a label applies to a record once; links go with either side |
| `attachments({ on })` | `<entity>Attachment` (`<entity>Id`, `title`, `url`) | http and https links only; deleted with the record |
| `checklists({ on })` | `<entity>ChecklistItem` (`<entity>Id`, `text`, `done`) | Manual order within the record, with a generated `move` |

`on` lists `plugin.entity` targets; the plugin depends on their plugins. Pass `id` to use the same plugin twice. Attachments show in the manifest as references from the added entities to their targets.

Licensed under the [Elastic License 2.0](./LICENSE).
