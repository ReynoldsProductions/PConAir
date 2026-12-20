# Supply-chain security: fix open vulns + keep them fixed

Status: plan. Same execution model as `2026-12-19-dependabot-agents.md`: local
agent (opencode + `qwen3.8:27b`) does one small task per session on a branch
`agent/<id>`; the orchestrator reviews every diff; a human merges.

## Context (verified 2026-12-19, do not re-derive)

- `npm audit --omit=dev` on the root project: **2 high** findings; companion
  module: 0.
  - `ws` 8.22.0 (direct dep, `^8.22.0`): memory-exhaustion DoS via unbounded
    automatic pongs. PConAir runs a `WebSocketServer` (`src/main/server.ts`),
    so it is reachable. Fixed in later 8.x (latest 8.23.4).
  - `ip-address` 10.2.0 (direct dep, `^10.2.0`): 8 advisories (SSRF /
    trust-boundary bypasses in IPv4/IPv6/CIDR classification, two parsing DoS).
    Used by `src/main/security/ip-allowlist.ts` (the LAN allowlist) and
    `src/main/packages/data-sources.ts`. Fixed in >10.7.3 (latest 10.7.7).
  - Both fixes are inside the existing semver ranges, so `npm audit fix`
    (no `--force`) is a lockfile-only change.
- Repo state: Dependabot **alerts and security updates are disabled**, secret
  scanning disabled, no branch protection on `main`, repo auto-merge off. The
  `gh` token lacks `admin:repo_hook`, so these are human-only (see end).
- No `npm audit` / dependency-review / CodeQL step exists in CI.
  Actions are pinned to major tags, not SHAs.
- Dependabot version updates are monthly; the auto-merge / triage / watcher
  loop is documented in `docs/dependabot-automation.md`.
- Tools NOT available: `jq`, `shellcheck`, `actionlint`. Do not install them.

## Rules for every task (the executing agent must follow)

All rules from `2026-12-19-dependabot-agents.md` apply (branch `agent/<id>`,
never push/commit to `main`, never merge/approve/close, ignore `.agent/`, touch
only listed files, print `TASK <id> DONE` / `BLOCKED: <reason>`). Plus:

- Never run `npm audit fix --force`, `npm install <pkg>@<major>`, or edit
  `package.json` except where the task says so.
- Do not use any git history command to look for answers.
- Attribute only the local model in commits: trailer
  `Assisted-by: qwen3.8:27b (via opencode)`. No other AI tool/model names.

### Pitfalls the orchestrator puts in EVERY prompt (each one burned a task)

1. `gh pr add-label` does not exist; use `gh pr edit <pr> --add-label X`.
2. Use `github.event.pull_request.html_url`, never `.url` (API URL; gh rejects it).
3. A workflow step whose outputs are read later needs an `id:`.
4. Never put `${{ }}` inside a `run:` body; pass values through `env:`.
5. `jq` is not installed: use `gh ... --jq '<expr>'`, and end with `// empty`
   so an empty result is `""`, not `null`.
6. Capture exit codes with `rc=0; cmd || rc=$?` (never `if ! cmd; then rc=$?`).
7. Under systemd, node/npm come from nvm: source `~/.nvm/nvm.sh`.
8. Models stop mid-way and declare victory: acceptance commands must be run
   and their output pasted; "tests pass" is verified by the orchestrator.
9. Run opencode with `--model ollama/qwen3.8:27b#low` (a `low` variant is defined in
   `~/.config/opencode/opencode.json`): a trivial prompt takes 3.7 s vs 63 s at the
   default reasoning level, and the default caused 25k-token runaway generations
   that blocked the single GPU for ~40 min.
10. Run every task in a git worktree OUTSIDE `~/dev` (e.g. `~/agent-logs/wt/<id>`):
    a stray empty `/home/tom/dev/package.json` crashes vitest's config loading for
    anything under `~/dev`, and the agent wastes its time on workarounds. Run
    `npm ci && npm run install:companion` in the worktree first.
11. Cap each run at ~75 min; the 27B can take over an hour on multi-file work.

## Part A: fix what is open now

Run strictly in order, one session each.

### V1 — Regression tests for the IP allowlist (before touching versions)
Files: `tests/ip-allowlist-edge-cases.test.ts` (new; only if the existing tests
do not already cover these - check `tests/` for `ip-allowlist` first).
- Characterize `src/main/security/ip-allowlist.ts` on the CURRENT version:
  leading-zero IPv4 octets (`192.168.001.010`), IPv4-mapped IPv6
  (`::ffff:192.168.1.5`), CIDR suffix inputs, `fe80::` link-local, IPv4 vs IPv6
  subnet comparisons. Assert today's behavior; for any case where today's
  behavior looks unsafe (an outsider admitted), write the test asserting the
  SAFE behavior, mark it `it.fails`/skipped with a comment, and report it.
