---
name: run-tests
description: "Run the configured test suite against the test environment and report pass/fail. Use when the user says: run tests, run the test suite, run e2e, run playwright, run cypress, run pytest."
---

# run-tests

> **Plugin paths.** This harness's own files are under `${CLAUDE_PLUGIN_ROOT}`; `qa-config.json` and everything you write belong in the engineer's project (the current directory). A plugin file you open with Read is not filled in for you: where it shows the CLAUDE_PLUGIN_ROOT variable, use the folder above.

> **Binding rules, read first:** `${CLAUDE_PLUGIN_ROOT}/.claude/memory/ai-usage-rules.md` and `${CLAUDE_PLUGIN_ROOT}/.claude/memory/automated-test-rules.md`.

Execute the configured test suite against the staging environment and report a structured
pass/fail summary. Enforces the production guard before running any command.

## When to invoke

Trigger phrases: "run tests", "run my tests", "execute tests", "run the test suite",
"run e2e", "run e2e tests", "run playwright", "run cypress", "run pytest",
"execute the test suite", "/qa:run-tests"

## Steps

1. **Read config**
   Run `jq . qa-config.json`. If the file is missing, stop and direct to `/qa:init`.

   If `testFramework.type` is not set, stop:
   "No test framework is configured. Run `/qa:setup-e2e-framework` to scaffold one first."

   Read the following values:
   - `testFramework.type`
   - `testFramework.testDir`
   - `testFramework.configPath`
   - `environments.testEnvironmentBaseUrl`
   - `productionProtection.prodUrlPatterns`
   - `project.name`

2. **Production guard — REQUIRED BEFORE ANY COMMAND**
   Check `testEnvironmentBaseUrl` against every entry in `prodUrlPatterns`.
   If any pattern matches: **STOP immediately**. Report:
   "BLOCKED: testEnvironmentBaseUrl matches a production pattern. Tests must not run
   against production. Update the URL with `/qa:reconfigure` or fix the pattern."
   Do not proceed.

3. **Confirm the target environment with the engineer**
   Display: "About to run {testFramework.type} tests against {testEnvironmentBaseUrl}."
   Ask for confirmation before executing. Wait for the engineer's go-ahead.

4. **Build and run the test command**

   Set the base URL as an environment variable before the command.
   Use `BASE_URL` as the variable name in the shell invocation; frameworks read it
   via their own config (see per-framework notes below). Never hardcode the URL in the
   command string itself.

   **Run it through the results runner.** It starts the framework with a structured reporter, so step 5 reads data
   instead of scraping console text:

   ```
   BASE_URL="{testEnvironmentBaseUrl}" qa run --framework {testFramework.type} --out qa-results
   ```
   (`--test-dir`, `--config-file` and `--spec` default from `qa-config.json`; `--dry-run` prints the exact command.)
   Frameworks without a recipe (`selenium`, `other`) run with their own command below, and you then point
   `qa normalize <their report>` at the JUnit/TAP/JSON report they write.
   The per-framework commands below are what the runner executes — useful for understanding a failure, not to run by hand:

   ### Playwright
   ```
   BASE_URL="{testEnvironmentBaseUrl}" npx playwright test
   ```
   Playwright picks up `BASE_URL` via `process.env` in `playwright.config.ts`.
   If `testFramework.configPath` is set, add `--config {configPath}`.
   Add `--reporter=list` for readable per-test output.

   ### Cypress
   ```
   BASE_URL="{testEnvironmentBaseUrl}" npx cypress run
   ```
   Cypress reads the URL from `process.env.BASE_URL` in its config or support file.
   If a `testFramework.configPath` is set, add `--config-file {configPath}`.

   ### pytest
   ```
   BASE_URL="{testEnvironmentBaseUrl}" python -m pytest {testFramework.testDir} -v
   ```

   ### RSpec
   ```
   BASE_URL="{testEnvironmentBaseUrl}" bundle exec rspec {testFramework.testDir}
   ```

   ### Jest
   ```
   BASE_URL="{testEnvironmentBaseUrl}" npx jest {testFramework.testDir} --verbose
   ```

   ### WebDriverIO
   ```
   BASE_URL="{testEnvironmentBaseUrl}" npx wdio {testFramework.configPath}
   ```

5. **Read the result**
   `run.js` prints one JSON document (also saved as `qa-results/result.json`). Take everything from it — do not parse
   console output:
   - counts: `data.totals.total`, `passed`, `failed`, `skipped`, and `flaky` if present
   - each failed test in `data.tests` (`status: "failed"`): `name`, `ticket` / `caseId` (when the test name carries
     them), `error.kind` (`failure` | `error` | `timeout`), `error.message`, `error.details`
   - exit code: **0** all passed · **1** some failed · **3** no trustworthy report (could not start, killed, wrote
     nothing, zero tests, or the exit code contradicts the report — report `error.message` / `warnings`, and never call
     it a pass)
   - a test with `flaky: true` passed only after a retry: report it as passed, but flag it

   Collect the name and first error line of each failing test.

6. **Present results**
   ```
   Test Run — {project.name}
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Environment:  {testEnvironmentBaseUrl}
   Framework:    {testFramework.type}

   Results:  ✓ {N} passed   ✗ {M} failed   — {S} skipped

   {If failures:}
   Failures:
     ✗ {test name}
       {first error line}
     ✗ {test name}
       {first error line}
   ```

7. **Suggest next steps**
   - All tests pass: "All tests passed. Run `/qa:upload-tests TICKET-ID` to push test cases,
     or `/qa:create-test-plan TICKET-ID` to continue with another ticket."
   - Some tests fail: "Would you like to see the full output for a specific failure, or
     help debugging any of these?"
   - All tests fail: Check if the staging environment is reachable first:
     `curl -s -o /dev/null -w "%{http_code}" {testEnvironmentBaseUrl}`
     If unreachable, report it and suggest running `/qa:troubleshoot`.
