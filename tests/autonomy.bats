#!/usr/bin/env bats
# Autonomy tiers and triggers (scripts/autonomy/, hooks/tier-guard.sh, templates/ci/): the design is docs/phase-4-design.md. The unit tests are
# node:test files in tests/autonomy/; bats gives them a seat in run-tests.sh (and suite-wiring.bats checks that they have one).

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"

node_tests() { cd "$REPO_ROOT" && env -u NODE_TEST_CONTEXT node --test --test-reporter=tap "tests/autonomy/$1" 2>&1; }

teardown() {
  # a failing node suite run through `run` shows only "status -eq 0 failed": print what failed
  if [ -z "${BATS_TEST_COMPLETED:-}" ] && [ -n "${output:-}" ]; then printf '%s\n' "$output" | grep -A14 'not ok' | head -80 >&3; fi
}

@test "the test-case stage of a ticket run: the checks on what the model is shown and what it answers, and the gates on posting and proposing, pass their tests" {
  run node_tests draft-tests.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "drafting automated tests: the checks on a drafted file, the branch built without a checkout, approving it, and the stage around the session pass their tests" {
  run node_tests draft-specs.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the autonomy block, its tiers, the tighten-only flags and dry-run pass their tests (and agree with the schema)" {
  run node_tests tiers.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the tier gate's classifier and decision (what is a write, every spelling of one, what cannot be parsed, tiers, the inline boundary, the kill switch, fail closed, the audit record) pass their tests" {
  run node_tests tier-guard.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "proposals: what propose.js writes and skips by tier, and approve.js's checks (forged, tampered, expired, stale, once) pass their tests" {
  run node_tests proposals.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "act.js: auto steps run once through the ledger, and the tier, the kill switch, the inline boundary and a self-contradicting plan hold them back" {
  run node_tests act.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "publish-heal.js: one branch kept by heal.js is pushed without force, and every other ref, name, remote, tier, halt and inline run is refused (real git, local bare remote)" {
  run node_tests publish-heal.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the headless model session: no tools, a cost cap, no bypass flag, and an answer that is parsed and checked, not believed" {
  run node_tests headless.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the launcher: kill switch first, preflight and the budget check before any model, code before words, act before propose, a push only for a kept heal at auto, and an exit code that says what happened" {
  run node_tests launch.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

# ---- scripts/run-autonomous.sh, through the real wrapper and launch.js (only the stages that run before any child process: the kill switch and the config checks) ----

wrapper_project() { # a project with a ledger and nothing else: enough for the launcher to get as far as the kill switch
  P="$(mktemp -d "${TMPDIR:-/tmp}/qa-run.XXXXXX")"
  printf '{"ledger":{"dir":"ledger"}}' > "$P/qa-config.json"
}

@test "run-autonomous.sh with no arguments, or a kind it does not know, is a usage error: exit 2, nothing run" {
  run bash "$REPO_ROOT/scripts/run-autonomous.sh"
  [ "$status" -eq 2 ]
  [[ "$output" =~ "Usage" ]]
  run bash "$REPO_ROOT/scripts/run-autonomous.sh" weekly
  [ "$status" -eq 2 ]
  run bash "$REPO_ROOT/scripts/run-autonomous.sh" ticket
  [ "$status" -eq 2 ]
}

@test "run-autonomous.sh --help prints the usage and exits 0" {
  run bash "$REPO_ROOT/scripts/run-autonomous.sh" --help
  [ "$status" -eq 0 ]
  [[ "$output" =~ "nightly" ]]
}

@test "the kill switch ends a launch before anything starts: exit 3, with the halt on the audit log" {
  wrapper_project
  run env QA_KILL=1 CLAUDE_PROJECT_DIR="$P" bash "$REPO_ROOT/scripts/run-autonomous.sh" nightly --config "$P/qa-config.json"
  [ "$status" -eq 3 ]
  grep -q '"type":"halt"' "$P/ledger/audit.jsonl"
  rm -rf "$P"
}

@test "a .qa-halt file next to the config does the same" {
  wrapper_project
  : > "$P/.qa-halt"
  run env CLAUDE_PROJECT_DIR="$P" bash "$REPO_ROOT/scripts/run-autonomous.sh" nightly --config "$P/qa-config.json"
  [ "$status" -eq 3 ]
  rm -rf "$P"
}

@test "a project with no ledger cannot be launched: exit 2 and it says why" {
  P="$(mktemp -d "${TMPDIR:-/tmp}/qa-run.XXXXXX")"
  printf '{}' > "$P/qa-config.json"
  run env CLAUDE_PROJECT_DIR="$P" bash "$REPO_ROOT/scripts/run-autonomous.sh" nightly --config "$P/qa-config.json"
  [ "$status" -eq 2 ]
  [[ "$output" =~ "ledger" ]]
  rm -rf "$P"
}

@test "the wrapper does not start a run in an inline context or with QA_AUTONOMOUS=0: it sets both itself" {
  wrapper_project
  : > "$P/.qa-halt"
  run env QA_AUTONOMOUS=0 QA_CONTEXT_MODE=inline CLAUDE_PROJECT_DIR="$P" bash "$REPO_ROOT/scripts/run-autonomous.sh" nightly --config "$P/qa-config.json"
  [ "$status" -eq 3 ]
  rm -rf "$P"
  grep -q 'QA_AUTONOMOUS=1' "$REPO_ROOT/scripts/run-autonomous.sh"
}

@test "nothing the launcher or its wrapper builds contains --bare, a permission-bypass flag, or an allow-list" {
  for f in scripts/run-autonomous.sh scripts/autonomy/launch.js; do
    run grep -nE -e '--bare|dangerously-skip-permissions|bypassPermissions|--allowedTools|--allowed-tools' "$REPO_ROOT/$f"
    [ "$status" -eq 1 ]
  done
}

@test "the acceptance scenario: tiers off only read, propose writes nothing remote, auto writes once and a second run adds nothing, a halt stops a run mid-flight" {
  run node_tests acceptance.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the CI templates: no pull_request_target, no event data in a run line, the halt check first, a concurrency group, narrow permissions" {
  run node_tests templates.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the docs and skills name every action, config block and workflow the schema and templates offer, and their links land" {
  run node_tests docs.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the harness runs as CommonJS even when it is checked out inside a project that is an ES module (the first real Actions run died on this)" {
  run node_tests esm-host.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the local-runner variant of the exploratory workflow is derived from the shipped template, refuses the others, and keeps every safety property of the template" {
  run node_tests local-runner.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}
