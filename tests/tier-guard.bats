#!/usr/bin/env bats
# Tests for hooks/tier-guard.sh — the tier gate (docs/phase-4-design.md, "The tier gate"). The hook reads a JSON object from stdin with .tool_input.command
# and exits 2 (blocking, with the reason on stderr) when an autonomous run tries a write its tier does not allow. The classifier behind it is tested
# in tests/autonomy/tier-guard.test.js; these tests are the shell: how it is wired, where it looks, and that it fails closed.

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
GATE="$REPO_ROOT/hooks/tier-guard.sh"

setup() {
  unset QA_AUTONOMOUS QA_HARNESS_DIR CLAUDE_PROJECT_DIR QA_KILL QA_TIERS QA_DRY_RUN QA_CONTEXT_MODE QA_RUN_ID # hermetic
  TEST_TMP="$(mktemp -d "${TMPDIR:-/tmp}/qa-test.XXXXXX")"
  PROJECT="$TEST_TMP/project"
  ELSEWHERE="$TEST_TMP/elsewhere"
  mkdir -p "$PROJECT" "$ELSEWHERE"
}

teardown() {
  rm -rf "$TEST_TMP"
}

# config_with '<autonomy json or empty>' writes $PROJECT/qa-config.json
config_with() {
  if [ -n "${1:-}" ]; then jq -n --argjson a "$1" '{project:{name:"p"},autonomy:$a}' > "$PROJECT/qa-config.json"
  else echo '{"project":{"name":"p"}}' > "$PROJECT/qa-config.json"; fi
}

# gate '<command>' runs the hook the way Claude Code does: JSON on stdin, from a directory that is not the project, CLAUDE_PROJECT_DIR set
gate() {
  jq -n --arg c "$1" '{"tool_input":{"command":$c}}' > "$TEST_TMP/input.json"
  run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 "$@" bash -c "cd '$ELSEWHERE' && bash '$GATE' < '$TEST_TMP/input.json'"
}
# gate_env '<command>' VAR=value ... — the same, with more environment
gate_env() {
  local cmd="$1"; shift
  jq -n --arg c "$cmd" '{"tool_input":{"command":$c}}' > "$TEST_TMP/input.json"
  run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 "$@" bash -c "cd '$ELSEWHERE' && bash '$GATE' < '$TEST_TMP/input.json'"
}

@test "an interactive run (QA_AUTONOMOUS unset) is untouched: it exits 0 before reading anything, config or no config" {
  jq -n --arg c 'gh issue create -t x' '{"tool_input":{"command":$c}}' > "$TEST_TMP/input.json"
  run env -i HOME="$HOME" PATH="$PATH" bash -c "cd '$ELSEWHERE' && bash '$GATE' < '$TEST_TMP/input.json'"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
  run env -i HOME="$HOME" PATH="$PATH" bash -c "cd '$ELSEWHERE' && echo 'not json at all' | bash '$GATE'"
  [ "$status" -eq 0 ]
}

@test "an autonomous run: a read is allowed, silently, and leaves no audit record" {
  config_with '{"actions":{"fileBug":"off"}}'
  gate_env 'ls -la'
  [ "$status" -eq 0 ]
  [ -z "$output" ]
  [ ! -e "$PROJECT/.qa-ledger/audit.jsonl" ]
}

@test "a write at tier auto is allowed, and a gate.allow record is in the audit log before it runs" {
  config_with '{"actions":{"fileBug":"auto"}}'
  gate_env 'GH_TOKEN=ghp_supersecret gh issue create -t "a bug"' QA_RUN_ID=run-42
  [ "$status" -eq 0 ]
  [ -f "$PROJECT/.qa-ledger/audit.jsonl" ]
  [ "$(jq -r '.type' "$PROJECT/.qa-ledger/audit.jsonl")" = "gate.allow" ]
  [ "$(jq -r '.runId' "$PROJECT/.qa-ledger/audit.jsonl")" = "run-42" ]
  [ "$(jq -r '.action' "$PROJECT/.qa-ledger/audit.jsonl")" = "fileBug" ]
  ! grep -q ghp_supersecret "$PROJECT/.qa-ledger/audit.jsonl"
}

