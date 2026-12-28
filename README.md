# Tech9 QA Harness

A Claude Code plugin, `qa`, for the testing lifecycle: fetching tickets, analyzing code, writing test plans and test cases, uploading them to your tracker, and generating runnable e2e tests — with hard guardrails that keep tests away from production.

> **You work in your own project.** Install the plugin once, open your app repository, and run `/qa:init`.

## Install and use

Once per engineer, with git read access to this repository:

```
/plugin marketplace add Tech9Apps/t9-foundry
/plugin install qa@t9-foundry
```

Then, in your own project:

```
/qa:init                      # writes qa-config.json, sets the production guards, offers permission rules
/qa:generate-tests TICKET-ID  # or step by step: /qa:create-test-plan, /qa:write-test-cases, /qa:upload-tests
/qa:troubleshoot              # if something does not work
```

The guards run in projects that have a `qa-config.json` (or in every project, if you choose that at `/qa:init`). There is no "off" setting.

Developing the harness itself: run `claude --plugin-dir .` in a checkout.

> **Want to see it in action first?** There's a demo project built in — a tiny coffee-shop app with two planted bugs. No Jira, no accounts, no install:
>
> ```bash
> bash demo/run-demo.sh      # 2-minute tour: ticket → test cases → run → bugs found → production guards → fix
> ```
>
> Then, in a checkout of this repository, run `claude --plugin-dir .` and `/qa:demo` to drive the real commands against it yourself. Details: [`demo/README.md`](demo/README.md).

---

## Before You Begin

### 1. Install Claude Code

Claude Code is the AI CLI this harness runs inside.

