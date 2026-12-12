---
"@embody/core": minor
"@embody/testing": patch
---

Add declarative entity rules so apps stop hand-writing common hooks. Entities can now declare `ref()`/`refs()` references with `onDelete` behavior, `states` (transitions, initial states, required and cleared fields, with a generated `transition` action), `concurrency: "revision"`, `ordered` (generated `move` action), `archivable` (generated `archive`/`restore`), append-only `history`, `policy` and `display`. Declarations compile to ordinary hooks that run before plugin hooks, and appear in the manifest and in generated tool descriptions. Generated `update` input no longer fills omitted fields with schema defaults. Stores gain `listAll`, typed plugin helpers gain create and delete hooks, and `assertAcyclic` checks dependency or hierarchy cycles from a hook.
