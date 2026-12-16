#!/usr/bin/env bash
# Start an unattended QA run: scripts/run-autonomous.sh <ticket ID | pr N | nightly | explore> [options] [-- flags for orchestrate.js]
#
#   ticket ID   run for one ticket        pr N   run for one pull request        nightly   run the suite, no ticket
#   explore     an exploratory session: a model with a browser looks at the test environment (needs an `explore` block in qa-config.json; takes no id and no flags after --); what it finds is only proposed
#   --config P       use this qa-config.json instead of resolving one
#   --tier a=t       tighten an action's tier (off | propose | auto); a flag never loosens what the project set. Repeatable
#   --dry-run        turn every auto into propose: nothing is written to a tracker or pushed
#   --skip-network   do not check staging reachability or `gh auth status` in preflight
#   -- ...           everything after is passed to scripts/triage/orchestrate.js (--framework, --spec, --cwd, ...)
#
# This is a thin wrapper: it sets QA_AUTONOMOUS=1 and a config-resolved context (whatever the caller's environment said) and hands over to scripts/autonomy/launch.js,
# which holds the logic so it can be tested (docs/phase-4-design.md, "The launcher"). Exit codes: 0 passed · 1 tests failed (triaged) · 2 harness error ·
# 3 halted by the kill switch · 4 refused to start (a lock or a cooldown) · 5 stopped by a budget.
#
# bash 3.2 compatible (macOS default shell).

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() { sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  "") echo "Usage: scripts/run-autonomous.sh <ticket ID | pr N | nightly | explore> [options]" >&2; usage >&2; exit 2 ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "run-autonomous.sh: node is required (Node >= 22)" >&2
  exit 2
fi

exec env QA_AUTONOMOUS=1 QA_CONTEXT_MODE=config node "$SCRIPT_DIR/autonomy/launch.js" "$@"
