#!/usr/bin/env bash
# Security audit fixer runner. See docs/plans/2026-12-19-dependabot-agents.md (V5).
#
# usage: ./scripts/audit-fix.sh --dry-run
#        ./scripts/audit-fix.sh <issue-number>
#
# --dry-run: install from lock, audit production deps, print the fix/escalate
# plan and exit 0 (no branch, no changes, no gh writes).
# <issue-number>: same audit on a fresh branch from origin/main, apply the
# FIX lines, guard against out-of-scope changes, run checks (with one
# audit-fixer agent pass if they fail), then commit, push and open a PR
# labelled security + needs-human. Escalations or guard failures label the
# issue needs-human and discard the branch. Always returns to the original
# branch.
set -euo pipefail

usage() {
  echo "usage: audit-fix.sh --dry-run | audit-fix.sh <issue-number>" >&2
}

if [ "$#" -ne 1 ] || { ! [ "$1" = "--dry-run" ] && ! [[ "$1" =~ ^[0-9]+$ ]]; }; then
  usage
  exit 2
fi
MODE="$1"

# node/npm live under nvm and are not on a systemd unit's PATH; load nvm if
# present. nvm.sh is not written for `set -u`, so relax it around the source.
if [ -f "$HOME/.nvm/nvm.sh" ]; then
  export NVM_DIR="$HOME/.nvm"
  set +u
  . "$NVM_DIR/nvm.sh"
  set -u
fi

# Run from the repo root regardless of how the script was invoked.
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Fail clearly if a required binary is missing from PATH.
for tool in gh npm node git; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "audit-fix: $tool not found in PATH" >&2
    exit 4
  fi
done

export AUDIT="$(mktemp)"
PLAN="$(mktemp)"
cleanup() {
  # Skip on detached HEAD (no branch to return to).
  if [ -n "${ORIGINAL_BRANCH:-}" ]; then
    git checkout "$ORIGINAL_BRANCH" >/dev/null 2>&1 || true
  fi
  rm -f "$AUDIT" "$PLAN"
}
trap cleanup EXIT

