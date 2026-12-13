---
"embody": minor
"@embody/cli": minor
"@embody/host": minor
"create-embody-app": minor
---

Declarative app conventions (D3). The new `embody` package is the one dependency an app needs: it re-exports `@embody/core`, `@embody/host` and `@embody/genui` (`embody/testing` and `embody/cli` for the rest) and provides the `embody` command.

- `defineApp({ plugins })` is enough: `appId` and `version` are optional and default to the nearest `package.json` name (without its scope) and version (`resolveAppDefinition`); `port` and `sqlitePath` are now part of `AppDefinition` and apply when `PORT` or `DATABASE_FILE` is unset.
- `runApp` (host) and `embody start [config|dir]` replace an app's hand-written `src/index.ts`.
- `embody dev` runs `embody.config.ts` directly with no build step (relative `.js` imports resolve to `.ts` sources; Node 22.18+ or 24) and restarts when any app source changes.
- `embody dev` at a workspace root starts a local gateway and every workspace app, each with its own port, SQLite file and generated credential, and writes the gateway URL and owner token to `.embody/dev-cli.env` (mode 0600). `--gateway` does the same for one app.
- `embody mcp-config <claude-code|claude-desktop|codex|cursor|vscode>` prints a credential-free MCP client entry that runs `embody mcp --dev`, a pass-through proxy to the local gateway that reads the current credential at launch.
- `create-embody-app` generates `embody.config.ts`, one plugin file and a single `embody` dependency, with no `src/index.ts`, build step or scripts directory. Hosted starters are unchanged.
