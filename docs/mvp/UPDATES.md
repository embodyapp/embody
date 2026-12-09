# Updating a deployed app: versions, conversions and rollback

Everything here is built and tested locally (memory providers, real PostgreSQL, the packed CLI). What is **not yet proven** is the whole path on a production app (v1 → v2 → rollback on real Cloud Run and Cloud SQL): that needs an owner-approved live run ([Not yet proven](#not-yet-proven)).

## Decided (owner, 2026-12-07)

- Embody numbers versions (1, 2, 3…); authors never set them. A rollback gets a new number and records the version it restored. A failed deploy gets none.
- A release that renames or removes a field must declare a conversion for the stored records.
- Rollback after a conversion offers both options: **A. reverse conversion** (default; records written since the deploy are kept, converted back by the author's `down`) and **B. restore snapshot** (data back as it was just before the conversion; everything written since is lost, so it needs explicit confirmation). A release whose conversions have no `down` offers only B.
- Snapshots are kept 30 days, like releases (proposed in the card, applied here; change `SNAPSHOT_RETENTION_DAYS` to differ).

## Updating an app

1. Change the code. If an entity's field is renamed or removed, declare a conversion (below).
2. `embody deploy --app <name>`. The release becomes the next version number. Check with `embody apps status <name>` (active version) and `embody apps releases <name>` (version, release ID, time, who deployed, which version a rollback restored, `snapshot` when one exists).
3. Roll back with `embody rollback <name> <version>` ([CLI](./CLI.md)); see [Rolling back](#rolling-back).
4. Workflows with running instances: ship the changed workflow under a new definition version, or wait for or cancel the instances ([RELEASES](./RELEASES.md#workflow-versions-and-subscriptions-step-6-m13e)). A deploy that drops a version still in use is refused.

## Declaring a conversion

A conversion belongs to an entity and rewrites that entity's stored records. Add it in the same release that changes the shape and keep it afterwards (it is how the live release tells which conversions it has applied).

```ts
entities: {
  card: {
    schema: z.object({ name: z.string(), tags: z.array(z.string()) }),
    conversions: [
      {
        id: "title-to-name", // never reuse or change an ID; keep conversions in order
        up: ({ title, ...rest }) => ({ ...rest, name: title }),
        down: ({ name, ...rest }) => ({ ...rest, title: name }), // optional; enables rollback option A
      },
    ],
  },
},
```

- `up` and `down` take a record's data and return its **complete** new data. They must be pure and deterministic: after a crash they run again for the same record, and they must not call anything outside the function. They run in your app's own process, with your app's own database permissions.
- Renaming a field is a removal plus an addition. Adding a field needs no conversion. Changing a field's type is not detected.
- Without a `down`, the release can only be undone by restoring the snapshot.

### What a deploy does

`embody deploy` is refused (`CHECK_FAILED`, exit 8) when a release removes a property from an entity's schema and declares no conversion the live release has not declared before. The message names the fields, the previous release keeps serving, data is untouched and no version number is used:

```text
CHECK_FAILED: Release readiness check failed. Renamed or removed without a conversion: app.card.title. Declare a conversion on the entity (conversions: [{ id, up, down }]) and deploy again.
```

When the release declares new conversions:

1. **Stage (while the previous release serves).** The controller asks the new release's service (`/_embody/convert`, platform-only: it accepts the deployment controller's identity and nothing else) to convert the stored records in batches into staged copies next to the live rows. The previous release keeps reading and writing the live rows, which are never touched here, so a conversion that fails or is interrupted at any point leaves the previous release serving correct data, and a retry resumes without converting a record twice. A throwing conversion fails the deploy (`CHECK_FAILED`, "A conversion of `app.card` failed; the stored data was not changed"). Staging may take up to 90 minutes in total.
2. **Snapshot, catch up and swap (right before the switch).** Just before promoting, the controller takes the per-app snapshot, converts what was written since staging, and replaces the live data in one transaction under a short write lock (`SHARE ROW EXCLUSIVE`: readers continue, writers wait milliseconds to seconds). Records written while it ran are never lost or left in the old shape. If too much changed meanwhile it stages again and retries instead of holding the lock. The swap is refused when the app moved on (stale generation).
3. **Promote.** The usual transaction switches route and manifest; the release records its snapshot (`snapshot` in `apps releases`).

A deploy that fails or is cancelled purges its staged copies with its candidate.

## Rolling back

`embody rollback <name> <version>` (or a release ID). When nothing was converted since the target, only the code switches ([RELEASES](./RELEASES.md#rollback-steps-45-m13d)). When records were converted since the target:

| | A. Reverse conversion (default) | B. Restore snapshot |
|---|---|---|
| Command | `embody rollback app 1` (or `--reverse`) | `embody rollback app 1 --snapshot` |
| Needs | a `down` on every conversion since the target | a snapshot (30 days) |
| Records written since the deploy | **kept**, converted back | **lost** |
| Confirmation | none | `--confirm-data-loss`; without it the CLI prints what would be lost and sends nothing |

A reverses with the *live* release's `down` functions, in the live release's own service, using the same stage → catch up → swap sequence, then promotes the target on a fresh candidate. B restores the app's data (every table of its database, atomically; other apps are untouched) from the snapshot taken before the first conversion since the target, then promotes the target. Without a `down`, A is refused with a message pointing to B. Either way the rollback is a **new version** that names the one it restored. A snapshot that has expired fails the rollback with `ROLLBACK_INCOMPATIBLE` before anything else changes; the live release keeps serving.

## How it works

- **Declaration** (`@embody/core`): `EntityDefinition.conversions`; the manifest lists each as `{ id, reversible }` (never the code).
- **Refusal and planning** ([`conversion-policy.ts`](../../packages/gateway/src/conversion-policy.ts)): removed schema properties against the live release's manifest; pending conversions are the declared IDs the live release has not declared; a rollback's span is the live release's IDs the target lacks.
- **Engine** ([`EntityConversions`](../../packages/storage/src/conversion.ts), `PostgresStorage.conversions`): `stage` (batches, each committed with its cursor, reading only live rows), `apply` (lock, convert the delta, replace the live data in one transaction, record the run as applied so a replay is a no-op), `discard`, `abandon`, `purge`. Staged copies and run records are rows of the entity table under reserved entity types no plugin can name, so it needs **no schema migration and no new database permission**.
- **Endpoint** ([`createConversionRunner`](../../packages/host/src/conversion.ts)): resolves `plugin.entity` and the conversion IDs to the author's functions and answers counts and a fixed failure code, never the author's error text.
- **Controller** ([`ReleaseStages`](../../packages/gateway/src/release-stages.ts)): drives the endpoint through a `ConversionDriver` (Cloud Run ID token as the controller identity, `cloudRunConversionDriver`); the candidate gets `EMBODY_CONVERT_AUDIENCE` and `EMBODY_CONVERT_INVOKER_EMAIL` only when a driver is configured. Without a driver a release that needs a conversion is refused (`CONVERSIONS_UNAVAILABLE`).
- **Snapshots** (`AppDatabase.snapshot|restoreSnapshot|pruneSnapshots`, [`PostgresAppDatabase`](../../packages/gateway/src/app-database.ts)): a repeatable-read copy of every data table into a snapshot schema of the same app database (writers are not blocked), restored atomically (exclusive locks, truncate, insert parents first). Each snapshot schema carries its time; snapshots older than 30 days are dropped whenever the app next converts.

Limits and costs: about 1 MB per converted record; the swap holds the write lock for the copy of one entity (milliseconds per thousand records; statement timeout raised to 120 s for that transaction); a snapshot stores one more copy of the app's data in its own database on the shared instance for up to 30 days (apps with large data should expect the storage cost of that); one conversion run per entity and deployment.

## Residual risks

- **The swap and the switch are two databases.** Between the data swap and the promotion (one controller step) the previous release can read converted records. If the promotion fails after the swap, the deploy ends failed and the app needs `embody rollback` (option A, or B with the snapshot). The swap is refused up front when the app's generation already moved; two deployments racing past that check at the same instant is not excluded.
- **Records written after the snapshot and before a restore are lost** by definition of option B; the snapshot is taken as late as possible (just before the swap).
- **Hosted apps are single-workspace**; conversions run for the app's workspace only.
- Live candidates built before this change have no conversion endpoint; rolling back *from* one over a conversion is refused (it cannot have converted anything).

## Not yet proven

The proof on a production app (deploy v1 with data, deploy v2 with a conversion, roll back both ways) needs the live GCP suite and an owner-approved budget. Everything above is proven against real PostgreSQL with the app runtime role (`pnpm test:m13`) and over memory providers; the Cloud Run request path (ID tokens to `/_embody/convert`, the candidate environment) is covered by unit tests of the request shapes only. Candidates deployed by the live suite now also receive the two conversion variables; re-pin its environment cases when it is next run.
