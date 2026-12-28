---
name: reconfigure
description: "Change one setting in qa-config.json without re-running setup. Use when the user says: update config, change my staging URL, switch ticket source, add a production pattern."
---

# reconfigure

> **Plugin paths.** This harness's own files are under `${CLAUDE_PLUGIN_ROOT}`; `qa-config.json` and everything you write belong in the engineer's project (the current directory). A plugin file you open with Read is not filled in for you: where it shows the CLAUDE_PLUGIN_ROOT variable, use the folder above.

Update a single setting in an existing workspace configuration without re-running the full
`/qa:init` wizard. Shows the current value, asks for the new one, validates it, and patches
`qa-config.json` in place.

## When to invoke

Trigger phrases: "reconfigure", "update config", "change my staging URL", "change ticket source",
"switch ticket source to", "update my settings", "change the test environment", "add a production
pattern", "change my test framework", "update the repo", "/qa:reconfigure"

## Steps

1. **Read current config**
   Run `jq . qa-config.json`. If the file is missing, stop: "Your workspace is not configured.
   Run `/qa:init` to set it up."

2. **Identify what to change**
   If the trigger phrase names a specific setting, skip to that section below.
   Otherwise present this menu:

   ```
   What would you like to update?

   1. Staging environment URL     — current: {environments.testEnvironmentBaseUrl}
   2. Ticket source               — current: {ticketSource.type}
   3. Code repository             — current: {codeRepository.type}
   4. Test framework              — current: {testFramework.type or "not set"}
   5. Production URL patterns     — current: {productionProtection.prodUrlPatterns}
   6. Data management strategy    — current: {dataManagement.strategy or "not set"}
   7. Autonomy tiers              — current: {autonomy.actions, or "not set (every action is a proposal)"}
   8. Flaky-test quarantine       — current: {triage.quarantine, or "not set (the policy does not run)"}
   9. Exploratory testing         — current: {explore, or "not set (no exploratory runs)"}
   ```

   Wait for the engineer's selection before proceeding.