# Read $AUDIT (npm audit --json output) and print one line per HIGH or
# CRITICAL finding:
#   FIX <name> <version>    when the fix is a direct, same-package,
#                           non-major semver bump to a sane name/version
#   ESCALATE <name> <reason> otherwise (reason first wins)
# The audit JSON is untrusted text; it is only ever passed to node as data.
# When `fixAvailable` is `true` (no version, per npm 11) there is no
# concrete fix target, so the finding is escalated for an npm audit decision.
plan() {
  node <<'NODE'
    const fs = require("fs");
    const data = JSON.parse(fs.readFileSync(process.env.AUDIT, "utf8"));
    const nameRe = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/;
    const verRe = /^[0-9]+\.[0-9]+\.[0-9]+$/;
    const denyRe = /^(electron$|@electron-forge\/|typescript$)/;
    const out = [];
    for (const [name, info] of Object.entries(data.vulnerabilities || {})) {
      if (!nameRe.test(name)) {
        out.push("ESCALATE " + name + " name fails package-name syntax check");
        continue;
      }
      const isHigh = info && (info.severity === "high" || info.severity === "critical");
      const direct = !!(info && info.isDirect === true);
      if (!isHigh) continue;
      const fa = info && info.fixAvailable;
      if (denyRe.test(name)) {
        out.push("ESCALATE " + name + " human-scheduled upgrade path (electron cadence)");
        continue;
      }
      if (!direct) {
        out.push("ESCALATE " + name + " transitive-only");
        continue;
      }
      if (fa === false || fa === undefined || fa === null) {
        out.push("ESCALATE " + name + " no fix available");
        continue;
      }
      if (fa === true) {
        let cur;
        try {
          const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
          cur = lock.packages["node_modules/" + name] && lock.packages["node_modules/" + name].version;
        } catch (e) {}
        if (!cur || !verRe.test(cur)) {
          out.push("ESCALATE " + name + " installed version not found in lockfile");
          continue;
        }
        let versions;
        try {
          const { execFileSync } = require("child_process");
          versions = JSON.parse(execFileSync("npm", ["view", name, "versions", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
        } catch (e) {
          out.push("ESCALATE " + name + " could not list versions from registry");
          continue;
        }
        if (typeof versions === "string") versions = [versions];
        if (!Array.isArray(versions)) {
          out.push("ESCALATE " + name + " could not list versions from registry");
          continue;
        }
        const segs = (v) => v.split(".").map(Number);
        const curSe = segs(cur);
        const cmp = (a, b) => {
          for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
          return 0;
        };
        const curMajor = curSe[0];
        const cands = versions
          .filter((v) => typeof v === "string" && verRe.test(v))
          .filter((v) => {
            const s = segs(v);
            return s[0] === curMajor && cmp(s, curSe) > 0;
          });
        if (cands.length === 0) {
          out.push("ESCALATE " + name + " no newer version within the current major");
          continue;
        }
        const best = cands.reduce((a, b) => (cmp(segs(b), segs(a)) > 0 ? b : a));
        out.push("FIX " + name + " " + best);
        continue;
      }
      if (typeof fa === "object") {
        if (fa.name !== undefined && fa.name !== name) {
          out.push("ESCALATE " + name + " fix via other package");
          continue;
        }
        if (fa.isSemVerMajor === true) {
          out.push("ESCALATE " + name + " major bump needed");
          continue;
        }
        if (fa.version === undefined || fa.version === null || !verRe.test(fa.version)) {
          out.push("ESCALATE " + name + " fix version missing or fails semver syntax check");
          continue;
        }
      }
      out.push("FIX " + name + " " + fa.version);
    }
    if (out.length === 0) {
      console.log("no high/critical production findings");
      process.exit(0);
    }
    for (const line of out) console.log(line);
NODE
}

# A. Install the exact locked tree and audit production deps only.
npm ci
npm audit --omit=dev --json > "$AUDIT" || true

# B. Build the plan.
rc=0
plan > "$PLAN" || rc=$?
[ "$rc" -eq 0 ] || { echo "audit-fix: audit plan step failed (node)" >&2; exit 1; }

# C. Dry run: print the plan and stop before any branch or gh write.
if [ "$MODE" = "--dry-run" ]; then
  cat "$PLAN"
  exit 0
fi

ISSUE="$MODE"

# D. Clean tree required; remember the original branch (cleanup trap returns).
if [ -n "$(git status --porcelain)" ]; then
  echo "audit-fix: refusing to run: working tree is dirty; commit or stash changes first" >&2
  exit 3
fi
ORIGINAL_BRANCH="$(git branch --show-current)"
git fetch origin main
BRANCH="agent/audit-$(date +%Y%m%d)"
if git show-ref --verify --quiet "refs/heads/$BRANCH" || git show-ref --verify --quiet "refs/remotes/origin/$BRANCH"; then
  echo "audit-fix: branch $BRANCH already exists; nothing to do"
  exit 0
fi
git checkout -b "$BRANCH" origin/main >/dev/null

# D2. Re-run the audit on this fresh checkout from origin/main.
npm ci
npm audit --omit=dev --json > "$AUDIT" || true
rc=0
plan > "$PLAN" || rc=$?
[ "$rc" -eq 0 ] || { echo "audit-fix: audit plan step failed (node)" >&2; exit 1; }

# E. Escalation path: hand the plan to a human and discard the branch.
escalate() {
  local reason="$1"
  local MSG
  MSG="$(mktemp)"
  {
    echo "Automated audit could not safely fix these; needs a human:"
    if [ -n "$reason" ]; then
      echo "reason: $reason"
    fi
    cat "$PLAN"
  } > "$MSG"
  rm -f "$PLAN"
  PLAN="$MSG"
  gh issue comment "$ISSUE" --body-file "$PLAN" || true
  gh api --silent "repos/{owner}/{repo}/issues/$ISSUE/labels" -f "labels[]=needs-human" || true
  git checkout "$ORIGINAL_BRANCH" >/dev/null 2>&1 || true
  git branch -D "$BRANCH" >/dev/null 2>&1 || true
  exit 0
}

if ! grep -q '^FIX ' "$PLAN" || grep -q '^ESCALATE ' "$PLAN"; then
  escalate ""
fi

# F. Apply each FIX line exactly as npm install <name>@^<version>.
while read -r _tag name version; do
  [ "$_tag" = "FIX" ] || continue
  npm install "$name@^$version"
done < <(grep '^FIX ' "$PLAN")

# F2. Guards: only package.json/package-lock.json may change; nothing on the
# human-scheduled list may move; no bumped package may change major version.
if [ -n "$(git diff --name-only)" ] && ! [ -z "$(git diff --name-only | grep -v -E '^(package\.json|package-lock\.json)$')" ]; then
  git checkout -- .
  escalate "guard: files changed outside package.json and package-lock.json"
fi
GUARD_RC=0
node <<'NODE' || GUARD_RC=$?
    const fs = require("fs");
    const { execFileSync } = require("child_process");
    const head = JSON.parse(execFileSync("git", ["show", "HEAD:package-lock.json"], { encoding: "utf8" }));
    const cur = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
    const denyRe = /^(electron$|@electron-forge\/|typescript$)/;
    const h = head.packages || {}, c = cur.packages || {};
    for (const [path, entry] of Object.entries(c)) {
      if (!path || !entry || !entry.version) continue;
      const name = entry.name || path.slice(1).split("node_modules/").pop();
      const oldv = h[path] && h[path].version;
      if (!oldv || oldv === entry.version) continue;
      const maj = (s) => String(s).split(".")[0];
      if (denyRe.test(name) || maj(oldv) !== maj(entry.version)) {
        console.error("guard violation: " + name + " " + oldv + " -> " + entry.version);
        process.exit(1);
      }
    }
NODE
if [ "$GUARD_RC" -ne 0 ]; then
  git checkout -- .
  escalate "guard: a bumped package changed major version or touched a human-scheduled package"
fi

# G. The production audit must now be clean of high/critical findings.
npm audit --omit=dev --json > "$AUDIT" || true
AUDIT_RC=0
node <<'NODE' || AUDIT_RC=$?
    const data = JSON.parse(require("fs").readFileSync(process.env.AUDIT, "utf8"));
    const m = (data.metadata && data.metadata.vulnerabilities) || {};
    if ((m.high || 0) > 0 || (m.critical || 0) > 0) process.exit(1);
NODE
if [ "$AUDIT_RC" -ne 0 ]; then
  git checkout -- .
  escalate "audit still reports high/critical production findings after the bump"
fi

# H. Build gates, with at most one audit-fixer pass to adapt the source.
checks_green() {
  local rc=0
  npm run typecheck || rc=$?
  npm test || rc=$?
  [ "$rc" -eq 0 ]
}

if ! checks_green; then
  FIXER_LOG="$(mktemp)"
  FIXER_RC=0
  # Capped like dep-fix.sh (see there for why 30 minutes). `|| ...` keeps set -e
  # from aborting the script when opencode or the cap fails, so the failure
  # reaches the escalation path below.
  FIX_TIMEOUT="${AUDIT_FIX_TIMEOUT:-1800}"
  MODEL_NAME="${AUDIT_FIX_MODEL:-qwen3.8:27b}"
  timeout --kill-after=30 "$FIX_TIMEOUT" opencode run --auto --model "ollama/${MODEL_NAME}#none" --agent audit-fixer \
    "Fix the failures caused by the dependency bump for issue $ISSUE" 2>&1 | tee "$FIXER_LOG" || FIXER_RC=${PIPESTATUS[0]}
  if [ "$FIXER_RC" -eq 124 ]; then
    echo "audit-fix: fixer timed out after ${FIX_TIMEOUT}s" >&2
    # Ollama keeps generating after the client dies and would block the GPU.
    docker exec ollama ollama stop "$MODEL_NAME" >/dev/null 2>&1 || true
    rm -f "$FIXER_LOG"
    git checkout -- .
    git clean -fdq
    escalate "fixer timed out after ${FIX_TIMEOUT}s"
  fi
  # opencode may exit 0 even when the agent gives up; treat the sentinel as failure.
  if [ "$FIXER_RC" -eq 0 ] && grep -qxF 'FIXER GAVE UP' "$FIXER_LOG"; then
    FIXER_RC=1
  fi
  rm -f "$FIXER_LOG"
fi
if ! checks_green; then
  git checkout -- .
  escalate "bump breaks build: typecheck/tests still failing after one audit-fixer pass"
fi

# I. Commit, push, open the PR and hand off to a human.
git add package.json package-lock.json
# Include any source files the audit-fixer agent may have modified (tracked
# changes plus new untracked files), skipping the two dependency files we
# already added.
{ git diff --name-only HEAD; git diff --name-only --cached; git ls-files --others --exclude-standard; } \
  | sort -u \
  | while IFS= read -r f; do
      [ -z "$f" ] && continue
      [ "$f" = "package.json" ] && continue
      [ "$f" = "package-lock.json" ] && continue
      case "$f" in .agent/*) continue ;; esac
      git add -- "$f" 2>/dev/null || true
    done
git commit -m "fix(deps): security bump for #$ISSUE" \
  -m "Assisted-by: qwen3.8:27b (via opencode)"
git push -u origin "$BRANCH"

PR_BODY="$(mktemp)"
{
  echo "Automated security dependency bump for issue #$ISSUE."
  echo
  echo "Bumped packages:"
  while read -r _tag name version; do
    [ "$_tag" = "FIX" ] || continue
    echo "- $name -> ^$version"
  done < "$PLAN"
  echo
  echo "Human merge required."
} > "$PR_BODY"
PR_URL="$(gh pr create --base main --head "$BRANCH" \
  --title "fix(deps): security bump for #$ISSUE" \
  --body-file "$PR_BODY")"
rm -f "$PR_BODY"

# Create the labels if missing, then apply them.
gh label create security --description "Security-related dependency or code change" --color FF8C00 || true
gh label create needs-human --description "Needs a human to review or finish" --color FBCA04 || true
PR_NUM="$(gh pr view --json number --jq .number)"
gh api --silent "repos/{owner}/{repo}/issues/$PR_NUM/labels" -f "labels[]=security" || true
gh api --silent "repos/{owner}/{repo}/issues/$PR_NUM/labels" -f "labels[]=needs-human" || true
gh issue comment "$ISSUE" --body "Automated audit fix PR opened: $PR_URL" || true

exit 0