@test "a write at tier propose is blocked with exit 2, the reason on stderr, and a gate.deny record" {
  config_with '{"actions":{"fileBug":"propose"}}'
  gate_env 'gh issue create -t x'
  [ "$status" -eq 2 ]
  [[ "$output" =~ "BLOCKED by the tier gate" ]]
  [[ "$output" =~ "fileBug is propose" ]]
  [[ "$output" =~ "do not retry" ]]
  [ "$(jq -r '.type' "$PROJECT/.qa-ledger/audit.jsonl")" = "gate.deny" ]
}

@test "no autonomy block at all means propose: the write is blocked" {
  config_with ''
  gate_env 'node scripts/tracker/cli.js create-bug --stdin'
  [ "$status" -eq 2 ]
  [[ "$output" =~ "propose" ]]
}

@test "the reason goes to stderr: stdout stays empty, so Claude is shown it as the blocking reason" {
  config_with '{"actions":{"fileBug":"off"}}'
  jq -n --arg c 'gh issue create -t x' '{"tool_input":{"command":$c}}' > "$TEST_TMP/input.json"
  run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 bash -c "cd '$ELSEWHERE' && bash '$GATE' < '$TEST_TMP/input.json' 2>/dev/null"
  [ "$status" -eq 2 ]
  [ -z "$output" ]
}

@test "it finds the config from CLAUDE_PROJECT_DIR whatever the working directory is" {
  config_with '{"actions":{"fileBug":"auto"}}'
  gate_env 'gh issue create -t x'
  [ "$status" -eq 0 ]
  config_with '{"actions":{"fileBug":"off"}}'
  gate_env 'gh issue create -t x'
  [ "$status" -eq 2 ]
}

@test "publishing is blocked at every tier: git push and gh pr create" {
  config_with '{"actions":{"draftTests":"auto","postTests":"auto","postResults":"auto","fileBug":"auto","healTests":"auto"}}'
  for c in 'git push origin qa/heal-1' 'gh pr create --base main' 'git -C /x push'; do
    gate_env "$c"
    echo "$c -> $status: $output"
    [ "$status" -eq 2 ]
    [[ "$output" =~ "publish-heal.js" ]]
  done
}

@test "QA_TIERS tightens a tier for the run and a loosening denies everything" {
  config_with '{"actions":{"fileBug":"auto"}}'
  gate_env 'gh issue create -t x' QA_TIERS=fileBug=propose
  [ "$status" -eq 2 ]
  gate_env 'ls' QA_TIERS=fileBug=auto,healTests=auto
  [ "$status" -eq 2 ]
  [[ "$output" =~ "loosen" ]]
}

@test "QA_DRY_RUN=1 turns auto into propose" {
  config_with '{"actions":{"fileBug":"auto"}}'
  gate_env 'gh issue create -t x' QA_DRY_RUN=1
  [ "$status" -eq 2 ]
}

@test "the inline boundary: a run whose context was resolved inline may write nothing, whatever the config says" {
  config_with '{"actions":{"postTests":"auto","postResults":"auto","fileBug":"auto","healTests":"auto"}}'
  for c in 'gh issue create -t x' 'node scripts/tracker/cli.js create-test --stdin' 'node scripts/tracker/cli.js comment --input-file c.json' 'node scripts/report.js --run-id r --slack' 'node scripts/triage/heal.js --report t.json --apply'; do
    gate_env "$c" QA_CONTEXT_MODE=inline
    echo "$c -> $status: $output"
    [ "$status" -eq 2 ]
    [[ "$output" =~ "inline" ]]
  done
  gate_env 'ls' QA_CONTEXT_MODE=inline
  [ "$status" -eq 0 ]
}

