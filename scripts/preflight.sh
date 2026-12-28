#!/usr/bin/env bash
# Preflight for autonomous (unattended) QA runs.
#
# Verifies — before anything is generated, posted, or executed — that the workspace
# is configured safely enough to run with nobody watching. Exit 0 = go, 1 = no-go.
#
# Usage: scripts/preflight.sh [--skip-network] [--config <path>] [--project <dir>]
#   --skip-network   skip the staging reachability check and `gh auth status`
#   --config <path>  check this config file instead of resolving qa-config.json
#   --project <dir>  the project that holds qa-config.json, when it is not this harness (the plugin passes it)
#
# bash 3.2 compatible (macOS default shell).

set -uo pipefail

# The plugin names its skills /qa:…; bin/qa sets this. Empty in a harness checkout.
S="${QA_SKILL_PREFIX:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
source "$REPO_ROOT/hooks/lib/qa-config-path.sh"
source "$REPO_ROOT/hooks/lib/guard-mode.sh"

SKIP_NETWORK=0
CONFIG_OVERRIDE=""
PROJECT_DIR="$REPO_ROOT"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --skip-network) SKIP_NETWORK=1 ;;
    --config) shift; CONFIG_OVERRIDE="${1:-}" ;;
    --project) shift; PROJECT_DIR=$(cd "${1:-}" 2>/dev/null && pwd) || { echo "--project is not a directory" >&2; exit 2; } ;;
    -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

FAIL=0
WARN=0
ok()   { echo "  ✓  $1"; }
warn() { echo "  ⚠  $1"; [ -n "${2:-}" ] && echo "       $2"; WARN=$((WARN + 1)); }
fail() { echo "  ✗  $1"; [ -n "${2:-}" ] && echo "       Fix: $2"; FAIL=$((FAIL + 1)); }

echo ""
echo "Tech9 QA Harness — Preflight"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# ── Tooling ──────────────────────────────────────────────────────────────────
if command -v jq >/dev/null 2>&1; then
  ok "jq installed"
else
  fail "jq not installed" "brew install jq"
  echo ""; echo "  Cannot continue without jq."; exit 1
fi

# ── Config ───────────────────────────────────────────────────────────────────
cd "$PROJECT_DIR" || exit 1
if [ -n "$CONFIG_OVERRIDE" ]; then
  CFG="$CONFIG_OVERRIDE"
  [ -f "$CFG" ] || CFG=""
else
  CFG=$(resolve_qa_config || echo "")
fi
if [ -z "$CFG" ]; then
  fail "qa-config.json not found" "run /${S}init or /${S}switch-project <profile>"
  echo ""; echo "  Cannot continue without a config."; exit 1
fi
if ! jq -e . "$CFG" >/dev/null 2>&1; then
  fail "$CFG is not valid JSON" "run: jq . $CFG"
  echo ""; echo "  Cannot continue with a malformed config."; exit 1
fi
ok "qa-config.json found and parses ($CFG)"

for key in project ticketSource codeRepository environments productionProtection; do
  if [ "$(jq -r --arg k "$key" 'has($k)' "$CFG")" != "true" ]; then
    fail "required config section missing: $key" "run /${S}init or /${S}reconfigure"
  fi
done

MODE=$(resolve_guard_mode "$CFG")
if [ "${QA_AUTONOMOUS:-}" = "1" ]; then
  ok "autonomous run (QA_AUTONOMOUS=1) — guard mode: $MODE"
else
  warn "QA_AUTONOMOUS is not set — guard mode: $MODE" "autonomous entry points set QA_AUTONOMOUS=1; running preflight by hand checks the config only"
fi

if [ "$(jq -r 'if .productionProtection.blockOnSuspiciousUrls == false then "off" else "on" end' "$CFG")" = "off" ] && [ "$MODE" = "enforce" ]; then
  warn "blockOnSuspiciousUrls is false — the suspicious-URL heuristic is disabled" "unattended runs then rely entirely on prodUrlPatterns being complete"
fi

# ── Production protection ────────────────────────────────────────────────────
STAGING_URL=$(jq -r '.environments.testEnvironmentBaseUrl // ""' "$CFG")
PATTERNS=()
while IFS= read -r line; do
  [ -n "$line" ] && PATTERNS+=("$line")
done < <(jq -r '.productionProtection.prodUrlPatterns[]? // empty' "$CFG")

if [ -z "$STAGING_URL" ]; then
  fail "environments.testEnvironmentBaseUrl is not set" "run /${S}reconfigure"
else
  ok "staging URL: $STAGING_URL"
