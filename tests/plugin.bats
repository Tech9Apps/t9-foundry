#!/usr/bin/env bats
# The plugin's manifests and bin/qa (docs/plugin-design.md).

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"

setup() { cd "$BATS_TEST_TMPDIR"; unset QA_AUTONOMOUS; }

@test "the plugin is named qa and the marketplace t9-foundry serves it from the repository root" {
  [ "$(jq -r .name "$REPO_ROOT/.claude-plugin/plugin.json")" = "qa" ]
  [ "$(jq -r .name "$REPO_ROOT/.claude-plugin/marketplace.json")" = "t9-foundry" ]
  [ "$(jq -r '.plugins[] | .name + " " + .source' "$REPO_ROOT/.claude-plugin/marketplace.json")" = "qa ./" ]
}

@test "qa reaches the tracker CLI from another folder, through a symlink too" {
  mkdir links && ln -s "$REPO_ROOT/bin/qa" links/qa
  for qa in "$REPO_ROOT/bin/qa" "$BATS_TEST_TMPDIR/links/qa"; do
    run "$qa" tracker --help
    [[ "$output" == *"create-bug"* ]]
  done
}

@test "qa refuses to run unattended, before it runs anything" {
  QA_AUTONOMOUS=1 run "$REPO_ROOT/bin/qa" tracker --help
  [ "$status" -eq 2 ]
  [[ "$output" == *"not for unattended runs"* ]]
  [[ "$output" != *"create-bug"* ]]
}

@test "qa allows QA_AUTONOMOUS=0" {
  QA_AUTONOMOUS=0 run "$REPO_ROOT/bin/qa" help
  [ "$status" -eq 0 ]
}

@test "qa rejects no command, an unknown one and a script path" {
  for args in "" "nope" "../scripts/run-autonomous.sh"; do
    run "$REPO_ROOT/bin/qa" $args
    [ "$status" -eq 2 ]
    [[ "$output" == *"usage: qa"* ]]
  done
}

# ── the guards, as the plugin wires them (hooks/hooks.json -> hooks/plugin-gate.sh) ──
# Whether the gate let a guard run is read from the guard itself: an 'enforce' config with no patterns makes prod-guard refuse any command.

gate() { # <hook> <json> — from the current folder, as a plugin hook would
  printf '%s' "$2" | CLAUDE_PROJECT_DIR="$PWD" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" CLAUDE_PLUGIN_DATA="$BATS_TEST_TMPDIR/data" bash "$REPO_ROOT/hooks/plugin-gate.sh" "$1" 2>&1
}
LS='{"tool_name":"Bash","tool_input":{"command":"ls"}}'
project() { mkdir -p "$BATS_TEST_TMPDIR/proj" && cd "$BATS_TEST_TMPDIR/proj"; }
configured() { project; cp "$REPO_ROOT/demo/qa-config.demo.json" qa-config.json; }
unsafe_config() { project; jq '.productionProtection.mode = "enforce" | .productionProtection.prodUrlPatterns = []' "$REPO_ROOT/demo/qa-config.demo.json" > qa-config.json; }

@test "plugin guards: nothing happens in a project with no qa-config.json" {
  project
  for hook in prod-guard env-detector session-init; do
    run gate "$hook" "$LS"
    [ "$status" -eq 0 ]
    [ -z "$output" ]
  done
}

@test "plugin guards: a configured project is guarded" {
  unsafe_config
  run gate prod-guard "$LS"
  [ "$status" -eq 2 ]
  run gate env-detector "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$PWD/qa-config.json\",\"content\":\"not json\"}}"
  [ "$status" -eq 2 ]
}

@test "plugin guards: session start states the production rule and names the plugin's skills" {
  configured
  run gate session-init '{}'
  [ "$status" -eq 0 ]
  [[ "$output" == *"must never run against production"* ]]
  [[ "$output" == *"/qa:write-test-cases"* ]]
}

@test "plugin guards: 'all' guards a project with no config; any other value does not" {
  project && mkdir -p "$BATS_TEST_TMPDIR/data"
  echo all > "$BATS_TEST_TMPDIR/data/guard-scope"
  run gate session-init '{}'
  [[ "$output" == *"/qa:init"* ]]
  echo off > "$BATS_TEST_TMPDIR/data/guard-scope"
  run gate session-init '{}'
  [ -z "$output" ]
}

@test "plugin guards: an unattended run is guarded with no config, and fails closed" {
  project
  QA_AUTONOMOUS=1 run gate prod-guard "$LS"
  [ "$status" -eq 2 ]
}

@test "hooks.json wires the same guards on the same matchers as this repository, all through the gate" {
  wiring() { jq -r '.hooks | to_entries[] | .key as $e | .value[] | (.matcher // "-") as $m | .hooks[] | "\($e) \($m) \(.command)"' "$1"; }
  wiring "$REPO_ROOT/.claude/settings.json" | sed -E 's#bash "\$CLAUDE_PROJECT_DIR/hooks/([a-z-]+)\.sh"#\1#' | sort > "$BATS_TEST_TMPDIR/repo"
  wiring "$REPO_ROOT/hooks/hooks.json" | sed -E 's#bash "\$\{CLAUDE_PLUGIN_ROOT\}/hooks/plugin-gate\.sh" ##' | sort > "$BATS_TEST_TMPDIR/plugin"
  diff "$BATS_TEST_TMPDIR/repo" "$BATS_TEST_TMPDIR/plugin"
}

