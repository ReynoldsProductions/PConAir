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
| `needs-fix` | Triage workflow, when CI fails on a `dependabot/*` branch | Failing Dependabot PR, queued for the fixer | Nothing, unless it is still failing later: the watcher picks up the oldest one within ~30 min |
| `fix-attempted` | `dep-watch.sh`, before running the fixer | The fixer agent has already tried this PR; the watcher will not retry it (except after a first timeout, see `fix-timeout-1`) | If CI is still red after the fix, fix or merge it manually (the loop will not touch it again) |
| `fix-timeout-1` | `dep-watch.sh`, when the first fixer run hits the time cap | The fixer timed out once; `fix-attempted` is removed so the next watcher run retries the PR once. A second timeout adds `needs-human`. | Nothing; look at the PR only if it ends up `needs-human` |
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

- The workflows are untested until a real Dependabot PR arrives (no PR has
  triggered them yet).
- `shellcheck` and `actionlint` were not available when this was written;
  the scripts were checked with `bash -n` and `systemd-analyze verify` only.
- SkullAi has a single GPU, so the watcher handles one fix at a time and
  never starts a second while one is running.
- Electron upgrades and any change under `src/main/` always need a human —
  by design, never auto-merged and off-limits to the fixer.
- A PR that has been attempted is not retried after a normal run: if the
  fixer's push still fails CI, it stays labelled `needs-fix` + `fix-attempted`
  for a human. The one exception is a time-cap timeout, which gets one retry.
- `scripts/audit-fix.sh` caps its one fixer pass at 30 minutes
  (`AUDIT_FIX_TIMEOUT`); a timeout hands the issue to a human, with no retry.
