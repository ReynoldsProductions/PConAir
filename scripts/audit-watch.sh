#!/usr/bin/env bash
# Security audit fixer watcher (V5). See docs/plans/2026-12-19-dependabot-agents.md.
#
# usage: ./scripts/audit-watch.sh
#
# Serialised runner: picks the oldest open issue labelled security-audit (that
# has not been attempted or handed to a human), marks it fix-attempted, and
# runs scripts/audit-fix.sh on it. One at a time: if an agent/audit- PR is
# already open, nothing else is started. Intended to be invoked by the
# audit-watch.timer user unit, so PATH is not assumed to be an interactive one.
set -euo pipefail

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
    echo "audit-watch: $tool not found in PATH" >&2
    exit 4
  fi
done

# Single instance: overlapping runs (timer + manual) exit quietly.
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/audit-watch.lock"
flock -n 9 || { echo "audit-watch already running"; exit 0; }

# One at a time: if a fixer PR is already open, wait for it to land first.
# jq is not on this machine, so use gh's built-in jq (gojq). The trailing
# `// empty` keeps the output an empty string (not the literal "null") when
# no PR matches, so [ -n "$OPEN_PR" ] below works.
OPEN_PR="$(gh pr list --state open --json number,headRefName --jq '[.[] | select(.headRefName | startswith("agent/audit-"))] | .[0].number // empty')"
if [ -n "$OPEN_PR" ]; then
  echo "audit-watch: PR #$OPEN_PR already in flight; waiting for it to land"
  exit 0
fi

# Oldest eligible issue, or empty. Drop anything already handed off to a human
# or attempted; sort by createdAt ascending; take only the first (one job at
# a time).
ISSUE="$(gh issue list --label security-audit --state open --json number,createdAt,labels --limit 100 \
  --jq 'map(select(
      ([.labels[].name] | index("needs-human")) == null
      and ([.labels[].name] | index("fix-attempted")) == null
    )) | sort_by(.createdAt) | .[0].number // empty')"

if [ -z "$ISSUE" ]; then
  echo "audit-watch: nothing to do"
  exit 0
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "audit-watch: refusing to run: working tree is dirty; commit or stash changes first" >&2
  exit 3
fi

# Label FIRST so a crash mid-run doesn't silently retry the same issue forever;
# then hand off to the fixer and propagate its exit code.
gh label create fix-attempted --description "Fixer agent has already tried this" --color fbca04 || true
gh api --silent "repos/{owner}/{repo}/issues/$ISSUE/labels" -f "labels[]=fix-attempted"

rc=0
scripts/audit-fix.sh "$ISSUE" || rc=$?
exit "$rc"
