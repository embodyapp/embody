---
"@embody/genui": patch
"@embody/cli": patch
---

`bundledView({ css })` inlines a stylesheet (such as a design system's theme) in the built page, whose CSP now also admits `data:` fonts, and `embody build` writes the GenUI runtime's third-party license notices next to the built views.
