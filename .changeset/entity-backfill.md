---
"@embody/core": minor
"@embody/cli": minor
---

Data migration for apps that adopt entity declarations over existing records. `Kernel.backfillEntities(orgId)` (and `backfillServerFields` for a single entity) gives records written before an entity declared `concurrency`, `archivable`, `ordered` or `history` the server-owned fields they lack: `revision` 0, `archived` false, author `system`, a `position` after the group's existing ones and a `sequence` after the parent's, both in creation order. It is idempotent, writes through the storage port without hooks or events, and is not run automatically. `embody migrate [config|dir] [--org <id>]` runs it against the app's own storage (`DATABASE_URL`, else its SQLite file) for one organization (`--org`, else `EMBODY_WORKSPACE_ID`, else `local`).