@test "the kill switch: QA_KILL=1 stops a write, a .qa-halt file stops one in flight, and reads go on" {
  config_with '{"actions":{"fileBug":"auto"}}'
  gate_env 'gh issue create -t x' QA_KILL=1
  [ "$status" -eq 2 ]
  [[ "$output" =~ "kill switch" ]]
  gate_env 'gh issue create -t x'
  [ "$status" -eq 0 ]
  touch "$PROJECT/.qa-halt"
  gate_env 'gh issue create -t x'
  [ "$status" -eq 2 ]
  [[ "$output" =~ ".qa-halt" ]]
  gate_env 'ls'
  [ "$status" -eq 0 ]
  [ "$(jq -r 'select(.type=="halt") | .source' "$PROJECT/.qa-ledger/audit.jsonl" | tail -1)" = "file" ]
}

@test "fail closed: no config, invalid JSON, a bad tier, an unknown action each block every command, a read included" {
  gate_env 'ls'
  [ "$status" -eq 2 ]
  [[ "$output" =~ "qa-config.json was not found" ]]
  echo '{ not json' > "$PROJECT/qa-config.json"
  gate_env 'ls'
  [ "$status" -eq 2 ]
  [[ "$output" =~ "cannot be read" ]]
  config_with '{"actions":{"fileBug":"yes"}}'
  gate_env 'ls'
  [ "$status" -eq 2 ]
  [[ "$output" =~ "fileBug" ]]
  config_with '{"actions":{"deploy":"auto"}}'
  gate_env 'ls'
  [ "$status" -eq 2 ]
  [[ "$output" =~ "deploy" ]]
}

@test "fail closed: a command that cannot be parsed is blocked, with the reason" {
  config_with '{"actions":{"fileBug":"auto"}}'
  gate_env $'cat <<EOF\nhi\nEOF'
  [ "$status" -eq 2 ]
  [[ "$output" =~ "here-document" ]]
}

@test "fail closed: when the audit log cannot be written an allowed write is blocked (no record, no write)" {
  jq -n '{project:{name:"p"},autonomy:{actions:{fileBug:"auto"}},ledger:{dir:"blocked"}}' > "$PROJECT/qa-config.json"
  echo "a file where the ledger folder should be" > "$PROJECT/blocked"
  gate_env 'gh issue create -t x'
  [ "$status" -eq 2 ]
  [[ "$output" =~ "audit record could not be written" ]]
}

@test "fail closed: without node the gate cannot read the command, so it blocks" {
  config_with '{"actions":{"fileBug":"auto"}}'
  mkdir -p "$TEST_TMP/bin"
  for t in bash cat dirname grep sed tr head tail cut sort uniq printf; do p=$(command -v "$t" || true); [ -n "$p" ] && ln -sf "$p" "$TEST_TMP/bin/$t"; done
  [ ! -e "$TEST_TMP/bin/node" ]
  jq -n --arg c 'ls' '{"tool_input":{"command":$c}}' > "$TEST_TMP/input.json"
  run env -i HOME="$HOME" PATH="$TEST_TMP/bin" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 "$TEST_TMP/bin/bash" -c "cd '$ELSEWHERE' && bash '$GATE' < '$TEST_TMP/input.json'"
  [ "$status" -eq 2 ]
  [[ "$output" =~ "node is not installed" ]]
}

@test "fail closed: a reader that crashes or prints nothing is a block, never an allow" {
  config_with '{"actions":{"fileBug":"auto"}}'
  # a copy of the hooks with no scripts/ beside it: the reader cannot load the tiers and dies on startup
  mkdir -p "$TEST_TMP/copy"
  cp -R "$REPO_ROOT/hooks" "$TEST_TMP/copy/hooks"
  jq -n --arg c 'ls' '{"tool_input":{"command":$c}}' > "$TEST_TMP/input.json"
  run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 bash -c "bash '$TEST_TMP/copy/hooks/tier-guard.sh' < '$TEST_TMP/input.json'"
  [ "$status" -eq 2 ]
  [[ "$output" =~ "no answer" ]]
}

