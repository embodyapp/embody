# POC P1: integration of the accepted MVP stack onto `main`

**Mission:** P1 in [POC.md](../POC.md) (PD3). **Date:** 2026-11-29. **Owner:** claude. **Spend:** $0 (no cloud resources).

## What was integrated

| Side | Ref | Content |
|---|---|---|
| Stack (ours) | `9fb9156` on `docs/mvp-poc-scope` = `origin/feat/mvp-m14-cli-journey` (`46103d4`) + the POC docs commit | M05–M14, M19, M20 (PRs #37–#41, #42, #43, #47–#50, #53, #54, #56) |
| `main` (theirs) | `origin/main` `47a8ade` | GenUI integration (#57, Phase 14), landing pages (#44, #46, #51, #52), dependabot npm group bump |

Merge base: `596af34`. The stack was 176 commits ahead and `main` 10 commits ahead. `origin/main` was **merged** into the stack (no rebase), so every per-PR commit and evidence SHA in `docs/mvp/evidence/` stays valid. `feat/mvp-m15-lifecycle` (#60) is **not** included (PD5).

Branch: `claude/mvp-poc-integration-961824`.

## Conflicts and resolutions

Nine files conflicted; everything else auto-merged. Each resolution keeps both sides' behavior. Items marked **behavior note** go beyond a textual union.

| File | Stack side | `main` side | Resolution |
|---|---|---|---|
| `packages/auth/src/index.ts` | `workspaceId`, `cacheMaxAge` options (hosted ES256 workspace pinning) | `maxTokenAgeSeconds` option (GenUI) | Both option sets. Validation and `jwtVerify` code had already auto-merged and are independent. |
| `packages/mcp/src/index.ts` (capabilities) | `tools.listChanged: !stateless` (M06 stateless MCP) | `resources: {}` when `readResource` is configured (GenUI views) | `tools: { listChanged: !stateless }` plus the conditional `resources` capability. |
| `packages/mcp/src/index.ts` (tool result) | `mcpResult(value, requestId)`: `_meta["embody/requestId"]` and `structuredContent` for any object result (M06) | `structuredContent: value` additionally spread for app-pinned GenUI views with plain-object results Textually: stack's `mcpResult(value, requestId)` then main's GenUI spread. The two contracts still contradicted each other at runtime; see [reconciliation](#reconciliation-stateless-mcp-and-genui-apps) (`fb1a42f`). |
| `packages/mcp/test/mcp.test.ts` | Parameterized cancellation test, stateful notification and stateless HTTP disconnect | Single stateful test, made race-free in `1beb293` (rejection captured before abort, `try/finally` close) | Stack's parameterized test with main's race-free synchronization applied to both cases. |
| `packages/host/src/index.ts` (`HostOptions`) | `durable` (drain endpoint, M20) | `presentation` (GenUI) | Both. |
| `packages/host/src/index.ts` (`/execute`) | Auth inside the active-count `try`, abort on `aborted`/`close`, request-only deadline (M08) | Added `reply.raw.once("close")` abort | Stack's version: it already aborts on reply close, so main's addition is subsumed. Taking both would have authenticated twice. |
| `packages/host/src/index.ts` (`createAppHost`) | `profile`, `durable`, `requestTimeoutMs` | `presentation` when `definition.genui` is set | Both. |
| `packages/host/src/index.ts` (hosted verifier) | Hosted ES256/JWKS workspace verifier | HS256 verifier gets `maxTokenAgeSeconds: 60` for GenUI apps | **Behavior note:** auto-merge left main's 60-second token-age bound on the HS256 reference verifier only. Added the same `maxTokenAgeSeconds: 60` for GenUI apps to the hosted ES256 verifier, so a GenUI app is not weaker in the hosted profile than in the reference one. Non-GenUI hosted apps are unchanged (the workspace check already bounds `exp - iat ≤ 300`). |
| `packages/gateway/src/index.ts` (`issueGatewayToken`) | ES256 requires a private key and `kid` | `ttlSeconds` validated to 1–300 | Both checks. Auto-merge had already taken main's `now + ttl` expiry. |
| `packages/gateway/src/index.ts` (`createGateway`) | Action/request/audit deadline validation; Fastify `requestTimeout`/`connectionTimeout` | `resourceTimeoutMs` validation; Fastify `forceCloseConnections: true` | All validations. **Behavior note:** in the merge commit, kept the stack's Fastify options without `forceCloseConnections: true`. The stack closes request-owned streams itself in `preClose` (aborting every request controller, then `mcp.close()`) and drains in-flight dispatches for up to 35 s in `onClose`, so a shutdown does not duplicate writes (M07/M17). Force-closing active sockets would cut that drain. `fb1a42f` then restores `forceCloseConnections: true` for stateful MCP only (see below). |
| `packages/gateway/src/index.ts` (`preClose`) | Abort all controllers, then `mcp.close()`; `onClose` in-flight drain | `preClose` → `mcp.close()`; `presentationContext()` helper | Stack's hooks (a superset) plus main's helper. |
| `packages/gateway/src/index.ts` (stream and HTTP execute) | `signal: requestSignals.get(request)` | `...presentationContext(request)` | Both fields in each `prepareDispatch` call. |
| `packages/gateway/package.json` | `@embody/auth` in `dependencies` (imported at runtime by `deployment-controller.ts` and `wake-forwarder.ts`), `@embody/storage` dev | `@embody/auth` moved to `devDependencies`, `@modelcontextprotocol/ext-apps` dev, newer `fastify`/`jose` | **Behavior note:** `@embody/auth` stays a runtime dependency, because the stack's gateway imports it at runtime; the packed gateway would otherwise fail to resolve it. Took main's version bumps and its `ext-apps` dev dependency. |
| `packages/host/package.json`, `packages/cloud-contracts/package.json` | `jose ^6.2.10`; `yaml` | `jose ^6.1.3`; `zod ^4.6.7` | Union with the newer ranges (`jose ^6.2.12`, `zod ^4.6.7`, `yaml ^2.9.0`). |
| `pnpm-lock.yaml` | — | — | Took `main`'s lockfile and re-resolved with `pnpm install` (pnpm 11.25.0). The resulting diff against `main` is limited to the stack's importer entries (`yaml`, workspace links) and `jose` 6.2.13 for `@embody/host`. |

## Reconciliation: stateless MCP and GenUI Apps

Commit `fb1a42f`, on top of the merge commit `38948ab`. This is the only behavior change beyond a union of both sides.

**Problem.** M06 made the gateway's MCP handler always stateless: each request gets a fresh SDK server with no replica-local session (the hosted profile needs this to scale to zero without sticky sessions). Main's GenUI broker negotiates the MCP Apps capability at `initialize` and reads it on later `tools/list`, `tools/call` and `resources/read` requests. A stateless server cannot see that capability on later requests. After the textual merge:

- `packages/gateway/test/genui-registration.test.ts` failed: no `_meta.ui` on listed tools.
- `packages/mcp/test/apps.test.ts` (3 cases) and `apps-denial.test.ts` (1 case) failed: M06 adds `structuredContent` to every object result, while GenUI requires that ordinary clients see an unchanged text-only result.
- `examples/kanban/test/interactive-hosts.test.ts` failed for the same `structuredContent` reason.
- The stateless gateway also advertised a `resources` capability it could never serve, contradicting [MCP.md](../MCP.md) ("the hosted profile advertises only tools").

**Resolution.** The gateway gets an explicit option, `mcp.sessionMode`:

| | `stateless` (default; hosted profile, `apps/gateway`) | `stateful` (opt-in; GenUI) |
|---|---|---|
| MCP sessions | none (M06) | SDK sessions; needs affinity behind several replicas |
| Capabilities | tools only; no `resources` (MCP.md) | tools plus `resources` (GenUI broker enabled) |
| Object results | `structuredContent` always (M06) | `structuredContent` only for an Apps host with the pinned view (GenUI) |
| Shutdown | stack's drain: abort request controllers, close MCP, wait for in-flight dispatches | main's `forceCloseConnections: true`, because session SSE streams have no request controller |

All stack behavior (M06, M07, M17 path) is unchanged because the default stays `stateless`. Main's GenUI behavior is unchanged when a caller opts in. The three main-side callers that drive GenUI through a gateway now opt in: `packages/gateway/test/genui-registration.test.ts`, `examples/kanban/test/interactive-hosts.test.ts` and `scripts/measure-genui.mjs`. The gateway README documents the option. No GenUI assertion was weakened.

### Packed M14 consumer needs `@embody/genui`

Main makes `@embody/mcp` and `@embody/host` depend on `@embody/genui`. The M14 packed consumer (`infra/mvp/m14/consumer.mjs`) installs the staged framework tarballs one by one in dependency order, so npm looked up `@embody/genui` on the public registry and got a 404. The recipe already stages every public `@embody/*` package. The fix adds `@embody/genui` to the install order after `@embody/core`, as main's `scripts/test-packed-consumer.mjs` already does. This is a test-harness change only. The first CI run on `fb1a42f` ([46291265221](https://github.com/embodyapp/embody/actions/runs/46291265221)) failed on this step on Node 24, and fail-fast cancelled Node 22.

## Verification

### Local runs (Node 24.21.0, pnpm 11.25.0, npm 11.19.0, Docker)

- Candidate: `fb1a42f`. The dirty flag is set because this doc was still uncommitted. `test:m14` was rerun after the consumer fix.
- Fixture: a fresh disposable `postgres:16-alpine` from `docker-compose.postgres-test.yml`, Compose project `embody-p1-integration`, loopback port 55801.
- Node 22 is not installed on this machine, so Node 22 coverage comes from CI.

| Command | Result |
|---|---|
| `pnpm verify` | pass: lint, license, typecheck, every workspace test, build, API report, format |
| `pnpm test:verification` | 114/114 pass, 0 skipped |
| `pnpm test:mvp` | passed: 692 passed, 0 failed, 0 skipped (also wrote `postgres` 16/16 and `gateway-store` 68/68) |
| `pnpm test:m08` | 221 / 0 / 0 |
| `pnpm test:m19` | 71 / 0 / 0 |
| `pnpm test:m20` | 80 / 0 / 0 |
| `pnpm test:m12` | 129 / 0 / 0 |
| `pnpm test:m13` | 100 / 0 / 0 |
| `pnpm test:m11` | 10 / 0 / 0 (local Docker build emulator) |
| `pnpm test:m14` | first run failed (`@embody/genui` 404, above); after the fix, 16/16 journey cases, 6 builds, 0 skipped |

The packed/distributed baselines (`test:baseline`, the e2e-artifacts matrix) ran in CI on Node 22 and 24. Both passed on the first run.

### CI

CI [46292590171](https://github.com/embodyapp/embody/actions/runs/46292590171) on `63f0808` (code is identical to `db0f175`; the later commits touch only docs) passed **all 10 checks**: `quality` (22, 24), `postgres-matrix` (22, 24: test:verification, test:mvp, m08, m19, m20, m12, m13, m11, m14), the `postgres` aggregate, `e2e-artifacts-matrix` (22, 24: packed/distributed baselines), `e2e-artifacts` and `terraform`.

Spend: $0. No cloud resources were created.
