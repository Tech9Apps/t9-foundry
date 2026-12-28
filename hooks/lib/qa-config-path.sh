#!/usr/bin/env bash
# Shared helper for hooks/*.sh — locate qa-config.json independent of the
# calling tool's current working directory.
#
# Checks $CLAUDE_PROJECT_DIR first (the workspace root Claude Code sets for
# the session) before falling back to the historical cwd-relative checks, so
# a hook still finds the config even if a skill changes directories (e.g.
# into codeRepository.localPath) before invoking a Bash/Write/Edit tool.
#
# Usage:
#   QA_CONFIG_PATH=$(resolve_qa_config) || QA_CONFIG_PATH="qa-config.json"
resolve_qa_config() {
  local candidates=()
  if [ -n "${CLAUDE_PROJECT_DIR:-}" ]; then
    candidates+=("$CLAUDE_PROJECT_DIR/qa-config.json")
  fi
  candidates+=("qa-config.json" "../qa-config.json" "../../qa-config.json")

  local candidate
  for candidate in "${candidates[@]}"; do
    if [ -f "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

# For the production guards (prod-guard, env-detector, session-init, plugin-gate): the same answer, and when that finds nothing, walk up from the
# project folder and the working directory, so a session started deep inside a project still has its patterns. The walk stops at the git root, or
# outside a repository at $HOME or /. The tier gate does not use it: no config there means deny.
resolve_guard_config() {
  resolve_qa_config && return 0
  local start dir
  for start in "${CLAUDE_PROJECT_DIR:-}" "$PWD"; do
    [ -n "$start" ] || continue
    dir=$(cd "$start" 2>/dev/null && pwd -P) || continue
    while :; do
      if [ -f "$dir/qa-config.json" ]; then echo "$dir/qa-config.json"; return 0; fi
      if [ -e "$dir/.git" ] || [ "$dir" = "/" ] || [ "$dir" -ef "${HOME:-/}" ]; then break; fi
      dir=$(dirname "$dir")
    done
  done
  return 1
}