@test "fail closed: hook input that is not JSON is blocked in an autonomous run" {
  config_with '{"actions":{"fileBug":"auto"}}'
  run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 bash -c "cd '$ELSEWHERE' && echo 'not json' | bash '$GATE'"
  [ "$status" -eq 2 ]
  [[ "$output" =~ "not JSON" ]]
}

@test "hook input with no command (a tool call that runs nothing) is allowed" {
  config_with '{"actions":{"fileBug":"off"}}'
  run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 bash -c "cd '$ELSEWHERE' && echo '{\"tool_input\":{}}' | bash '$GATE'"
  [ "$status" -eq 0 ]
}

@test "the gate does not replace the production guard: a command must pass both, and each blocks on its own" {
  cp "$BATS_TEST_DIRNAME/fixtures/enforce-config.json" "$PROJECT/qa-config.json"
  jq '.autonomy = {"actions":{"fileBug":"auto"}}' "$PROJECT/qa-config.json" > "$TEST_TMP/c.json" && mv "$TEST_TMP/c.json" "$PROJECT/qa-config.json"
  # allowed by the tier gate, blocked by prod-guard (a production URL)
  jq -n --arg c 'curl -s https://www.bank-of-example.net/x' '{"tool_input":{"command":$c}}' > "$TEST_TMP/input.json"
  run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 bash -c "cd '$ELSEWHERE' && bash '$GATE' < '$TEST_TMP/input.json'"
  [ "$status" -eq 0 ]
  run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 bash -c "cd '$ELSEWHERE' && bash '$REPO_ROOT/hooks/prod-guard.sh' < '$TEST_TMP/input.json'"
  [ "$status" -eq 2 ]
}

@test "the file tools may not change the tiers, the kill switch or the ledger; any other file is none of the gate's business" {
  config_with '{"actions":{"fileBug":"auto"}}'
  for p in "$PROJECT/qa-config.json" "$PROJECT/.qa-halt" "$PROJECT/.qa-ledger/audit.jsonl"; do
    jq -n --arg p "$p" '{"tool_name":"Write","tool_input":{"file_path":$p,"content":"x"}}' > "$TEST_TMP/input.json"
    run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 bash -c "cd '$ELSEWHERE' && bash '$GATE' < '$TEST_TMP/input.json'"
    echo "$p -> $status: $output"
    [ "$status" -eq 2 ]
    [[ "$output" =~ "only be changed by a person" ]]
  done
  jq -n --arg p "$PROJECT/tests/cases/a.json" '{"tool_name":"Write","tool_input":{"file_path":$p,"content":"x"}}' > "$TEST_TMP/input.json"
  run env -i HOME="$HOME" PATH="$PATH" CLAUDE_PROJECT_DIR="$PROJECT" QA_AUTONOMOUS=1 bash -c "cd '$ELSEWHERE' && bash '$GATE' < '$TEST_TMP/input.json'"
  [ "$status" -eq 0 ]
}

@test "a command that would change the tiers or lift the kill switch is blocked" {
  config_with '{"actions":{"fileBug":"auto"}}'
  for c in 'rm .qa-halt' 'sed -i s/propose/auto/ qa-config.json' 'echo auto > qa-config.json'; do
    gate_env "$c"
    echo "$c -> $status: $output"
    [ "$status" -eq 2 ]
    [[ "$output" =~ "only a person may change" ]]
  done
}

@test "a chain of two hundred wrappers is answered at once, not after the hook's timeout" {
  config_with '{"actions":{"fileBug":"auto"}}'
  cmd="$(printf 'env %.0s' $(seq 1 200))git push"
  start=$(date +%s)
  gate_env "$cmd"
  end=$(date +%s)
  [ "$status" -eq 2 ]
  [ $((end - start)) -lt 4 ]
}
