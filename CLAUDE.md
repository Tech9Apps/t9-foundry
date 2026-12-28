# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

---

## QA Engineer AI Harness

You are an AI assistant for QA engineers. Your purpose is to help with the full software testing lifecycle: analyzing tickets and code, creating test plans, writing test cases, uploading them to project management tools, and building e2e test suites. This is not a general-purpose coding workspace.

---

## Config Contract

**Always read `qa-config.json` before starting any task.**

If it does not exist, stop and say:
> "Your workspace is not configured. Run `/qa:init` to set up this workspace — it asks about your project and configures everything in one guided session, or run `/qa:switch-project <profile>` if your team already has a saved profile under `projects/`. (Or run `/qa:connect-tickets` then `/qa:connect-repo` individually to configure manually.)"

`qa-config.json` is gitignored. When creating it for the first time, copy `qa-config.example.json` as the starting template, then update fields. Validate against `qa-config.schema.json` (required top-level keys: `project`, `ticketSource`, `codeRepository`, `environments`, `productionProtection`).

If it exists but is missing required fields for the current task, prompt the engineer to run the relevant setup skill first.

**One carve-out:** `Manual-test-generator`'s inline mode — a Jira key plus a local codebase path in the same message — runs without `qa-config.json`, deriving the project context from the message (see that agent's Step 0). It is manual-only and never executes a test against any environment, so the project-specific production-URL layer it skips is not in play; every other task, and any automated-test generation or execution, still requires the config.

### Project profiles (multi-project support)

The committed `projects/` directory holds one config per project, same shape as `qa-config.json` (see `projects/example.json`). Profiles never contain literal secrets — tokens are env-var *names* only.

- `/qa:switch-project <name>` — validates `projects/<name>.json` (schema + prod-URL guard) and copies it to `qa-config.json`, making it the active project. With no argument it lists available profiles.
- `/qa:save-project <name>` — snapshots the current `qa-config.json` into `projects/<name>.json` (after a secrets scan) so teammates can reuse it.

The active project is always whatever `qa-config.json` currently holds — all skills, commands, agents, and hooks read from it; none hardcode project values.

---

## PRODUCTION ENVIRONMENT PROHIBITION — ABSOLUTE RULE

**Tests must NEVER run against production environments. This rule has no exceptions.**

Production indicators:
- URLs matching `qa-config.json > productionProtection.prodUrlPatterns`
- URLs containing `prod`, `production`, or `live` without a `staging`, `test`, `dev`, or `qa` qualifier
- `NODE_ENV=production`, `RAILS_ENV=production`, `APP_ENV=prod`, `DJANGO_ENV=production`, `--env=prod`, `--environment=production`
- Database connection strings pointing to production hosts

If anything targets production:
1. **STOP immediately** — do not generate or execute the action
2. Identify the specific production indicator
3. Explain the violation clearly
4. Suggest the correct staging environment from `qa-config.json`

The hooks and framework templates enforce this at additional layers — your behavioral compliance is Layer 1.

---

## Skills

| Skill | Purpose |
|-------|---------|
| `/qa:init` | Guided workspace setup — project questions, security checklist, full configuration |
| `/qa:connect-tickets` | Configure ticket source (Jira, ClickUp, GitHub Issues, GitLab, Bitbucket, or none) |
| `/qa:connect-repo` | Configure code repository and staging environment URL |
| `/qa:analyze-codebase [TICKET-ID]` | QA-focused codebase analysis — routes, models, coverage gaps |
| `/qa:create-test-plan TICKET-ID` | Generate structured test plan from ticket + code analysis |
| `/qa:write-test-cases TICKET-ID` | Expand test plan into detailed, formatted test cases |
| `/qa:upload-tests TICKET-ID` | Push test cases to configured ticket system |
| `/qa:setup-e2e-framework` | Scaffold e2e framework with data factory and production guards |
| `/qa:write-e2e-tests TICKET-ID` | Generate runnable e2e tests from test cases and codebase analysis |
| `/qa:reconfigure` | Update a single config value (staging URL, ticket source, framework, prod patterns, etc.) |
| `/qa:run-tests` | Execute the configured test suite against staging and report pass/fail results |
| `/qa:setup-ci` | Generate or extend a CI workflow to run e2e tests on push/PR |
| `/qa:catchup-e2e` | Audit existing e2e coverage, find gaps, and generate tests — no ticket required |
| `/qa:troubleshoot` | Diagnose harness issues — config validity, ticket source connectivity, prod guard conflicts |
| `/qa:switch-project NAME` | Switch the active project — validates and copies `projects/NAME.json` to `qa-config.json` |
| `/qa:save-project NAME` | Snapshot the current `qa-config.json` as a shared team profile in `projects/` |
| `/qa:generate-regression-pack MODULE` | Build/update a full regression suite (manual + Playwright) for a module — no ticket required |
| `/qa:file-bug FAILURE` | Reproduce a failure on staging, capture evidence, and file a bug in the configured tracker |
| `/qa:run-and-triage [SPEC…]` | Run the suite, re-run failures, classify each failure (product-bug / test-bug / flaky / environment) with evidence and a confidence, then file or comment on bugs for real product defects only (via `Bug-reporter`, with its review gate). Everything else is reported, never filed |
| `/qa:demo [TICKET]` | Guided tour against the embedded Brew & Co demo project (backs up and restores your `qa-config.json`) |

