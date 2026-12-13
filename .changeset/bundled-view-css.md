---
"@embody/genui": patch
"@embody/cli": patch
"embody": patch
---

`bundledView({ css })` inlines a stylesheet (such as a design system's theme) in the built page, whose CSP now also admits `data:` fonts, and `embody build` writes the GenUI runtime's third-party license notices next to the built views.

`startLocalGateway({ overrides })` takes a per-app port and SQLite file by app ID, so tests can run apps behind a local gateway without their usual port or database.

The `embody` package re-exports each `@embody/genui/<subpath>` as `embody/genui/<subpath>`, so browser code of an app with a single Embody dependency can import GenUI without the server-side root.

`withGenUi` accepts an app without `appId` (taken from `package.json` when the host resolves the app); `compileGenUiManifest` needs it and says so.

The local gateway's owner credential now also holds each app's plugin scopes, so apps whose plugin IDs differ from their app ID work behind `embody dev` at a workspace root.
