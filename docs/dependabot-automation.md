# Dependabot automation: auto-merge loop + fixer agent

This repo auto-merges safe Dependabot PRs, triages failing ones, and hands
them to a fixer agent. The automation code was written by the local model
qwen3.8:27b via opencode, task by task, per
`docs/plans/2026-12-19-dependabot-agents.md`.

## How the loop works

1. **Dependabot opens a PR.** CI (workflow `CI`, job `test`) runs on it.
2. **`dependabot-automerge`** (on `pull_request` opened/synchronize/reopened,
   only for `dependabot[bot]`) fetches update metadata. If the update type is
   `semver-patch` or `semver-minor`, the dependency is not `electron` or
   `@electron-forge/*`, and `gh pr diff --name-only` shows nothing under
   `src/main/`, it runs `gh pr merge --auto --squash` — the PR merges once CI
   is green. Anything else gets the `needs-human` label.
3. **If CI fails**, the `dependabot-triage` workflow (on `workflow_run` of
   `CI` completion, only for `dependabot/*` head branches) posts one comment
   on the PR with the failed job names and the last 40 lines of the failing
   log (`gh run view --log-failed | tail -40`), then adds `needs-fix`. It
   skips PRs already labelled `needs-fix`.
4. **The watcher** (`scripts/dep-watch.sh`, every 30 minutes via the
   `dep-watch.timer` user unit, `flock`-guarded against overlap) lists open
   PRs labelled `needs-fix`, drops any that also have `needs-human` or
   `fix-attempted`, and takes the **oldest one only** (single GPU, one job at
   a time). It labels the PR `fix-attempted` first, then runs
   `scripts/dep-fix.sh <pr>`.
5. **`dep-fix.sh`** checks the PR branch out (refusing a dirty working tree),
   runs the `dep-fixer` agent via `opencode run --auto --agent dep-fixer`,
   and returns to the original branch.
6. **The `dep-fixer` agent** (`.opencode/agents/dep-fixer.md`) runs
   `npm ci && npm run install:companion && npm run typecheck && npm test`,
   makes the smallest source change that fixes the failures, commits `fix:
   adapt to <package> <version>`, and pushes to the PR's own branch.
   Hard limits: max 3 fix attempts; no `package.json`/lockfile edits (except
   reverting the bump); more than ~5 files or any `src/main/` file that
   imports `electron` → give up. On give-up it labels the PR `needs-human`,
   and `dep-fix.sh` also adds `needs-human` on any non-zero exit.

## Labels

| Label | Who sets it | Meaning | What a human does |
|---|---|---|---|
| `needs-fix` | Triage workflow, when CI fails on a `dependabot/*` branch | Failing Dependabot PR, queued for the fixer | Nothing, unless it is still failing later: the watcher picks up the oldest one within ~30 min |
| `fix-attempted` | `dep-watch.sh`, before running the fixer | The fixer agent has already tried this PR; the watcher will never retry it | If CI is still red after the fix, fix or merge it manually (the loop will not touch it again) |
| `needs-human` | Auto-merge workflow (major, `electron`, `@electron-forge/*`, or `src/main/` change); fixer agent or `dep-fix.sh` on give-up | Needs human review: risky update or the fixer gave up | Review the PR (major bumps and any `src/main/**` / Electron work are always human-only), fix or merge by hand |

## Human-only setup (checklist)

- [ ] Add branch protection on `main` requiring the status check `test`
      (and no force push). **Do this before enabling auto-merge**, otherwise
      `gh pr merge --auto` merges immediately without waiting for CI.
- [ ] Enable repository auto-merge (`allow_auto_merge`).
- [ ] Confirm Actions workflow permissions (Settings → Actions → permissions)
      allow the workflows' declared permissions: `contents: write`,
      `pull-requests: write` (auto-merge); `pull-requests: write`,
      `issues: write`, `actions: read` (triage).
- [ ] Confirm `gh` auth on SkullAi has `repo` scope (the watcher and fixer
      call `gh` directly).
- [ ] Do one manual dry run: `scripts/dep-watch.sh` from the repo root
      (should print `dep-watch: no open PRs need fixing` when nothing is queued).
- [ ] Install the user timer: copy `scripts/systemd/dep-watch.service` and
      `scripts/systemd/dep-watch.timer` to `~/.config/systemd/user/`, then
      `systemctl --user daemon-reload` and
      `systemctl --user enable --now dep-watch.timer`.

## How to disable

- Stop the timer: `systemctl --user disable --now dep-watch.timer`.
- Turn off the two GitHub workflows: untick them in the Actions tab of the
  repo UI, or delete `.github/workflows/dependabot-automerge.yml` and
  `.github/workflows/dependabot-triage.yml`.
- Turn off repository auto-merge (`allow_auto_merge`).

## Known limits

- The workflows are untested until a real Dependabot PR arrives (no PR has
  triggered them yet).
- `shellcheck` and `actionlint` were not available when this was written;
  the scripts were checked with `bash -n` and `systemd-analyze verify` only.
- SkullAi has a single GPU, so the watcher handles one fix at a time and
  never starts a second while one is running.
- Electron upgrades and any change under `src/main/` always need a human —
  by design, never auto-merged and off-limits to the fixer.
- A PR that has been attempted is never retried: if the fixer's push still
  fails CI, it stays labelled `needs-fix` + `fix-attempted` for a human.
