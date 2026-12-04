#!/usr/bin/env bats
# Autonomy tiers and triggers (scripts/autonomy/, hooks/tier-guard.sh, templates/ci/): the design is docs/phase-4-design.md. The unit tests are
# node:test files in tests/autonomy/; bats gives them a seat in run-tests.sh (and suite-wiring.bats checks that they have one).

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"

node_tests() { cd "$REPO_ROOT" && env -u NODE_TEST_CONTEXT node --test --test-reporter=tap "tests/autonomy/$1" 2>&1; }

teardown() {
  # a failing node suite run through `run` shows only "status -eq 0 failed": print what failed
  if [ -z "${BATS_TEST_COMPLETED:-}" ] && [ -n "${output:-}" ]; then printf '%s\n' "$output" | grep -A14 'not ok' | head -80 >&3; fi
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
