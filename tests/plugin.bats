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
