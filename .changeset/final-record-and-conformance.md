---
"@embody/core": patch
"@embody/testing": patch
---

Generated `create`, `update`, `transition`, `move`, `archive` and `restore` return the record as stored after its hooks, so the returned `revision` can be used for the next write even when an after-hook updates the same record. `runConformance` skips a check whose sample the app's own rules refuse (instead of failing it), orders records in a `null` group correctly, and reads the current revision before each state transition, and fills the fields a state requires when it creates a sample in that state.
