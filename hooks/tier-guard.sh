#!/usr/bin/env bash
# PreToolUse hook (Bash) — the tier gate (docs/phase-4-design.md, "The tier gate").
# In an autonomous run (QA_AUTONOMOUS=1) it allows a command that writes to a tracker, Slack or a remote only when that action's tier is `auto`,
# and records the allowance in the ledger first. Exit code 2 surfaces the reason to Claude, as prod-guard.sh does. Built like it: the reason goes to
# stderr, paths come from $CLAUDE_PROJECT_DIR, and the decision is made by one shared reader (hooks/lib/tier-guard.js) that the tests use too.
# Interactive runs (QA_AUTONOMOUS unset) are untouched: it exits before it reads anything.
#
# It fails closed: no node, a reader that crashed or printed nothing, a config it cannot use, all deny. It needs no jq (the reader parses the hook input).

set -euo pipefail

# Everything printed here is a reason for someone to read; Claude sees a blocking hook's STDERR.
exec 1>&2

[ "${QA_AUTONOMOUS:-}" = "1" ] || exit 0

HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOOK_DIR/lib/qa-config-path.sh"

NODE_BIN=$(command -v node || true)
if [ -z "$NODE_BIN" ]; then
  echo "BLOCKED by the tier gate: node is not installed, so this command cannot be read or checked."
  echo "In an autonomous run the gate fails closed. Install Node (>= 22)."
  exit 2
fi

QA_CONFIG_PATH=$(resolve_qa_config || true)

RESULT=$("$NODE_BIN" "$HOOK_DIR/lib/tier-guard.js" --config "${QA_CONFIG_PATH:-}" 2>/dev/null) || RESULT=""
DECISION=$(printf '%s\n' "$RESULT" | head -n 1)

case "$DECISION" in
  allow) exit 0 ;;
  deny)
    printf '%s\n' "$RESULT" | tail -n +2
    exit 2 ;;
  *)
    echo "BLOCKED by the tier gate: the gate gave no answer, so this command cannot be checked."
    echo "In an autonomous run the gate fails closed."
    exit 2 ;;
esac
