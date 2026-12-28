#!/usr/bin/env bash
# The plugin's guard hooks (hooks/hooks.json) come through here: <session-init|prod-guard|env-detector|tier-guard>.
# A plugin is on in every project the engineer opens, so the guards run only where they belong:
#   - a project with a qa-config.json, or
#   - every project, if the engineer chose that at /qa:init ("all" in $CLAUDE_PLUGIN_DATA/guard-scope), or
#   - any unattended run (QA_AUTONOMOUS set), which is never loosened.
# There is no "off". A harness checkout wires the guards directly (.claude/settings.json) and does not use this file.
set -uo pipefail

HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HOOK_DIR/lib/qa-config-path.sh"

name="${1:-}"
case "$name" in
  session-init|prod-guard|env-detector|tier-guard) ;;
  *) echo "plugin-gate: unknown hook" >&2; exit 2 ;;
esac

guards_apply() {
  case "${QA_AUTONOMOUS:-}" in ""|0) ;; *) return 0 ;; esac
  resolve_guard_config >/dev/null && return 0
  local scope="${CLAUDE_PLUGIN_DATA:-}/guard-scope"
  [ -n "${CLAUDE_PLUGIN_DATA:-}" ] && [ -f "$scope" ] && [ "$(tr -d '[:space:]' < "$scope" | tr 'A-Z' 'a-z')" = "all" ]
}
guards_apply || exit 0

# A plugin's CLAUDE.md is not loaded, so the rule is stated here (a SessionStart hook's stdout reaches the model).
if [ "$name" = "session-init" ]; then
  echo "QA plugin, absolute rule: tests must never run against production. Do not run, write or configure a test against a production URL, environment or database. If something targets production, stop, name the indicator and point to the test URL in qa-config.json."
fi

QA_SKILL_PREFIX="qa:" exec bash "$HOOK_DIR/$name.sh"
