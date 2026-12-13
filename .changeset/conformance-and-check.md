---
"@embody/testing": minor
"@embody/cli": minor
---

Generated tests and `embody check` (D6). `runConformance(plugins)` and `embody test` check every declared entity rule (transitions, required fields, initial states, references and delete behavior, revisions, history, archiving, ordering and policies) on a fresh kernel. `embody check` reports each app's non-declarative lines by file, lists hooks that repeat a declaration, and fails when an app exceeds `embody.check.budget` in its `package.json`.
