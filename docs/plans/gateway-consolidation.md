# Plan: one source for all gateway code (embody repo)

Status: completed 2026-12-13 (Phases 0–5 done; live gateway runs an `embody` `main` image). Branch `docs/gateway-consolidation`.

This repo is public. This plan names no real cloud identifiers (project, service names, URLs, workspace IDs), and neither should the work it describes. See "Keeping deployment identifiers private".

## Goal

All gateway code (the library, the hosted gateway service, its control-plane data, its image and deploy scripts) lives only in `embodyapp/embody`. The live hosted gateway is built from an `embody` `main` commit. `embodyapp/embody-apps` contains apps only and uses the gateway as a pinned dependency, with no copy of its own. Values specific to the operator's own cloud stay out of both repos.

## Where gateway code lives today

| # | Location | What it is | Size | Problem |
|---|---|---|---|---|
| 1 | `embody/packages/gateway` (`@embody/gateway`) | Library: registry, auth chain, dispatch, workspace gateway, Postgres store, releases, OAuth/members (P15-07, merged as #77) | ~24k LoC incl. tests | The canonical library, but the live gateway does not run a `main` build of it (see 5) |
| 2 | `embody/apps/gateway` (`@embody/app-gateway`) | Reference/e2e gateway process (`reference` and `hosted` profiles) | 112 LoC | A second "gateway app" that is not the one deployed |
| 3 | `embody-apps/apps/gateway` (`@embody-apps/gateway`) | **The deployed gateway.** `index.ts` hosted entry, `runtime.ts` (`startDemo`), `platform.ts` (platform schema, catalog sync), `catalog-api.ts`, `scale.ts` (`CachedGatewayStore`, `McpDirectoryStore`, `Breakers`), `identity.ts`, `provision.ts`, plus `app-server.ts`/`standalone.ts`/`storage.ts` (the one-app-per-process host for the Kanban/CRM/Admin images), Dockerfile (4 targets), scripts (`deploy.mjs`, `deploy-apps.mjs`, `configure-hosted.mjs`, `prepare-release.mjs`, `release-images.mjs`, `smoke.mjs`, local/split/scale stacks) | ~2k LoC src + ~15 scripts | Gateway service code outside the framework repo, UNLICENSED, tested against a vendored framework |
| 4 | `embody-apps/packages/platform` (`@embody-apps/platform`) | Gateway control-plane data: releases (`ReleaseStore`, states, sources), catalog paging/grants (`can`, `catalogPage`), app key derivation (`appKey`), token re-signing (`resignHeaders`), artifacts | 8 modules | Overlaps with the library's `release-stages.ts`, `cloud-release.ts` and `memory-release.ts`: there are two release models |
| 5 | `embody-apps/.embody/framework/gateway` (and every other `@embody/*` package) | `dist/` snapshot made by `scripts/prepare-local-embody.mjs` and wired in through `pnpm.overrides` | — | Built from **non-main** branches: live = `d0f2454` (`feat/admin-console-poc`, 183 commits behind `main`, pinned in `prepare-release.mjs`); the OAuth upgrade targets `6f822c0` (`deploy/demo-p15-07`, "not for main") |
| 6 | `embody` branches | `deploy/demo-p15-07` (POC store changes carried over), `feat/admin-console-poc`, PR #78 `feat/gateway-mcp-session-mode` | — | Gateway library changes that exist only on deploy branches |
| 7 | Local checkouts of `embody-apps` | `embody-apps-builder` (`feat/builder-app` = `origin/main`), `embody-apps-hosted` (`feat/hosted-gateway`, fully contained in main), `embody-apps` (old `main`) | — | Three copies of item 3 on disk. Unmerged work: `feat/gateway-oauth` (P15-07 wiring, in progress, 26 files uncommitted as of 2026-12-12) and `release-0/tolerant-tables` (2177e0d, unpushed) |

## Target layout (in `embody`)

- `packages/gateway`: the library. It absorbs every reusable piece from items 3 and 4: `scale.ts` (catalog cache, MCP directory store, breakers), the catalog REST routes, the platform-store wiring (`openPlatformStore`, schema migration, `syncCatalog`), and from `@embody-apps/platform` the parts the gateway owns: releases, catalog paging/grants, `appKey`, `resignHeaders` and artifacts. **The result is one release model:** the platform `Release` and the library's release stages merge into one store interface with conformance tests (memory and Postgres).
- `packages/host`: gains the generic one-app-per-process server (`startAppServer` from `standalone.ts`, plus the storage/identity glue from `app-server.ts`). An app repo then needs only a few lines and an app definition to produce a Cloud Run image.
- `apps/gateway`: the **single** deployable gateway service, generic and configurable. The current hosted entry, `runtime.ts` and config replace the reference process, and `reference`/`e2e` stays as a profile so `pnpm gateway:dev` and the e2e compose files keep working. It owns the gateway Dockerfile target, migrate/provision, the members command, `smoke.mjs` and the deployment guide.
- `apps/gateway/deploy/`: a generic Cloud Run deploy profile (`deploy.mjs`, `configure-hosted.mjs`, `prepare-release.mjs`, gateway image build) plus `.env.example` with placeholders. The operator's real values live only outside git (see below).
- Gateway images are built only from a clean `embody` commit on `main` (or a release tag), and `prepare-release.mjs` refuses anything else.

## What stays in `embody-apps`

- Apps: `kanban`, `crm`, `trello`, `spec-runtime`, `admin` (the UI and app backend), and the app packages (`codex-theme`, `kanban-design`).
- Per-app image entries (each a thin call to `@embody/host`'s app server) and the kanban/crm/admin Dockerfile targets.
- App deploy (`deploy-apps.mjs` stage/activate, `release-images.mjs` for app targets, `deploy-admin-web.mjs`), now under `apps/*/scripts` or `scripts/`. They call the gateway through its published API or library exports, keep no gateway internals, and follow the same rules on identifiers.
- Local stacks (`dev-local`, `local-stack`, `split-stack`, `scale-stack`) run the gateway from the pinned `@embody/gateway` and `@embody/app-gateway` packages, or from the gateway image.
- No `apps/gateway`. `packages/platform` is deleted, or only app-side helpers remain after phase 2.

## Keeping deployment identifiers private

`embody` is public. `embody-apps` is private today, but its gateway code moves into `embody`, and the owner wants these identifiers kept out of both. The operator's cloud identifiers are: GCP project, region in a deployment context, Cloud Run service and service-account names, Artifact Registry paths, the public gateway URL, the demo workspace ID, and the JWT issuer when it equals a service name. Rules for every phase:

1. **No defaults in code.** Scripts and runtime config read these from env, or from a Secret Manager secret, and fail when one is missing. A generic issuer default (for example `embody-gateway`) is fine. A service name is not.
2. **Values live outside git.** An ignored `apps/gateway/deploy/.env.deploy` (and the app-repo equivalent) on the operator's machine. Only `.env.example` with placeholders is committed.
3. **Tests use made-up names**, such as `example-project`, `test-gateway` and `ws_test0001`.
4. **Docs and evidence use placeholders**, such as `<project>`, `<gateway-service>` and `<workspace-url>`. Real values go in the operator's private notes.
5. **CI guard in both repos.** It fails when a real identifier appears. The list comes from a CI secret (or is compared as hashes), so the guard never names what it protects.

Existing history keeps the old names. What makes them actually private is option C (D5): new project and service names at cutover that were never committed.

## Phases

Each phase ends in a merged PR and a working live gateway. Phases 1–3 do not touch production.

### Phase 0 — Land OAuth in `embody-apps` first, then freeze (owner decision: option 1)
1. Done 2026-12-12 (`embody-apps` #4). The in-flight P15-07 OAuth work finishes where it is: `feat/gateway-oauth` in `embody-apps`. Its uncommitted changes (26 files: `apps/gateway/src`, gateway scripts, `packages/platform`, `apps/admin` publish/workspace) are committed first, then reviewed, merged and deployed per that branch's upgrade plan. Consolidation does not touch those files until it lands.
2. `release-0/tolerant-tables` (2177e0d): finish it as part of the OAuth rollout if Release 0 is still the rollback path, otherwise drop it.
3. After OAuth lands, the freeze starts: no new gateway changes in `embody-apps`. New gateway work goes to `embody`.
4. Confirm that `feat/hosted-gateway`, `feat/admin-web-cloud` and `feat/admin-data-target` have nothing outside `origin/main` (checked 2026-12-12: all 0 ahead), then mark the `embody-apps-hosted` and old `embody-apps` checkouts for removal. Their ignored env files stay out of git. Only the values the new deploy env needs are copied to the operator's private env file or Secret Manager.

### Phase 0b — Scrub identifiers from `embody-apps` (½ day, right after OAuth lands)

Done 2026-12-13: `embody` #80 and `embody-apps` #6 (after #5, which scrubbed what OAuth #4 added). The `PRIVATE_IDENTIFIERS` secret is set in both repos and the guard runs in CI. Deploy scripts now read the target (`GCP_PROJECT`, `GCP_REGION`, `GATEWAY_SERVICE`, `GATEWAY_SERVICE_ACCOUNT`, `ADMIN_SERVICE`, `ARTIFACT_REGISTRY`, `GATEWAY_JWT_ISSUER`) from the operator's env file.

A small PR to `embody-apps` that applies the identifier rules to the current files, so they leave the public tree before consolidation starts. As of 2026-12-12 there are about 25 affected files:
- Deploy scripts with hardcoded project, region, service, service-account and registry values: `apps/gateway/scripts/deploy.mjs`, `deploy-apps.mjs` and `release-images.mjs`.
- The public gateway URL: `scripts/seed-cross-app-demo.mjs` and `apps/gateway/scripts/verify-brand.mjs`.
- Workspace ID and issuer defaults: `apps/gateway/src/config.ts`, `runtime.ts` and `app-server.ts`, and the scripts `configure-hosted.mjs`, `local-stack.mjs`, `split-stack.mjs` and `smoke.mjs`.
- Docs: `apps/gateway/docs/deployment.md`, `apps/gateway/README.md`, `docs/gcp-deployment-plan.md`, `docs/gateway-at-scale.md`, `docs/publish-and-clouds.md` and `infra/gcp/README.md`.
- Test fixtures: gateway `standalone`, `security`, `config`, `platform`, `remote` and the scale/Postgres integration tests; `packages/platform` tests; admin publish `images`/`gcp` tests.
- Leave these alone because they are not leaks: the admin localStorage keys, generic region examples in UI placeholders and validation messages, and `fake-gcp.ts`.
- Add the CI guard (rule 5).
- Exit: the guard passes on `embody-apps` `main`, and deploy and smoke still work from the operator's private env file.
- Same pass for `embody`: about 50 files mention the project, mostly MVP evidence docs (`docs/mvp/DEPLOYMENTS.md`, `docs/mvp/evidence/…`, `STATUS.md`) and `docs/implementation-plan/p15-07-oauth-gateway-plan.md`, plus Artifact Registry paths. They are scrubbed in the same way with a separate PR to `embody`.

### Phase 1 — Live framework on `main` (1 day)
1. Turn `deploy/demo-p15-07`'s 6f822c0 (`GatewayStore.listCredentials`; `PostgresGatewayStore` takes a pool config and migrates into the role's current schema; hosted key requests forward `credentialId`; GenUI item node) into a proper PR to `main` with tests and a changeset.
2. Land PR #78 (MCP session mode, OAuth upgrade-plan follow-up F1).
3. Retire `feat/admin-console-poc` and `deploy/demo-p15-07` once their content is on `main`.
4. Exit: an `embody` `main` commit exists that the `embody-apps` gateway (with OAuth) builds and passes `test` + `test:postgres` against (via `prepare-local-embody.mjs`).

### Phase 2 — Move the library pieces (2–3 days)
1. Move `scale.ts`, `catalog-api.ts`, the platform-store wiring from `platform.ts`, and the gateway-owned parts of `@embody-apps/platform` into `packages/gateway`, along with their tests (`platform.test.ts`, `remote.test.ts`, `security.test.ts`, `publish.test.ts`, `scale.integration.ts`, `postgres.integration.ts`). OAuth members and config code merged in phase 0 move with them.
2. Merge the two release models into one `ReleaseStore`, with memory and Postgres conformance. **Schema rule: no change to platform tables in this phase.** If the merged model needs one, put it in a separate migration step that is reviewed on its own.
3. Move `standalone.ts` + the app-server glue into `packages/host` as a generic app server.
4. Move Admin's control-plane logic (app key derivation, records-token signing, release writes) into `@embody/gateway`. The Admin app calls it (D2).
5. Put the public exports in `index.ts`, add a changeset and update the package README.
6. Exit: `embody` CI is green, and `embody-apps` passes after its imports are changed from local files to `@embody/gateway` and `@embody/host` (snapshot from this `main` commit). No behaviour change.

### Phase 3 — Move the service (2 days)
1. Replace `embody/apps/gateway` with the hosted gateway (entry, `runtime.ts`, config, identity, provision, members). Keep the `reference` profile for `gateway:dev`/e2e.
2. Bring over the gateway Dockerfile target, `smoke.mjs`, migrate, the database CA handling (a file path from env, not a committed provider certificate) and the deployment guide. Put the deploy scripts in `apps/gateway/deploy/` under the identifier rules. The image build no longer needs a vendored framework because it builds the workspace packages directly.
3. Integration tests that imported Admin or spec-runtime switch to fixtures, or to app images in a compose stack.
4. CI: gateway unit + Postgres tests, the image build, a container smoke against a throwaway Postgres, and the identifier guard.
5. Exit: the `embody` gateway image passes `smoke.mjs` against a local split stack that uses the `embody-apps` app images.

### Phase 4 — Cutover (½ day, operator present)
1. Build the gateway image from the `embody` `main` commit.
2. If D5 is accepted, the cutover goes to new, never-committed project and service names, so the old ones become worthless. In that case the database, secrets and IAM grants (gateway identity → app services) are set up in the new place first. Wait at least 5 minutes after IAM grants before switching traffic.
3. Schema check: diff the platform schema between the live revision and the new one. It should be identical, because phases 1–3 make no table changes. Back up first anyway.
4. Deploy a no-traffic revision, run `smoke.mjs` against its tagged URL, switch traffic and run smoke again. Rollback: send 100% of traffic back to the previous revision (or, with D5, back to the old service).
5. If app images changed in the same window, wait at least 5 minutes between stage and activate (IAM propagation, see the 2026-12-08 incident).

### Phase 5 — Delete and guard (½ day)
1. `embody-apps`: delete `apps/gateway` and the gateway-owned parts of `packages/platform`. Move app scripts to their apps, and update the root `README` and `pnpm` scripts.
2. Guard in `embody-apps` CI: fail if `apps/gateway` exists, or if `.embody/framework/source.json`'s commit is not an ancestor of `embody` `origin/main`. This needs `source.json` to record a commit on `main` and the repository URL instead of a local path.
3. `embody`: `prepare-release.mjs` refuses dirty or non-`main` builds. CODEOWNERS on `packages/gateway` and `apps/gateway`.
4. Remove stale checkouts (`embody-apps-hosted`, old `embody-apps`), prunable `/private/tmp` worktrees and gateway worktrees whose branches are merged.
5. Docs: update `docs/plans/central-mcp-gateway.md`, `docs/production/07-self-hosting-the-gateway.md` and the `embody-apps` README to point at the single source.

## Decisions for the owner

- **Option 1 (decided 2026-12-12):** the OAuth work lands in `embody-apps` first, then consolidation starts.
- **Deploy-profile location (decided 2026-12-12):** in `embody` under `apps/gateway/deploy/`, generic. Real identifiers are never committed.
- **D1 License.** The hosted gateway code is `UNLICENSED` in `embody-apps` and becomes Elastic-2.0 in `embody`, the same as the library. **Decided 2026-12-12 (accepted as recommended):** accept.
- **D2 Admin's control-plane logic.** Admin's Publish derives app keys, signs records tokens and writes releases. **Decided 2026-12-12 (accepted as recommended):** that logic moves into `@embody/gateway` (phase 2.4), while the Admin UI and backend stay in `embody-apps`.
- **D3 How `embody-apps` consumes the framework.** **Decided 2026-12-12 (accepted as recommended):** keep the `.embody/framework` snapshot for now, but only from `main` commits (phase 5 guard). Switch to npm `@embody/*` releases once GenUI is published.
- **D4 One gateway app or two.** **Decided 2026-12-12 (accepted as recommended):** one `apps/gateway` with `hosted` and `reference` profiles.
- **D5 Make the published identifiers worthless.** At cutover, move to a new GCP project and service names that were never committed. The other options were scrubbing only going forward, or rewriting history in both repos, which breaks every open PR and branch and still leaves forks and caches. **Decided 2026-12-12 (accepted as recommended):** scrub (phase 0b) plus new names at cutover. No history rewrite.

## Risks

- **Two release models disagree** (states, sources, revision semantics). Mitigation: write the conformance suite first, then the merged store, with no table changes (phase 2.2).
- **Live gateway runs a POC framework (`d0f2454`).** The OAuth rollout (phase 0) and phase 1 change behaviour before anything moves. Mitigation: test against a copy of the live platform schema. The OAuth upgrade plan §3 already lists the schema diff.
- **Parallel sessions.** Other sessions work on gateway code in both repos. Mitigation: OAuth lands first, then the freeze, then one owner per phase.
- **A new project at cutover (D5)** adds setup work (database, secrets, IAM). Mitigation: rehearse with the split stack, keep the old service as the rollback target until smoke passes, then decommission it.

## Done when

- `embody-apps` has no gateway source files, and its only references to the gateway are `@embody/gateway` imports.
- The live gateway runs an image whose source commit is on `embody` `main`.
- The identifier guard and phase 5 guards are on in both repos, and no real deployment identifier appears in either repo's current tree.