@test "plugin guards: the tier gate denies an unattended write and leaves an interactive one alone" {
  configured
  push='{"tool_name":"Bash","tool_input":{"command":"git push origin main"}}'
  QA_AUTONOMOUS=1 run gate tier-guard "$push"
  [ "$status" -eq 2 ]
  run gate tier-guard "$push"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "guards find qa-config.json from deep inside a project, and apply its patterns" {
  unsafe_config; git init -q .; mkdir -p a/b/c/d && cd a/b/c/d
  run gate prod-guard "$LS"
  [ "$status" -eq 2 ]
  jq '.productionProtection.prodUrlPatterns = ["shop\\.example\\.com"] | .productionProtection.mode = "enforce"' "$REPO_ROOT/demo/qa-config.demo.json" > ../../../../qa-config.json
  run gate prod-guard '{"tool_name":"Bash","tool_input":{"command":"curl https://shop.example.com/x"}}'
  [ "$status" -eq 2 ]
  run gate env-detector '{"tool_name":"Write","tool_input":{"file_path":"/x/t.ts","content":"go(\"https://shop.example.com/\")"}}'
  [ "$status" -eq 2 ]
  run gate session-init '{}'
  [[ "$output" == *"Brew"* ]]
}

@test "guards stop looking at the git root, and at \$HOME outside a repository" {
  unsafe_config
  mkdir -p repo/a/b/c && git init -q repo && cd repo/a/b/c
  run gate prod-guard "$LS"
  [ "$status" -eq 0 ]
  cd "$BATS_TEST_TMPDIR/proj" && mkdir -p home/a/b/c && cd home/a/b/c
  HOME="$BATS_TEST_TMPDIR/proj/home" run gate prod-guard "$LS"
  [ "$status" -eq 0 ]
  HOME="$BATS_TEST_TMPDIR" run gate prod-guard "$LS"
  [ "$status" -eq 2 ]
}

# ── the prose works from the engineer's own project ──

@test "no skill, command or agent calls a harness script relative to the current folder" {
  run grep -rnE '(node|bash) "?(scripts|tests|hooks)/|[`" ]\.claude/(commands|agents|skills|memory|guides)/' "$REPO_ROOT/skills" "$REPO_ROOT/commands" "$REPO_ROOT/agents"
  [ "$status" -eq 1 ]
}

@test "every plugin file the prose names exists" {
  while IFS= read -r path; do
    [ -e "$REPO_ROOT/$path" ] || { echo "missing: $path"; return 1; }
  done < <(grep -rhoE '\$\{CLAUDE_PLUGIN_ROOT\}/[A-Za-z0-9_./-]+' "$REPO_ROOT/skills" "$REPO_ROOT/commands" "$REPO_ROOT/agents" | sed 's#^${CLAUDE_PLUGIN_ROOT}/##; s#[./]*$##' | sort -u)
}

@test "every skill has a name matching its folder and a description" {
  for f in "$REPO_ROOT"/skills/*/SKILL.md; do
    [ "$(sed -n 1p "$f")" = "---" ]
    [ "$(sed -n 2p "$f")" = "name: $(basename "$(dirname "$f")")" ]
    [[ "$(sed -n 3p "$f")" == 'description: "'*'"' ]]
  done
}

@test "/qa:init offers an ask rule for every guarded flag this repository asks about" {
  while IFS= read -r rule; do
    grep -qF "\"$rule\"" "$REPO_ROOT/skills/init/SKILL.md" || { echo "missing: $rule"; return 1; }
  done < <(jq -r '.permissions.ask[]' "$REPO_ROOT/.claude/settings.json" \
    | sed 's#node scripts/tracker/cli.js#qa tracker#; s#node scripts/tracker/post-tests.js#qa post-tests#; s#node scripts/results/normalize.js#qa normalize#')
}

@test "qa preflight checks the current project, not the harness" {
  configured
  run "$REPO_ROOT/bin/qa" preflight --skip-network
  [[ "$output" == *"qa-config.json found"* ]]
  [[ "$output" == *"localhost"* ]]
}

@test "qa validate and the other subcommands reach their scripts" {
  configured
  run "$REPO_ROOT/bin/qa" validate qa-config.json
  [ "$status" -eq 0 ]
  for args in "run --help" "triage orchestrate --help" "triage plan --help" "normalize --help" "report --help"; do
    run "$REPO_ROOT/bin/qa" $args
    [[ "$output" != *"unknown command"* && "$output" != *"Cannot find module"* ]]
  done
  run "$REPO_ROOT/bin/qa" triage ../tracker/cli
  [ "$status" -eq 2 ]
}

@test "a malformed config only warns in warn mode, and blocks under enforce or unattended, as docs/plugin-design.md says" {
  project
  printf '{"productionProtection":{"mode":"warn",' > qa-config.json
  run gate prod-guard "$LS"
  [ "$status" -eq 0 ]
  [[ "$output" == *"WARNING"* ]]
  QA_AUTONOMOUS=1 run gate prod-guard "$LS"
  [ "$status" -eq 2 ]
  printf '{"productionProtection":{"mode":"enforce",' > qa-config.json
  run gate prod-guard "$LS"
  [ "$status" -eq 2 ]
  grep -qF 'in `warn` mode it only warns' "$REPO_ROOT/docs/plugin-design.md"
}
