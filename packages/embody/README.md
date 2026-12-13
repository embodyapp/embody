# embody

Everything an Embody app needs in one dependency.

```ts
// embody.config.ts
import { defineApp } from "embody";
import notes from "./src/notes.js";

export default defineApp({ plugins: [notes] });
```

- `embody` re-exports `@embody/core`, `@embody/host` and `@embody/genui`.
- `embody/testing` re-exports `@embody/testing`, `embody/plugins` re-exports `@embody/plugins`, and `embody/genui/<subpath>` re-exports each `@embody/genui/<subpath>` (such as `document`, `payload` and `app-runtime`) for browser bundles.
- The `embody` command is the Embody CLI: `embody dev` runs `embody.config.ts` directly with no build step, `embody start` runs the app host, and `embody mcp-config <client>` prints MCP client configuration for a local workspace.

App ID, version, port and database path have defaults: the app ID and version come from `package.json`.