- File does not import `electron`; no electron mock needed.
Acceptance: `npx vitest run tests/ip-allowlist-edge-cases.test.ts` passes.

### V2 — Lockfile security bump
Files: `package-lock.json` only (and `package.json` only if `npm audit fix`
raises a range, which it should not).
- Run `npm audit fix` (no `--force`). Then `npm audit --omit=dev` must report
  0 high/critical. If it still reports findings that need `--force` or a major,
  STOP: `TASK V2 BLOCKED: <package and why>` (human decides).
- Run `npm run typecheck && npm test` (full vitest ~2 min), and
  `npm run install:companion && cd packages/companion-module-pconair && npm audit`.
Acceptance: audit shows 0 high/critical for prod deps; typecheck and all tests
green including V1's. PR body must list old -> new versions of every package
that changed, and call out `ws` and `ip-address` for a human skim of their
changelogs (trust-boundary code). **Human merges; never auto-merged.**

### V3 — Scheduled audit workflow (finds new vulns between Dependabot runs)
File: `.github/workflows/security-audit.yml`
- Triggers: `schedule` weekly (`0 6 * * 1`, UTC), `workflow_dispatch`.
- Permissions: `contents: read`, `issues: write`. Node 24, `npm ci`,
  `npm run install:companion`.
- Run `npm audit --omit=dev --json` for root and for
  `packages/companion-module-pconair`; count `high`+`critical`.
  If > 0: ensure label `security-audit` exists, then create ONE open issue
  titled `Security audit: <n> high/critical in production dependencies` or, if
  one is already open with that label, comment/update it (dedupe; never open a
  second). If 0 and an open `security-audit` issue exists, close it with a
  comment. Issue body: advisory names + affected packages (text from npm
  audit is untrusted: write to a file, post with `--body-file`).
- Untrusted text only via files/env. `gh` auth via `GH_TOKEN` env.
Acceptance: YAML parses; logic reviewed against pitfalls 1-5 above.

### V4 — Dependency review on every PR (blocks NEW vulns, not old ones)
File: `.github/workflows/dependency-review.yml`
- Trigger `pull_request`; permissions `contents: read`, `pull-requests: write`.
- `actions/checkout@v7` then `actions/dependency-review-action@v4` with
  `fail-on-severity: high`, `comment-summary-in-pr: on-failure`.
- Needs the repo dependency graph (public repo: available). If the action
  errors with "dependency graph not enabled", report it; do not work around it.
Acceptance: YAML parses. (Becomes a required check only after a human adds it
to branch protection.)

## Part B: schedule Qwen to keep this fixed

Principle: **do not use the LLM where a deterministic command suffices.**
`npm audit fix` is deterministic; Qwen is only called when the bump breaks the
build, exactly like the existing `dep-fixer`.

### The schedule (what runs when, and where)

| What | Where | When | Uses GPU/Qwen? |
|---|---|---|---|
| Dependabot version updates | GitHub | monthly (existing) | no |
| Dependabot **security updates** (human enables) | GitHub | immediately on advisory | no |
| `security-audit.yml` (V3) | GitHub Actions | weekly Mon 06:00 UTC | no |
| `dependency-review.yml` (V4) | GitHub Actions | every PR | no |
| Existing watcher `dep-watch` (needs-fix PRs) | SkullAi user timer | every 30 min | only if a PR is queued |
| **Audit watcher** (V5) | SkullAi user timer | every 6 h | only if the bump breaks tests |

Security-update PRs from Dependabot already flow through the existing loop
(auto-merge for patch/minor, triage on failure, fixer for `needs-fix`).
V5 covers what Dependabot does NOT: advisories on a transitive dependency
with no PR, and the weekly audit issue.

### V5 — Audit fixer + watcher
Files: `scripts/audit-fix.sh`, `scripts/audit-watch.sh`,
`scripts/systemd/audit-watch.service`, `scripts/systemd/audit-watch.timer`;
extend `.opencode/agents/dep-fixer.md` ONLY if needed (prefer a new
`.opencode/agents/audit-fixer.md`).
- `audit-watch.sh`: same skeleton as `scripts/dep-watch.sh` (strict mode, nvm
  source, `flock`, dirty-tree refusal exit 3, `gh --jq ... // empty`). Find the
  oldest open issue labelled `security-audit` and NOT labelled `fix-attempted`
  or `needs-human`. If an `agent/audit-*` PR is already open, exit 0 (one at a
  time). Label the issue `fix-attempted` first, then run `audit-fix.sh`.
