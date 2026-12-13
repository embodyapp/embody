---
"@embody/genui": minor
"@embody/host": minor
"@embody/cli": minor
"@embody/core": patch
---

Views from declarations (D5). `defineApp({ plugins, views })` adds generated list and detail views for every entity and `collection({ entity, groupBy, layout })` views (columns, table or list) whose move controls call the generated `move`, `transition` or `update`. All use one prebuilt document view shipped by `@embody/genui`, with callable targets and payload bindings derived from the declarations; `theme` sets checked design tokens. `bundledView({ entry })` declares a custom view that `embody build` and `embody dev` bundle with a hash-pinned CSP, and hosts refuse to start while a declared bundle is missing. The generated `move` action now accepts an omitted `beforeId`.
