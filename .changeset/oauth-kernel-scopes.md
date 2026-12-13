---
"@embody/gateway": patch
---

OAuth sign-ins now carry the scopes an app's own kernel checks (each action's plugin namespace, or the exact read actions for read-only connections), like workspace keys. Before, apps whose plugin ids differ from their app id refused every OAuth call with "Permission denied".