fi

# Does the staging URL match a production pattern? Judged exactly as the guard hooks judge a URL (case, userinfo, port, trailing dot,
# query/fragment, numeric IPs), by the same code. Without node it falls back to a plain case-insensitive match.
STAGING_IS_PROD=0
STAGING_PROD_PATTERN=""
if [ -n "$STAGING_URL" ] && command -v node >/dev/null 2>&1 && [ -f "$REPO_ROOT/hooks/lib/url-guard.js" ]; then
  STAGING_PROD_PATTERN=$(printf '%s' "$STAGING_URL" | node "$REPO_ROOT/hooks/lib/url-guard.js" --config "$CFG" --mode enforce 2>/dev/null \
    | jq -r '[.findings[]? | select(.reason == "PROD_PATTERN")][0].detail // empty' 2>/dev/null || true)
fi

if [ "${#PATTERNS[@]}" -eq 0 ]; then
  fail "productionProtection.prodUrlPatterns is empty" "add your production URL regexes with /${S}reconfigure"
else
  ok "${#PATTERNS[@]} production URL pattern(s) configured"
  for p in "${PATTERNS[@]}"; do
    rc=0
    echo "" | grep -qiE -e "$p" 2>/dev/null || rc=$?
    if [ "$rc" -eq 2 ]; then
      fail "invalid production URL regex: $p" "fix productionProtection.prodUrlPatterns"
    elif [ -z "$STAGING_PROD_PATTERN" ] && [ -n "$STAGING_URL" ] && ! command -v node >/dev/null 2>&1 && echo "$STAGING_URL" | grep -qiE -e "$p"; then
      STAGING_PROD_PATTERN="$p" # no node: the plain match is all we have
    fi
  done
  if [ -n "$STAGING_PROD_PATTERN" ]; then
    STAGING_IS_PROD=1
    fail "staging URL matches production pattern: $STAGING_PROD_PATTERN" "your config points at production — fix environments.testEnvironmentBaseUrl"
  fi
fi

