# Dependabot automation: merge loop + fixer agent

Status: plan. Executed task-by-task by a local agent (opencode + qwen3.8:27b),
reviewed between tasks.

## Context (already true — do not redo)

- `.github/dependabot.yml` exists and works: monthly npm (root + companion
  module) and github-actions, electron/forge grouped, TypeScript <7 pinned.
- `.github/workflows/ci.yml` runs one job, `test` (npm ci, tsc --noEmit,
  vitest run) on every PR.
- Repo is public. Default branch `main`. No branch protection, auto-merge OFF,
  Actions default token is read-only.
- Precedent for a "fix" PR: commit 44e18a6 (adapt to Express 5) on top of
  dependabot PR #99.

## Goal

1. Safe dependabot PRs merge themselves once CI is green.
2. Risky or failing ones are labelled and handed to a fixer agent.
3. Nothing ever lands on `main` without green CI, and majors / Electron /
   `src/main/**` changes always get a human.

## Rules for every task (the executing agent must follow)

- Work on a branch `agent/<task-id>`. NEVER push to or commit on `main`.
- NEVER merge, approve, or close a PR. Open a PR for review at most.
- IGNORE `.agent/` entirely (state.json, JOURNAL.md). It belongs to an
  unrelated scheduled system and is not part of this work. Do not read it,
  do not act on it, do not edit it.
- Touch only the files listed in the task.
- Do not change repo settings (branch protection, auto-merge). Those are
  done by a human via `gh api`.
- When the acceptance check passes, stop and print `TASK <id> DONE` plus a
  one-paragraph summary. If blocked, print `TASK <id> BLOCKED: <reason>`.
  Do not improvise a bigger scope.

## Tasks (run strictly in order; one per opencode session)

### T1 — Auto-merge workflow
File: `.github/workflows/dependabot-automerge.yml`
- Trigger: `pull_request` (types opened, synchronize, reopened), job runs only
  if `github.actor == 'dependabot[bot]'`.
- `permissions: contents: write, pull-requests: write`.
- Use `dependabot/fetch-metadata@v2` to read update type.
- If update type is `version-update:semver-patch` or `semver-minor` AND the PR
  does not touch `electron`, `@electron-forge/*`, or any file under
  `src/main/`: run `gh pr merge --auto --squash "$PR_URL"`.
- Otherwise: add label `needs-human` (create the label if missing) and exit.
- Pin action versions the same way ci.yml does (major tag).
Acceptance: `npx --yes @action-validator/cli .github/workflows/dependabot-automerge.yml`
(or `actionlint` if installed) passes; file reviewed against the rules above.

### T2 — Failure triage workflow
File: `.github/workflows/dependabot-triage.yml`
- Trigger: `workflow_run` of workflow `CI`, types `completed`.
- Only when conclusion is `failure` and the head branch starts with
  `dependabot/`.
- Find the PR for that branch, add label `needs-fix`, post ONE comment
  containing the failed job names and the last 40 lines of the failing step
  log (use `gh run view --log-failed | tail -40`). Skip if label already set.
- Minimal permissions (`pull-requests: write`, `actions: read`).
Acceptance: workflow validates; comment text is built without interpolating
untrusted PR/branch text into `run:` shell directly (use env vars).

### T3 — Fixer agent definition
Files: `.opencode/agents/dep-fixer.md`, `scripts/dep-fix.sh`
- `dep-fixer.md`: opencode agent prompt. Input: a PR number. Job: check out the
  PR branch, run `npm ci && npm run install:companion && npx tsc --noEmit &&
  npx vitest run`, read errors, make the smallest source change that
  fixes them (see commit 44e18a6 for the style), re-run, commit
  `fix: adapt to <package> <version>`, push to the PR's own branch.
  Hard limits: max 3 fix attempts; never edit `package.json`/lockfiles except
  to revert a bump; if the fix needs more than ~5 files or any change under
  `src/main/` that imports `electron`, stop and label the PR `needs-human`.
  Never push to main. Never merge.
- `dep-fix.sh <pr>`: thin wrapper: `gh pr checkout`, then
  `opencode run --agent dep-fixer "Fix PR <pr>"`, then on exit code != 0 add
  label `needs-human`. `set -euo pipefail`, validates `<pr>` is an integer.
Acceptance: `bash -n scripts/dep-fix.sh` and `shellcheck` (if present) clean.

### T4 — Watcher (runs on SkullAi, serialised)
Files: `scripts/dep-watch.sh`, `scripts/systemd/dep-watch.service`,
`scripts/systemd/dep-watch.timer`
- Daily (originally every 30 min): `gh pr list --label needs-fix --state open`, drop any that
  already have `needs-human` or `fix-attempted`, take the OLDEST ONE only
  (single GPU, one job at a time), add label `fix-attempted`, run
  `scripts/dep-fix.sh <pr>`. Use `flock` so overlapping runs exit.
- Timer is a user unit; do NOT install or enable it. Just write the files.
Acceptance: `bash -n`, `systemd-analyze verify` on both units.

### T5 — Docs + dry run
Files: `docs/dependabot-automation.md`
- One page: how the loop works, labels (`needs-fix`, `fix-attempted`,
  `needs-human`), what a human must do for each, how to disable it.
- List the human-only repo settings still required (see below) as a checklist.
Acceptance: doc matches what T1–T4 actually built (re-read the files).

## Human-only steps (NOT for the local agent)

After T1 is reviewed and merged:
1. Enable repo auto-merge (`allow_auto_merge`).
2. Add branch protection on `main`: require status check `test`, no force
   push. Without this, `gh pr merge --auto` merges immediately.
3. Set Actions workflow permissions so workflows can create PR comments/labels
   (the workflows request what they need explicitly).
4. Install the systemd user timer after T4 review and a manual first run.
5. Check `gh` auth on SkullAi has `repo` scope for the watcher.

## Review gates

The orchestrator reviews each task's diff before the next one starts. A task that fails
review is re-run with the review notes appended to the prompt. No task is
merged to `main` by the agent; Tom merges the PRs.
