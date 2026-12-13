# create-embody-app

For a hosted request-only starter, run `pnpm dlx create-embody-app my-app --request-only`.
It includes a CRUD card entity and fails closed unless the hosted production profile
and pre-migrated PostgreSQL are configured. See the [runtime and migration contract](https://github.com/embodyapp/embody/blob/main/docs/mvp/RUNTIME.md).
The default scaffold remains the local/reference starter.

Create a ready-to-run Embody TypeScript application.

```sh
npm create embody-app@latest my-agent-app
cd my-agent-app
npm install
npm test
npm run dev
```

Requires Node.js 22.18+ or 24. The generated project is declarations only:

- `embody.config.ts`: `defineApp({ plugins })`; app ID and version come from `package.json`.
- `src/app.ts`: the app's one plugin, plus an isolated test harness example.
- One Embody dependency, `embody`. `npm run dev` (`embody dev`) and `npm start` (`embody start`) run the TypeScript directly: there is no entry file, build step or scripts directory.
- TypeScript, environment, Docker, and ownership-safe license defaults.

The hosted starters (`--request-only`, `--durable`) keep the hosted build recipe's compiled layout and `@embody/*` dependencies.

The scaffolder never overwrites a non-empty directory. Generated applications belong to their creators and are marked `UNLICENSED` until the creator selects a license.

See the [quickstart](https://github.com/embodyapp/embody/blob/main/docs/getting-started/02-quickstart.md).

Licensed under the [Elastic License 2.0](./LICENSE).
