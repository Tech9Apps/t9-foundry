#!/usr/bin/env bats
# Tests for scripts/preflight.sh — the go/no-go gate for autonomous runs.
# Every case passes --skip-network so it never touches the network.

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
PREFLIGHT="$REPO_ROOT/scripts/preflight.sh"
FIXTURES="$BATS_TEST_DIRNAME/fixtures"

setup() {
  TEST_TMP="$(mktemp -d "${TMPDIR:-/tmp}/qa-test.XXXXXX")"
}

teardown() {
  rm -rf "$TEST_TMP"
}

# A baseline config that should pass: no ticket system, no app repo, patterns set.
go_config() {
  jq '.codeRepository.localPath = ""' "$FIXTURES/enforce-config.json" > "$TEST_TMP/go.json"
  echo "$TEST_TMP/go.json"
}

@test "GO for a fully configured workspace" {
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$(go_config)"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "GO:" ]]
}

@test "NO-GO when the config file does not exist" {
  run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/nope.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "qa-config.json not found" ]]
}

@test "NO-GO when the config is malformed JSON" {
  run bash "$PREFLIGHT" --skip-network --config "$FIXTURES/malformed-config.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "not valid JSON" ]]
}

@test "NO-GO when prodUrlPatterns is empty" {
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$FIXTURES/enforce-empty-patterns-config.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "prodUrlPatterns is empty" ]]
}

@test "NO-GO when the staging URL matches a production pattern" {
  run bash "$PREFLIGHT" --skip-network --config "$FIXTURES/prod-staging-url-config.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "matches production pattern" ]]
}

@test "NO-GO when a production pattern is not a valid regex" {
  run bash "$PREFLIGHT" --skip-network --config "$FIXTURES/invalid-regex-config.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "invalid production URL regex" ]]
}

@test "NO-GO when a required config section is missing" {
  jq 'del(.environments)' "$FIXTURES/enforce-config.json" > "$TEST_TMP/cfg.json"
  run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/cfg.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "required config section missing: environments" ]]
}

@test "NO-GO when the ticket source token env var is unset" {
  jq '.codeRepository.localPath = ""' "$FIXTURES/azure-config.json" > "$TEST_TMP/cfg.json"
  run env -u AZURE_DEVOPS_PAT bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/cfg.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "AZURE_DEVOPS_PAT is not set" ]]
}

@test "GO when the ticket source token env var is set" {
  jq '.codeRepository.localPath = ""' "$FIXTURES/azure-config.json" > "$TEST_TMP/cfg.json"
  run env AZURE_DEVOPS_PAT=x bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/cfg.json"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "AZURE_DEVOPS_PAT is set" ]]
}

@test "NO-GO for bitbucket without a username" {
  jq '.codeRepository.localPath = ""' "$FIXTURES/bitbucket-config.json" > "$TEST_TMP/cfg.json"
  run env BITBUCKET_TOKEN=x bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/cfg.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "bitbucket.username is not set" ]]
}

@test "Jira in an autonomous run warns that headless Jira is not supported yet" {
  jq '.ticketSource = {"type":"jira","jira":{"cloudId":"x.atlassian.net","projectKey":"ABC"}} | .codeRepository.localPath = ""' \
    "$FIXTURES/enforce-config.json" > "$TEST_TMP/cfg.json"
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/cfg.json"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "interactive login" ]]
}

@test "NO-GO when the app repo .env.test has no QA_HARNESS_DIR" {
  mkdir -p "$TEST_TMP/app"
  printf 'BASE_URL=https://staging.myapp.example.com\n' > "$TEST_TMP/app/.env.test"
  jq --arg p "$TEST_TMP/app" '.codeRepository.localPath = $p' "$FIXTURES/enforce-config.json" > "$TEST_TMP/cfg.json"
  run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/cfg.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "no QA_HARNESS_DIR" ]]
}

@test "NO-GO when QA_HARNESS_DIR points somewhere without a qa-config.json" {
  mkdir -p "$TEST_TMP/app" "$TEST_TMP/empty"
  printf 'QA_HARNESS_DIR=%s\n' "$TEST_TMP/empty" > "$TEST_TMP/app/.env.test"
  jq --arg p "$TEST_TMP/app" '.codeRepository.localPath = $p' "$FIXTURES/enforce-config.json" > "$TEST_TMP/cfg.json"
  run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/cfg.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "does not contain qa-config.json" ]]
}

