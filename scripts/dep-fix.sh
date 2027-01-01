#!/usr/bin/env bash
# Dependabot PR fixer runner. See docs/plans/2026-12-19-dependabot-agents.md (T3).
#
# usage: ./scripts/dep-fix.sh <pr-number>
#
# Checks out the PR branch, runs the dep-fixer agent, and (on failure)
# labels the PR needs-human. Always returns to the original branch.
set -euo pipefail

usage() {
  echo "usage: dep-fix.sh <pr-number>" >&2
}

if [ "$#" -ne 1 ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
  usage
  exit 2
fi
PR="$1"

if [ -n "$(git status --porcelain)" ]; then
  echo "refusing to run: working tree is dirty; commit or stash changes first" >&2
  exit 3
fi

ORIGINAL_BRANCH="$(git branch --show-current)"
LOG="$(mktemp)"
cleanup() {
  # Skip on detached HEAD (no branch to return to).
  [ -n "$ORIGINAL_BRANCH" ] && git checkout "$ORIGINAL_BRANCH" >/dev/null || true
  rm -f "$LOG"
}
trap cleanup EXIT

gh pr checkout "$PR"

# Per-run cap. Bakeoff passes finished in under 12 minutes; every failure was a
# runaway that hit the cap. Two capped attempts (see dep-watch.sh) stay well
# inside the 2 h TimeoutStartSec of dep-watch.service.
FIX_TIMEOUT="${DEP_FIX_TIMEOUT:-1800}"
MODEL_NAME="${DEP_FIX_MODEL:-qwen3.8:27b}"

rc=0
# Reasoning off: the default reasoning level caused runaway multi-thousand-token generations that blocked the single GPU.
timeout --kill-after=30 "$FIX_TIMEOUT" opencode run --auto --model "ollama/${MODEL_NAME}#none" --agent dep-fixer "Fix PR $PR" 2>&1 | tee "$LOG" || rc=${PIPESTATUS[0]}

# Exit 124 means the cap was hit. Do not label needs-human here: dep-watch.sh
# allows one retry. Ollama keeps generating after the client dies, so unload
# the model, and drop any half-finished edits before the branch is left.
if [ "$rc" -eq 124 ]; then
  echo "dep-fix: timed out after ${FIX_TIMEOUT}s on PR $PR" >&2
  docker exec ollama ollama stop "$MODEL_NAME" >/dev/null 2>&1 || true
  git reset --hard -q HEAD
  git clean -fdq
  exit 124
fi

# opencode exits 0 even when the agent gives up; treat the sentinel as failure.
if [ "$rc" -eq 0 ] && grep -qxF 'FIXER GAVE UP' "$LOG"; then
  rc=1
fi

if [ "$rc" -ne 0 ]; then
  gh api --silent "repos/{owner}/{repo}/issues/$PR/labels" -f "labels[]=needs-human" || true
fi

exit "$rc"