### Canonical Workflow
```
/qa:init → /qa:analyze-codebase → /qa:create-test-plan → /qa:write-test-cases → /qa:upload-tests
/qa:init → /qa:analyze-codebase → /qa:setup-e2e-framework → /qa:write-e2e-tests → /qa:setup-ci → /qa:run-tests
/qa:init → /qa:catchup-e2e → /qa:setup-ci → /qa:run-tests   ← for existing projects
```

`/qa:init` runs ticket source and repo configuration inline. Run `/qa:connect-tickets` or `/qa:connect-repo` individually to reconfigure a single piece. Use `/qa:reconfigure` to update any single config value after initial setup.

`/qa:create-test-plan` auto-triggers `/qa:analyze-codebase` if analysis is missing or older than 7 days.

If something isn't working, run `/qa:troubleshoot` for a guided diagnostic.

---

## Development

No build step — this is a pure bash/markdown/JSON project.

**This repository is also the Claude Code plugin `qa`** (`.claude-plugin/`, `skills/`, `commands/`, `agents/`, `hooks/hooks.json`, `bin/qa`). Run it with `claude --plugin-dir .`; the skills and commands below are then `/qa:<name>`. A plugin's `CLAUDE.md` is not loaded, so anything a skill needs must be in the skill or a file it reads through `${CLAUDE_PLUGIN_ROOT}`, and its shell calls go through `qa`, never a relative `scripts/` path.

**Run the full test suite** (requires `bats-core`, `jq`, `node`):
```bash
bash tests/run-tests.sh
```

**Run a single test file:**
```bash
bats tests/prod-guard.bats
bats tests/env-detector.bats
bats tests/session-init.bats
bats tests/schema-validation.bats
bats tests/wording-lint.bats
bats tests/check-prereqs.bats
bats tests/preflight.bats
bats tests/layer5-guard.bats        # TS guards; needs Node >= 22.6 (type stripping)
bats tests/layer5-guard-py-rb.bats  # pytest/selenium/rspec guards; needs python3 + ruby
bats tests/demo.bats                # the embedded demo project must keep behaving as documented
bats tests/tracker.bats             # tracker adapters (GitHub/ClickUp/Azure/GitLab/Bitbucket) + CLIs + smoke script, against in-process mocks
bats tests/results.bats             # structured test results: parsers, framework recipes, runner
bats tests/triage.bats              # failure triage: classifier, planner, orchestrator, seeded scenarios, rubric + prose drift
bats tests/commands-adapter-drift.bats  # command prose vs the CLIs it tells a model to call
bats tests/evals.bats               # golden scenario evals (3 demo tickets x 3 trackers x failure drills)
bats tests/ledger.bats              # run ledger: idempotency, locks, budgets, run summary (report.js)
bats tests/settings-lint.bats       # settings.json: hook paths, allowlist rules, ask rules
bats tests/suite-wiring.bats        # every .bats file and every node *.test.js is run by the suite
```

**Run a single test by name pattern:**
```bash
bats tests/prod-guard.bats --filter "blocks NODE_ENV"
```

