#!/usr/bin/env bats
# Quarantine of flaky tests (scripts/quarantine/): the design is docs/phase-5-design.md. The unit tests are node:test files in tests/quarantine/; bats gives
# them a seat in run-tests.sh (and suite-wiring.bats checks that they have one).

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"

node_tests() { cd "$REPO_ROOT" && env -u NODE_TEST_CONTEXT node --test --test-reporter=tap "tests/quarantine/$1" 2>&1; }

teardown() {
  # a failing node suite run through `run` shows only "status -eq 0 failed": print what failed
  if [ -z "${BATS_TEST_COMPLETED:-}" ] && [ -n "${output:-}" ]; then printf '%s\n' "$output" | grep -A14 'not ok' | head -80 >&3; fi
}

@test "the quarantine policy (thresholds, the consistent-failure rule, the cap, environment runs, lifting, determinism) passes its tests" {
  run node_tests policy.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the triage.quarantine block, its defaults and bounds, and where a run reads the list from pass their tests (and agree with the schema)" {
  run node_tests config.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the quarantine file (strict reading, stable writing, applying changes, spec paths) passes its tests" {
  run node_tests file.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "runs written to a real ledger, read back by the history view and proposed on by the policy, round-trip through the file" {
  run node_tests ledger-policy.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}
