# tech9foundry v2 — Toward a Fully Agentic Tester

**Status:** Phases 0 to 3 are built and merged (Phase 3 as PR #13); Phase 4 (autonomy) is built and merged (PR #29, 2026-12-11); Phase 5 (quarantine, change-driven coverage, exploratory testing) is built and merged (PR #31, 2026-12-16). The first live exploratory runs (PR #32) and the first real GitHub Actions runs (PR #33, 2026-12-21) followed; what is still unshown live is listed in [autonomy.md](./autonomy.md#before-you-turn-anything-to-auto). `v2.0.0` is not tagged. This plan was written against `main` @ PR #6 with 73 bats tests; the suite is 415 at the end of Phase 3. The status note under each phase is the record of what shipped, and the original text is kept below it.

## Goal

v1 is a guarded assistant: a human types a slash command, the AI does one pipeline stage, a human approves every external write.
v2 closes the loop. An **event** (ticket moves to Ready for QA, PR opens, nightly schedule) triggers a run that
**generates → executes → triages → acts** (post results, file bugs, propose test fixes) and a human only sees exceptions.

**Acceptance scenario (definition of done for v2):** against a sandbox tracker and staging app, with no human at the keyboard —
ticket enters "Ready for QA" → manual + automated tests are generated and posted → suite runs → a seeded product bug is
classified, deduplicated, and filed with evidence → a seeded stale selector is fixed on a branch with a PR → results are posted
to the ticket and Slack → flipping the kill switch halts the next run. All of it replayable in CI against mocks.

## Principles

1. **Verify before you autonomize.** No human gate is removed for an action until that action has deterministic tests (mocks) and an eval.
2. **Unattended means fail-closed.** Warnings nobody reads are not guards. In autonomous mode every safety layer blocks.
3. **Autonomy is configuration, not code.** Per-action tiers (`off | propose | auto`), enforced by hooks, not by prompt wording.
4. **Everything leaves a trail.** Every autonomous action is recorded (ledger), idempotent, and reversible or at least attributable.
5. **v1 behavior is the default.** New capability ships off by default; interactive users see no change until they opt in.

## Findings from the v1 review that shape the plan

These are things I verified while reading the repo for this plan — they are why Phase 0 exists.

| # | Finding | Why it matters for v2 |
|---|---------|-----------------------|
| F1 | `.claude/settings.json` hook commands are relative (`bash hooks/prod-guard.sh`). | If a headless run starts with any cwd other than the harness root, **the hooks never run** — Layers 2–4 silently absent. |
| F2 | The `permissions.allow` curl rules match `curl -s -H …`. PR #5 changed every curl to `curl -fsS --max-time 30 …`. | Those commands no longer match the allowlist → **permission prompts that deadlock an unattended run**. This is a regression from PR #5 (mine). Azure `-u`, `gh issue comment`, and `gh pr` calls were never allowlisted. |
| F3 | Layers 3/4 only *warn* on the suspicious-URL heuristic; Layer 2 only warns on empty `prodUrlPatterns`. | Fine with a human watching; meaningless unattended. |
| F4 | pytest/RSpec/Selenium Layer 5 guards have no suspicious-URL heuristic (TS templates do). Bitbucket bug filing assumes token-only auth; no username field. | Inconsistent safety floor across frameworks; Bitbucket likely broken. |
| F5 | Jira access is via the Atlassian **MCP connector** (OAuth). | CI/headless runs cannot use claude.ai connectors → headless Jira needs a REST/API-token path. |
| F6 | PR #6 added **inline mode** to `Manual-test-generator` (Jira key + codebase path, no `qa-config.json`). | Deliberately manual-only because it has no prod patterns. The autonomy design must keep that boundary: inline context must never reach execution or automated generation. |
| F7 | Tracker I/O (fetch/post/comment/bug) is ~400 lines of curl prose duplicated across 3 command files. | Not unit-testable, not mockable, drifts (this is how the Jira-only Step 6 bug happened). |
| F8 | `run-spec-tests` parses `--reporter=list` text and is Playwright-only; no handoff to `file-bug`; state lives in scattered `tests/cases/.ticket-context/*.json`. | Blocks triage, flake detection, idempotency, and trend data. |

## Phase 0 — Safety floor and regressions *(small; 1 PR; do first)*

Fix what is wrong today and make unattended runs *safe to attempt*.

> **Status — built and merged (PR #7).** Enforce mode, `scripts/preflight.sh`, hook paths from `$CLAUDE_PROJECT_DIR`, the repaired allowlist with its lint, and Layer 5 parity across frameworks (the bullets below; see `tests/settings-lint.bats` and `tests/preflight.bats`). The same PR added the embedded demo project (`demo/`), which this plan did not list.

- **Hooks resolve from `$CLAUDE_PROJECT_DIR`** in `.claude/settings.json` (F1). Add a bats test that parses `settings.json` and asserts every hook path exists.
- **Repair the allowlist** (F2): patterns for the new curl flag set, Azure (`-u`), `gh issue comment/create`, and a **lint test** that extracts every `curl`/`gh` line from `.claude/commands/*.md` and asserts it matches an allow rule (extends the existing `wording-lint.bats`).
- **Enforce mode** (F3): `productionProtection.mode: "warn" | "enforce"` in the schema. `QA_AUTONOMOUS=1` forces `enforce`. In enforce:
  suspicious-URL heuristic **blocks** (exit 2); empty `prodUrlPatterns` **blocks every command** (a SessionStart hook cannot block a session, so Layer 3 does it); missing/unresolvable `qa-config.json` blocks (the explicit inline-mode carve-out, F6, is a later item below and is not implemented: today an enforce-mode run with no config is simply refused).
  Interactive default stays `warn` (v1 behavior).
- **`scripts/preflight.sh`**: `QA_HARNESS_DIR` valid, config validates against schema, `prodUrlPatterns` non-empty, staging URL reachable and not matching a prod pattern, required token env vars set, `jq`/`claude` present. Exit non-zero with a fix hint. Runs at the start of every autonomous run.
- **Close F4**: heuristic in pytest/RSpec/Selenium guards; `ticketSource.bitbucket.username` (+ schema, session-init check, `file-bug.md` auth).
- **Exit criteria:** hooks fire from a foreign cwd (bats test); no unmatched curl/gh line; `enforce` blocks each of the three cases (bats); all 73 existing tests still pass.

## Phase 1 — Make the harness verifiable *(large; prerequisite for everything below)*

> **Status — built and verified against mocks; not verified against real trackers.**
>
> | # | Item | State |
> |---|---|---|
> | 1 | Tracker adapters | **Done** for GitHub, ClickUp, Azure DevOps, GitLab, Bitbucket. **Jira is descoped:** it stays on the Atlassian MCP (interactive only) until the headless-auth approach is decided. |
> | 2 | Mock trackers | **Done**, as in-process `fetch` mocks rather than HTTP servers (faster, deterministic, and the dev sandbox cannot bind ports), with failure injection. |
> | 3 | Artifact schemas | **Done** for ticket, search/create/link/comment results, errors, tool inputs, test-keys, **bug receipt** and **run result**. The ledger record schema (`schemas/ledger-record.schema.json`) landed with Phase 3. |
> | 4 | Structured test results | **Done**: `scripts/results/{normalize,run,frameworks}.js`, see [test-results.md](./test-results.md). Verified on real `node --test` output; the other frameworks' recipes are pinned by tests but **not yet run against the live tools**. |
> | 5 | Evals | **Deterministic scenario evals done** (3 golden tickets × 5 trackers + failure drills, 145 checks). The **model-in-the-loop eval is deferred** (it costs money and needs a nightly job). |
>
> **Exit criteria:** every tracker branch exercised against a mock with injected failures — *met*; one golden ticket end-to-end per source — *met on mocks*; results normalize for every supported framework — *met for the formats, recipes unverified live*. **Not met, by decision:** anything against a real tracker. `scripts/tracker/smoke.js` is the tool for that; until someone with a token runs it, treat the adapters as "mock-verified" ([verification table](./tracker-adapters.md#verification-status)).
>
> The original text of each item follows, unedited apart from item 4's file names.

1. **Tracker adapters (F5, F7).** Replace curl prose with `scripts/tracker/<source>` commands behind one JSON contract:
   `fetch <id>`, `search <query>`, `create-test`, `link`, `comment`, `create-bug`, each emitting/consuming JSON validated by schemas in `schemas/`.
   `.claude/commands/*.md` shrink to "call the adapter" (still branch-free). Sources: azure, clickup, github, gitlab, bitbucket (REST) and **jira via REST + `JIRA_API_TOKEN`** for headless; the MCP path stays for interactive Jira.
2. **Mock trackers** in `tests/mocks/` (small Node HTTP servers, one per REST source) with failure injection: 404, 500, timeout, partial batch failure, duplicate create. Adapter bats tests run against them in CI.
3. **Artifact schemas** (`schemas/*.schema.json`): ticket context, test-keys, bug receipt, run result, ledger record. Validate in tests and at runtime.
4. **Structured test results.** `scripts/results/run.js --framework <f>` runs the suite with a structured reporter (Playwright `json`, Cypress/pytest/RSpec/WDIO JUnit, Jest `--json`) and `scripts/results/normalize.js` emits one `run-result.schema.json` document. Replaces `--reporter=list` scraping and the Playwright-only restriction.
5. **Evals** (`evals/`): 3–5 golden tickets + a tiny sample app repo + expected-property assertions (TC count range, artifact schemas valid, correct adapter calls recorded by the mock, checkpoints present, prod-guard untouched). Runner `scripts/eval.sh` uses `claude -p … --output-format json` against mocks. Deterministic assertions run on every PR; the model-calling eval runs nightly and on demand (cost).
- **Exit criteria:** every tracker branch exercised in CI against a mock with at least one injected failure; one golden ticket passes end-to-end per source; results normalize for all supported frameworks.

## Phase 2 — Close the loop: run → triage → act *(medium)*

> **Status — built, verified against mocks, real `node --test` runs and throwaway git repositories; self-heal included.**
> Design and what changed while building it: [phase-2-design.md](./phase-2-design.md). Built: the orchestrator agent and
> `/run-and-triage`, the triage rubric, the classifier (code, not prose), fingerprints, tracker dedupe, flake reporting,
> and the four seeded scenarios; **self-heal** (decided for v2.0: one narrow fix, off by default, validated, reverted on failure, never
> pushes — see the design doc); `undetermined` made strict; re-runs and threshold configurable in `qa-config.json`. **Built later, in Phase 3:** cross-run flake rate and tracker-search-lag protection (the ledger). **Not built:** flake
> tagging/quarantine (report-only by decision). **Not verified:** classification quality on real
> Playwright/Cypress/Jest failures (so only TAP, which the seeded scenarios use, may let a product-bug or test-bug verdict act;
> every other format is held at `propose`, and so is self-heal for it), tracker search by body marker on real services (`smoke.js` now
> checks it), the agent's prose under a live model.

- **`QA-run-orchestrator` agent**: `preflight → run → re-run failures ×N → classify → act → report`.
- **Failure classification** with a binding rubric `.claude/memory/failure-triage-rules.md`: `product-bug | test-bug | flaky | environment`. Evidence rules (e.g. passes on re-run ⇒ flaky; locator-not-found with element present under a different testid ⇒ test-bug; 5xx/connection refused/preflight failure ⇒ environment). The classifier returns a confidence and cites evidence; low confidence ⇒ `propose` regardless of tier.
- **Bug filing handoff** to `file-bug` for `product-bug` only, with a **fingerprint** (spec + title + normalized error signature) and `tracker search` for an existing open bug first — comment on it instead of duplicating.
- **Self-heal for `test-bug`**: changes limited to page objects/selectors/waits, committed to `qa/heal-<run-id>`, validated by re-run, opened as a PR — **never pushed to the default branch**, hard attempt cap, never edits assertions.
- **Flake handling**: tests that flip pass/fail across re-runs are tagged and reported, not filed.
- **Exit criteria:** seeded scenarios in the sample app (real bug, stale selector, flaky test, env outage) each end in the correct classification and action, in CI, against mocks.

## Phase 3 — State, idempotency, observability *(medium)*

> **Status — built and merged** (PR #13, five slices: ledger core, events, idempotent writes, budgets and locks, reporting). The plan, with the decisions taken (JSONL ledger; mocks only) and the open questions, is in
> [phase-3-design.md](./phase-3-design.md). The text below is the original outline; where the two differ the design doc wins (for
> example `report.js` rather than `report.sh`, and turn/cost budgets are *recorded* here but *enforced* by Phase 4's launcher).

- **Run ledger** (`.qa-ledger/`, JSONL or SQLite — see Decisions): runs, per-test results, flake rates, bug fingerprints, idempotency keys, autonomous-action audit log. Replaces ad-hoc `.ticket-context` receipts (kept as a compatibility read path).
- `post-tests` and `file-bug` become idempotent via ledger keys (supersedes the v1 "check the keys file" prose); crash-safe resume.
- **Reporting**: `scripts/report.sh` → markdown run summary (ticket comment + GitHub step summary) and optional Slack webhook (`QA_SLACK_WEBHOOK`); failure-only channel option.
- **Budgets and locks**: per-run `maxTurns`, `maxCostUsd`, wall-clock timeout; a lock so two runs don't hit the same environment/ticket; per-ticket cooldown.
- **Exit criteria:** re-running the same ticket twice creates zero duplicates (mock-verified); killing a run mid-batch and resuming completes without duplicates; summary renders for pass/fail/error.

## Phase 4 — Autonomy tiers and triggers *(medium)*

> **Status — built as one pull request of six commits (design merged 2026-12-03); merged 2026-12-11 as PR #29; verified against mocks and a fake `claude` only.** What shipped, and where it differs from the outline below, is in [phase-4-design.md](./phase-4-design.md#what-the-build-changed); the operator's guide is [autonomy.md](./autonomy.md). *Original status note:* The plan, with the decisions taken, is in [phase-4-design.md](./phase-4-design.md); it merges before any code (see Delivery), and where it differs from the outline below the design doc wins (for example it proposes an additive `autonomy` block with no `schemaVersion`). Things earlier phases handed to it, so the design does not rediscover them:
>
> - **Turn and cost caps are the launcher's to enforce.** Phase 3 only records and exposes them (`ledger budget-check`, `ledger budget-record`). `claude -p --max-turns` exists in the CLI binary (2.1.294) but is **not listed in `claude --help`**: verify it, and treat the documented `--max-budget-usd` as the hard cap.
> - **Locks protect one machine.** Two CI runners do not share `.qa-ledger/`, so the workflow's `concurrency:` groups are what stop two jobs overlapping.
> - **`report.js`:** Slack posts only with `--slack` (a webhook in the environment is not enough); the step summary is used only inside GitHub Actions; the ticket-comment file is an input file that nothing posts, so the tier for posting it is Phase 4's; and no allow rule exists for it.
> - **`--ticket` is opt-in:** the orchestrator's per-ticket cooldown and ticket lock apply only when a ticket id is passed.
> - **Hash-pinned prose:** `/run-and-triage`, `/file-bug`, the orchestrator agent and the triage rubric are pinned; a change to any needs a human read.
> - **Model routing:** proposed in [model-routing-design.md](./model-routing-design.md); the launcher would call the router for each stage that needs a model, and a green or report-only run starts none.
> - **Unverified:** nothing has run against a real tracker, a non-TAP runner or a live model, so the acceptance scenario needs at least a smoke pass against a sandbox tracker before any `auto` tier is turned on.

- **`autonomy` block** in `qa-config.json` (schema v2, `schemaVersion: 2`; v1 configs remain valid and map to all-`propose`):
  ```json
  "autonomy": {
    "dryRun": false,
    "actions": {
      "draftTests": "auto",
      "postTests": "propose",
      "postResults": "auto",
      "fileBug": "propose",
      "healTests": "propose"
    }
  }
  ```
  `off` = never; `propose` = write the plan to `.qa-ledger/proposals/` and request approval (ticket comment / PR comment / Slack); `auto` = act, then audit.
- **Enforced by a new PreToolUse hook**, not by prompt instructions: external-write commands (adapter `create-*`/`comment`, `git push`, `gh pr create`) are denied unless the action's tier allows it. This is what turns today's prompt-level review gates into real policy.
- **Kill switch**: `QA_KILL=1` or a `.qa-halt` file (also checkable remotely by the CI workflow) stops new runs and blocks writes in running ones.
- **Entry point**: `scripts/run-autonomous.sh <ticket|nightly|pr> <id>` → exports `QA_AUTONOMOUS=1`, runs preflight, invokes headless `claude -p` with `--max-turns`, an explicit allowlist (not a permission bypass), and `--output-format json`; exit codes map to pass / test-failures / harness-error / halted.
- **CI templates** in `templates/ci/`: `qa-on-ticket.yml` (repository_dispatch from a tracker webhook), `qa-nightly.yml`, `qa-on-pr.yml`; extend `/setup-ci` to install them. Secrets stay as env-var names.
- **Inline-mode boundary (F6)**: the hook refuses any execution/automated-generation action when the active context was resolved inline. Add a bats test.
- **Exit criteria:** with every tier `off`, the autonomous run can only read; `propose` produces a proposal and writes nothing remote; `auto` writes and logs; the kill switch halts a run mid-flight (mock-verified). Then the **acceptance scenario** runs green in CI.

## Phase 5 — Exploratory testing and coverage intelligence *(stretch; only after 1–4 are trusted)*

> **Status — built and merged (PR #31, 2026-12-16; live fixes in PR #32).** The plan, the decisions taken and the open questions are in [phase-5-design.md](./phase-5-design.md); it merges before any code (see Delivery), and where it differs from the outline below the design doc wins. The gate (Phase 4's acceptance scenario) is met against mocks; the design adds three things the outline lacks: a guard for the browser tools (no hook sees an MCP call today), a committed quarantine file instead of ledger-only state, and a hard cap that keeps exploratory findings at `propose`.

- Exploratory agent using a browser MCP, constrained to `testEnvironmentBaseUrl`, with the same prod guards, a step/time budget, and findings routed through the Phase 2 classifier (it can only *propose* bugs initially).
- Change-driven coverage: diff → affected modules → missing/stale tests (builds on `/catchup-e2e` and `/generate-regression-pack`).
- Quarantine policy driven by ledger flake rates; auto-unquarantine after N clean runs.

## Delivery

- **Trunk, not a long-lived v2 branch.** One PR per phase; everything new is off by default, so `main` stays releasable and Nayan's inline-mode work keeps landing without a merge war. Tag `v2.0.0` when the acceptance scenario is green.
- **Design doc first, for every phase.** Each phase starts with `docs/phase-N-design.md` (the plan, the decisions taken, the open
  questions, how it will be verified), merged to `main` *before* the phase's code. The code PR links it, and the doc gains a
  "What the build changed" section rather than being rewritten, so the repo shows both what was intended and what shipped. Phases 0–2
  predate this rule (their record is the status notes above, [phase-2-design.md](./phase-2-design.md) and
  [tracker-adapters.md](./tracker-adapters.md)); Phases 3, 4 and 5 follow it.
- **Suggested ownership** (adjust with Nayan): Phase 0 — Jason (fixes his own PR #5 regression); Phase 1 tracker adapters/mocks — Nayan (he built the agent/command pipeline and Jira flow); Phase 1 evals/results normalization and Phase 2 — Jason; Phases 3–4 paired.
- **Docs:** `docs/autonomy.md` (tier model, kill switch, runbook), update `docs/prod-safety.md` for enforce mode, README "Autonomous mode" section, `CLAUDE.md` Architecture.
- **Migration:** `/init` and `/reconfigure` learn the `autonomy` and `productionProtection.mode` fields; schema stays backward compatible.

## Risks

| Risk | Mitigation |
|------|-----------|
| Autonomous run files wrong/duplicate bugs | Fingerprint + tracker search, `propose` default for `fileBug`, ledger audit, kill switch |
| Self-heal masks a real regression by "fixing" the test | Selector/wait-only scope, never touches assertions, PR not push, requires re-run pass, classifier confidence gate |
| Runaway cost/loops | `maxTurns`, `maxCostUsd`, timeout, lock + cooldown |
| Unattended run reaches production | `enforce` mode, preflight, fail-closed hooks, Layer 5 in every framework, inline-mode boundary |
| Headless Jira divergence from MCP path | Same adapter contract + shared mock tests; MCP stays interactive-only |
| Eval cost / LLM nondeterminism | Deterministic structural assertions on every PR; model-calling evals nightly with tolerance bands |
| Scope creep into Phase 5 | Phase 5 is explicitly gated on the acceptance scenario |

## Decisions needed

1. **Headless Jira:** REST + API token adapter (recommended) vs. requiring an MCP-capable runner. Needs a service account / token owner. **Decided (2026-12-02):** Jira is out of the v2.0 autonomous run: there is no Jira project to verify a REST adapter against. It stays on the Atlassian MCP, interactive only; revisit when a Jira project is available.
2. **Ledger format:** JSONL files (zero deps, diffable, recommended to start) vs. SQLite (queries, trend data; adds a dependency). Committed to the repo, gitignored, or stored as a CI artifact? **Decided (Phase 3):** JSONL, gitignored (`.qa-ledger/`); see [phase-3-design.md](./phase-3-design.md).
3. **Trigger hosting:** GitHub Actions only (recommended — already used for CI) vs. a small always-on service for ticket webhooks. **Decided (2026-12-03, in [phase-4-design.md](./phase-4-design.md)):** GitHub Actions only; a webhook relay for non-GitHub trackers is not built, its dispatch payload is documented. **Amended (2026-12-21, [local-runner-design.md](./local-runner-design.md)):** the workflows still run on GitHub Actions, but the *model stage* may run on a self-hosted runner where the owner is signed in to `claude`, so no model credential is stored in GitHub; the templates assumed an API key that no decision had chosen.
4. **Initial tier defaults for the pilot project:** recommended `draftTests=auto`, `postResults=auto`, everything else `propose`, loosen after N clean runs. **Decided for the pilot (2026-12-02):** `fileBug=auto` on the Closet sandbox, where the downside of a wrong filing is a stray issue in a personal repo, to generate the evidence; the defaults shipped for real teams stay as proposed here and are set from that evidence. **Decided (2026-12-03, in [phase-4-design.md](./phase-4-design.md)):** "N clean runs" means 10 autonomous runs in a row with zero unexpected tier-gate denials, zero duplicate items and zero actions a person later reverted.
5. **Self-heal in v2.0 or deferred to v2.1?** It is the highest-risk autonomous action; deferring it still satisfies "fully agentic" for run/triage/report/file. **Decided:** in v2.0, off by default (built in Phase 2).
6. **Which pilot project/tracker/staging** do we run the first real autonomous cycle against? **Decided (2026-12-02):** the pilot is `jgifford78/Closet` (a public personal PWA: GitHub Issues as the tracker, Vitest plus a new Playwright suite). Its production is the GitHub Pages site `https://jgifford78.github.io/Closet/`, which redeploys on every push to `main`: the harness works in a scratch clone and never pushes to it.

## Recommended first cut

*Historical: Phases 0 to 3 followed this order.*

Phase 0 as a single PR (it fixes a live regression and is prerequisite safety), then Phase 1 steps 1–3 (adapters, mocks, schemas) in parallel with step 4–5 (results normalization, evals).
Roughly: Phase 0 small, Phase 1 large (the bulk of v2's risk reduction), Phases 2–4 medium each, Phase 5 optional.
