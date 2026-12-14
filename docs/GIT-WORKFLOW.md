# Git Workflow & Repository Hygiene

This repository uses **trunk-based development** on `main` with short-lived, single-purpose branches and pull requests.

## Core Rules

1. **`main` is always green and deployable.**
   All changes land via pull request with required CI checks passing (`quality (22)`, `quality (24)`, `postgres`, `e2e-artifacts`).
2. **One branch = one PR = one focused task.**
   Target small PRs that merge within 1–3 days. Avoid pushing orphan branches to `origin` without an open PR.
3. **Standard branch naming.**
   Use `<type>/<short-kebab-topic>`:
   - `feat/<topic>` — new functionality
   - `fix/<topic>` — bug fix
   - `docs/<topic>` — documentation or plan updates
   - `chore/<topic>` — maintenance, CI, dependencies, repo config
   - `refactor/<topic>` — code restructuring without behavior change
   - `test/<topic>` — test-only additions or fixes

   Avoid pushing auto-generated agent branch names (e.g. `claude/<random-words>`, `review/<sha>`) to `origin`. If an agent creates a temporary branch, rename it before opening a PR (`git branch -m <type>/<topic>`).
4. **Rebase onto `origin/main` instead of back-merging.**
   Keep branch diffs easy to review:
   ```sh
   git fetch origin
   git rebase origin/main
   ```
5. **Squash or rebase merge; always delete merged branches.**
   GitHub's `delete_branch_on_merge` is enabled, so remote branches are deleted automatically when a PR merges.

## Working with Worktrees (Humans & AI Agents)

Git worktrees are great for parallel sessions, but forgotten worktrees accumulate fast and lock stale branches.

- **Always remove a worktree when its task is done or abandoned:**
  ```sh
  git worktree remove <path>
  git branch -d <branch>
  ```
- **Never leave long-lived WIP worktrees sitting dirty.**
  If you want to pause an experiment without keeping an open branch or worktree, commit the WIP and save it as a local archive tag:
  ```sh
  git tag archive/<topic> <branch>
  git worktree remove <path>
  git branch -D <branch>
  ```
  You can restore it anytime later with:
  ```sh
  git checkout -b feat/<topic> archive/<topic>
  ```

## Staleness & Cleanup Cadence

Run the built-in hygiene script weekly (or after finishing a milestone):

```sh
# Dry-run audit: shows stale local branches, extra worktrees, orphan remote branches, and aging PRs
pnpm git:tidy

# Safely prune merged/gone local branches and clean merged worktrees
pnpm git:tidy -- --apply
```

### WIP & PR limits

- **Max 3–5 active open PRs** at a time (excluding Dependabot).
- **14-day rule:** Any open PR or remote branch untouched for >14 days should be rebased and finished, closed, or archived as a local `archive/*` tag.
- **Dependabot:** `.github/dependabot.yml` groups minor/patch npm updates weekly and caps open PRs at 3. Major toolchain bumps (`typescript`, `eslint`, `vitest`, `vite`, `@types/node`, `@changesets/cli`) are ignored by Dependabot and upgraded intentionally in dedicated PRs.

## Recommended Local Git Config

Run once per clone (safe, repo-local):

```sh
git config fetch.prune true
git config pull.rebase true
git config push.autoSetupRemote true
git config rebase.autoStash true
git config branch.sort -committerdate
```
