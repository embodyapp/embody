# Updating a deployed app: versions, conversions and rollback

Where this stands: version numbers and release history are built ([RELEASES](./RELEASES.md#version-numbers), [CLI](./CLI.md)). Declaring conversions, refusing a deploy that needs one, and the staged conversion engine are built (this page). Running a conversion during a deploy, per-app snapshots and the two rollback options are **not built yet**; their design is recorded below so the next change builds to it.

## Decided (owner, 2026-12-07)

- Embody numbers versions (1, 2, 3…); authors never set them. A rollback gets a new number and records the version it restored. A failed deploy gets none.
- A release that renames or removes a field must declare a conversion for the stored records.
- Rollback after a conversion offers both options: **A. reverse conversion** (default; records written since the deploy are kept, converted back by the author's `down`) and **B. restore snapshot** (data back as it was just before the deploy; everything written since is lost, so the CLI states that and asks for confirmation). A release whose conversions have no `down` offers only B.

## Declaring a conversion

A conversion belongs to an entity and rewrites that entity's stored records. Add it in the same release that changes the shape; keep it afterwards (it is how the live release tells which conversions it has applied).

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

- `up` and `down` take a record's data and return its **complete** new data. They must be pure and deterministic: after a crash they can run again for the same record, and they must not call anything outside the function.
- Without a `down`, the release can only be undone by restoring the snapshot.
- Renaming a field is a removal plus an addition. Adding a field needs no conversion.

### What the deploy checks

`embody deploy` is refused (`CHECK_FAILED`, exit 8) when a release removes a property from an entity's schema and declares no conversion that the live release has not declared before. The message names the fields:

```text
CHECK_FAILED: Release readiness check failed. Renamed or removed without a conversion: app.card.title. Declare a conversion on the entity (conversions: [{ id, up, down }]) and deploy again.
The previous release (if any) keeps serving.
```

Data is untouched, the previous release keeps serving and no version number is used. The check runs after the build, on the schema in the built manifest, before anything is promoted. Changing a field's type is not detected yet.

## The conversion engine

[`EntityConversions`](../../packages/storage/src/conversion.ts) (`PostgresStorage.conversions`) converts one entity's records for one workspace while the previous release keeps serving them:

1. **`stage`** reads the live rows in batches, runs the chain of `up` (or `down`) functions and writes each converted copy next to the live rows under a reserved entity type no plugin can name (`$conv-stage:<run>`). Each batch commits together with its cursor, so a crash or failure resumes where it stopped. Staging reads only live rows, never its own output, so a record is converted once however often a batch is retried. **Live data is never half converted.** A failing conversion function surfaces as `ConversionError` with a fixed message (the author's error text is never exposed).
2. **`apply`** takes a short write lock on the entity table (`SHARE ROW EXCLUSIVE`, readers continue; 5-second lock timeout), converts records created or changed since they were staged (more than `maxChanges`, default 2,000, means "stage again, then retry" instead of holding the lock), replaces the live data of every record from its staged copy in one transaction and records the run as applied. Records written while staging ran are therefore never lost or left in the old shape. Applying twice is a no-op.
3. **`discard`** removes the staged copies after `apply`; **`abandon`** removes an unapplied run.

It uses only the app runtime's own database permissions (data tables and `LOCK TABLE`): no DDL, no migration, no new platform authority. Conversion functions run in the app's own process.

Limits: one write lock for the length of the final copy (milliseconds per thousand records; the statement timeout is raised to 120 s for that transaction); about 1 MB per converted record; per-workspace runs (hosted apps are single-workspace).

## Remaining design (not built)

1. **Running it in a deploy.** The candidate (new code) exposes a controller-authenticated `/_embody/convert` that runs `stage`/`apply` with the author's functions, because the code to run is in the new release. The controller drives it from the checking stage (one time-boxed batch per task, polled like the build) and calls `apply` as the last step before the promotion transaction, after `canPromote`. Staging happens while the old release serves, so an interrupted or failed conversion leaves the old release serving correct data, and a retry resumes. The checking stage limit has to grow for conversions with a lot of data.
2. **The switch.** `apply` and the route switch are two databases and cannot be one transaction. Between them (one controller step) the previous release can read converted records; if the promotion fails after `apply`, the deploy ends failed and the app needs `embody rollback` to a snapshot. Residual risk, to be documented with the deploy.
3. **Snapshots.** Before every deploy that has pending conversions, a per-app snapshot: a logical copy of the app database's tables into a snapshot schema (restore swaps schemas in one transaction; per-app, never the shared instance). Retention proposed: 30 days, like releases.
4. **Rollback.** Option A runs the active release's `down` conversions through the same engine (the active release's candidate holds the code), then promotes the rollback release. Option B restores the snapshot taken before the deploy, after a confirmation that names what is lost. Without `down` on every pending conversion only B is offered.
5. **Proof on a production app** (v1 → v2 → rollback) needs an owner-approved live run.

## Updating an app today

1. Change the code. If a field is renamed or removed, declare the conversion (above).
2. `embody deploy --app <name>`. The new release becomes the next version number; check with `embody apps status <name>` (active version) and `embody apps releases <name>` (history: version, release ID, time, who deployed, which version a rollback restored).
3. Roll back with `embody rollback <name> <version>` (see [CLI](./CLI.md)). Rollback switches code, never data ([RELEASES](./RELEASES.md#rollback-steps-45-m13d)); until the remaining design above is built it is only safe to a version whose data shape matches the current data, which is why a deploy that changes stored data shapes is not yet supported end to end.
4. Workflows with running instances: ship the changed workflow under a new definition version, or wait for or cancel the instances ([RELEASES](./RELEASES.md#workflow-versions-and-subscriptions-step-6-m13e)).