# ── Autonomy tiers ───────────────────────────────────────────────────────────
# A block that names a tier outside off/propose/auto, or an action that does not exist, is a no-go: an unattended run must not guess what "yes" meant.
# The block is optional, and a project without it runs every action as `propose` (docs/phase-4-design.md, "Tiers and configuration").
if [ "$(jq -r 'has("autonomy")' "$CFG")" = "true" ]; then
  if ! command -v node >/dev/null 2>&1 || [ ! -f "$REPO_ROOT/scripts/autonomy/lib/tiers.js" ]; then
    warn "autonomy block not validated (node or scripts/autonomy/lib/tiers.js not found)" "install Node >= 22 so the tiers are checked before a run"
  elif AUTONOMY_OUT=$(node -e '
    const { autonomyConfig, ACTIONS } = require(process.argv[1]);
    try {
      const c = autonomyConfig({ configPath: process.argv[2], env: {} });
      console.log(ACTIONS.map((a) => a + "=" + c.actions[a]).join(" ") + (c.dryRun ? " (dry run)" : ""));
    } catch (e) { console.error(e.message); process.exit(1); }
  ' "$REPO_ROOT/scripts/autonomy/lib/tiers.js" "$CFG" 2>&1); then
    ok "autonomy tiers: $AUTONOMY_OUT"
  else
    fail "$AUTONOMY_OUT" "fix the autonomy block in qa-config.json (the tiers are off, propose, auto)"
  fi
fi

# ── Quarantine and exploratory testing: each is on only because its block exists ──────────────────────────────────────────────────────────────────────────
# A block that does not validate would otherwise be found by the run itself (the launcher refuses an explore block before it starts anything; the policy refuses a quarantine block),
# so the engineer finds out at the first scheduled run. The same validators the run uses are called here (docs/phase-5-design.md). Both blocks are optional.
for BLOCK in explore quarantine; do
  if [ "$BLOCK" = "explore" ]; then PRESENT=$(jq -r 'has("explore")' "$CFG"); else PRESENT=$(jq -r '(.triage // {}) | if type == "object" then has("quarantine") else false end' "$CFG"); fi
  [ "$PRESENT" = "true" ] || continue
  if [ "$BLOCK" = "explore" ]; then VALIDATOR="$REPO_ROOT/scripts/explore/config.js"; else VALIDATOR="$REPO_ROOT/scripts/quarantine/config.js"; fi
  if ! command -v node >/dev/null 2>&1 || [ ! -f "$VALIDATOR" ]; then
    warn "$BLOCK block not validated (node or $VALIDATOR not found)" "install Node >= 22 so the block is checked before a run"
  elif BLOCK_OUT=$(node -e '
    const { validate } = require(process.argv[1]);
    const cfg = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"));
    try {
      if (process.argv[3] === "explore") {
        const c = validate(cfg.explore, "qa-config.json");
        console.log("exploratory testing: on, mode " + c.mode + ", " + c.maxSteps + " steps, server " + c.server + "@" + c.serverVersion);
      } else {
        const c = validate((cfg.triage || {}).quarantine, "qa-config.json");
        console.log("quarantine policy: on, flips of " + c.minRate + " over " + c.minRuns + " runs, at most " + c.maxTests + " tests");
      }
    } catch (e) { console.error(e.message); process.exit(1); }
  ' "$VALIDATOR" "$CFG" "$BLOCK" 2>&1); then
    ok "$BLOCK_OUT"
  else
    fail "$BLOCK_OUT" "fix the $BLOCK block in qa-config.json (docs/autonomy.md), or remove it to turn the part off"
  fi
done

# ── Autonomous runs: the gate is wired, and the ledger can be written ─────────
# An unattended run is only as safe as the hooks that load in its sessions. The hooks are wired in .claude/settings.json; a copy of the harness with a hook taken out of it,
# or a hook file missing, would run with nothing between a model and the tracker. Only an autonomous run needs this: an interactive session keeps its prompts.
if [ "${QA_AUTONOMOUS:-}" = "1" ]; then
  SETTINGS="$REPO_ROOT/.claude/settings.json"
  if [ ! -f "$SETTINGS" ] || ! jq -e . "$SETTINGS" >/dev/null 2>&1; then
    fail ".claude/settings.json is missing or not valid JSON — the hooks are not wired" "restore .claude/settings.json from the harness"
  else
    if [ "$(jq -r '.disableAllHooks == true' "$SETTINGS" 2>/dev/null)" = "true" ]; then fail "disableAllHooks is true in .claude/settings.json — no hook runs" "remove it"; fi
    for pair in "Bash:prod-guard.sh:production guard" "Bash:tier-guard.sh:tier gate" "Write:tier-guard.sh:tier gate (file writes)"; do
      matcher="${pair%%:*}"; rest="${pair#*:}"; hook="${rest%%:*}"; label="${rest#*:}"
      # exactly the entry the harness ships: the matcher has this tool as a member (not a substring), the hook is a plain command with no condition, and it runs this file and nothing else
      wired=$(jq -r --arg m "$matcher" --arg h "$hook" '[.hooks.PreToolUse[]? | select((.matcher // "") | split("|") | index($m)) | .hooks[]? | select(.type == "command" and (has("if") | not) and .command == ("bash \"$CLAUDE_PROJECT_DIR/hooks/" + $h + "\""))] | length > 0' "$SETTINGS" 2>/dev/null || echo false)
      if [ "$wired" != "true" ]; then
        fail "the $label ($hook) is not wired for $matcher in .claude/settings.json" "restore the PreToolUse hook entry from the harness"
      elif [ ! -f "$REPO_ROOT/hooks/$hook" ]; then
        fail "hooks/$hook is missing" "restore it from the harness"
      else
        ok "the $label is wired ($hook, $matcher)"
      fi
    done
  fi
fi

# A ledger the run cannot write to is a run that cannot tell a repeat from a new write: say so before it starts.
if [ "${QA_AUTONOMOUS:-}" = "1" ] && [ "$(jq -r 'has("ledger")' "$CFG")" = "true" ]; then
  LEDGER_DIR=$(jq -r '.ledger.dir // ".qa-ledger"' "$CFG")
  case "$LEDGER_DIR" in /*) ;; *) LEDGER_DIR="$(cd "$(dirname "$CFG")" && pwd)/$LEDGER_DIR" ;; esac
  if mkdir -p "$LEDGER_DIR" 2>/dev/null && probe="$LEDGER_DIR/.preflight-probe.$$" && : > "$probe" 2>/dev/null; then
    rm -f "$probe"
    ok "run ledger is writable ($LEDGER_DIR)"
  else
    fail "the run ledger directory is not writable: $LEDGER_DIR" "fix its permissions, or set ledger.dir in qa-config.json"
  fi
fi

# ── Ticket source credentials ────────────────────────────────────────────────
TYPE=$(jq -r '.ticketSource.type // "none"' "$CFG")
check_token() { # <default-env-var>
  local var
  var=$(jq -r --arg t "$TYPE" --arg d "$1" '.ticketSource[$t].tokenEnvVar // $d' "$CFG")
  if [ -n "${!var:-}" ]; then ok "$var is set"; else fail "$var is not set" "export $var=<token> in your shell profile or CI secrets"; fi
}
case "$TYPE" in
  azure|clickup|gitlab|bitbucket)
    case "$TYPE" in
      azure)     check_token AZURE_DEVOPS_PAT ;;
      clickup)   check_token CLICKUP_TOKEN ;;
      gitlab)    check_token GITLAB_TOKEN ;;
      bitbucket) check_token BITBUCKET_TOKEN
                 if [ -z "$(jq -r '.ticketSource.bitbucket.username // empty' "$CFG")" ]; then
                   fail "ticketSource.bitbucket.username is not set" "Bitbucket app passwords need username:app_password — run /${S}reconfigure"
                 fi ;;
    esac ;;
  github)
    if [ "$SKIP_NETWORK" -eq 1 ]; then warn "gh auth not checked (--skip-network)"
    elif command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then ok "gh CLI authenticated"
    else fail "gh CLI is not authenticated" "gh auth login (or set GH_TOKEN in CI)"; fi ;;
  jira)
    if [ "${QA_AUTONOMOUS:-}" = "1" ]; then
      warn "Jira is accessed through the Atlassian MCP connector, which needs an interactive login" "headless Jira is not supported yet: run Jira projects interactively"
    else
      ok "Jira via Atlassian MCP (interactive)"
    fi ;;
  none) ok "no ticket system configured" ;;
  *)    warn "unrecognized ticketSource.type: $TYPE" ;;
esac

# ── App repo: Layer 5 can find this config ───────────────────────────────────
LOCAL_PATH=$(jq -r '.codeRepository.localPath // ""' "$CFG")
if [ -n "$LOCAL_PATH" ]; then
  case "$LOCAL_PATH" in /*|~*) APP_DIR="${LOCAL_PATH/#\~/$HOME}" ;; *) APP_DIR="$PROJECT_DIR/$LOCAL_PATH" ;; esac
  if [ -d "$APP_DIR" ]; then
    APP_DIR="$(cd "$APP_DIR" && pwd)"
    ok "app repo found: $APP_DIR"
    if [ -f "$APP_DIR/.env.test" ]; then
      HARNESS_LINE=$(grep -E '^QA_HARNESS_DIR=' "$APP_DIR/.env.test" | tail -1 | cut -d= -f2- || true)
      if [ -z "$HARNESS_LINE" ]; then
        fail ".env.test has no QA_HARNESS_DIR" "add QA_HARNESS_DIR=$PROJECT_DIR so the Layer 5 runtime guard can find qa-config.json"
      elif [ ! -f "$HARNESS_LINE/qa-config.json" ]; then
        fail ".env.test QA_HARNESS_DIR does not contain qa-config.json ($HARNESS_LINE)" "set QA_HARNESS_DIR=$PROJECT_DIR"
      else
        ok "app repo .env.test QA_HARNESS_DIR resolves to this harness"
      fi
    else
      warn "no .env.test in the app repo" "copy .env.test.example to .env.test and fill it in before running tests"
    fi
  else
    fail "codeRepository.localPath does not exist: $APP_DIR" "run /${S}connect-repo"
  fi
else
  warn "codeRepository.localPath is not set" "code analysis and test execution need a local app repo"
fi

# ── Staging reachability ─────────────────────────────────────────────────────
if [ -n "$STAGING_URL" ]; then
  if [ "$STAGING_IS_PROD" -eq 1 ]; then
    warn "staging reachability not checked" "the URL matches a production pattern; preflight will not send a request to it"
  elif [ "$SKIP_NETWORK" -eq 1 ]; then
    warn "staging reachability not checked (--skip-network)"
  else
    CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$STAGING_URL" 2>/dev/null || echo "000")
    case "$CODE" in
      000) fail "staging URL is unreachable: $STAGING_URL" "check the URL, VPN, and that staging is up" ;;
      5*)  fail "staging URL returned HTTP $CODE: $STAGING_URL" "staging looks unhealthy — an environment failure, not a test failure" ;;
      *)   ok "staging URL reachable (HTTP $CODE)" ;;
    esac
  fi
fi

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
if [ "$FAIL" -gt 0 ]; then
  echo "  NO-GO: $FAIL blocking issue(s), $WARN warning(s)."
  echo ""
  exit 1
fi
echo "  GO: no blocking issues ($WARN warning(s))."
echo ""
exit 0
