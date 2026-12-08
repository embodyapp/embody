---
"@embody/cli": minor
"@embody/gateway": minor
"@embody/cloud-contracts": minor
---

Each promoted release now gets a per-app version number (1, 2, 3…) assigned by the platform. A rollback is a new version that records the one it restored, and failed deployments get none. `embody apps status` shows the active version, `embody apps releases <app>` lists the history and `embody rollback <app> <version>` accepts a version number. `AppStatus` gains an optional `activeVersion`; CLIs older than this release reject it, so upgrade the CLI together with the gateway.
