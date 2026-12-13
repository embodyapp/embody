---
"@embody/host": minor
---

Add `@embody/host/app-server`: the generic one-app-per-process server for a code app behind a hosted workspace gateway (for example one Cloud Run service per app). `startAppServer` accepts only gateway HS256 tokens for the app's own derived key in `x-gateway-auth`, serves the gateway-signed `GET /embody/manifest` (audience `<app>#manifest`) and drains the outbox during requests. `openRuntimeStorage` opens PostgreSQL storage as the app's runtime role in its own schema after safety checks, and `readAppServerConfig`, `loadAppServerEnv` and `serveApp` turn an app definition into a complete process entry. Moved from the private apps repository without behaviour change.
