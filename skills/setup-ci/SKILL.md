---
name: setup-ci
description: "Generate or extend a CI workflow that runs e2e tests. Use when the user says: set up CI, generate CI workflow, add e2e to CI, automate test runs."
---

# setup-ci

> **Plugin paths.** This harness's own files are under `${CLAUDE_PLUGIN_ROOT}`; `qa-config.json` and everything you write belong in the engineer's project (the current directory). A plugin file you open with Read is not filled in for you: where it shows the CLAUDE_PLUGIN_ROOT variable, use the folder above.

Generate or extend a CI workflow to automatically run e2e tests against the staging environment on every push and pull request.

## When to invoke

Trigger phrases: "set up CI", "generate CI workflow", "add CI", "add GitHub Actions", "add e2e to my pipeline", "add e2e to CI", "automate test runs", "/qa:setup-ci"

## Autonomous runs (optional)

If the engineer asks for unattended runs (a nightly run, a run when a ticket is labelled ready for QA, a run per pull request, or a weekly exploratory run), install from `${CLAUDE_PLUGIN_ROOT}/templates/ci/` in this harness instead of the e2e job below. Read `${CLAUDE_PLUGIN_ROOT}/docs/autonomy.md` first and tell the engineer it is verified against mocks, except `qa-explore.yml`, which has run on GitHub Actions on a self-hosted runner (the status at the top of that page says what has and has not been shown).

