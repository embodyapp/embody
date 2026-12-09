---
"@embody/core": minor
"@embody/storage": minor
"@embody/gateway": minor
"@embody/cloud-contracts": minor
"@embody/cli": minor
---

Entities can declare `conversions` (`id`, `up`, optional `down`) for records stored by earlier versions; the manifest lists them. A hosted deploy that removes or renames an entity field without a conversion the live release has not declared yet is refused with `CHECK_FAILED`, naming the fields (`error.detail`), and the CLI prints it. `@embody/storage` adds `PostgresStorage.conversions`: staged, resumable conversion of one entity's records that never leaves live data half converted, converts each record once, catches up with writes made meanwhile and applies in one transaction. Running conversions during a deploy, snapshots and the rollback options follow.