@test "GO when QA_HARNESS_DIR resolves to a harness that has qa-config.json" {
  mkdir -p "$TEST_TMP/app" "$TEST_TMP/harness"
  cp "$FIXTURES/enforce-config.json" "$TEST_TMP/harness/qa-config.json"
  printf 'QA_HARNESS_DIR=%s\n' "$TEST_TMP/harness" > "$TEST_TMP/app/.env.test"
  jq --arg p "$TEST_TMP/app" '.codeRepository.localPath = $p' "$FIXTURES/enforce-config.json" > "$TEST_TMP/cfg.json"
  run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/cfg.json"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "resolves to this harness" ]]
}

@test "warns (not fails) when the heuristic is disabled in enforce mode" {
  jq '.productionProtection.blockOnSuspiciousUrls = false' "$(go_config)" > "$TEST_TMP/cfg.json"
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/cfg.json"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "blockOnSuspiciousUrls is false" ]]
}

@test "rejects an unknown option" {
  run bash "$PREFLIGHT" --bogus
  [ "$status" -eq 2 ]
}

# ── Review findings ───────────────────────────────────────────────────────────────────────────────────────────────────

@test "NO-GO when the staging URL matches a production pattern in a different spelling (case, userinfo, port, trailing dot)" {
  for url in 'https://MyApp.Example.com/' 'https://qa@myapp.example.com/' 'https://myapp.example.com:8443/' 'https://myapp.example.com./' 'https://myapp.example.com'; do
    jq --arg u "$url" '.environments.testEnvironmentBaseUrl = $u | .codeRepository.localPath = "" | .productionProtection.prodUrlPatterns = ["://myapp\\.example\\.com/"]' \
      "$FIXTURES/enforce-config.json" > "$TEST_TMP/spelled.json"
    run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/spelled.json"
    echo "$url -> $status: $output"
    [ "$status" -eq 1 ]
    [[ "$output" =~ "matches production pattern" ]]
  done
}

@test "a staging URL that matches a production pattern is NEVER contacted (preflight used to curl it after failing it)" {
  mkdir -p "$TEST_TMP/bin"
  printf '#!/bin/sh\necho called >> "%s/curl-calls"\necho 200\n' "$TEST_TMP" > "$TEST_TMP/bin/curl"
  chmod +x "$TEST_TMP/bin/curl"
  run env PATH="$TEST_TMP/bin:$PATH" bash "$PREFLIGHT" --config "$FIXTURES/prod-staging-url-config.json"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "matches production pattern" ]]
  [[ "$output" =~ "will not send a request to it" ]]
  [ ! -e "$TEST_TMP/curl-calls" ]
}

@test "the reachability check still runs for a staging URL that is NOT production" {
  mkdir -p "$TEST_TMP/bin"
  printf '#!/bin/sh\necho called >> "%s/curl-calls"\necho 200\n' "$TEST_TMP" > "$TEST_TMP/bin/curl"
  chmod +x "$TEST_TMP/bin/curl"
  run env QA_AUTONOMOUS=1 PATH="$TEST_TMP/bin:$PATH" bash "$PREFLIGHT" --config "$(go_config)"
  [ "$status" -eq 0 ]
  [ -e "$TEST_TMP/curl-calls" ]
}

@test "the Jira warning for autonomous runs does not point at a Phase 1 adapter that does not exist" {
  jq '.ticketSource = {"type":"jira","jira":{"cloudId":"x.atlassian.net","projectKey":"ABC"}} | .codeRepository.localPath = ""' "$FIXTURES/enforce-config.json" > "$TEST_TMP/jira.json"
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/jira.json"
  [[ "$output" =~ "run Jira projects interactively" ]]
  [[ ! "$output" =~ "Phase 1" ]]
}

@test "an autonomy block with valid tiers passes, and preflight says what each action will do" {
  jq '.autonomy = {"actions":{"fileBug":"auto","healTests":"off"}}' "$(go_config)" > "$TEST_TMP/tiers.json"
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/tiers.json"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "autonomy tiers: draftTests=propose postTests=propose postResults=propose fileBug=auto healTests=off" ]]
}

