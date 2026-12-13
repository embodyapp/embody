---
"@embody/genui": patch
"@embody/cli": patch
---

`bundledView({ css })` inlines a stylesheet (such as a design system's theme) in the built page, whose CSP now also admits `data:` fonts, and `embody build` writes the GenUI runtime's third-party license notices next to the built views.

`startLocalGateway({ overrides })` takes a per-app port and SQLite file by app ID, so tests can run apps behind a local gateway without their usual port or database.
