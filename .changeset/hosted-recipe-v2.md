---
"@embody/cloud-contracts": minor
"@embody/gateway": minor
"@embody/cli": minor
---

Hosted build recipe `embody-node24-pnpm-v2` for apps that depend on the `embody` umbrella package: the image runs `embody start` against `embody.config.ts`, so a hosted app needs no `src/index.ts`, no `tsc` build and no `@embody/*` dependencies. The recipe is selected by the app's `dependencies` (the trusted prepare step derives it, and rejects a submission that declared another), the unscoped `embody` package is bound to the platform's bundled build like the `@embody` scope, and `embody deploy` sends `recipe` for such apps. `embody-node24-pnpm-v1` is unchanged: its build plan and provenance digest are byte-identical, submissions without `recipe` are v1, and admitted v1 artifacts stay deployable and rollback targets.
