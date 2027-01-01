# Dependabot automation: auto-merge loop + fixer agent

This repo auto-merges safe Dependabot PRs, triages failing ones, and hands
them to a fixer agent. The automation code was written by the local model
qwen3.8:27b via opencode, task by task, per
`docs/plans/2026-12-19-dependabot-agents.md`.

## How the loop works

1. **Dependabot opens a PR.** CI (workflow `CI`, job `test`) runs on it.
2. **`dependabot-automerge`** (on `pull_request` opened/synchronize/reopened,
   for every push to a Dependabot-authored PR) fetches update metadata. If the
   update type is `semver-patch` or `semver-minor` (or `semver-major` for GitHub
   Actions), the dependency is not
   `electron` or `@electron-forge/*`, and nothing under `src/main/` changed, it
   runs `gh pr merge --auto --squash` — the PR merges once the required checks
   pass. Anything else has auto-merge disarmed and gets `needs-review`. A PR
   with a non-Dependabot commit (the fixer's) is also held if it changes
   `tests/`, `scripts/`, `.github/`, `.opencode/`, or a vitest/tsconfig file.
3. **If CI fails**, the `dependabot-triage` workflow (on `workflow_run` of
   `CI` completion, only for `dependabot/*` head branches) posts one comment
   on the PR with the failed job names and the last 40 lines of the failing
   log (`gh run view --log-failed | tail -40`), then adds `needs-fix`. It
   skips PRs already labelled `needs-fix`.
4. **The watcher** (`scripts/dep-watch.sh`, daily (06:30) via the
   `dep-watch.timer` user unit, `flock`-guarded against overlap) lists open
   PRs labelled `needs-fix`, drops any that also have `needs-human` or
   `fix-attempted`, and takes the **oldest one only** (single GPU, one job at
   a time). It labels the PR `fix-attempted` first, then runs
   `scripts/dep-fix.sh <pr>`.
5. **`dep-fix.sh`** checks the PR branch out (refusing a dirty working tree),
   runs the `dep-fixer` agent via `opencode run --auto --agent dep-fixer`
   under a 30-minute cap (`DEP_FIX_TIMEOUT`, seconds), and returns to the
   original branch. If the cap is hit it unloads the model from Ollama,
   discards half-finished edits and exits 124; `dep-watch.sh` then allows one
   retry (see Labels).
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
| `needs-fix` | Triage workflow, when CI fails on a `dependabot/*` branch | Failing Dependabot PR, queued for the fixer | Nothing, unless it is still failing later: the watcher picks up the oldest one within a day |
| `fix-attempted` | `dep-watch.sh`, before running the fixer | The fixer agent has already tried this PR; the watcher will not retry it (except after a first timeout, see `fix-timeout-1`) | If CI is still red after the fix, fix or merge it manually (the loop will not touch it again) |
| `fix-timeout-1` | `dep-watch.sh`, when the first fixer run hits the time cap | The fixer timed out once; `fix-attempted` is removed so the next watcher run retries the PR once. A second timeout adds `needs-human`. | Nothing; look at the PR only if it ends up `needs-human` |
| `needs-review` | Auto-merge workflow | Held by policy: non-Actions major, Electron, `src/main/`, or a changed check. The fixer still works on it if CI fails. | Review and merge by hand |
| `needs-human` | Fixer agent or `dep-fix.sh` on give-up (or two timeouts) | The fixer could not do it | Fix or merge by hand |

## Setup

- A ruleset on `main` requiring the checks `test` and `dependency-review`, with
  no force push or deletion. **Without required checks, `gh pr merge --auto`
  merges immediately without waiting for CI.**
- Repository auto-merge (`allow_auto_merge`) enabled.
- `gh` auth on SkullAi with `repo` scope.
- A dedicated clone for the watchers:
  `git clone https://github.com/ReynoldsProductions/PConAir.git ~/agents/PConAir`.
- The user timer: copy `scripts/systemd/dep-watch.service`,
  `dep-watch.timer`, the `audit-watch` pair and `notify-failure@.service` to `~/.config/systemd/user/`,
  then `systemctl --user daemon-reload` and
  `systemctl --user enable --now dep-watch.timer`.

## How to disable

- Stop the timer: `systemctl --user disable --now dep-watch.timer`.
- Turn off the two GitHub workflows: untick them in the Actions tab of the
  repo UI, or delete `.github/workflows/dependabot-automerge.yml` and
  `.github/workflows/dependabot-triage.yml`.
- Turn off repository auto-merge (`allow_auto_merge`).

## Models: which model for which job

The fixer and the other local agents run through opencode on Ollama (SkullAi,
one Quadro P6000 24 GB), reasoning off (`#none`). Two bakeoffs (2026-12-19 and
2026-12-24; 3 runs per model on one task, so indicative only) compared a dense
27B with several mixture-of-experts (MoE) models on a replayed Dependabot fix.
The task was `@companion-module/base` 2.1.3 -> 2.2.2, whose real fix was a
two-file pin back to `~1.15.1`.

| Model | Passed | Speed (tokens/s) | Use it for |
|---|---|---|---|
| `qwen3.8:27b` (dense) | 2 of 3 | ~31 | **Default.** The Dependabot fixer, the audit fixer, and any edit that has to be right. A run takes 10-20 minutes; about one in three times out. |
| `qwen3-coder:30b` (MoE) | 1 of 3 | ~62 | **Fast lane.** First drafts, boilerplate, docs, read-only exploration. Always behind a diff-scope check: in two failed runs it edited 10 and 6 files. |
| `qwen3.6:27b-coding`, Qwen4-35B-A3B, Qwen3-Next-80B-A3B | 0 of 3 each | 33 / 48 / 38 | Tested and removed. Larger MoE models were not more accurate than the dense 27B on this task. |

Rules that held in both bakeoffs:
- Keep reasoning off; the default caused runaway generations that blocked the GPU.
- Never trust the model's "done": the acceptance check (typecheck and tests) decides.
- CI and workflow YAML written by either model had bugs in the earlier bakeoff, so review it.
- Security-critical code (auth, sessions, CSRF, crypto) is not delegated without line-by-line review.
- After a timeout, run `docker exec ollama ollama stop <model>`; Ollama keeps generating after the client dies.

A fixer run is capped at 30 minutes (`DEP_FIX_TIMEOUT`). The bakeoff passes all
finished in under 12 minutes, and every failure was a runaway that hit the
cap. A first timeout gets one retry; a second hands the PR to a human. Two
capped attempts take at most about an hour, inside the 2 h `TimeoutStartSec`
of `dep-watch.service`.

## Known limits

- `shellcheck` and `actionlint` were not available when this was written;
  the scripts were checked with `bash -n` and `systemd-analyze verify` only.
- SkullAi has a single GPU, so the watcher handles one fix at a time and
  never starts a second while one is running.
- Electron upgrades and any change under `src/main/` always need review —
  by design, never auto-merged and off-limits to the fixer.
- A PR that has been attempted is not retried after a normal run: if the
  fixer's push still fails CI, it stays labelled `needs-fix` + `fix-attempted`
  for a human. The one exception is a time-cap timeout, which gets one retry.
- `scripts/audit-fix.sh` caps its one fixer pass at 30 minutes
  (`AUDIT_FIX_TIMEOUT`); a timeout hands the issue to a human, with no retry.
