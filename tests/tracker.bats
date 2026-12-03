#!/usr/bin/env bats
# Tracker adapters (scripts/tracker/): the contract every adapter must meet, per-adapter specifics,
# and the CLI — all against in-process mocks (tests/mocks/tracker-mock/), so no network, no ports.
# The tests themselves are node:test files in tests/tracker/; bats gives them a seat in run-tests.sh.

REPO_ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"

node_tests() { # <file> -> runs it, echoes the TAP summary lines
  cd "$REPO_ROOT" && node --test --test-reporter=tap "tests/tracker/$1" 2>&1
}

@test "github adapter passes the tracker contract suite and its own tests" {
  run node_tests github.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "clickup adapter passes the tracker contract suite and its own tests" {
  run node_tests clickup.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "azure adapter passes the tracker contract suite and its own tests" {
  run node_tests azure.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "gitlab adapter passes the tracker contract suite and its own tests" {
  run node_tests gitlab.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "bitbucket adapter passes the tracker contract suite and its own tests" {
  run node_tests bitbucket.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "every tracker reads 'closed without a fix' in the words real workspaces use, and reports when an item was created" {
  run node_tests vocabulary.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the pieces every adapter shares (markers, ids, tokens, paging, summaries, the API call) pass their tests" {
  run node_tests kit.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the dismissed-status rules of all five trackers pass their tests (a recurrence after \"won't fix\" is not filed as a regression)" {
  run node_tests dismissed.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "idempotency keys match whole keys only (bug-1 is not found in bug-10), on every tracker" {
  run node_tests keys.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the idempotency lookup for comments reads every page, and refuses to guess past the pages it reads" {
  run node_tests comment-paging.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "no credential reaches an error message or another host: redaction, redirects, base URLs, the hosts a token may go to" {
  run node_tests security.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "inputs are checked against the schema (ids, limit, kind, tcId, steps) and HTTP failures are classified by whether repeating them can help" {
  run node_tests inputs.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the tracker CLI passes its tests" {
  run node_tests cli.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "a tracker write happens once, through the run ledger, on all five trackers (re-runs, in-flight claims, resume, create-bug, comment, forget)" {
  run node_tests once.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "a retry after an unknown outcome waits out a lagging listing instead of duplicating (the resume guard)" {
  run node_tests resume-guard.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "post-tests posts one ticket's cases one run at a time (refusal, release on every exit, a real SIGTERM mid-batch)" {
  run node_tests post-tests-locks.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "a REAL SIGKILL mid-batch, then a resume, leaves ten test cases each exactly once (the Phase 3 exit criterion)" {
  run node_tests post-tests-kill.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the bulk test-case poster (post-tests.js) passes its tests on all five trackers" {
  run node_tests post-tests.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "the real-tracker smoke script passes its tests against all five mocks, including its failure reporting" {
  run node_tests smoke.test.js
  [ "$status" -eq 0 ]
  [[ "$output" =~ "# fail 0" ]]
}

@test "smoke.js, run as a real process, refuses to create anything without --yes" {
  cd "$REPO_ROOT"
  cfg="$BATS_TEST_TMPDIR/smoke-config.json"
  echo '{"ticketSource":{"type":"github","github":{"repo":"acme/scratch"}}}' > "$cfg"
  run bash -c 'node scripts/tracker/smoke.js --config "$1" 2>/dev/null' _ "$cfg"
  [ "$status" -eq 2 ]
  [[ "$output" =~ "NOT_CONFIRMED" ]]
  [[ "$output" =~ "repo=acme/scratch" ]]   # the plan says WHICH project it would write to
}

@test "the contract suite is actually exercised by every adapter (no adapter silently skips it)" {
  for a in github clickup azure gitlab bitbucket; do
    grep -q "runContractSuite('$a'" "$REPO_ROOT/tests/tracker/$a.test.js"
  done
  # every adapter the registry knows about has a test file
  for a in $(sed -n "/^const ADAPTERS = {/,/^};/p" "$REPO_ROOT/scripts/tracker/adapters/index.js" | grep -oE "^  [a-z]+:" | tr -d ' :'); do
    [ -f "$REPO_ROOT/tests/tracker/$a.test.js" ]
  done
}

@test "the adapters depend on nothing but Node built-ins (no npm install needed to run them)" {
  mods=$(grep -rhoE "require\('[^']+'\)" "$REPO_ROOT/scripts/tracker" | sed -E "s/require\('([^']+)'\)/\1/" | grep -v '^\.' | sort -u)
  for m in $mods; do
    case "$m" in fs|path) ;; *) echo "unexpected dependency: $m"; false ;; esac
  done
}

@test "the mocks never open a socket" {
  run grep -rnE "createServer|\.listen\(" "$REPO_ROOT/tests/mocks/tracker-mock"
  [ "$status" -eq 1 ]
}

@test "every schema in schemas/ is valid JSON with an \$id matching its filename" {
  for f in "$REPO_ROOT"/schemas/*.schema.json; do
    run jq -e --arg id "$(basename "$f")" '."$id" == $id' "$f"
    [ "$status" -eq 0 ]
  done
}