- `audit-fix.sh <issue>`: validate integer; clean-tree check; create branch
  `agent/audit-<YYYYMMDD>` from `main` (never commit on main); run
  `npm ci && npm audit fix` (no force); if `npm audit --omit=dev` is now clean
  AND `npm run typecheck && npm test` pass -> commit lockfile only
  (`fix(deps): npm audit fix for <issue>`, trailer as above), push the
  branch, open a PR labelled `security` and `needs-human`, comment on the
  issue with the PR link. If the bump breaks typecheck/tests, run
  `opencode run --auto --agent audit-fixer` with the same hard limits as
  `dep-fixer` (3 attempts, <=5 files, no `package.json` edits, no
  electron-importing `src/main/` changes; on give-up label the issue
  `needs-human` and exit non-zero). If `npm audit fix` leaves findings that
  need `--force`/a major: label the issue `needs-human`, comment which
  packages and why, exit 0. Return to the original branch via `trap`.
- Units: user units mirroring `dep-watch` (`TimeoutStartSec=3h`, every 6 h),
  with the "NOT installed by default" header. Do not install or enable.
- Never auto-merge: PRs come from the user's `gh` account, so
  `dependabot-automerge.yml` ignores them by design. A human always merges
  security changes made by an agent.
Acceptance: `bash -n` on both scripts; `systemd-analyze verify` on both units;
dry run of the issue-selection query read-only (prints empty when no issue).
Do NOT run `audit-fix.sh` against real issues in this task.

### V6 — Pin GitHub Actions to commit SHAs (optional, supply-chain hardening)
Files: every `uses:` line in `.github/workflows/*.yml`.
- Replace `owner/repo@vN` with `owner/repo@<40-char-sha> # vN`. Resolve each
  SHA read-only: `gh api repos/<owner>/<repo>/git/ref/tags/<vN> --jq .object.sha`
  (if the object type is `tag`, dereference with `.../git/tags/<sha>`).
  Verify each SHA resolves with `gh api repos/<owner>/<repo>/commits/<sha>`.
- Dependabot's `github-actions` ecosystem already updates SHA-pinned actions
  and keeps the `# vN` comment, so monthly updates keep working.
Acceptance: YAML parses for every file; `grep -n 'uses:'` shows no `@v` tags
left; each SHA verified. One PR, human reviews the SHA list.

### V7 — Docs
File: `docs/dependabot-automation.md` (extend, keep it one page-ish).
- Add a "Security" section: the schedule table above, the `security-audit`
  issue lifecycle, `fix-attempted` / `needs-human` for issues, how to disable
  `audit-watch.timer`, and the human-only checklist below.
Acceptance: every command/path in the doc matches the merged files.

## Review gates

Orchestrator reviews each diff against the pitfalls list before the next task.
A failed review = re-run with findings appended. V1 and V2 are reviewed with
extra care (trust-boundary library; verify behavior, do not trust "tests
pass" claims). PRs merge only after CI `test` is green. Humans merge V2, V5.

## Human-only steps (not for the local agent)

1. Settings -> Code security: enable **Dependabot alerts** and **Dependabot
   security updates** (and secret scanning + push protection). Or
   `gh auth refresh -s admin:repo_hook` and the orchestrator does it.
2. Branch protection on `main`: require checks `test` and `dependency-review`,
   no force push. Before enabling repo auto-merge.
3. Merge V2 (the actual vulnerability fix) promptly: it is the only task that
   closes the open advisories.
4. Install `audit-watch.timer` only after V5 review and one manual run:
   copy units to `~/.config/systemd/user/`, `systemctl --user daemon-reload`,
   `systemctl --user enable --now audit-watch.timer`.
5. Decide whether to move Dependabot version updates from monthly to weekly
   for the root npm ecosystem (security updates are separate and immediate).

## Out of scope / not covered

- Runtime/package-registry compromise detection (typosquats, malicious new
  versions): `dependency-review` helps with known advisories only. Consider
  npm provenance / `npm audit signatures` later.
- Electron itself: upgrades stay a scheduled human event (see the Electron upgrade cadence in the repo guidance file).
- CodeQL / code scanning, SBOM generation: possible follow-ups.
