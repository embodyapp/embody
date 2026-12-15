# Declarative apps: developer experience plan

**Status: framework implemented (D2–D7); app migrations in review.** Each section below records what shipped and its limits. Written against `main` at `d1bf54e`, using the Kanban and CRM apps in the `embody-apps` repository as evidence. The app migrations are open as `embody-apps` #12 (Admin), #13 (Kanban) and #14 (CRM); none is merged or deployed.

**Related:** [Spec 02](../specs/02-plugin-microkernel-spi.md), [Spec 03](../specs/03-dynamic-entity-engine.md), [Spec 07](../specs/07-developer-tooling-testing.md), [ADR 0005](../adr/0005-generative-ui-presentation.md), [Mechanical safety guide](../guides/04-mechanical-safety-guardrails.md).

---

## 1. Goal

**An Embody app is its plugin declarations and nothing else.** A developer declares entities, their rules, the views humans need and the few actions that hold real domain logic. Everything else (host startup, UI, bundling, local gateway, validation boilerplate, framework conformance tests) comes from Embody.

Any non-domain code an app has to write is a framework gap. The app should not work around it; it should be reported and closed in Embody.

### 1.1 Success measure

**Non-declarative lines per app:** custom action handlers, hooks, custom views, scripts and glue, excluding entity schemas and declarative configuration. Embody reports this number (§8) and every reference app has a budget.

| App | Today (approx.) | Target |
| --- | --- | --- |
| Kanban | ~2,510 lines outside tests: ~890 domain + ~1,360 UI and CSS + ~260 glue and scripts, plus ~920 test lines | ~150 lines, almost all entity declarations |
| CRM | ~1,070 lines outside tests: ~410 domain + ~590 UI and CSS + ~70 glue, plus ~340 test lines | ~120 lines |

The targets are estimates. Milestone D1 (§10) checks them by rewriting Kanban against the proposed API before any framework work is merged.

**Measured with `embody check`** (non-declarative lines, tests excluded), from the open migration pull requests in `embody-apps`:

| App | Before | After | Budget | Pull request | Notes |
| --- | --- | --- | --- | --- | --- |
| CRM | 827 | 361 | 361 | #14 (open) | 153 domain code plus 208 for the hosting-sales workbench view, which stays because an integration test asserts its resource URI and tool names. Without it the CRM would be 153; the 120-line target is not met |
| Kanban | 1,146 (after the D2 and dead-code pull requests #10 and #11) | 1,037 | 1,040 | #13 (open) | The gain came from counting browser test support as tests. D4 plugins and the D5 collection view are not adopted: they would rename live MCP actions and change stored shapes, and D5 would drop drag and drop, the card dialog, filters and alternate views |
| Admin | 6,493 | 6,487 | none yet | #12 (open) | Adopts the `embody` package and `embody test` and `embody check`. Its entities are server-owned (deployments, images, code edits), so declarations do not apply; it is a counter-example for §3 rule 2, not a validation app |

The Kanban and CRM targets are therefore not met by migration alone. The remaining lines are domain logic and views that §5 does not yet cover (§12 question 5).

## 2. Evidence: what apps write today

Both apps were written separately and both rebuilt the same things. Each row is a pattern found in app code that is not specific to the app's domain.

| Pattern | Kanban | CRM | Closed by |
| --- | --- | --- | --- |
| Casting `ctx.entities` to typed stores | `stores()`, `records()` | `entity()` in `shared.ts` | §4.1 |
| `z.preprocess` defaults so generated patches do not reset omitted fields | `defaulted()`, `withDefault()` | yes | §4.2 |
| "Referenced record must exist in this org" | `requireReference()` | `reference()` | §4.3 |
| Restrict or forbid deletion | `beforeDelete` hooks, owner check | `noDelete()` | §4.3, §4.8 |
| Dependency and hierarchy cycle checks | `validateTask()` graph walk | — | §4.3 (helper) |
| Fields required in a given state, allowed transitions | `moveTask`, cancellation reason | `stage` rules in `sales.ts` | §4.4 |
| Optimistic concurrency with a revision | `revision`, `expected()` | `revision` | §4.5 |
| Append-only, attributed, sequenced history | comments, activity | activities, engagements | §4.6 |
| Archive instead of delete; block edits while archived | `archived`, `boardOpen()` | `archived` accounts | §4.7 |
| Manual ordering | `rank()`, `moveCard`, `moveList` | — | §4.9 |
| Reading every page of a bounded set | `allRecords()`, `projectTasks()` | yes | §4.10 |
| Hand-written HTML, CSS, drag and drop, icons | `workspace-ui.ts`, `board-drag.ts`, theme CSS | `crm-ui.ts`, CSS | §5 |
| Building GenUI documents and payload bindings by hand | `presentation/*`, `bindings.ts` | `presentation.ts` | §5 |
| Bundling the UI with esbuild and a CSP | `build-presentation.mjs` | same script | §5.4 |
| Host startup | `src/index.ts` | `src/index.ts` | §7 |
| Local gateway for several apps | `local-gateway.mjs`, `dev-gateway.mjs` | relies on Kanban's | §7 |
| Hand-listed `callableTargets` | `embody.config.ts` | `embody.config.ts` | §5.3 |
| Tests of framework behavior (host, references, policies) | `host.test.ts`, `gateway.integration.ts` | `host.test.ts` | §8 |
| Per-user preferences, comments, activity logs | `preference`, `comment`, `activity` entities | activities | §6 |
| A document describing framework internals the app depends on | `docs/framework-contracts.md` | — | §9 |

## 3. Design rules

1. **Declarations compile to existing mechanisms.** Every new declarative key compiles to the hooks, actions and policies the microkernel already runs. The kernel gains no new execution semantics, only less code to write. Hooks remain the escape hatch.
2. **Promotion rule.** A pattern becomes a declaration or a first-party plugin only when at least two apps have written it by hand and a third, different kind of app would plausibly need it. Until then it lives as an opt-in helper.
3. **No ORM drift.** A new entity key must remove code from at least two real apps. Querying, joins and reporting stay out of scope.
4. **Agents first.** Every declaration also improves what agents see: generated tool descriptions, input schemas and veto messages come from the same declarations.
5. **Defaults over configuration.** An app with only entities is a working app with tools, CLI, views and tests.

## 4. Declarative entities (`@embody/core`)

The target shape of an entity definition. Every key is optional.

```ts
card: defineEntity({
  schema: z.object({
    listId: ref('list'),
    title: z.string().min(1),
    blockerIds: refs('card').default([]),
    status: z.enum(['todo', 'doing', 'done', 'canceled']).default('todo'),
    cancellationReason: z.string().nullable().default(null),
  }),
  display: { title: 'title' },
  ordered: { within: 'listId' },
  concurrency: 'revision',
  archivable: true,
  states: {
    field: 'status',
    transitions: { todo: ['doing', 'canceled'], doing: ['todo', 'done', 'canceled'], done: ['doing'], canceled: ['todo'] },
    requires: { canceled: ['cancellationReason'] },
    clears: { todo: ['cancellationReason'] },
  },
  policy: { delete: { actorType: 'human', role: 'owner' } },
}),
```

### 4.1 Typed entity accessors

`ctx.entities` is inferred from the plugin's own entities and from the entities of plugins it `dependsOn`. `definePlugin` threads the types into action handlers and hooks. Apps never cast.

### 4.2 Defaults that do not leak into patches

Generated `update` input strips schema defaults: an omitted field in a patch keeps its stored value. Plain `.default()` becomes correct, and the `z.preprocess` workaround and its regression test are deleted from apps.

### 4.3 References

- `ref('entity')` and `refs('entity')` mark fields as references. Cross-plugin form: `ref('plugin.entity')`.
- On create and update, core checks each referenced record exists in the caller's org, with a standard veto message naming the field.
- `onDelete: 'restrict' | 'cascade' | 'nullify'` per reference, default `restrict`. Deletes check incoming references through the declared indexes.
- References are indexed automatically.
- Not promoted (rule 2): graph constraints such as acyclicity. They ship as a helper, `assertAcyclic(store, { field, from })`, for use in a hook.

### 4.4 States

`states` replaces the transition table in the [safety guide](../guides/04-mechanical-safety-guardrails.md#state-machine-invariants) and both apps' status hooks.

- `transitions`: allowed moves. Others are vetoed with a standard message.
- `requires`: fields that must be non-empty in a state (CRM's stage rules, Kanban's cancellation reason).
- `clears`: fields reset when entering a state.
- `initial`: allowed creation states.
- Core generates a `<entity>.transition` action with `{ id, to, expectedRevision?, data? }`, where `data` carries the fields the target state requires, so agents get one clear tool per state machine instead of a generic update.
- Conditions beyond field presence stay in hooks.

### 4.5 Concurrency

`concurrency: 'revision'` adds a server-owned `revision` to the record envelope, `expectedRevision` to generated update, transition and move inputs, and a standard "changed since you read it" veto. Apps stop declaring and checking revisions.

### 4.6 History entities

```ts
comment: defineEntity({ schema: z.object({ cardId: ref('card'), body: z.string().min(1) }), history: { on: 'cardId' } }),
```

`history` means append-only (update and delete are vetoed), attributed (`authorId` and `authorType` from the principal, never from input) and sequenced per parent (server-assigned `sequence`, default sort ascending). Input schemas omit the server-owned fields.

### 4.7 Archiving

`archivable: true` adds `archived` to the envelope, generated `archive` and `restore` actions, and excludes archived records from `list` unless asked. `archivable: { locksChildren: true }` vetoes writes to records that reference an archived parent.

### 4.8 Policy

Declarative checks on generated actions:

```ts
policy: { delete: 'never' | { actorType?: 'human' | 'agent', role?: string }, update: ..., transition: { won: { role: 'sales-lead' } } }
```

These compile to the existing policy and veto mechanism, and appear in tool descriptions so agents know the rule before they try.

### 4.9 Ordering

`ordered: { within: field }` adds a server-owned `position`, appends new records at the end, sorts lists by position, and generates `<entity>.move({ id, beforeId, <within>? })` with fractional ranks and automatic rebalancing. Kanban needs it; CRM does not, so it stays small and optional.

### 4.10 Bounded full reads

`store.listAll(filter, { max })` returns every matching record or vetoes with a standard message when there are more than `max`. It replaces each app's paging loop.

## 5. Views from declarations (`@embody/genui`)

**Status (D5): implemented.** What shipped, against the subsections below:

- **One prebuilt view.** `@embody/genui` ships `dist/document-view.html`: the standard renderer plus a runtime that takes the document, its payload bindings, its read target and its callable targets from the tool result. Every generated view uses it, so generated views carry data only and need no app build. Tool names follow the calling endpoint: the runtime keeps the prefix of the tool that produced the view (`<app>__` on the workspace gateway, none on an app's own MCP endpoint).
- **Opt in with `views`.** `defineApp({ plugins, views })` with `views` present (even `{}`) adds a `views` plugin of generated read actions: `views.<entity>List` and `views.<entity>Detail` for every entity, and `views.<name>` for each `collection(...)`. Apps without `views` are unchanged (open question 4 answered: only when declared, so existing manifests and tool lists stay the same).
- **Default views (§5.1).** The list pages through records, opens them and has a create form. The detail view shows fields (references by the referenced record's title), the state as a badge with one button per allowed transition (a form when the target state requires fields), archive, restore, delete, an edit form, and a section per entity that references the record (history shown in order, with an add form). This is where D4's attached comments, labels, attachments and checklists appear.
- **Collections (§5.2).** `layout` `columns`, `table` or `list`; `groupBy` a reference (groups are the referenced records, filterable with `groupFilter`), the `states` field or an enum. Each item has Open and a move control: the generated `move` when the entity is ordered within the group field (plus Move up), a button or form per allowed transition for states, otherwise `update`. `card` hints pick the title, subtitle, badges and meta fields.
- **Inferred targets and bindings (§5.3).** Each entity gets one view (`<entity>-records`) and each collection its own; callable targets are derived from the entity's generated actions and its children's `create`, and payload bindings are computed with each document, so apps write neither.
- **Theming (§5.4).** `defineApp({ theme })` takes checked tokens (hex colours, `rem`/`px` lengths, font names) and adds CSS to the prebuilt view; no app CSS.
- **Custom views (§5.4).** `bundledView({ entry, ... })` declares a `kind: 'custom'` view by its browser entry. `embody build` (and `embody dev`, on every reload) bundles it with esbuild into `dist/views/` with a hash-pinned CSP; a host refuses to start while a declared bundle is missing.

Limits: forms fill only string, enum and single-reference fields (GenUI form values are strings); numbers, booleans and lists show read-only, and an entity whose required fields include one of those gets no create form. GenUI has no drag and drop, so moves are buttons and selects. Groups show at most 50 items and a collection reads at most 500 records. Each generated view embeds the 544 KB prebuilt resource, and a host serves at most 16 MB of resources, so an app can have about 29 generated views. A view may call at most 100 targets; compilation fails beyond that. The generated `move` now accepts an omitted `beforeId` (the end of the group), since GenUI events cannot carry `null`.

### 5.1 Default views

Every entity gets a list view, a detail view and create/edit forms, built from its schema, `display` hints, references (shown as names, picked from the referenced entity), states (shown as a badge plus transition buttons) and history entities (shown as a timeline on the parent). An app with no `views` key still has a usable human UI.

### 5.2 Collection views

One configurable view replaces the Kanban board and the CRM pipeline:

```ts
views: {
  board: collection({ entity: 'card', groupBy: 'listId', layout: 'columns' }),
  pipeline: collection({ entity: 'opportunity', groupBy: 'stage', layout: 'columns' }),
  cards: collection({ entity: 'card', layout: 'table', columns: ['title', 'status', 'due'] }),
}
```

- `layout`: `columns`, `table` or `list`.
- `groupBy` over a reference shows the referenced records as groups; over a `states` field it shows each state.
- Moving an item between groups calls the generated `move` (ordered entities), `transition` (states) or `update`. Required fields open a form before the move.
- Optional `card` hints: `title`, `subtitle`, `badges`, `meta`.

### 5.3 Inferred bindings and targets

The framework derives callable targets and payload bindings from the view declaration and the actions it uses. `callableTargets` and hand-written binding walkers go away.

### 5.4 Theming and custom views

- Theme comes from a design-system package passed to `defineApp`, not per-app CSS.
- `kind: 'custom'` stays for genuinely new interactions. `embody build` bundles it, inlines it and writes the CSP. Apps never write a bundler script.

## 6. Reusable plugins

**Status (D4): implemented** as `@embody/plugins` (also `embody/plugins`). Attachment needed no new kernel mechanism: an attaching plugin declares entities with `ref('plugin.entity', { onDelete: 'cascade' })` to its targets, registers ordinary hooks on the targets' hook keys and `dependsOn` the targets' plugins. Attachments therefore appear in the manifest as references (no new manifest field, so existing gateways accept these apps). View fragments come from D5: the default detail view shows every entity that references the record.

### 6.1 Composition

A plugin can attach to another plugin's entity:

```ts
plugins: [tracker, comments({ on: ['tracker.card'] }), activityLog({ on: ['tracker.card', 'tracker.list'] }), preferences()]
```

An attaching plugin declares the entities it adds (with a reference to the target), the hooks it needs on the target and the view fragments it contributes to the target's detail view. Attachments are resolved at boot and appear in the manifest.

### 6.2 First-party plugins

Shipped as `@embody/plugins/*`, each built on §4 only:

| Plugin | Replaces |
| --- | --- |
| `comments` | Kanban comments, comment hooks, `commentCount` |
| `activityLog` | Kanban activity, CRM activities: records changes from after-hooks |
| `preferences` | Kanban per-user settings |
| `labels` | Kanban labels and label filters |
| `attachments` | Kanban link attachments |
| `checklists` | Kanban checklists |

What shipped differs from the table in two places: `comments` adds one `<entity>Comment` entity per target (a reference points at one entity), and nothing maintains a `commentCount` on the target; count with `list` instead. `activityLog` refuses hand-written entries by tracking its own hook writes, and `preferences` refuses generated writes the same way, so callers use `preferences.set`. Generated `list` and `get` on `preference` still return every person's settings; settings are not secret, but a per-caller read policy would need a new declaration.

A first-party plugin follows rule 2: it exists because at least two apps need it, or because it is a widely used building block for business apps.

## 7. CLI and conventions (`@embody/cli`)

**Status (D3, D7): implemented.** `embody build` shipped with D5 (it bundles custom views) and now writes the Dockerfile; `embody preview` (#94), the Dockerfile (#96), recipe v2 (#97) and `embody migrate` shipped with D7.

- **One dependency.** *Shipped.* Apps depend on `embody`, which re-exports core, host and genui (`embody`), the test harness (`embody/testing`) and the CLI API (`embody/cli`), and provides the `embody` command.
- **No entry file.** *Shipped.* `embody start [config|dir]` replaces `src/index.ts`: it loads the config and calls `runApp` from `@embody/host` (create, listen, print the URL, stop on SIGINT/SIGTERM). `embody dev` loads `embody.config.ts` directly, with no build step: Node strips the types (22.18+ or 24) and a module hook resolves relative `.js` imports to the `.ts` sources, so the NodeNext convention works unchanged. `embody dev` restarts the host when any app source changes, not only the config. Both also accept a built `dist/embody.config.js`.
- **Inferred configuration.** *Shipped.* `appId`, `version`, `port` and `sqlitePath` are optional in `defineApp`; `defineApp({ plugins })` is enough. `resolveAppDefinition` (host) takes the app ID from the nearest `package.json` name without its scope, then the directory name, and the version from that `package.json`, then `0.0.0`. The port defaults to 8080 and the SQLite file to `.embody/app.sqlite` for `embody start` and `.embody/dev.sqlite` for `embody dev`, resolved against the app directory. Environment variables (`PORT`, `DATABASE_FILE`, `DATABASE_URL`) still win.
- **Workspace dev.** *Shipped.* `embody dev` at a workspace root (`pnpm-workspace.yaml` or `package.json` workspaces, with no config of its own) starts a loopback gateway on port 3000 and every workspace package that has an `embody.config.*`. Each app gets its own port (its declared `port`, else the next free one from 3001), its own SQLite file in its own directory, a generated registration secret and an audience-bound HS256 verifier; the gateway gets a generated owner API key scoped to the workspace's apps and keeps MCP sessions so MCP Apps views work. The gateway URL and owner token go to `.embody/dev-cli.env` (mode 0600, regenerated on every start, `.embody/` self-ignored by git). Editing an app restarts only that app. Duplicate app IDs or ports fail at start. `embody dev --gateway` runs the same for a single app. It replaces the apps' `local-gateway.mjs` and `dev-gateway.mjs`.
- **Client setup.** *Shipped.* `embody mcp-config <claude-code|claude-desktop|codex|cursor|vscode>` prints a stdio server entry that runs `embody mcp --dev <workspace>`. That command reads the current credential from `.embody/dev-cli.env` at launch and forwards MCP messages unchanged to the local gateway (tools, resources and MCP Apps views), so client configuration never holds a credential and survives restarts. It replaces the apps' `codex-mcp.mjs`. Hosted workspaces keep `embody mcp setup`.
- **Previews.** *Shipped (D7).* `embody preview <view>` boots the app on a throwaway in-memory database, seeds it from a fixtures file (`embody.fixtures.json` or `fixtures.json`, or `--fixtures`), runs the view's generated read action and prints the document as text, a self-contained themed HTML page (`--format html`, hash-pinned CSP, inert controls) or the view props (`--format json`). Fixtures map entities to records created through each entity's own `create` action, so policies and state rules apply; a record's `$id` names it and later `"@name"` values become its ID. Apps without `views` preview their default entity views. Limits: fixtures cannot move a record out of its initial state, and the HTML page shows the call a control would make instead of making it.
- **Build and deploy.** *Shipped (D7).* `embody build` bundles custom views and writes a `Dockerfile` and `.dockerignore`: install with the app's package manager (from its lockfile), bundle views, prune dev dependencies, run `embody start` as the `node` user on the app's port. A Dockerfile without the generated first-line marker is the author's and is never overwritten; `--no-dockerfile` skips it. `create-embody-app` still writes its own Dockerfile, which `embody build` therefore leaves alone (§12 decisions for the owner).
- **Data migration.** *Shipped (D7).* `embody migrate [config|dir] [--org <id>]` gives records written before an entity declared `concurrency`, `archivable`, `ordered` or `history` the fields those declarations own (§12 question 2).

The resulting app layout (what `create-embody-app` now generates, plus a test file):

```text
apps/kanban/
  embody.config.ts   # defineApp({ plugins, views })
  src/tracker.ts     # entities and the few real actions
  package.json       # one dependency: embody
```

Limits found in D3:

- The hosted starters (`--request-only`, `--durable`) keep `src/index.ts`, a build step and `@embody/*` dependencies, because the original hosted build recipe (`embody-node24-pnpm-v1`) runs `dist/src/index.js` and serves only the `@embody` scope from its bundled packages. **D7 adds recipe `embody-node24-pnpm-v2`** (#97), selected by a dependency on `embody`: the image runs `embody start` against `embody.config.ts` and the platform bundles `embody` (an unscoped name, so the prepare step's loopback registry becomes pnpm's default registry for v2, serves the bundled framework and forwards everything else to the public registry; lockfile integrity still binds the bundled build). v1 is unchanged and stays accepted for existing apps and rollbacks. The starters move to v2 only after the gateway that deploys them runs the new recipe (§12 decisions for the owner).
- Running TypeScript directly needs Node 22.18 or later (type stripping and synchronous module hooks), and app sources must use erasable syntax only (no enums or parameter properties); the scaffold sets `erasableSyntaxOnly`.
- MCP client entries contain absolute paths to Node and the CLI; rerun `embody mcp-config` after moving or upgrading either.
- The Kanban config still reads a prebuilt `dist/kanban-app.html`; it loses its build step only when D5 replaces custom bundles.

## 8. Generated tests and `embody check`

**Status (D6): implemented.**

- **`embody test [config|dir]`** runs `runConformance(plugins)` from `@embody/testing` (also usable from an app's own Vitest suite). It derives checks from the manifest's declarations and runs them on a fresh SQLite kernel: a sample record per entity; for references, a missing ID is refused and `restrict`, `cascade` and `nullify` behave on delete; for states, every allowed and forbidden transition from every reachable state, non-initial creation refused and required fields per state; stale `expectedRevision` refused; history sequenced, attributed and immutable; archived records leave the default list; `move` reorders; and `create`, `update` and `delete` policies refuse an outside caller and admit one within the rule. Samples come from the generated input schemas (referenced records are created first); an entity it cannot sample (patterns, required lists, self references, records a custom hook refuses) is skipped, not failed. A hook that contradicts a declaration fails the run.
- **`embody check [config|dir] [--json]`** reports non-declarative lines per app, by file: lines inside function bodies (a function whose body is only an object literal, such as `definePlugin`'s second argument, is walked instead), top-level statements that run, and whole CSS, HTML and `scripts/` files. Tests, type declarations, tool configs, `dist` and `node_modules` are excluded, as are schemas and other declarations. It lists hooks that seem to repeat a declaration (looking up an `…Id` field that should be a `ref()`, re-checking a declared reference, enforcing a status rule without `states`, checking a revision) and exits 1 when an app exceeds `embody.check.budget` in its `package.json`. At a workspace root it checks every app.
- The line count is a heuristic over source text, not a semantic analysis; the duplicate-hook findings are suggestions to review.

- **Conformance tests.** `embody test` generates tests from declarations: every allowed and forbidden transition, required fields per state, reference existence and delete behavior, revision conflicts, history append-only rules, policies by actor and role, ordering moves. Apps write tests only for custom actions and hooks.
- **`embody check`** reports non-declarative lines per app (§1.1), lists custom hooks that duplicate a declaration (for example a hook that checks a referenced record exists), and fails when an app exceeds its configured budget.

## 9. Documentation contract

Behavior apps depend on (ID generation, transactions, pagination, filtering, hook payloads) becomes documented, versioned framework contract in the specs, with tests in Embody. Apps no longer keep their own copy of framework internals.

## 10. Milestones

Each milestone ends when its exit criteria hold for both reference apps.

| # | Milestone | Scope | Exit criteria |
| --- | --- | --- | --- |
| D1 | API proof (**superseded**: the §4 API was implemented directly in D2; the line counts in §1.1 are confirmed when the apps migrate) | Rewrite Kanban's tracker and the CRM sales plugin against the proposed §4 API in a branch, with the API stubbed over today's hooks | Both rewrites type-check and pass their existing behavior tests; line counts confirm or revise §1.1 |
| D2 | Declarative entities (**implemented in core**; Kanban merged in #10, CRM in review in #14) | §4.1–§4.10 in core | Apps delete `stores()`/`entity()` casts, `defaulted()`, `reference()`, revision checks, status hooks and paging loops |
| D3 | CLI and conventions (**implemented in the CLI, host and scaffold**; Kanban and CRM merged in #9, Admin in review in #12) | §7 | Apps have no `src/index.ts`, no scripts directory and one Embody dependency |
| D4 | Reusable plugins (**implemented in `@embody/plugins`**; **not adopted** by Kanban (#13) or CRM (#14): the plugins would rename live actions, change stored shapes or collide with an existing `activity` entity) | §6 | Kanban's comments, activity and preferences, and CRM's activities, use first-party plugins |
| D5 | Views (**implemented in genui, host and CLI**; CRM pipeline and opportunities are generated `collection` views in #14; Kanban keeps its custom board, see #13) | §5 | Kanban board and CRM pipeline are `collection` views; app CSS, UI scripts, bundler scripts and binding code are deleted |
| D6 | Tests and check (**implemented in testing and CLI**; `embody test` and `embody check` run in CRM (#14), Kanban (#13, CI job and budget) and Admin (#12)) | §8, §9 | Framework-behavior tests removed from apps; `embody check` runs in CI with budgets from §1.1 |
| D7 | Preview, Dockerfile, hosted recipe and data migration (**implemented**) | §7, §12 question 2 | `embody preview` renders any declared view from fixtures; `embody build` writes a runnable Dockerfile; a hosted app can omit `src/index.ts` (recipe v2, once deployed); an app that adopts declarations over existing data migrates it with `embody migrate` |
| D8 | Third validation app (**proposed**) | §12 question 5 | The approvals app below builds from declarations alone within its budget, with no new declaration key; any key it needs passes §3 rule 2 first |

D2 and D3 are independent and can run in parallel. D5 depends on D2 (states, ordering, references) for its move semantics. D7 depends on D3 (conventions) and D5 (views); the hosted recipe also needs a gateway release before any starter uses it.

## 11. Non-goals

- Queries beyond equality filters, joins, aggregation or reporting.
- A visual app builder.
- Replacing hooks or custom actions. They remain for real domain logic.
- Changing storage, the gateway protocol or authentication.

## 12. Open questions

1. ~~**Entity envelope or schema fields.**~~ **Decided in D2:** server-owned fields (`revision`, `position`, `archived`, `sequence`, `authorId`, `authorType`) are added to the stored data, not the envelope. Filters, sorts and both storage adapters work unchanged; generated inputs omit the fields so agents cannot set them.
2. ~~**Migration for existing data.**~~ **Decided in D7.** An app that already stored the fields under the same names needs nothing (CRM #14 kept `revision`, `archived`, `sequence`, `authorId` and `authorType`). Otherwise declaring `concurrency`, `archivable`, `ordered` or `history` over existing records breaks them: an `archivable` list hides records that have no `archived` field (filters are equality only), a revision-guarded update fails on a record without `revision`, and ordering and history math runs on missing numbers. `Kernel.backfillEntities(orgId)` (core) and `embody migrate [config|dir] [--org <id>]` fix this once per organization: `revision` 0, `archived` false, author `system`, a `position` after the group's existing ones and a `sequence` after the parent's, both in creation order (`createdAt`, then ID). It is idempotent, writes through the storage port without running hooks or publishing events, and refuses more than 100,000 records of one entity. It is not run automatically, because a scan on every cold start would defeat scale to zero. Open: hosted apps need a way to run it against their own database. The proposal is a platform-only action that the gateway's release step calls once per deployment whose manifest gained a server-owned field, with the workspace as the organization; this needs the gateway's release stages and is not part of D7.
3. **Cross-plugin references and app boundaries.** *Accepted.* `ref('plugin.entity')` works inside one app; references across apps through the gateway stay out of scope, and an app that needs another app's record stores its ID as a plain string and reads it through the gateway. A real limit found in CRM (#14): `activityLog` creates a fixed entity named `activity` that collides with an app's own `activity` entity, because entity type keys are shared. Proposal: a `name` option on `activityLog` (and the other first-party plugins) so an app can attach them under its own entity name.
4. ~~**Default views and agents.**~~ **Decided in D5, confirmed by the migrations:** generated `get` and `list` actions return data only. Default views come from the generated `views.*` read actions, and exist only when the app declares `views` (even `{}`). Returning a view from `get` and `list` would change every existing app's tool results and manifest, and CRM (#14) and Kanban (#13) both depend on exact action shapes. `embody preview` previews default entity views for apps that did not opt in.
5. **Third app for validation.** *Proposal.* Admin (#12) is not one: its entities are written only by server code, so it exercises none of §4. `examples/email` is not one either: it has no entities (events and a batch action). Build a small **approvals app** from declarations alone, in `embody-apps`, and measure it with `embody check` against a budget of 60 lines: `request` (title, body, `ref` to a `requester` account, states `draft → submitted → approved | rejected`, `requires: { rejected: ['reason'] }`, `concurrency`, `archivable`), `decision` (`history` on `request`, with the approver as author, append-only), `approver` (policy: only a role `approver` may transition out of `submitted`), and a `collection` view grouped by state. It is a non-board, non-CRM shape that uses states with required fields, role policies, history, references, revisions and archiving together, which is what the promotion rule (§3) asks a third app to show. Success is no custom hook and no new declaration key; a key it needs must pass §3 rule 2 before it ships.

## 13. Decisions for the owner

- Move the `create-embody-app` hosted starters to recipe v2 (drop `src/index.ts`, the `tsc` build and the `@embody/*` dependencies) once the production gateway runs the new recipe; until then they stay on v1.
- Stop writing a Dockerfile in the reference scaffold so `embody build` owns it, or keep both.
- Approve the approvals app as the third validation app (§12 question 5).
- Decide how hosted apps run `embody migrate` (§12 question 2) before the first hosted app adopts a declaration over existing data.
- Add a `name` option to the first-party plugins (§12 question 3) before any app that already has an `activity`, `comment` or `preference` entity adopts them.