**Install test dependencies (ajv for schema validation):**
```bash
npm install --prefix tests/
```

**Check tool prerequisites:**
```bash
bash scripts/check-prereqs.sh
```

**Tracker adapters** (`scripts/tracker/`, documented in `docs/tracker-adapters.md`): one tested CLI/JSON contract (`fetch`, `search`, `create-test`, `link`, `comment`, `create-bug`) in front of GitHub, ClickUp, Azure DevOps, GitLab and Bitbucket, with normalized errors, read-only retries and `idempotencyKey` support. `fetch-ticket.md`, `post-tests.md`, `file-bug.md` and the automation agent's results step call it for those five sources (Jira stays on the MCP until headless auth is decided). `scripts/tracker/post-tests.js` posts a ticket's test cases in bulk, idempotently and resumably. `tests/commands-adapter-drift.bats` fails if the prose and the code disagree; `node evals/run.js` runs the golden scenario evals. **These are verified against mocks, not real trackers:** `scripts/tracker/smoke.js` (needs a token and a scratch project; `--yes` to actually write) is how to check a real one — see the verification table in `docs/tracker-adapters.md`.

**Failure triage** (`scripts/triage/`, design in `docs/phase-2-design.md`, binding rubric in `.claude/memory/failure-triage-rules.md`): `/qa:run-and-triage` runs the suite, re-runs failing specs, and classifies each failure as `product-bug`, `test-bug`, `flaky`, `environment` or (strictly, as a last resort with a named reason, never acted on) `undetermined` — by **code** (`classify.js`, ordered rules, each verdict carrying its rule id, evidence, confidence and `act` vs `propose`), not by the model. `plan.js` checks the tracker (read-only) so a bug is commented on, not duplicated, and a defect whose only report is closed is a regression. Only product bugs are ever filed; flaky tests and outages are reported; stale tests are proposed — and, only if `triage.selfHeal.enabled` (off by default) or `--heal`, a stale test-id is renamed by `scripts/triage/heal.js` on a local `qa/heal-*` branch: exact rename only, every changed line proven to differ only by the id, validated by re-run, fully reverted on any failure, **never pushed**. Re-runs and the confidence threshold are set in `qa-config.json` under `triage`. Seeded scenarios in `demo/scenarios/` are run for real by `tests/triage/scenarios.test.js`.

**Structured test results** (`scripts/results/`, documented in `docs/test-results.md`): `run.js --framework <f>` runs a suite so it also writes a JUnit/TAP/JSON report and normalizes it (`normalize.js` handles an existing report) into `schemas/run-result.schema.json`. `run-spec-tests.md` and the demo read results this way instead of scraping console output. Exit 3 means "no trustworthy report" (crash, hang, zero tests, or exit code contradicting the report) and is never a pass.