3. **Handle each setting**

   ### 1. Staging environment URL
   - Show current value: `{environments.testEnvironmentBaseUrl}`
   - Ask: "What is the new staging or test environment URL?"
   - Validate: check the new URL against every pattern in `productionProtection.prodUrlPatterns`.
     Also apply the heuristic check from `${CLAUDE_PLUGIN_ROOT}/skills/connect-repo/SKILL.md` (reject bare apex domains, reject
     subdomains containing `prod` or `production` without a staging qualifier).
   - If validation fails: explain the violation and ask for a corrected URL. Do not write.
   - If validation passes: `jq '.environments.testEnvironmentBaseUrl = "NEW_URL"' qa-config.json > qa-config.tmp && mv qa-config.tmp qa-config.json`

   ### 2. Ticket source
   - Show current value: `{ticketSource.type}`
   - Execute the full source-selection and connectivity steps from `${CLAUDE_PLUGIN_ROOT}/skills/connect-tickets/SKILL.md`
     (Steps 2–4). The existing config fields for the new source type will be written;
     old source-type sub-fields are left in place (they do no harm and may be reused).

   ### 3. Code repository
   - Show current value: `{codeRepository.type}` / `{codeRepository.localPath or repo identifier}`
   - Execute the full repo configuration steps from `${CLAUDE_PLUGIN_ROOT}/skills/connect-repo/SKILL.md` (Steps 2–7).
     Skip the production URL pattern collection (Step 6) unless the engineer asks to update
     patterns too.

   ### 4. Test framework
   - Show current value: `{testFramework.type}` / `{testFramework.configPath or "path not set"}`
   - Ask which framework (same options as `/qa:init` Question 5).
   - Ask for the config file path (approximate is fine).
   - If `configPath` is provided, confirm the file exists with `ls {path}`.
   - Write:
     ```
     jq '.testFramework.type = "FRAMEWORK" | .testFramework.configPath = "PATH" | .testFramework.testDir = "DIR"' \
       qa-config.json > qa-config.tmp && mv qa-config.tmp qa-config.json
     ```
   - If `/qa:setup-e2e-framework` has not been run yet, note that the engineer should run it
     to scaffold the actual config and support files.

   ### 5. Production URL patterns
   - Show current patterns: list each entry in `productionProtection.prodUrlPatterns`
   - Offer three options:
     - **Add** a new pattern
     - **Remove** an existing pattern (show numbered list)
     - **Replace all** (re-enter the full list)
   - After any change, validate the staging URL against the updated patterns to confirm it
     still passes. If the staging URL now matches a pattern, warn the engineer and ask them
     to correct either the pattern or the URL before writing.
   - Write the updated array with `jq`.

   ### 6. Data management strategy
   - Show current value: `{dataManagement.strategy}`
   - Present options (same as `/qa:init` Phase 7):
     - `factory` — create all test data through the API; DataFactory handles cleanup
     - `seed-rollback` — seed data before the run, roll back after (requires transaction support)
     - `snapshot-restore` — restore from a Docker volume snapshot before each run
     - `tag-cleanup` — tag all created records with a run ID; delete by tag after the run
     - `api-teardown` — explicit DELETE calls in teardown hooks
   - Write with `jq`.

   ### 7. Autonomy tiers
   - Show the current tier of each action (`draftTests`, `postTests`, `postResults`, `fileBug`, `healTests`, `quarantine`); an action not listed is `propose`. Explain the three tiers in one line each: `off` never, `propose` writes a proposal for a person to approve and nothing remote, `auto` does it and audits it.
   - Ask which action to change and to which tier. **Never move more than one action to `auto` in one pass**, and never set `auto` for an action unless the engineer says they have read this project's proposals (`.qa-ledger/proposals/`) and the first live run in `${CLAUDE_PLUGIN_ROOT}/docs/autonomy.md` is done. Moving an action to `propose` or `off` needs no such check.
   - `dryRun: true` makes every `auto` behave as `propose`; offer it when moving an action to `auto`.
   - Write with `jq`, creating the block if it is missing: `jq '.autonomy.actions.fileBug = "propose"' qa-config.json > qa-config.tmp && mv qa-config.tmp qa-config.json`
   - Run `QA_AUTONOMOUS=1 bash "${CLAUDE_PLUGIN_ROOT}/scripts/preflight.sh" --project .` and show any `autonomy` problem it reports.

   ### 8. Flaky-test quarantine
   - Explain in two lines: a flaky test is set aside by a pull request that edits `qa-quarantine.json`, never by the model; nothing happens at all until a `triage.quarantine` block exists, and the `quarantine` action's tier (item 7) then decides whether a change is only proposed.
   - Show the current block, or the defaults if it is `{}`: `minRate` 0.3 over `minRuns` 20, `maxFraction` 0.05 and `maxTests` 3 (the smaller), `cleanRuns` 20, `consistentFailRuns` 3. A suite under 20 tests can quarantine nothing at the defaults; offer a larger `maxFraction` for one. Never loosen the numbers silently: show old and new.
   - Write with `jq`, creating the block if it is missing: `jq '.triage.quarantine = (.triage.quarantine // {})' qa-config.json > qa-config.tmp && mv qa-config.tmp qa-config.json` to turn it on with the defaults, then set only the keys the engineer named, to the numbers they gave (for example `.triage.quarantine.maxFraction = <their number>`). Removing the block turns the policy off.
   - Leave `triage.quarantine.file` and `readFrom` alone unless the engineer asks (a pull request run always reads the base branch whatever `readFrom` says).

   ### 9. Exploratory testing
   - Explain in three lines: a model with a headless browser explores the **test** environment and reports what looks broken; its browser can reach only that origin (a launcher-owned proxy), and what it finds is **only ever a proposal**; it is off until an `explore` block exists, and has so far run live only against one app, on one machine and on one self-hosted runner (see the live checks in `${CLAUDE_PLUGIN_ROOT}/docs/autonomy.md`).
   - Confirm `environments.testEnvironmentBaseUrl` is the test environment and does not match `productionProtection.prodUrlPatterns` before writing anything.
   - `mode` is `observe` unless the engineer asks otherwise. **Never set `mode: "interact"` unless the engineer says the test environment holds data nobody minds losing, and then set `disposableData: true` with it**, so the statement is theirs and visible in the file. Ask for `maxSteps` only if they want other than 40.
   - For a logged-in test user, ask for the absolute path of a Playwright storage-state file they wrote themselves, **outside the repository**, and set `explore.storageStatePath`. Never ask for, read or write a password, and never create the file.
   - Write with `jq`, creating the block if it is missing: `jq '.explore = (.explore // {}) | .explore.maxSteps = 40' qa-config.json > qa-config.tmp && mv qa-config.tmp qa-config.json`. Removing the block turns exploration off.
   - Run `QA_AUTONOMOUS=1 bash "${CLAUDE_PLUGIN_ROOT}/scripts/preflight.sh" --project .` and show any `explore` problem it reports, then point at `bash ${CLAUDE_PLUGIN_ROOT}/scripts/run-autonomous.sh explore` and the live checks.

4. **Confirm the change**
   Read the updated field back from `qa-config.json` and display it:
   ```
   Updated — {setting name}
   ━━━━━━━━━━━━━━━━━━━━━━━━━━
   {field path}:  {new value}
   ```
   Ask if anything else needs to be changed. If yes, return to Step 2. If no, end the skill.

## Config file handling

Always use `jq` to patch individual fields — never overwrite the entire file.
Temp-file pattern: `jq 'EXPRESSION' qa-config.json > qa-config.tmp && mv qa-config.tmp qa-config.json`
