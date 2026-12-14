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

@test "marking a run's tests against the list (by spec and name, repository-relative, copies not edits) and summarising them pass their tests" {
  run node_tests mark.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "reading the list from the working tree or from the base ref (a pull request run never reads its own changes) passes its tests, with real git" {
  run node_tests load.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "run.js honours the list: failures leave the totals, an unreadable list quarantines nothing, the runner's exit code is judged by what it reported" {
  run node_tests run-quarantine.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "a quarantined failure is left out of classify, the re-runs, the plan, the heal's regression check, and is still recorded in the ledger" {
  run node_tests triage-discount.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the run summary lists quarantined tests under their own heading, escaped like every other cell" {
  run node_tests summary.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "publish-heal.js publishes a heal or a quarantine branch under that action's own tier, and refuses an ambiguous or unkept one, with real git" {
  run node_tests publish.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the tier gate protects the list (and a moved list) and the quarantine machinery, and denies a model's call of apply.js" {
  run node_tests gate.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "apply.js builds a local qa/quarantine-<run> branch from the proposed changes and puts the checkout back, refusing a dirty, stale or odd one, with real git" {
  run node_tests apply.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "evaluate.js runs the policy against the ledger: records the changes with their evidence, writes one proposal at propose, nothing at off" {
  run node_tests evaluate.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "approve.js <run> quarantine builds and publishes the branch only for a person's confirmed, unforged, unexpired, current proposal, once" {
  run node_tests approve.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "publish-heal.js --approved covers one quarantine branch of one approved run, never a heal, never off, never a halt, and the gate denies a model passing it" {
  run node_tests approved.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the launcher tells the run its kind and base, runs the policy stage after a completed nightly run, and treats a changed list file as a harness error" {
  run node_tests launch.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}