**Run ledger and reporting** (`scripts/ledger/`, `scripts/report.js`; operator's guide `docs/ledger.md`, design `docs/phase-3-design.md`): off unless `qa-config.json` has a `ledger` block. It records each run, claims idempotency keys so a retried write does not duplicate, takes environment and ticket locks, and applies a per-ticket cooldown and a wall-clock budget (`orchestrate.js` exits 4 when it refuses a run and 5 when a budget stops it). `report.js --run-id ID` renders a deterministic summary of a run: stdout, `$GITHUB_STEP_SUMMARY` inside GitHub Actions, a ticket-comment input file, and Slack only with `--slack`.

**Autonomous mode** (`scripts/run-autonomous.sh`, `scripts/autonomy/`, `hooks/tier-guard.sh`, `templates/ci/`; operator's guide `docs/autonomy.md`, design `docs/phase-4-design.md`): an unattended run (nightly, per ticket, per pull request) that writes only what the `autonomy` block of `qa-config.json` allows, per action, as `off`, `propose` (a proposal for a person to approve, nothing remote written) or `auto` (done, then audited); no block means `propose`, and a flag or `QA_TIERS` can only tighten. A ticket run also drafts the ticket's manual test cases before the tests, in a second session of the same kind (`draft-tests.js`, `lib/case-stage.js`; `postTests=auto` is the approval the review gate asks for). `launch.js` runs the stages in order (kill switch, preflight, budget, orchestrate, at most one model session for bug text, which has no tools and returns JSON drafts that code validates, `act.js`/`propose.js`, `publish-heal.js`, report); `hooks/tier-guard.sh` denies tracker writes, pushes and the launcher itself to a model session when the tier does not allow them, and fails closed. `.qa-halt`, `QA_KILL=1` or the `QA_HALT` repository variable stop it. Everything is verified against mocks and a fake `claude` only; do not turn an action to `auto` on a real project before the first live run in `docs/autonomy.md`.

**Quarantine, coverage and exploratory testing** (design `docs/phase-5-design.md`, guide `docs/autonomy.md`; each is off until its config block exists): `scripts/quarantine/` (the flaky-test policy, `evaluate.js`, `apply.js`, and the committed list `qa-quarantine.json`, changed only by a pull request; the sixth action `quarantine`; `approve.js <run> quarantine`), `scripts/coverage/impact.js` (a static, read-only report of changed modules no test references, run by `qa-on-pr.yml`), and `scripts/explore/` (the `explore` launcher kind: a model with a browser behind a launcher-owned proxy that reaches only the test origin, `hooks/explore-guard.sh` on every tool call, and a proof that the hook ran; `qa-explore.yml` runs it weekly). An exploratory finding is a proposal whatever `fileBug` says (`capTier`, and `act.js` refuses it). `/qa:init` never writes these blocks; `/qa:reconfigure` can.

**The embedded demo** (`demo/`): `bash demo/run-demo.sh` is the 2-minute tour; `/qa:demo` is the guided version. `demo/app` has two *planted* bugs — `cd demo/app && npm test` is expected to show 2 failures (`DEMO-101/TC-005`, `DEMO-102/TC-006`), and `tests/demo.bats` pins exactly that. Don't "fix" them in `src/`; the fixes live in `demo/fixes.patch`.

**Preflight an autonomous run** (go/no-go on config, credentials, prod patterns, staging reachability):
```bash
QA_AUTONOMOUS=1 bash scripts/preflight.sh
```

---

## Working on this repo with Claude: delegation and models

Usage is rationed, and the two big costs are a long main session (every turn re-reads its whole context) and subagent reviews (about 220-280k tokens each). So the main thread orchestrates, and each job goes to the cheapest tier that can do it. This is for Claude sessions building this repo; the product's own runtime routing is in `docs/model-routing-design.md`.

| Tier | Use it for |
|---|---|
| **No model** | Anything a script does: tests, lint, mutation checks, link checks, PR/CI status, git. Run as background Bash; never spend a model on a wait. |
| **Haiku** (`effort: low`) | Read-only fan-out and mechanical checks: "find every use of X", summarize a diff, check a doc's claims against the code, a mechanical edit with an exact spec. It returns conclusions, not file dumps. |
| **Sonnet** (default) | Building slices, tests, docs, PR text, routine reviews with a checklist brief. |
| **Opus** (`effort: high`) | Independent review of R2/R3 code (below), big-blast-radius design calls, debugging after two failed Sonnet attempts. The author is Sonnet, so a different model gives a more independent look where a miss is costly. |
| **Fable** | Only when the user asks. |

**Review depth follows risk.** Every brief names a few promises to break and the accepted limits, forbids editing, and says "stop when covered".

| Risk | Examples | Review |
|---|---|---|
| R0 | docs, prose | no subagent: lints and a self-read of the diff |
| R1 | routine code with tests | one Sonnet reviewer, changed files only |
| R2 | security, concurrency or signals, outbound writes, untrusted text reaching a person | one Opus reviewer plus a mutation pass; fix; a second round only if it found a blocker |
| R3 | permission settings, hooks, the kill switch | R2, then a diff-only second pass after the fixes, then a human gate |

**Keep the main thread lean.** Trim output (`head`, `cut`, `grep -c`); delegate any read across more than about 5 files; do not load a large skill for one fact. State lives in PR text, design docs and memory, so at a task boundary (or around 40% context) update those and start a fresh session.

**Check usage before spending.** Before a subagent expected to cost over 100k tokens, read the plan limits (`get_usage`). Above about 80% weekly, do only no-model and essential work and say when the window resets.

**Escalate on a failed check, not on doubt.** Move up one tier, once, only when something you can run fails (a test, a schema, a missing file, a claim that does not hold), never because a model says it is unsure. A tier choice never widens what a subagent may do: reviewers read, they do not edit.

---

## Architecture

The harness has no runtime of its own — it is a set of instructions and scripts that Claude Code executes as behavior. All runtime behavior flows through `qa-config.json` (gitignored; validated against `qa-config.schema.json`).

### Core components

**`skills/<name>/SKILL.md`** — Each skill is a markdown file. Claude reads the file and executes its instructions when a trigger phrase matches. Skills reference `qa-config.json` for project-specific values. There is no "call skill and return" mechanism — multi-step flows inline the logic from multiple skills.

To add a skill: create `skills/{name}/SKILL.md` with `name` and `description` frontmatter (the description carries the trigger phrases) and a `## Steps` section with numbered instructions. When one skill needs to run another's logic, it reads `${CLAUDE_PLUGIN_ROOT}/skills/{other}/SKILL.md` and follows its steps.

**`commands/*.md` + `agents/*.md`** — the ticket-driven fast path for Jira/Azure DevOps/ClickUp/GitHub Issues/no-ticket-system. Commands are formally-registered slash commands (visible via the `Skill` tool), each covering one pipeline step (`fetch-ticket`, `analyze-code`, `create-manual-test-cases`, `create-automated-test-cases`, `post-tests`, `run-spec-tests`). Subagents (`Manual-test-generator`, `Manual-Automation-test-generator`, `Bug-reporter`, `Regression-pack-generator`, `QA-run-orchestrator`) compose these steps into a pipeline: each step is "read the command file, execute its instructions, carry a checkpoint forward." This path runs fetch-ticket and analyze-code as parallel agents and isolates heavy read work in subagent context, so it is the faster option for the sources it covers. Per-ticket-source branching lives *inside* `fetch-ticket.md`/`post-tests.md` (one file, branch on `ticketSource.type`) — do not reintroduce per-source files (`fetch-jira-ticket.md` etc.); that pattern was consolidated on 2026-07-17 because it triplicated ~90% identical boilerplate across sources.

This path is intentionally narrower than `skills/*/SKILL.md`, which remains authoritative for: initial workspace setup/scaffolding (`/qa:init`, `/qa:connect-tickets`, `/qa:connect-repo`, `/qa:setup-e2e-framework`, `/qa:setup-ci`), the structured test-plan artifact stage (`/qa:create-test-plan`), multi-format test-case output (Gherkin/Robot Framework/ClickUp-checklist via `/qa:write-test-cases`), multi-framework e2e authoring/execution (Cypress/pytest/RSpec/Jest/WebDriverIO via `/qa:write-e2e-tests`/`/qa:run-tests`), and code access for repos without a local clone (GitLab/Bitbucket APIs). Adding a ticket source to the commands path means updating `.claude/guides/integration-sources.md` and, for an adapter-backed source, registering the adapter and naming it in the adapter section of `fetch-ticket.md`/`post-tests.md`/`file-bug.md` (the drift test enforces this).

**`.claude/guides/*.md`** — Reference content imported into `CLAUDE.md` at runtime via `@filename` syntax (e.g., `@.claude/guides/integration-sources.md`). Guides cover: ticket source APIs, e2e authoring standards, and output path conventions.

**`hooks/`** — Bash scripts wired to Claude tool-use events in `.claude/settings.json` (this repository) and, for `session-init`, `prod-guard`, `env-detector` and `tier-guard`, in `hooks/hooks.json` through `plugin-gate.sh` (the plugin: they run in a project with a `qa-config.json`, in every project if the engineer chose that at `/qa:init`, and always when `QA_AUTONOMOUS` is set):

| Hook | Event | Purpose |
|------|-------|---------|
| `session-init.sh` | SessionStart | Tells the user when `qa-config.json` is missing, malformed or points at production. A notice only: Claude Code cannot block a session from a SessionStart hook |
| `prod-guard.sh` | PreToolUse Bash | Scans every shell command for production env vars and URLs, and refuses every command while the config is unsafe (the checks session-init can only announce) |
| `env-detector.sh` | PreToolUse Write\|Edit\|MultiEdit | Scans file content being written for production URLs and env var assignments |
| `tier-guard.sh` | PreToolUse Bash and Write\|Edit\|MultiEdit\|NotebookEdit | Only when `QA_AUTONOMOUS=1`: denies a tracker write, a push, an approval or the launcher unless the action's tier is `auto` (see `docs/autonomy.md`); fails closed; a no-op in an interactive session |
| `explore-guard.sh` | PreToolUse and PostToolUse on the exploratory browser's tools | Only in an exploratory run (`QA_AUTONOMOUS=1` and `QA_EXPLORE=1`, loaded from a generated `--settings` file, not from `.claude/settings.json`): denies a tool, URL, argument or step that the `explore` block does not allow, trips a wire when a page lands off the test origin, and logs every decision as the proof it ran; fails closed |

Hook contract: reads JSON from stdin. `exit 0` = allow. `exit 2` = block on PreToolUse (the reason must be on **stderr**: that is what Claude Code shows Claude; `prod-guard.sh` and `env-detector.sh` send everything there). On SessionStart, `exit 2` blocks nothing: it shows stderr to the user as a notice and the session continues.

**`templates/e2e/{framework}/`** — Scaffold files (playwright, cypress, selenium, webdriverio, pytest, rspec) copied into the user's app repo by `/qa:setup-e2e-framework`. Each includes a Layer 5 production guard that runs before any test executes. TS templates (playwright, cypress, webdriverio) locate `qa-config.json` via `QA_HARNESS_DIR` (set in `.env.test`) since the harness and app repo are normally sibling directories, not nested.

**`templates/test-plan-template.md`** — Structure used by `/qa:create-test-plan` to generate consistent test plans.

**`templates/test-case-formats.md`** — Format reference (Jira-style, BDD/Gherkin, ClickUp, Robot Framework, plain markdown) used by `/qa:write-test-cases`.

**`docs/`** — Developer-facing reference for this harness:

| File | Content |
|------|---------|
| `docs/prod-safety.md` | Detailed explanation of all 5 production safety layers |
| `docs/integration-guide.md` | End-user setup instructions for each ticket source (mirrors `.claude/guides/integration-sources.md`) |
| `docs/e2e-patterns.md` | Page object model, data factory, and teardown patterns |
| `docs/autonomy.md` | Autonomous mode: tiers, the launcher, CI templates, approving proposals, the kill switch, quarantine, change-driven coverage, exploratory testing, the first live run |

### 5-layer production safety

Each guard has two modes: `warn` (default; heuristic matches only warn) and `enforce` (heuristic matches block; selected by `QA_AUTONOMOUS=1` or `productionProtection.mode`). See `docs/prod-safety.md#guard-modes-warn-and-enforce`. Shared bash helpers live in `hooks/lib/` (`qa-config-path.sh`, `guard-mode.sh`).

Layers 3–5 independently prevent production execution: (3) `prod-guard.sh` bash command scan (which also refuses every command while the config is unsafe), (4) `env-detector.sh` file content scan, (5) framework global-setup runtime guard. Layers (1) CLAUDE.md behavioral rule and (2) `session-init.sh` startup notice inform and guide; neither can stop a run by itself.

### bash 3.2 compatibility (macOS default shell)

All hooks must be compatible with bash 3.2. Known pitfalls:

- **No `mapfile`** — use `while IFS= read -r line; do [ -n "$line" ] && arr+=("$line"); done < <(cmd)`
- **No `\s` in extended regex** — use `[[:space:]]` instead
- **Empty array `[@]` expansion triggers "unbound variable" with `set -u`** — guard with `if [ "${#arr[@]}" -gt 0 ]; then`
- **`grep -E "$pattern"` fails when pattern starts with `--`** — always use `grep -E -e "$pattern"`

---

---

## Test-Case Rules (Memory)

`.claude/memory/` holds binding rules for any task that creates, edits, runs, or
uploads **manual or automated test cases**. Read `ai-usage-rules.md` at the
start of every such task, then the manual or automated file as appropriate.
These rules have the same authority as this file.

@.claude/guides/integration-sources.md
@.claude/guides/e2e-practices.md
@.claude/guides/output-conventions.md
@.claude/memory/ai-usage-rules.md
@.claude/memory/manual-test-rules.md
@.claude/memory/automated-test-rules.md