1. Ask which: `qa-nightly.yml`, `qa-on-ticket.yml`, `qa-on-pr.yml`, `qa-explore.yml` (any mix). GitHub Actions only; for GitLab or Bitbucket say these templates are not available yet. `qa-explore.yml` only does something if `qa-config.json` has an `explore` block (`/qa:init` never writes one; `/qa:reconfigure` does), and its browser runs on the CI runner, so `environments.testEnvironmentBaseUrl` must be reachable from there (a `localhost` URL works only if the job starts the app first: tell the engineer, and do not add that step for them). It needs no tracker token and the workflow gives it none (the job's read-only `GH_TOKEN` is there for preflight; the model session never receives it). It takes no environment lock, so it can overlap a nightly run.
2. Copy each chosen file to `{codeRepository.localPath}/.github/workflows/` unchanged except: the cron line of the nightly one (ask for a time), the `framework` after `--framework` in the `Run` step (from `testFramework.type`), and, for a project that is not Node, the `setup-node` and `npm ci` steps and the fork step's `npx playwright test` in `qa-on-pr.yml` (from the framework table below). The project must commit its own `qa-config.json` (names of variables only, never values) and set `codeRepository.localPath` to `.` in it, because the workflows read `$GITHUB_WORKSPACE/qa-config.json`.
2b. **If the engineer wants the exploratory run's model stage on their own signed-in machine instead of a model key in GitHub** (read `${CLAUDE_PLUGIN_ROOT}/docs/local-runner-design.md` first; it is for one person's private repository), do not copy `qa-explore.yml` unchanged. Create `{codeRepository.localPath}/.github/workflows/` if it is missing, then run `node ${CLAUDE_PLUGIN_ROOT}/scripts/autonomy/localize-workflow.js ${CLAUDE_PLUGIN_ROOT}/templates/ci/qa-explore.yml --out {codeRepository.localPath}/.github/workflows/qa-explore.yml` (add `--labels a,b,c` for other runner labels). It makes that one workflow only and refuses `qa-on-pr.yml`, `qa-on-ticket.yml` and `qa-nightly.yml` with a reason (events other people can cause; the nightly git step writes the owner's global git config): say so and offer a hosted runner for those. It adds no step that builds or starts the app and none that stops it; if the test URL is `localhost`, tell the engineer the run needs those steps and do not add them for them. Then step 5 changes: no `ANTHROPIC_API_KEY` secret (and tell them to unset it in the shell that starts the runner), and the engineer registers a self-hosted runner to that one private repository and starts it by hand. Do not run the runner, and do not handle any token.
3. (Not for `qa-explore.yml`, which has no tracker token.) Under the marker comment `# setup-ci: tracker token`, set the environment variable NAME to the one in `ticketSource.<type>.tokenEnvVar` in `qa-config.json` (if it is unset there, set it to `QA_TRACKER_TOKEN`: the GitHub adapter otherwise falls back to the job's `GH_TOKEN`, which cannot write issues) (keep `${{ secrets.QA_TRACKER_TOKEN }}` as the value's source, or rename the secret to match, but never write a value).
4. Never edit the halt check, the `concurrency:` group, the `permissions:` block, or add an event-data expression inside a `run:` line: `tests/autonomy/templates.test.js` exists to refuse each of those.
5. Tell the engineer to set, as NAMES in the repository settings: variables `QA_HARNESS_REPOSITORY`, `QA_HARNESS_REF` (a full commit sha or a version tag: the run refuses anything else), `QA_CLAUDE_CLI_VERSION` (an exact version) and `QA_HALT`, plus `QA_PLAYWRIGHT_VERSION` (an exact version of the `playwright` package) if `qa-explore.yml` was chosen (it fails without it); secrets `ANTHROPIC_API_KEY`, `QA_TRACKER_TOKEN` (scoped to the sandbox project only), optionally `QA_SLACK_WEBHOOK`, and `QA_HARNESS_TOKEN` only if the harness repository is private; and the repository setting "Allow GitHub Actions to create and approve pull requests" (without it a heal cannot be opened as a pull request). Do not ask for or handle the values.
6. Remind them the run writes only what the `autonomy` block allows (no block means proposals only) and that `QA_HALT=1` stops new runs.

## Steps

1. **Read config**
   Run `jq . qa-config.json`. Stop if missing — direct to `/qa:init`.

   Read: `testFramework.type`, `testFramework.configPath`, `testFramework.testDir`, `environments.testEnvironmentBaseUrl`, `codeRepository.localPath`, `codeRepository.type`.

   If `testFramework.type` is not set, stop:
   "No test framework is configured. Run `/qa:setup-e2e-framework` first, then come back to `/qa:setup-ci`."

2. **Detect existing CI in the app repo**
   Scan `{codeRepository.localPath}` for CI config files:
   - GitHub Actions: `{localPath}/.github/workflows/*.yml` (list all found)
   - GitLab CI: `{localPath}/.gitlab-ci.yml`
   - Bitbucket Pipelines: `{localPath}/bitbucket-pipelines.yml`

   If multiple systems are detected, ask: "I found CI configs for multiple systems. Which one should I add e2e tests to?"

3. **Branch on detection result**

   ### Existing CI found
   Read the existing workflow file to understand its structure (jobs, stages, triggers).

   Ask: "I found an existing pipeline at `{path}`. Should I:
   1. **Add a new e2e job** to the existing file — runs after your current test jobs (recommended)
   2. **Create a separate `e2e.yml`** — standalone workflow, doesn't touch the existing file"

   **Option 1 — add to existing file:**
   - Append a new `e2e` job that depends on the existing primary test job
   - GitHub Actions: use `needs: [existing-job-name]`
   - GitLab CI: use the next `stage:` after the existing test stage
   - Bitbucket: add a new step in the existing pipeline
   - Do NOT modify or rename any existing jobs

   **Option 2 — separate file:**
   - Proceed as if no CI was found (step below), using `e2e.yml` as the filename

   ### No CI found
   Ask: "Which CI system do you use?"
   1. **GitHub Actions** (`.github/workflows/e2e.yml`)
   2. **GitLab CI** (`.gitlab-ci.yml`)
   3. **Bitbucket Pipelines** (`bitbucket-pipelines.yml`)

4. **Build the e2e job**

   Use `BASE_URL` from a CI secret/variable — never hardcode the staging URL.

   Per-framework run command (same as `/qa:run-tests` uses):
   - `playwright` → `npx playwright test`
   - `cypress`    → `npx cypress run`
   - `pytest`     → `python -m pytest {testFramework.testDir} -v`
   - `rspec`      → `bundle exec rspec {testFramework.testDir}`
   - `webdriverio`→ `npx wdio {testFramework.configPath}`
   - `selenium`   → `python -m pytest {testFramework.testDir} -v`

   ### GitHub Actions job template
   ```yaml
   e2e:
     name: E2e tests
     runs-on: ubuntu-latest
     # needs: [test]   # uncomment and set to your existing test job name
     env:
       BASE_URL: ${{ secrets.STAGING_URL }}
     steps:
       - uses: actions/checkout@v4
       - name: Set up Node.js       # omit for Python frameworks
         uses: actions/setup-node@v4
         with:
           node-version: '20'
       - name: Install dependencies
         run: npm ci                # or: pip install -r requirements.txt
       - name: Run e2e tests
         run: {framework-run-command}
       - name: Upload test artifacts
         if: failure()
         uses: actions/upload-artifact@v4
         with:
           name: e2e-results
           path: |
             playwright-report/
             test-results/
           retention-days: 7
   ```

   ### GitLab CI job template
   ```yaml
   e2e:
     stage: test
     image: node:20    # or python:3.11 for Python frameworks
     variables:
       BASE_URL: $STAGING_URL
     script:
       - npm ci
       - {framework-run-command}
     artifacts:
       when: on_failure
       paths:
         - playwright-report/
       expire_in: 7 days
   ```

   ### Bitbucket Pipelines step template
   ```yaml
   - step:
       name: E2e tests
       image: node:20
       script:
         - npm ci
         - BASE_URL=$STAGING_URL {framework-run-command}
       artifacts:
         - playwright-report/**
   ```

5. **Write the file**
   Write or edit the file at the appropriate path inside `{codeRepository.localPath}`.
   Create `.github/workflows/` directory if needed.

6. **Report and instruct**
   Tell the engineer:

   ```
   CI configured — {project.name}
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   File:      {path to workflow file}
   Framework: {testFramework.type}
   Trigger:   push to main + pull requests

   Next step — add the staging URL as a CI secret:
   ```

   **GitHub Actions:**
   > Go to your repo → Settings → Secrets and variables → Actions → New repository secret
   > Name: `STAGING_URL`  Value: `{testEnvironmentBaseUrl}`

   **GitLab CI:**
   > Go to your project → Settings → CI/CD → Variables → Add variable
   > Key: `STAGING_URL`  Value: `{testEnvironmentBaseUrl}`  (mark as Protected + Masked)

   **Bitbucket:**
   > Go to your repo → Repository settings → Pipelines → Repository variables
   > Name: `STAGING_URL`  Value: `{testEnvironmentBaseUrl}`  (mark as Secured)

   Then push to trigger the workflow, or open a PR to see it run automatically.
