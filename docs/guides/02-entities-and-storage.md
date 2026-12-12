# Dynamic Entities & Storage Adapters

> Learn how Embody models business state with Zod, provisions automated CRUD tools, and handles storage in SQLite and PostgreSQL.

---

## 📦 What Are Dynamic Entities?

In traditional frameworks, creating an entity requires writing a database migration, an ORM model, validation rules, REST controllers, and OpenAPI documentation.

In Embody, you declare a **Dynamic Entity** once using a **Zod schema**. Embody handles the rest:
- Creates and manages database storage.
- Enforces strict runtime validation on every read and write.
- Compiles automatic CRUD actions for humans (CLI) and AI agents (MCP).
- Applies internal optimistic concurrency checks while committing updates.

---

## 🛠️ Declaring an Entity

Entities are declared in the `entities` block of a plugin definition:

```typescript
import { definePlugin, z } from "@embody/core";

export const IssueSchema = z.object({
  title: z.string().min(1, "Title is required"),
  description: z.string().optional(),
  status: z.enum(["open", "in_progress", "resolved", "closed"]).default("open"),
  severity: z.enum(["low", "medium", "high", "critical"]).default("medium"),
  assignedAgentId: z.string().optional(),
  estimatedHours: z.number().positive().optional(),
});

export type Issue = z.output<typeof IssueSchema>;

export const trackerPlugin = definePlugin({
  id: "tracker",
  version: "1.0.0",
  entities: {
    issue: {
      description: "Software bugs and feature tickets tracked by agents",
      schema: IssueSchema,
      indexes: ["status", "severity", "assignedAgentId"],
    },
  },
});
```

### Key Properties:
- `description`: Explains the entity's purpose to AI agents during MCP tool introspection.
- `schema`: A standard Zod schema defining fields, default values, and validations.
- `indexes`: Array of field names that Embody will automatically index in the underlying database for accelerated filtering and sorting.

---

## 🔄 Automatic CRUD Actions

Declaring the `issue` entity above automatically generates five fully typed actions:

### 1. `create`
Inserts a new record, validates defaults, assigns a UUID, and timestamps the creation:

```bash
embody tracker issue create --title "Fix memory leak in parser" --severity high
```

Programmatic equivalent:
```typescript
const record = await context.entities.issue.create({
  title: "Fix memory leak in parser",
  severity: "high",
});
```

### 2. `get`
Fetches a single record by its UUID:

```bash
embody tracker issue get a7c2e0b5-1234-4567-89ab-cdef01234567
```

Programmatic equivalent:
```typescript
const record = await context.entities.issue.get(issueId);
```

### 3. `list`
Queries records with support for filtering, sorting, and pagination:

```bash
embody tracker issue list --status open --severity critical
```

Programmatic equivalent:
```typescript
const issues = await context.entities.issue.list({
  filter: { status: "open", severity: "critical" },
  sort: { field: "severity", direction: "desc" },
  limit: 25,
  offset: 0,
});
```

### 4. `update`
Applies a partial patch to an existing record:

```bash
embody tracker issue update a7c2e0b5-1234-4567-89ab-cdef01234567 --status in_progress
```

Programmatic equivalent:
```typescript
const updated = await context.entities.issue.update(issueId, {
  status: "in_progress",
  assignedAgentId: "agent-007",
});
```

The entity engine supplies the current record timestamp to storage as an internal optimistic concurrency check. The public accessor does not accept an `expectedUpdatedAt` argument. Keep read-modify-write behavior inside one Embody action transaction and handle `ConflictError` if concurrent storage activity invalidates a commit.

Generated action calls use an envelope:

```typescript
await harness.client.tracker.issue.update({
  id: issueId,
  data: { status: "resolved" },
});
```

After a conflict, re-read state and reconsider the intended mutation instead of blindly retrying stale input.

### 5. `delete`
Removes a record by ID:

```bash
embody tracker issue delete a7c2e0b5-1234-4567-89ab-cdef01234567
```

### Internal `getMany` and `updateMany` accessors

Handlers can read or update batches even though these are not generated as public CRUD actions:

```typescript
const records = await context.entities.issue.getMany([id1, id2]);
await context.entities.issue.updateMany([
  { id: records[0].id, data: { status: "closed" } },
  { id: records[1].id, data: { status: "closed" } },
]);
```

`getMany` returns records in input order and rejects if an ID is missing. `updateMany` requires at least one unique ID, validates the complete batch before its first mutation, runs normal hooks, and rolls the whole transaction back on failure. Expose a custom action when agents or CLI users need a batch operation.

### `listAll`

`listAll({ filter, sort, max })` reads every matching record in pages of 100. It rejects with a `ConflictError` instead of returning a truncated set when more than `max` (default 1000, at most 10000) records match.

---

## 🧩 Declarative Rules

Most rules apps used to write as hooks can be declared on the entity. Each declaration compiles to ordinary hooks that run **before** plugin hooks, so plugin hooks see validated data. Every key is optional.