@test "NO-GO for a tier that is not off, propose or auto, an action that does not exist, or a dryRun that is not a boolean" {
  for block in '{"actions":{"fileBug":"yes"}}' '{"actions":{"deploy":"auto"}}' '{"dryRun":"true"}' '{"colour":1}' '"auto"'; do
    jq --argjson b "$block" '.autonomy = $b' "$(go_config)" > "$TEST_TMP/bad.json"
    run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/bad.json"
    echo "$block -> $status: $output"
    [ "$status" -eq 1 ]
    [[ "$output" =~ "autonomy" ]]
    [[ "$output" =~ "NO-GO" ]]
  done
}

@test "a config with no autonomy block is as ready as it was: the block is optional" {
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$(go_config)"
  [ "$status" -eq 0 ]
  [[ ! "$output" =~ "autonomy" ]]
}

# ---- Phase 5: the blocks that turn quarantine and exploration on are checked before a run, not during one ----

@test "an explore block that is valid passes, and preflight says the stage is on and how it will run" {
  jq '.explore = {"maxSteps":25}' "$(go_config)" > "$TEST_TMP/ex.json"
  run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/ex.json"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "exploratory testing: on, mode observe, 25 steps" ]]
}

@test "NO-GO for an explore block with an unknown key, interact without disposableData, a relative storage state or a version that is not exact" {
  for block in '{"colour":1}' '{"mode":"interact"}' '{"storageStatePath":"state.json"}' '{"serverVersion":"latest"}' '"yes"'; do
    jq --argjson b "$block" '.explore = $b' "$(go_config)" > "$TEST_TMP/bad.json"
    run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/bad.json"
    echo "$block -> $status: $output"
    [ "$status" -eq 1 ]
    [[ "$output" =~ "explore" ]]
    [[ "$output" =~ "NO-GO" ]]
  done
}

@test "a triage.quarantine block that is valid passes, and preflight says the policy is on with its numbers" {
  jq '.triage.quarantine = {"maxTests":5}' "$(go_config)" > "$TEST_TMP/q.json"
  run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/q.json"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "quarantine policy: on, flips of 0.3 over 20 runs, at most 5 tests" ]]
}

@test "NO-GO for a quarantine block with an unknown key, a rate above 1, or a list file outside the repository" {
  for block in '{"colour":1}' '{"minRate":2}' '{"file":"../list.json"}' '{"maxTests":0}'; do
    jq --argjson b "$block" '.triage.quarantine = $b' "$(go_config)" > "$TEST_TMP/bad.json"
    run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/bad.json"
    echo "$block -> $status: $output"
    [ "$status" -eq 1 ]
    [[ "$output" =~ "quarantine" ]]
    [[ "$output" =~ "NO-GO" ]]
  done
}

@test "a triage that is not an object does not make the quarantine check fail silently with a jq error" {
  jq '.triage = "x"' "$(go_config)" > "$TEST_TMP/t.json"
  run bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/t.json"
  echo "$status: $output"
  [[ ! "$output" =~ "jq:" ]]
}

@test "a config with neither block says nothing about them: both are optional" {
  run bash "$PREFLIGHT" --skip-network --config "$(go_config)"
  [ "$status" -eq 0 ]
  [[ ! "$output" =~ "exploratory" ]]
  [[ ! "$output" =~ "quarantine" ]]
}

# ---- Phase 4: an unattended run needs the gate wired and a ledger it can write ----

# A copy of the harness (scripts, hooks, settings) that a test may break, so the real one is never touched.
fake_root() {
  FAKE="$TEST_TMP/root"
  mkdir -p "$FAKE/.claude"
  cp -R "$REPO_ROOT/scripts" "$REPO_ROOT/hooks" "$FAKE/"
  cp "$REPO_ROOT/.claude/settings.json" "$FAKE/.claude/settings.json"
}

@test "an autonomous run is NO-GO when the tier gate is not wired into .claude/settings.json" {
  fake_root
  jq 'del(.hooks.PreToolUse[].hooks[] | select(.command | contains("tier-guard.sh")))' "$FAKE/.claude/settings.json" > "$FAKE/s.json" && mv "$FAKE/s.json" "$FAKE/.claude/settings.json"
  run env QA_AUTONOMOUS=1 bash "$FAKE/scripts/preflight.sh" --skip-network --config "$(go_config)"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "tier-guard" ]]
}