→ Install at **[claude.ai/code](https://claude.ai/code)**

After installing, verify it works:
```bash
claude --version
```

### 2. Install jq

Used by the production-safety hooks to parse config files.

```bash
brew install jq          # macOS
sudo apt install jq      # Ubuntu / Debian
```

### 3. Set up your ticket source

Depending on what ticket tracker your team uses, you'll need one of these before running `/qa:init`:

| Ticket source | What you need | How to get it |
|--------------|---------------|---------------|
| **Jira** | Atlassian MCP connected | Sign in at claude.ai → Integrations → Atlassian |
| **Azure DevOps** | `AZURE_DEVOPS_PAT` in your shell | Azure DevOps → User settings → Personal access tokens (scope: Work Items, Read & write) |
| **ClickUp** | `CLICKUP_TOKEN` in your shell | ClickUp → Profile → Apps → API Token |
| **GitHub Issues** | `gh` CLI authenticated | `brew install gh && gh auth login` |
| **GitLab Issues** | `GITLAB_TOKEN` in your shell | GitLab → Preferences → Access Tokens (scope: `api`) |
| **Bitbucket** | `BITBUCKET_TOKEN` in your shell | Bitbucket → Personal Settings → App passwords |
| **None** | Nothing | `/qa:init` will collect requirements directly |

**To add a token to your shell profile** (so it persists across terminal sessions):
```bash
echo 'export CLICKUP_TOKEN=your_token_here' >> ~/.zshrc
source ~/.zshrc
```

Replace `CLICKUP_TOKEN` with the relevant variable name and `~/.zshrc` with `~/.bashrc` if you use bash.

---

## Setup (Step by Step)

### Step 1 — Install the plugin

See [Install and use](#install-and-use).

### Step 2 — Open your app repository in Claude Code

```bash
cd my-app
claude
```

### Step 3 — Run `/qa:init`

```
/qa:init
```

The setup wizard asks **7 questions, one at a time**:

1. **Ticket system** — Jira, Azure DevOps, ClickUp, GitHub Issues, GitLab, Bitbucket, or none
2. **App repo location** — local path to your app clone, remote repo identifier, or both
3. **Application type** — web SPA, REST API, full-stack monolith, microservices, GraphQL
4. **Tech stack** — describe what you know (e.g., "React + Node.js" or "Python/FastAPI")
5. **Test framework** — Playwright, Cypress, pytest, RSpec, or "not yet"
6. **Sensitive data** — PII, financial, healthcare, auth secrets, or none
7. **Team size** — solo through large team

After the 7 questions, `/qa:init`:
- Displays a **security testing checklist** tailored to your stack and data sensitivity
- Displays a **performance testing checklist** based on your app type
- Runs a **connectivity check** for your ticket source
- Creates `qa-config.json` with all your project settings
- Validates the config and confirms the setup is complete

`qa-config.json` is written into your project. It holds token variable names, never tokens, so your team can commit it.

**Already have a teammate's config?** Skip the wizard — run `/qa:switch-project <name>` to load a saved profile from `projects/` instead (validated against the schema and the prod-URL guard before it becomes active). Use `/qa:save-project <name>` to share your own setup with the team once it's dialed in.

### Step 4 — (Optional) Scaffold your e2e framework

```
/qa:setup-e2e-framework
```

Run this if you want generated tests that actually execute against your staging environment. It copies framework templates (Playwright, Cypress, pytest, or RSpec) into your app repo with production guards and a data factory pre-wired.

Skip this step if you only need test plans and test cases.

---

## Your First Test Cycle

Once the workspace is set up, the typical workflow for a ticket is:

```
/qa:create-test-plan JIRA-123
```
Fetches the ticket from your tracker, analyzes the relevant code in your app repo, and produces a structured test plan. *(Auto-runs `/qa:analyze-codebase` if needed.)*

```
/qa:write-test-cases JIRA-123
```
Expands the test plan into individual, formatted test cases (happy path, negative, boundary, regression). Saves markdown and JSON files to `./test-cases/`.

```
/qa:upload-tests JIRA-123
```
Pushes the test cases to your ticket tracker — creates linked sub-issues in Jira, tasks in ClickUp, or labeled issues in GitHub.

```
/qa:write-e2e-tests JIRA-123
```
Generates runnable e2e test files in your app repo, using the test cases as the source of truth.

```
/qa:run-tests
```
Executes the test suite against your staging environment and reports a pass/fail summary.

**Faster path for Jira, Azure DevOps, ClickUp, or GitHub Issues tickets:**
```
/qa:generate-tests JIRA-123
```
Runs fetch → analyze → generate manual + automated test cases → review gate → upload → execute → report results as one pipeline, with the ticket fetch and code analysis running in parallel. Same production guards and human-review-before-upload gate as the step-by-step flow above — just fewer commands to type. Falls back to the step-by-step commands above when you want manual review between each stage.

---

## Skills Reference

Most of these are `skills/`. Two (`/qa:file-bug`, `/qa:generate-regression-pack`) are actually implemented as `commands/` + `agents/` pairs — same slash-command interface, different underlying mechanism; see [Directory Structure](#directory-structure) for why the project has both.

| Skill | What it does |
|-------|-------------|
| `/qa:init` | Guided workspace setup — configures everything in one session |
| `/qa:analyze-codebase [TICKET-ID]` | QA-focused code analysis: routes, models, coverage gaps |
| `/qa:create-test-plan TICKET-ID` | Generate structured test plan from ticket + code |
| `/qa:write-test-cases TICKET-ID` | Expand test plan into detailed, formatted test cases |
| `/qa:upload-tests TICKET-ID` | Push test cases to your ticket tracker |
| `/qa:setup-e2e-framework` | Scaffold Playwright / Cypress / pytest / RSpec in your app repo |
| `/qa:write-e2e-tests TICKET-ID` | Generate runnable e2e tests from test cases |
| `/qa:run-tests` | Execute the test suite against staging and report results |
| `/qa:setup-ci` | Generate or extend a CI workflow (GitHub Actions, GitLab CI, Bitbucket) |
| `/qa:catchup-e2e` | Audit existing e2e coverage, find gaps, and generate tests — no ticket required |
| `/qa:reconfigure` | Update a single config value (staging URL, ticket source, framework, etc.) |
| `/qa:connect-tickets` | Reconfigure ticket source only |
| `/qa:connect-repo` | Reconfigure code repository only |
| `/qa:troubleshoot` | Diagnose harness issues — config, connectivity, prod guard conflicts |
| `/qa:switch-project NAME` | Switch the active project to a saved profile under `projects/` |
| `/qa:save-project NAME` | Snapshot the current config as a shared team profile |
| `/qa:generate-regression-pack MODULE` | Build/update a full regression suite for a module — no ticket required |
| `/qa:file-bug FAILURE` | Reproduce a failure on staging and file a bug in the configured tracker |
| `/qa:run-and-triage [SPEC…]` | Run the suite, re-run failures, classify each (product bug / test bug / flaky / environment) with evidence, and file or comment on bugs for real product defects only. See [docs/phase-2-design.md](docs/phase-2-design.md) |

**Canonical workflow:**
```
/qa:init → /qa:analyze-codebase → /qa:create-test-plan → /qa:write-test-cases → /qa:upload-tests
/qa:init → /qa:analyze-codebase → /qa:setup-e2e-framework → /qa:write-e2e-tests → /qa:setup-ci → /qa:run-tests
/qa:init → /qa:catchup-e2e → /qa:setup-ci → /qa:run-tests   ← for existing projects without tickets
```

**Fast path (Jira / Azure DevOps / ClickUp / GitHub Issues / GitLab / Bitbucket, ticket-driven):** `/qa:generate-tests TICKET-ID` runs the same fetch → analyze → generate → upload → execute pipeline as one command, via subagents that fetch the ticket and analyze code in parallel. Built from smaller pieces in `commands/` (`fetch-ticket`, `analyze-code`, `create-manual-test-cases`, `create-automated-test-cases`, `post-tests`, `run-spec-tests`) composed by agents in `agents/`. Use this when you want speed on a supported source; use the step-by-step skills above for other e2e frameworks, or when you want to review between stages.

---

## Production Safety

This harness uses **5 independent layers** to prevent tests from running against production:

1. **CLAUDE.md behavioral rule** — Claude refuses to target production
2. **Session startup notice** — tells you at every session start if your staging URL is production or the config is unsafe (the Bash hook then refuses commands until it is fixed)
3. **Bash hook** — scans every shell command for production env vars and URL patterns
4. **File write hook** — scans every file being written for hardcoded production URLs
5. **Framework runtime guard** — e2e framework templates abort at startup if `BASE_URL` matches a production pattern

Any single layer independently blocks production execution. See [`docs/prod-safety.md`](docs/prod-safety.md) for a full explanation of each layer.

---

## Autonomous Mode (optional)

A nightly schedule, a ticket reaching "Ready for QA", or a pull request can start a QA run with nobody at the keyboard. It runs the suite, triages the failures,
and then does only what you have allowed it to write, per action, in the `autonomy` block of `qa-config.json`:

- `off` — never.
- `propose` — the exact thing it would do is saved for a person to approve; **nothing remote is written**. This is the default for anything you do not set.
- `auto` — it does it, then records it in the audit log.

```bash
bash scripts/run-autonomous.sh nightly --dry-run     # from a checkout of this repository, not through the plugin.  try it: every auto behaves as propose
```

`/qa:setup-ci` installs the workflows (`templates/ci/`). `.qa-halt`, `QA_KILL=1` or the `QA_HALT` repository variable stop everything, including a run in flight.
It is verified against mocks, except the exploratory workflow (`qa-explore.yml`), which has run on GitHub Actions on a self-hosted runner (the status at the top of `docs/autonomy.md` says what has and has not been shown): read [`docs/autonomy.md`](docs/autonomy.md), including "Before you turn anything to `auto`", first.

Three more parts build on it, each off until the project turns it on:

- **Quarantine** sets a flaky test aside by a pull request that edits `qa-quarantine.json` (a `triage.quarantine` block turns the policy on; the `quarantine` action's tier says whether it is proposed or built for you). A quarantined failure leaves the totals and files no bug.
- **Change-driven coverage** (`scripts/coverage/impact.js`, run by `qa-on-pr.yml`) lists the changed modules no test is statically seen to reach. A heuristic, read-only, and it never fails a run.
- **Exploratory testing** (`bash scripts/run-autonomous.sh explore`, an `explore` block, weekly via `qa-explore.yml`) lets a model with a browser that can reach only your test environment report what looks broken. Its findings are **always proposals**, whatever `fileBug` says.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|-------------|-----|
| "Your workspace is not configured" | `qa-config.json` is missing | Run `/qa:init` |
| Hook blocks your staging URL | Staging URL accidentally matches a prod pattern | Run `/qa:troubleshoot` to identify the conflicting pattern; use `/qa:reconfigure` to fix it |
| Jira fetch fails with an MCP error | Atlassian MCP not connected | claude.ai → Integrations → Atlassian → reconnect |
| Azure DevOps returns 401/403 | `AZURE_DEVOPS_PAT` not set, expired, or missing Work Items scope | Regenerate the PAT with Work Items Read & write, `export AZURE_DEVOPS_PAT=...`, restart your terminal |
| ClickUp returns 401 | `CLICKUP_TOKEN` not set or expired | `export CLICKUP_TOKEN=...` then restart your terminal |
| GitLab / Bitbucket returns 403 | Token missing or lacks required scope | Check the token permissions — GitLab needs `api` scope, Bitbucket needs `issues:read` + `issues:write` |
| e2e tests abort with "PRODUCTION ENVIRONMENT DETECTED" | `BASE_URL` or `testEnvironmentBaseUrl` points to production | Check `qa-config.json > environments.testEnvironmentBaseUrl` |
| `/qa:init` stops after one question | Normal behavior — it asks one question at a time | Answer and press Enter to continue |
| Test cases saved but not uploaded | `/qa:upload-tests` was not run | Run `/qa:upload-tests TICKET-ID` |

Run `/qa:troubleshoot` for a guided diagnostic that checks config validity, ticket source connectivity, and framework setup in one pass.

---

## Configuration

`/qa:init` creates `qa-config.json` automatically. To inspect the full schema or configure manually:

```bash
cp qa-config.example.json /path/to/your-project/qa-config.json
```

Key fields:

| Field | What to set |
|-------|-------------|
| `project.name` | Your project name |
| `ticketSource.type` | `jira`, `azure`, `clickup`, `github`, `gitlab`, `bitbucket`, or `none` |
| `codeRepository.localPath` | Path to your local app repo clone |
| `environments.testEnvironmentBaseUrl` | Your **staging** URL — never production |
| `productionProtection.prodUrlPatterns` | Regex patterns matching your production URLs |
| `testFramework.type` | `playwright`, `cypress`, `selenium`, `webdriverio`, `jest`, `vitest`, `pytest`, `rspec`, or `other` |

Use `/qa:reconfigure` to update any single value after initial setup.

See [`docs/integration-guide.md`](docs/integration-guide.md) for per-source setup instructions.

---

## Directory Structure

```
.
├── CLAUDE.md                   # Instructions for developing this repository (not loaded by the plugin)
├── .claude-plugin/             # Plugin and marketplace manifests
├── skills/                     # One folder per skill (/qa:<name>)
├── commands/                   # Ticket-driven pipeline steps (/qa:<name>)
├── agents/                     # Subagents that compose commands/ into pipelines
├── bin/qa                      # One entry point to the scripts
├── qa-config.example.json      # Template to copy from
├── qa-config.schema.json       # Config validation schema
├── .claude/
│   ├── settings.json           # Hook wiring and permissions for this repository
│   ├── guides/                  # Reference docs the skills read
│   └── memory/                  # Binding AI-usage rules for test-case work
├── hooks/                      # Production safety shell scripts
│   ├── hooks.json              # The plugin's hook wiring
│   ├── plugin-gate.sh          # Decides whether the guards apply in the open project
│   ├── session-init.sh         # Runs on session start
│   ├── prod-guard.sh           # Runs before every shell command
│   └── env-detector.sh         # Runs before every file write
├── templates/
│   └── e2e/                    # Playwright, Cypress, Selenium, WebDriverIO, pytest, RSpec scaffolds
├── scripts/
│   ├── check-prereqs.sh        # Verify your environment
│   ├── tracker/                # Ticket-tracker adapters + CLIs (docs/tracker-adapters.md)
│   ├── results/                # Run tests and normalize their reports (docs/test-results.md)
│   ├── triage/                 # Failure triage, planner, orchestrator, self-heal (docs/phase-2-design.md)
│   ├── ledger/                 # Run ledger: idempotency, locks, budgets (docs/ledger.md)
│   ├── report.js               # Summary of one run, from the ledger (docs/ledger.md)
│   ├── autonomy/               # Autonomous mode: tiers, gate library, launcher, proposals, publish-heal, the local-runner workflow maker (docs/autonomy.md)
│   ├── quarantine/             # Flaky-test policy, the list file, apply and evaluate (docs/autonomy.md)
│   ├── coverage/               # Change-driven coverage report (docs/autonomy.md)
│   ├── explore/                # Exploratory testing: origin-lock proxy, generated configs, session, findings (docs/autonomy.md)
│   ├── run-autonomous.sh       # Start an unattended run (docs/autonomy.md)
│   └── lib/                    # Helpers shared by the scripts
├── projects/                    # Saved team config profiles (/qa:switch-project, /qa:save-project)
└── docs/
    ├── integration-guide.md    # Per-source setup instructions
    ├── prod-safety.md          # Production safety layer details
    ├── e2e-patterns.md         # Page object, data factory, teardown patterns
    ├── tracker-adapters.md     # The tracker adapter contract and its mocks
    ├── test-results.md         # Structured test results
    ├── ledger.md               # Run ledger: operator's guide
    ├── autonomy.md             # Autonomous mode: tiers, launcher, CI, approvals, kill switch
    ├── v2-plan.md              # The v2 plan and what has shipped
    ├── phase-2-design.md       # Failure triage and self-heal: design and what changed
    ├── phase-3-design.md       # Ledger, idempotency, reporting: design and what changed
    ├── evidence-capture-design.md # Carrying a failing test's page snapshot into triage: design and what changed
    ├── resume-guard-design.md  # Proposed: a retry after an unknown outcome waits out a lagging listing
    ├── phase-4-design.md       # Autonomy tiers, tier-gate hook, kill switch, launcher, CI triggers: design and what changed
    ├── phase-5-design.md       # Quarantine, change-driven coverage, exploratory testing: design and what changed
    ├── local-runner-design.md  # Running the model stage on a signed-in machine (self-hosted runner) and what the first real Actions runs showed
    └── model-routing-design.md # Proposed: choosing a model per stage to spend fewer tokens
```

---

## Supported Integrations

| Category | Supported |
|----------|-----------|
| Ticket sources | Jira, Azure DevOps, ClickUp, GitHub Issues, GitLab Issues, Bitbucket |
| Code repositories | GitHub, GitLab, Bitbucket, local filesystem |
| Test case upload | Jira, Azure DevOps, ClickUp, GitHub Issues |
| E2e frameworks | Playwright, Cypress, Selenium, WebDriverIO, Jest, pytest, RSpec |
| App tech stacks | Node.js, Python, Ruby, Java, Go — framework agnostic |

---

## For Developers

No build step — this is a pure bash/markdown/JSON project.

```bash
bash scripts/check-prereqs.sh   # check tool prerequisites
bash tests/run-tests.sh         # run the full test suite (requires bats-core, jq, node)
```

See [`docs/`](docs/) for architecture details.