```typescript
import { definePlugin, ref, refs, z } from "@embody/core";

export default definePlugin({
  id: "tracker",
  version: "1.0.0",
  entities: {
    board: {
      schema: z.object({ name: z.string().min(1) }),
      archivable: { locksChildren: true },
      policy: { delete: { actorType: "human", role: "owner" } },
    },
    list: {
      schema: z.object({ boardId: ref("board", { onDelete: "cascade" }), name: z.string() }),
      ordered: { within: "boardId" },
    },
    card: {
      schema: z.object({
        listId: ref("list"),
        title: z.string().min(1),
        status: z.enum(["todo", "doing", "done", "canceled"]).default("todo"),
        cancellationReason: z.string().nullable().default(null),
        blockerIds: refs("card", { onDelete: "nullify" }).default([]),
      }),
      display: { title: "title" },
      ordered: { within: "listId" },
      concurrency: "revision",
      states: {
        field: "status",
        transitions: { todo: ["doing", "canceled"], doing: ["todo", "done", "canceled"], done: ["doing"], canceled: ["todo"] },
        initial: ["todo"],
        requires: { canceled: ["cancellationReason"] },
        clears: { todo: ["cancellationReason"] },
      },
      policy: { transition: { done: { actorType: "human" } } },
    },
    comment: {
      schema: z.object({ cardId: ref("card", { onDelete: "cascade" }), body: z.string().min(1) }),
      history: { on: "cardId" },
    },
  },
});
```

| Declaration | Effect | Generated actions |
| --- | --- | --- |
| `ref(to)`, `refs(to)` | Writes are refused unless each referenced record exists in the caller's organization. `to` is `"entity"` (same plugin) or `"plugin.entity"`. `refs` refuses duplicate IDs. `onDelete`: `restrict` (default), `cascade` (`ref` only) or `nullify` (`ref` needs a nullable field; `refs` removes the ID). Scalar references are indexed. | — |
| `states` | Creation is limited to `initial` states; updates must follow `transitions`; `requires` fields must be non-empty in a state; `clears` fields reset on entering a state. Generated `update` no longer accepts the state field. | `transition({ id, to, data? })` |
| `concurrency: "revision"` | Adds a server-owned `revision`, incremented on every write, including writes from plugin code. | Generated writes require `expectedRevision` and fail with `ConflictError` when it is stale. |
| `ordered` | Adds a server-owned `position`. New records go to the end of their group (`within`); lists sort by position. Changing the group field appends the record to the new group. | `move({ id, beforeId, <within>? })`, respacing the group when gaps run out |
| `archivable` | Adds a server-owned `archived` flag. Generated `list` hides archived records unless `includeArchived` is true. `locksChildren` refuses writes to records that reference an archived record. | `archive({ id })`, `restore({ id })` |
| `history: { on }` | Append-only: updates and deletes are refused (except deletes cascading from the parent). The server assigns `authorId`, `authorType` and a per-parent `sequence`; lists sort by sequence. | No `update` or `delete` |
| `policy` | `create`, `update`, `delete` and per-state `transition` rules: `"never"` or `{ actorType?, role? }`. Checked for every write, including writes from plugin code. `delete: "never"` also removes the generated `delete` action. | — |
| `display` | Presentation hints (`title`, `subtitle`) for generated views. | — |

**Server-owned fields** (`revision`, `position`, `archived`, `sequence`, `authorId`, `authorType`) live in the stored data, so filters and sorts work on them. Generated inputs leave them out, so agents cannot set them; plugin code may set `position` and `archived` directly. An entity that declares one of these names itself fails to compile.

**Defaults and patches.** The generated `update` input strips schema defaults: a field omitted from a patch keeps its stored value. Use plain `.default()`; no `z.preprocess` workaround is needed.

**Rules declarations do not cover** stay in hooks. For dependency or hierarchy graphs, call `assertAcyclic({ store, id, field, next })` from a `beforeUpdate` hook.

The manifest describes every declaration under `entities[target].declarations`, and generated tool descriptions state the rules (allowed transitions, required fields, who may act, revision handling), so agents learn them before their first attempt.

---

## 🗄️ Storage Adapters: SQLite vs PostgreSQL

Embody includes two first-party transactional storage engines with identical API behavior:

### 1. SQLite Storage (`SqliteStorage`)
- **Default for local development and testing**.
- Embedded and zero-config (stored at `.embody/app.sqlite`).
- Runs in **Write-Ahead Logging (WAL)** mode for fast concurrent reads.
- Synchronous in-process transactions with zero network overhead.

### 2. PostgreSQL Storage (`PostgresStorage`)
- **Engineered for production deployments**.
- Configured automatically when `DATABASE_URL` is set.
- Stores entity data in high-performance **JSONB** columns with GIN indexes.
- Enforces strict tenant isolation via `orgId` and database-level Row-Level Security (RLS).
- Connection pooling managed via Node `pg` pool.

---

## 📑 The Anatomy of an `EntityRecord`

Every entity persisted in Embody is wrapped in a standard `EntityRecord` envelope:

```typescript
interface EntityRecord<TData> {
  /** Unique UUID v4 identifying the record */
  readonly id: string;

  /** Organization / Tenant ID for multi-tenant isolation */
  readonly orgId: string;

  /** The entity name (e.g., "issue") */
  readonly entityType: string;

  /** The user data validated by your Zod schema */
  readonly data: TData;

  /** ISO 8601 UTC timestamp of creation */
  readonly createdAt: string;

  /** ISO 8601 UTC timestamp of last update */
  readonly updatedAt: string;
}
```

This guarantees that every record across your entire organization has uniform IDs, timestamps, and tenant ownership.

Next: **[Actions & Handlers →](./03-actions-and-handlers.md)**