@test "an autonomous run is NO-GO when the production guard is not wired, and when a hook file is missing" {
  fake_root
  jq 'del(.hooks.PreToolUse[].hooks[] | select(.command | contains("prod-guard.sh")))' "$FAKE/.claude/settings.json" > "$FAKE/s.json" && mv "$FAKE/s.json" "$FAKE/.claude/settings.json"
  run env QA_AUTONOMOUS=1 bash "$FAKE/scripts/preflight.sh" --skip-network --config "$(go_config)"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "prod-guard" ]]
  fake_root
  rm "$FAKE/hooks/tier-guard.sh"
  run env QA_AUTONOMOUS=1 bash "$FAKE/scripts/preflight.sh" --skip-network --config "$(go_config)"
  [ "$status" -eq 1 ]
}

@test "the wiring is not checked outside an autonomous run (an interactive session keeps today's behaviour)" {
  fake_root
  jq 'del(.hooks.PreToolUse[].hooks[] | select(.command | contains("tier-guard.sh")))' "$FAKE/.claude/settings.json" > "$FAKE/s.json" && mv "$FAKE/s.json" "$FAKE/.claude/settings.json"
  run env -u QA_AUTONOMOUS bash "$FAKE/scripts/preflight.sh" --skip-network --config "$(go_config)"
  [ "$status" -eq 0 ]
}

@test "the shipped settings pass the wiring check" {
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$(go_config)"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "tier gate" ]]
}

@test "a ledger directory that cannot be written is NO-GO, and a writable one passes" {
  cfg="$TEST_TMP/led.json"
  jq '.codeRepository.localPath = "" | .ledger = {dir: "ro/ledger"}' "$FIXTURES/enforce-config.json" > "$cfg"
  mkdir -p "$TEST_TMP/ro" && chmod 500 "$TEST_TMP/ro"
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$cfg"
  chmod 700 "$TEST_TMP/ro"
  if [ "$(id -u)" -ne 0 ]; then
    [ "$status" -eq 1 ]
    [[ "$output" =~ "ledger" ]]
  fi
  jq '.ledger = {dir: "ok-ledger"}' "$cfg" > "$TEST_TMP/led2.json"
  run env QA_AUTONOMOUS=1 bash "$PREFLIGHT" --skip-network --config "$TEST_TMP/led2.json"
  [ "$status" -eq 0 ]
  [[ "$output" =~ "ledger" ]]
}

# a hook entry that LOOKS like the tier gate to a substring match and is not it: each must be NO-GO
not_wired() { # <jq filter applied to the shipped settings.json>
  fake_root
  jq "$1" "$FAKE/.claude/settings.json" > "$FAKE/s.json" && mv "$FAKE/s.json" "$FAKE/.claude/settings.json"
  run env QA_AUTONOMOUS=1 bash "$FAKE/scripts/preflight.sh" --skip-network --config "$(go_config)"
  [ "$status" -eq 1 ]
  [[ "$output" =~ "tier-guard" ]] || [[ "$output" =~ "hooks" ]]
}

@test "a tier-guard hook that is only named, not run, is NO-GO: echo, a comment, || true, a .bak file" {
  for cmd in 'echo tier-guard.sh' 'true # tier-guard.sh' 'bash \"$CLAUDE_PROJECT_DIR/hooks/tier-guard.sh\" || true' 'bash \"$CLAUDE_PROJECT_DIR/hooks/tier-guard.sh.bak\"'; do
    not_wired "(.hooks.PreToolUse[].hooks[] | select(.command | contains(\"tier-guard.sh\")) | .command) = \"$cmd\""
  done
}

@test "a tier-guard hook of the wrong type, behind a condition, or under a matcher that only contains the tool's name, is NO-GO" {
  not_wired '(.hooks.PreToolUse[].hooks[] | select(.command | contains("tier-guard.sh")) | .type) = "prompt"'
  not_wired '(.hooks.PreToolUse[].hooks[] | select(.command | contains("tier-guard.sh"))) += {"if": "Bash(never-matches *)"}'
  not_wired '(.hooks.PreToolUse[] | select(.matcher == "Bash") | .matcher) = "BashOutput"'
  not_wired '(.hooks.PreToolUse[] | select(.matcher | contains("Write")) | .matcher) = "xWritex"'
}

@test "disableAllHooks in the settings is NO-GO for an autonomous run" {
  not_wired '. + {"disableAllHooks": true}'
}
