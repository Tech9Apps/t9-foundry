#!/usr/bin/env bash
# PreToolUse, PostToolUse and PostToolUseFailure hook of the EXPLORATORY session (docs/phase-5-design.md, "The guard"): `explore-guard.sh pre|post|fail`. Generated into the session's --settings file by
# scripts/explore/settings.js, which sets QA_AUTONOMOUS, QA_EXPLORE, QA_EXPLORE_DIR and QA_EXPLORE_CONFIG on the command itself. Outside an exploratory run it does nothing.
# It fails closed: no node, a reader that crashed or answered nothing, all deny (pre) or trip the wire (post). Exit code 2 surfaces the reason to Claude, as prod-guard.sh does.

set -uo pipefail

exec 1>&2

[ "${QA_AUTONOMOUS:-}" = "1" ] && [ "${QA_EXPLORE:-}" = "1" ] || exit 0

PHASE="${1:-pre}"
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INPUT=$(cat)

trip() { # the post hook could not do its job: leave the wire tripped, so every later call is refused
  if [ -n "${QA_EXPLORE_DIR:-}" ] && [ -d "$QA_EXPLORE_DIR" ]; then printf '%s\n' "$1" > "$QA_EXPLORE_DIR/tripwire" 2>/dev/null || true; fi
}

NODE_BIN=$(command -v node || true)
if [ "$PHASE" = "fail" ]; then # a failed call: mark the page as possibly changed, nothing else; it cannot deny and there is nothing to trip
  [ -n "$NODE_BIN" ] && printf '%s' "$INPUT" | "$NODE_BIN" "$HOOK_DIR/lib/explore-guard.js" fail >/dev/null 2>&1
  exit 0
fi
if [ -z "$NODE_BIN" ]; then
  if [ "$PHASE" = "post" ]; then trip "node is not installed: the result of a tool call could not be checked"; exit 0; fi
  echo "BLOCKED by the exploratory guard: node is not installed, so this call cannot be checked. The guard fails closed."
  exit 2
fi

RESULT=$(printf '%s' "$INPUT" | "$NODE_BIN" "$HOOK_DIR/lib/explore-guard.js" "$PHASE" 2>/dev/null) || RESULT=""
DECISION=$(printf '%s\n' "$RESULT" | head -n 1)

if [ "$PHASE" = "post" ]; then
  case "$DECISION" in
    ok) exit 0 ;;
    trip) exit 0 ;; # the wire is written; the next call is refused
    *) trip "the result check gave no answer"; exit 0 ;;
  esac
fi

case "$DECISION" in
  allow) exit 0 ;;
  deny)
    echo "BLOCKED by the exploratory guard: $(printf '%s\n' "$RESULT" | sed -n '2p')"
    exit 2 ;;
  *)
    echo "BLOCKED by the exploratory guard: the guard gave no answer, so this call cannot be checked. It fails closed."
    exit 2 ;;
esac
