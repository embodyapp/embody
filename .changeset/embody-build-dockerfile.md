---
"@embody/cli": minor
---

`embody build` now writes the app's `Dockerfile` (and a `.dockerignore` when missing) next to bundling its views. The image installs with the app's package manager (pnpm or npm, from its lockfile), bundles views, drops dev dependencies and runs `embody start` as the unprivileged `node` user on the app's port; the Node major follows `engines.node` (24, or 22 when 24 is excluded). A Dockerfile without the generated first-line marker is the author's and is never overwritten; `--no-dockerfile` skips it. `generateDockerfile` and `writeDockerfile` are exported from `@embody/cli`.
