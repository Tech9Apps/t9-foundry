#!/usr/bin/env bats
# Exploratory testing, the guard half (scripts/explore/, hooks/explore-guard.sh, hooks/lib/explore-guard.js): the design is docs/phase-5-design.md, "Part 3". The unit tests are
# node:test files in tests/explore/; bats gives them a seat in run-tests.sh (and suite-wiring.bats checks that they have one).

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"

node_tests() { cd "$REPO_ROOT" && env -u NODE_TEST_CONTEXT node --test --test-reporter=tap "tests/explore/$1" 2>&1; }

teardown() {
  # a failing node suite run through `run` shows only "status -eq 0 failed": print what failed
  if [ -z "${BATS_TEST_COMPLETED:-}" ] && [ -n "${output:-}" ]; then printf '%s\n' "$output" | grep -A14 'not ok' | head -80 >&3; fi
}

@test "the explore hooks fail closed: tool allowlist, origin, step budget, kill switch, tripwire and the guard log, from synthetic hook payloads" {
  run node_tests guard.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the explore block of qa-config.json: validator and schema agree, interact needs disposableData" {
  run node_tests config.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the generated settings and browser server configuration carry the hooks, the pinned server and the proxy, and nothing that widens the browser" {
  run node_tests settings.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the origin-locking proxy forwards the allowed host and port and refuses everything else, over real loopback sockets" {
  run node_tests proxy.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}
