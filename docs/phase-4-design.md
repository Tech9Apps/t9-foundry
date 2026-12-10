# Phase 4 design: autonomy tiers and triggers

Status: **planned, not built.** This document is the plan, written and reviewed *before* the code, so that anyone can see what was
intended and compare it with what shipped. When the build changes the design, a "What the build changed" section is added at the
bottom (as in [phase-3-design.md](./phase-3-design.md)); the plan above it is not rewritten.

Parent plan: [v2-plan.md](./v2-plan.md), "Phase 4". Phases 0-3 are on `main`, and so are the pilot fixes made against `jgifford78/Closet`
(Vitest recipe, evidence capture, list-lag notes, resume guard). Written 2026-12-03. The owner accepted every proposed default in the
first draft of this PR as written on the same day ("take defaults"); they are recorded below as decisions, and the open questions at the
end are marked answered. Code starts only after this merges and the owner says go.

## Decisions already made

| # | Decision | Answer |
|---|---|---|
| 1 | How v2 is documented | **One design doc per phase, merged to `main` before the phase's code.** This is that doc for Phase 4. Phase 5 follows the same path. |
| 2 | Verification of the build | **Mocks only**, as in Phases 1-3: in-process `fetch` mocks, real child processes and signals, and a fake `claude` on `PATH` (the model-routing design's idea). The acceptance scenario runs in CI against mocks. |
| 3 | Autonomy is configuration, enforced by a hook | Per-action tiers `off \| propose \| auto`, enforced by a PreToolUse hook, **not** by prompt wording ([v2-plan.md](./v2-plan.md), principle 3). |
| 4 | Fail closed | An unattended run that cannot read its policy does nothing remote ([v2-plan.md](./v2-plan.md), principle 2; Phase 0's `enforce` mode is the precedent). |
| 5 | v1 behavior is the default | New capability is off until opted into. An interactive session sees no change. |
| 6 | Jira is out of the v2.0 autonomous run | Decided 2026-12-02: no Jira project to verify a REST adapter against. Jira stays on the Atlassian MCP, interactive only. |
| 7 | Self-heal is in v2.0, off by default | Built in Phase 2. Phase 4 adds one thing to it: publishing the heal branch as a pull request (see "What each tier covers"). |
| 8 | Pilot tier | `fileBug=auto` on the Closet sandbox only. The defaults shipped for real teams stay conservative and are set from the pilot's evidence. |
| 9 | Config shape (accepted 2026-12-03) | An additive optional `autonomy` block, **no `schemaVersion`**. Absent means all `propose`. |
| 10 | Gate scope (accepted 2026-12-03) | The tier gate is active only when `QA_AUTONOMOUS=1`. |
| 11 | Who acts (accepted 2026-12-03) | Code acts (`act.js`), the model drafts text; pinned command prose is not edited. |
| 12 | Loosening a tier (accepted 2026-12-03) | 10 autonomous runs in a row with zero unexpected denials, zero duplicates and zero reverted actions. |
| 13 | Approval and heal publishing (accepted 2026-12-03) | Proposals are approved by CLI first. `healTests=auto` may push a `qa/heal-*` branch and open a pull request, only through `publish-heal.js`. |
| 14 | `postResults` (accepted 2026-12-03) | One tier covering the ticket comment file and `--slack`. |
| 15 | Triggers and delivery (accepted 2026-12-03) | GitHub Actions only; one PR for the phase, built as six commits. The Closet pilot config gains the `autonomy` block once slice 1 lands. |

## Defaults (accepted 2026-12-03)

Proposed in the first draft of this PR and accepted by the owner as written. The wording is unchanged so a reader can see what was
proposed; decisions 9-15 above are the record.

- **No `schemaVersion` field.** The parent plan says "schema v2, `schemaVersion: 2`". The schema has no version field today, the root
  object accepts extra keys, and every block since v1 (`ledger`, `budget`, `report`, `triage`) arrived as an optional addition. An
  optional `autonomy` block that means "all `propose`" when absent gives the same backward compatibility without introducing a number
  that nothing reads. Say so if you want the field anyway.
- **The gate is active only when `QA_AUTONOMOUS=1`.** The launcher sets it. An interactive session keeps today's permission prompts and
  the human gates in the command prose. This is principle 5 made concrete, and it means the new hook cannot get in a person's way.
- **Code acts, the model drafts.** An autonomous run does not execute `/file-bug` or `/post-tests` prose (those are hash-pinned safety policy,
  written for a human at the keyboard). A new script, `scripts/autonomy/act.js`, executes the steps `plan.js` already produces, by calling
  the adapters with ledger keys. A model is started only for text a person would otherwise write (a bug body, test cases). The hook is the
  second line of defence for those model-driven calls, not the only one.
- **Trigger hosting: GitHub Actions only** ([v2-plan.md](./v2-plan.md) decision 3, still open). GitHub Issues needs no relay (the native
  `issues` event, filtered on a label). Other trackers need a webhook relay that sends `repository_dispatch`; Phase 4 documents the
  payload and does not build the relay.
- **One PR for the phase, built as six commits** a reviewer can read in order, each with its tests (the Phase 3 shape).
- **Meaning of "N clean runs"** (decision 4 of the parent plan): a tier may be loosened one step when the last **10 autonomous runs in a
  row** show zero tier-gate denials that were not expected, zero duplicate items, and zero actions a person later reverted (a proposal
  rejected, a filed bug closed as invalid). The ledger records all three, so this is computed, not remembered.

## What this phase is for

v1 is a guarded assistant and Phases 1-3 made the pieces verifiable. What is still missing is the part that makes it *agentic*: something
starts a run without a person, and the human gates that exist today as prose become policy.

| Left open by | What closes it here |
|---|---|
| Phase 2: every external write is behind prose ("ask the user to approve") | per-action tiers, and a hook that denies a write the tier does not allow |
| Phase 3: turn and cost budgets are recorded, not enforced | the launcher passes the caps to `claude -p` and records what the run used |
| Phase 3: a file lock protects one machine | `concurrency:` groups in the workflow templates |
| Phase 3: the ticket comment `report.js` writes is an input file nobody posts | a tier (`postResults`) decides whether code posts it |
| Phase 0: `QA_AUTONOMOUS=1` only hardens the production guard | the launcher sets it and the tier gate keys off it too |
| Plan finding F6: inline mode must never reach execution | the gate refuses execution and automated generation when the context was resolved inline |
| No way to stop a run from outside | the kill switch |

Not in this phase: exploratory testing, change-driven coverage, quarantine (Phase 5); the model router's model-in-the-loop eval (its own
slice 4); a webhook relay service; headless Jira.

## Tiers and configuration

One new optional block in `qa-config.json`:

```json
"autonomy": {
  "dryRun": false,
  "actions": {
    "draftTests":  "auto",
    "postTests":   "propose",
    "postResults": "auto",
    "fileBug":     "propose",
    "healTests":   "propose"
  }
}
```

- `off`: never. `propose`: write what would be done to `.qa-ledger/proposals/` and ask for approval; nothing remote happens.
  `auto`: do it, then audit it.
- **Absent block, or an absent action, means `propose`.** Never `auto`, never `off` by accident of omission. A value outside the three is a
  schema error and, in an autonomous run, a refusal to start (preflight).
- `dryRun: true` makes every `auto` behave as `propose` for that run. It is the way to watch a new project without risking a write.
- **Flags and the environment can tighten and never loosen**, as with the Phase 3 `budget` flags: `--tier fileBug=off` is accepted,
  `--tier fileBug=auto` over a `propose` config is a usage error.
- **Resolution order:** flag (tighten only) over config over the `propose` default; then `dryRun`; then the kill switch (below), which beats
  everything.
- `QA_AUTONOMOUS=1` already forces `productionProtection.mode` to `enforce`. The tier gate adds nothing to that; it asks a different
  question ("may this action write?") from the production guard ("does this touch production?"). A command must pass both.

### What each tier covers

| Action | The writes it governs | `auto` means |
|---|---|---|
| `draftTests` | starting a model session that generates manual or automated tests into the working tree | the launcher may start it. Nothing remote is written, so this is the least risky tier. |
| `postTests` | `post-tests.js` without `--dry-run`; `cli.js create-test`, `link` | test cases are created on the ticket, idempotently (ledger keys, Phase 3) |
| `postResults` | `cli.js comment`; posting the `report.js` comment file; `report.js --slack` | the run summary is posted to the ticket and Slack |
| `fileBug` | `cli.js create-bug`; the `file-bug`, `file-regression` and `comment-existing` steps of `plan.json` | bugs are filed or commented on, once per fingerprint |
| `healTests` | `heal.js` applying a fix (Phase 2, needs `triage.selfHeal.enabled`) and, new here, publishing the result | the fix lands on a local `qa/heal-*` branch, which is pushed and opened as a pull request |

Two things in that table are deliberately narrow:

- **A heal is never pushed to a default branch, and never by raw `git push`.** Publishing goes through one script
  (`scripts/autonomy/publish-heal.js`) that refuses any ref outside `refs/heads/qa/` and any base branch that is the repository's default.
  The gate allows `git push` and `gh pr create` **only** when they come from that script's own process, and denies them everywhere else.
  The Phase 2 promise "it has no code path that pushes" is therefore replaced by a narrower one ("one code path pushes, to one kind of branch,
  behind one tier"), and the design says so rather than quietly relaxing it.
- **`gh issue create` is covered too.** `settings.json` allows `Bash(gh issue create *)` today, which is a tracker write with no prompt. In an
  autonomous run the gate treats it as `fileBug`; in an interactive run nothing changes.

## The tier gate

A new PreToolUse hook, `hooks/tier-guard.sh`, beside `prod-guard.sh` and built the same way (stderr is the reason, exit 2 blocks, paths from
`$CLAUDE_PROJECT_DIR`, one shared reader in `hooks/lib/tier-guard.js` so the shell and the tests use one implementation).

1. If `QA_AUTONOMOUS` is not `1`: exit 0 without reading anything (interactive behavior unchanged).
2. **Kill switch first** (below).
3. Read the command out of the hook input. Classify it into an action (`postTests`, `fileBug`, ...) or `none` (a read, a local test run).
   Classification is by parsing the command into words, not by regex over the raw string, so `echo "gh issue create"` is not a write and
   `gh   issue create` with extra spaces is. A command the classifier cannot parse **in an autonomous run is denied**, not guessed at.
4. `none` -> allow. Otherwise resolve the tier. `auto` -> allow and append a `gate.allow` record to `audit.jsonl`. `propose` or `off` ->
   deny with a reason that names the tier and, for `propose`, says the plan has been or will be written to `.qa-ledger/proposals/` and
   that this command is not to be retried.
5. **Fail closed:** missing or unreadable config, unreadable ledger directory (the audit record could not be written), `jq` or `node` absent,
   or an unknown action -> deny, in an autonomous run, with the reason.

The gate decides only. It does not write proposals (a hook that writes files is a hook with side effects to review); proposals are written
by code from `plan.json` (next section).

**Inline-mode boundary (F6).** `Manual-test-generator` inline mode resolves a Jira key and a codebase path without a `qa-config.json`, on purpose,
so it has no production patterns. In an autonomous run a missing config is already a refusal (Phase 0). The gate adds the second half: the
launcher records how the context was resolved, and if it was inline the gate denies every action except `draftTests` for **manual** tests,
whatever the config says. A bats test starts an inline context and tries each action.

**What the gate cannot do**, stated now so nobody leans on it: it sees Bash commands (and, if added, a tool name list). It does not see what
a script does *inside* a process it has allowed. That is why the writes sit behind a small number of scripts with their own checks (ledger
keys, adapter contract, `publish-heal.js`), and why the allowlist for the headless model session is explicit and short, not
`--dangerously-skip-permissions`.

## Proposals

When an action's tier is `propose`, `scripts/autonomy/propose.js --plan plan.json` writes one file per pending action to
`.qa-ledger/proposals/<runId>/<n>.json`: the action, the exact adapter input that would be sent, the evidence, the idempotency key it will
use, and a `status` (`pending`, `approved`, `rejected`, `expired`).

- **Approval** is a person running `node scripts/autonomy/approve.js <runId> <n>` (or the same via a ticket or pull request comment command,
  see open question 3). Approval does not skip the gate: it executes the stored input through the same adapter with the **same key**, under a
  one-shot `approval` token the gate recognises, so an approved proposal runs exactly once and a replay finds the key complete.
- A proposal expires (default 7 days) so a stale plan is not executed against a ticket that has moved on; `approve.js` re-checks that the
  ticket and fingerprint still match before it acts.
- The ledger stays advisory: a forged proposal file cannot make a write happen, because `approve.js` re-derives the action from the plan's
  hash recorded in `audit.jsonl` and refuses a proposal whose hash does not match ("the ledger never grants permission", Phase 3).

## Kill switch

Any one of these halts autonomous work:

- `QA_KILL=1` in the environment of a *new* run.
- A `.qa-halt` file next to `qa-config.json`. The gate checks for it on **every** command, so it stops a run already in flight: writes
  are denied, and the launcher ends the run with the `halted` exit code at the next step boundary.
- A repository variable `QA_HALT=1`, read by the workflow templates as the first step (`${{ vars.QA_HALT }}`; no token or API call needed).
  It stops new jobs. It cannot reach a job already running on a runner, which is why the file exists; cancelling the run in the Actions UI
  is the remaining lever and is documented in the runbook.

A halt writes a `halt` record to the audit log. Clearing the switch does not resume a halted run; the next trigger starts a fresh one.

## The launcher

`scripts/run-autonomous.sh <ticket|nightly|pr> <id>` (bash 3.2 compatible, a thin wrapper like `preflight.sh`; the logic lives in
`scripts/autonomy/launch.js` so it is testable). In order:

1. Export `QA_AUTONOMOUS=1`. Resolve the project's `qa-config.json`. Check the kill switch.
2. `scripts/preflight.sh` (Phase 0), extended to validate the `autonomy` block, check that the ledger directory is writable, and confirm the
   hooks are wired (see the `--bare` note below).
3. `ledger budget-check` (Phase 3): lock, cooldown and the limits. Exit 4 means "may not start" and becomes the launcher's refused code.
4. Run the **code** stages: `orchestrate.js` (run, re-run, classify, plan). **A green run, or one whose failures are all report-only, starts
   no model.** This is the model-routing design's first lever and the launcher is where it is realised.
5. Execute the plan: `act.js` for the steps whose tier is `auto`, `propose.js` for the rest. A model session (`claude -p`) is started only
   for a stage that needs prose, with the cap and allowlist below.
6. `report.js` (Phase 3) for the summary; `ledger budget-record` with what the model sessions reported.

**Every model session** is `claude -p --output-format json --max-budget-usd <b> --allowedTools <explicit list>`, run from the harness root so
the project hooks load. Findings from reading the installed CLI (2.1.294):

- `--max-budget-usd` is documented and is the **hard cap**.
- `--max-turns` is present in the binary but **not listed in `claude --help`**. Slice 4 verifies that it works before the launcher passes
  it; if it does not, the cost cap, the wall-clock deadline (Phase 3) and the explicit allowlist are the caps, and `budget.maxTurns` is
  recorded but not enforced, with the summary saying so ("not measured", Phase 3's wording).
- **`--bare` skips hooks.** The launcher must never pass it, or the tier gate and the production guard silently vanish. Preflight checks the
  hook wiring, and a test asserts the launcher's command line contains no `--bare` and no permission-bypass flag.
- The allowlist names the adapter and script commands a stage needs and nothing else; the gate still decides each external write.

**Exit codes** (proposed; mirrors the ledger's `4` for "may not start"):

| Code | Meaning |
|---|---|
| 0 | the run finished and the suite passed (or nothing needed doing) |
| 1 | the run finished and tests failed (triaged, acted on or proposed per tier) |
| 2 | harness error: bad config, preflight failed, an unexpected crash |
| 3 | halted by the kill switch |
| 4 | refused to start: lock held or cooldown (from `budget-check`) |
| 5 | stopped by a budget (wall clock, cost, turns), with `complete: false` |

## Triggers and CI templates

`templates/ci/` gains three workflows, installed by an extended `/setup-ci`. All keep secrets as **names of environment variables**, never
values, and all start by checking the `QA_HALT` variable.

| Template | Trigger | Notes |
|---|---|---|
| `qa-on-ticket.yml` | GitHub `issues` event labelled `ready-for-qa`; or `repository_dispatch` for other trackers | one `concurrency:` group per ticket, no cancel-in-progress |
| `qa-nightly.yml` | `schedule` | one group per environment; `report.slack` failure-only by default |
| `qa-on-pr.yml` | `pull_request` | **never `pull_request_target`**; a fork's pull request gets no secrets and therefore runs read-only |

- **`concurrency:` groups are the cross-runner lock.** The Phase 3 file lock covers one machine; two runners do not share `.qa-ledger/`.
  The ledger is persisted between runs with the Actions cache or an artifact (Phase 3 said the Phase 4 templates would do this).
- **Untrusted text.** A ticket body, an issue label, a branch name and a `repository_dispatch` payload are attacker-influenced. The templates pass
  them as environment variables and files, never by interpolating `${{ ... }}` into a `run:` line, and a test greps the templates for the
  forbidden shapes. A model session that reads ticket text can be told to do harmful things; the tier gate, the explicit allowlist and the
  adapter contract are what limit what it can do, and the design assumes that text *will* try.
- The tracker token a workflow uses should be scoped to the sandbox project (the Closet token is Issues read/write on one repository);
  `docs/autonomy.md` says so.

## Interactions with what is already built

- **Pinned prose is not edited.** `/run-and-triage`, `/file-bug`, `QA-run-orchestrator` and the triage rubric are hash-pinned; the design
  adds code beside them rather than loosening their wording. If the build finds a pinned line must change, the PR says so and the pins
  are re-written only after the diff is read (the Phase 3 and evidence-capture precedent).
- **Model routing** ([model-routing-design.md](./model-routing-design.md)): the launcher is the place its router runs. Phase 4's launcher
  ships first with the agents' current model settings and a hook point (`launch.js` asks a `chooseModel(stage)` function, default "the
  agent's own"). Router slice 3 then plugs in. Neither blocks the other.
- **Ledger:** gains record types `gate.allow`, `gate.deny`, `proposal`, `approval`, `halt`, all appended to `audit.jsonl`; the record
  schema gets the new types in the same commit, and `report.js` was to get an "Autonomy" section (what was acted on, what was proposed, what
  was denied and why). **Not built**: the audit log has the records, `report.js` does not summarise them yet.
- **Resume guard (Phase 3 follow-up):** autonomous retries after an unknown outcome use it unchanged; `act.js` goes through `once.js` like
  every other writer.

## Build plan

One PR for the phase (as `v2-plan.md` says), built as six commits, each with its tests, each reviewed at the depth its risk earns
([CLAUDE.md](../CLAUDE.md), "delegation and models"): the gate and the publish script are the high-risk slices.

1. **Config and resolver.** `autonomy` block in the schema, `scripts/autonomy/lib/tiers.js` (resolve with tighten-only flags, `dryRun`),
   preflight validation, the example config. No behavior change yet.
2. **The gate.** `hooks/tier-guard.sh`, `hooks/lib/tier-guard.js` (command classifier), the kill switch, the inline-mode boundary,
   `settings.json` wiring, the settings lint, new audit record types.
3. **Proposals and approval.** `propose.js`, `approve.js`, expiry, plan-hash binding.
4. **`act.js` and `publish-heal.js`.** Execute `auto` steps through the adapters with ledger keys; the one narrow push path.
5. **The launcher.** `run-autonomous.sh`, `launch.js`, exit codes, budget wiring, the `--max-turns` check, the fake-`claude` test double.
6. **CI templates and docs.** `templates/ci/*`, the `/setup-ci` extension, `docs/autonomy.md` (tier model, kill switch, runbook),
   `docs/prod-safety.md` (enforce mode and the gate), README "Autonomous mode", `CLAUDE.md` Architecture, `/init` and `/reconfigure`
   learning the block, and the **acceptance scenario** as a CI job.

## Verification

Exit criteria from the parent plan, and how each is shown (all against mocks and a fake `claude`):

| Criterion | Test |
|---|---|
| With every tier `off` the autonomous run can only read | run the launcher against mock trackers with all five tiers `off`; the mock records zero write calls; the gate denied each attempt a scripted fake model makes |
| `propose` produces a proposal and writes nothing remote | same, tiers `propose`; proposal files exist with the exact adapter input; zero write calls |
| `auto` writes and logs | tiers `auto`; one write per fingerprint; a `gate.allow` and an adapter record per write in `audit.jsonl`; a second run adds none |
| The kill switch halts a run mid-flight | start a run, create `.qa-halt` between two steps; the next write is denied and the run exits 3 |
| The acceptance scenario runs green in CI | the scenario from [v2-plan.md](./v2-plan.md): ticket enters Ready for QA, tests generated and posted, suite runs, a seeded product bug is classified, deduplicated and filed, a seeded stale selector is fixed on a branch with a pull request, results posted to the ticket and Slack, flipping the kill switch halts the next run |

Plus what the design promises specifically:

- the gate's classifier: every spelling in a table of write commands (extra spaces, `env X=1 cmd`, a command after `&&`, `$(...)`, quoted
  arguments, a path-qualified binary) classifies as a write; every read and local test command classifies as `none`; an unparseable command is
  denied in an autonomous run and allowed in an interactive one;
- fail-closed: missing config, invalid JSON, unwritable audit log, no `jq`, no `node` each deny with a reason (each its own test);
- a flag can tighten a tier and never loosen it; an absent block resolves to `propose`; `dryRun` turns `auto` into `propose`;
- the gate is a no-op when `QA_AUTONOMOUS` is unset, and the interactive prompts and allow rules are untouched (`settings-lint.bats`);
- `publish-heal.js` refuses a ref outside `refs/heads/qa/`, a default-branch base, a symlinked or `..` ref, and a branch name that is
  shell-unsafe (Phase 2's `x$(...)` finding); the gate denies `git push` and `gh pr create` from any other process;
- an approved proposal runs once, a replay does not, a tampered proposal (changed input or plan hash) is refused, an expired one is refused;
- the launcher's command line has no `--bare` and no permission-bypass flag; hooks are loaded in a launched session (the fake `claude`
  runs a PreToolUse probe);
- a green run and a report-only run start no model session (the fake `claude` is never invoked);
- the templates contain no `pull_request_target`, no `${{ }}` inside a `run:` line from event data, and each starts with the halt check;
- the pinned-prose check still passes with no re-pin, or the PR names each re-pin and why.

Fault injection uses real child processes and real signals, as in Phase 3. **Nothing here is verified against a real tracker or a live
model.** Before any `auto` tier is turned on for real, someone with the token runs `scripts/tracker/smoke.js` against the sandbox tracker.
Only GitHub has been through it so far, and only partly (see the [verification table](./tracker-adapters.md#verification-status));
the other four trackers are mock-verified only, so an `auto` tier on them is a decision to take with that in view.

## Limits (documented now, not fixed)

- **The gate sees commands, not intent.** It cannot tell that an allowed script is being misused; the scripts' own checks and the
  explicit allowlist carry that load.
- **A halt cannot reach into a running runner by variable.** The file switch does; the repository variable only stops new jobs.
- **`--max-turns` may not be enforceable** (see "The launcher"); the cost cap and wall clock are.
- **Locks are per machine; `concurrency:` groups are per workflow.** Two different workflows hitting one environment are not excluded
  unless they share a group name.
- **List lag still exists** on every tracker; only GitHub's is measured (about 8 s). The resume guard is the mitigation, not a cure.
- **Prompt injection through ticket text is reduced, not eliminated.** The design limits what an injected instruction can *do*; it does not
  claim the model cannot be influenced.
- **Phase 4's PR publishing narrows a Phase 2 promise** (see "What each tier covers"). That is a decision to confirm, not a detail.
- **Not verified against real services or a live model**, by decision 2.

## Open questions for review

**All answered 2026-12-03 ("take defaults"): each question was taken as its proposed answer, recorded as decisions 9-15. Questions 5 and 7 did
not carry an explicit "(proposed)" marker in the first draft; they were read as: one `postResults` tier covering both, and yes to the
Closet config once slice 1 lands. The text is kept as asked.**

1. Drop `schemaVersion` in favour of an additive optional block (proposed), or keep the parent plan's `schemaVersion: 2`?
2. Is "10 clean autonomous runs in a row, zero unexpected denials, zero duplicates, zero reverted actions" the right bar to loosen a tier?
3. How should a proposal be approved: the CLI only (proposed for the first cut), or also a command in a ticket or pull request comment
   (which needs a listener and an identity check)?
4. May `healTests=auto` push a `qa/heal-*` branch and open a pull request through `publish-heal.js` (proposed), or should publishing stay
   a human step in v2.0, with `auto` meaning only "the fix is applied on a local branch"?
5. Should `postResults` cover posting the `report.js` comment file, `--slack`, or both, and should they be separate tiers?
6. Trigger hosting: GitHub Actions only, with the native `issues` event for GitHub and a documented dispatch payload for the rest
   (proposed)?
7. Should the Closet pilot config gain the `autonomy` block, with `fileBug=auto`, as soon as slice 1 lands, so the pilot can run the
   acceptance scenario's live half?

## What the build changed

Written as the build goes, below the plan, which is left as it was.

### Slice 1: config and resolver

- `qa-config.schema.json` gains the optional `autonomy` block (`dryRun`, and `actions` with `draftTests`, `postTests`, `postResults`,
  `fileBug`, `healTests`, each `off | propose | auto`, default `propose`). It is additive: no `schemaVersion`, and every existing config
  stays valid.
- `scripts/autonomy/lib/tiers.js` loads and validates the block (`autonomyConfig`), parses `--tier action=tier` flags
  (`parseTierFlags`) and resolves each action (`resolve`): flag over config over the `propose` default, then dry-run. A flag that would
  loosen a tier is a usage error, as the budget flags are. The result carries `configured`, `flagged`, `tier` and `effective` per action, so
  the gate (slice 2) and the proposal writer (slice 3) can say what was asked and what was enforced. The kill switch, which beats all of
  this, is the gate's and is not here.
- `scripts/preflight.sh` validates the block when it is present: a tier outside the three, an unknown action or a non-boolean `dryRun` is a
  NO-GO, and a valid block is printed so a run's log says what it was allowed to do.
- `examples/qa-config.closet.json` carries `autonomy.actions.fileBug: "auto"` (decision 8). Nothing reads the block yet, so this
  changes no behavior until slice 2.
- Tests: `tests/autonomy/tiers.test.js` (run by `tests/autonomy.bats`), which holds the loader and the schema to the same vocabulary, and
  three cases in `tests/preflight.bats`.

### Slice 2: the gate

- `hooks/tier-guard.sh` is the PreToolUse hook, wired in `.claude/settings.json` after `prod-guard.sh`. `hooks/lib/tier-guard.js` is the one reader behind
  it (`classifyCommand`, `decide`, `record`). The hook exits before reading anything unless `QA_AUTONOMOUS=1`.
- **It needs no `jq`.** The design listed `jq` among the things whose absence denies; the reader parses the hook input itself, so `node` is the one
  dependency, and without it the hook denies. A reader that crashes or prints nothing is a denial too.
- **Classification parses words.** A small scanner handles quotes, escapes, separators, redirections (`2>&1` stays one word), `$(...)`, backticks and
  `<(...)` (their text is classified too), `bash -c`, `eval`, and wrappers (`env`, `timeout`, `sudo`, `xargs`, `find -exec`, ...). A here-document, an
  unterminated quote or bracket, a command or script named by a variable, and a shell reading commands from a pipe, a here-string or a file are
  **denied**. `echo "gh issue create"` is one quoted word and not a write.
- **Which commands write:** `cli.js create-test` and `link` (`postTests`), `create-bug` (`fileBug`), `comment` (see next), `post-tests.js` without a
  `--dry-run` of its own, `report.js --slack` (`postResults`), `heal.js --apply` or `--enable` (`healTests`), and `gh issue create` (`fileBug`).
  A harness script is found by a path that ends in its name (after normalising `..`), or by its bare name after a `cd`.
- **`comment` needs both tiers.** `cli.js comment` and `gh issue comment` serve a results comment (`postResults`) and the `comment-existing` step
  (`fileBug`), and a command cannot say which. The gate takes the stricter of the two, which can only err toward blocking.
- **Never allowed at any tier:** `git push`, `gh pr create` and package publishers (`publish`: the push belongs to `publish-heal.js`, which pushes from
  code and so is not seen by this hook), and writes no tier covers (`gh issue close`, `gh api` with a body or another method, `curl -d` or `-X POST`,
  an unknown operation of our own tracker CLI): `NO_TIER`.
- **How a run is told its tiers:** the config, tightened by `QA_TIERS` (`fileBug=off,healTests=propose`; a loosening denies everything) and
  `QA_DRY_RUN=1`, both set by the launcher in slice 5. `QA_CONTEXT_MODE=inline` is the inline boundary (F6): every write is denied. `QA_RUN_ID` names the
  run in the audit records (`gate` when absent).
- **Kill switch:** `QA_KILL=1` or a `.qa-halt` file next to `qa-config.json` (any kind of file, checked on every command) denies every write and
  leaves reads alone, so a run can wind down.
- **Audit:** `gate.allow`, `gate.deny` and `halt` join the ledger's record types (and `schemas/ledger-record.schema.json`). They hold a hash of the
  command and never the command, which can carry a token. An allowed write is recorded before it is allowed; if the record cannot be written the write is
  denied.
- **A lint on `settings.json`:** every `Bash(...)` allow rule is turned into a command and classified, and the set of rules that approve a write without
  a prompt must equal the one the gate covers (today: `gh issue create *`).
- **Found while testing:** the first scanner split `2>&1 gh issue create` at the `&`, so the command looked like `1` and passed. Redirections are now
  kept whole, and the test for it fails if that change is undone.
- **Not done here:** the allow-list for the headless session (slice 5), the proposal text a denial points to (slice 3), `publish-heal.js` (slice 4).
- **Independent review, and what it changed.** A reviewer given only the code and this design tried to get a write past the first version, and found
  eight families of gaps, all fixed with a test for each: (1) wrapper recursion was exponential (24 nested `env` words took 5 seconds, the hook's
  timeout), so launcher starts are now tried flat, nesting is capped and a command costs at most 4000 steps, after which it is denied as too complex;
  (2) the `git` subcommand could hide behind a redirection, a variable, a brace, `-calias.x=...`, `GIT_CONFIG_*` or `git config alias.*`; (3) `gh api` bodies
  glued to `-f`/`-F` and a `-X` anywhere in the command; (4) `curl -d@f` style glued values, remote programs (`ssh`, `scp`, `rsync`, `aws`, `kubectl`,
  `terraform`, ...) and publishers behind global flags; (5) unmodelled launchers (`builtin`, `trap`, `time -p`, `function`, `coproc`, `alias`, `env -S`,
  `su -c`, `watch`, `script`, `flock`, `parallel`, `fish`, ...), fixed by inverting the model: the arguments of any program not known to be inert are looked at
  as commands too, and so is every argument that is itself a command line; (6) harness scripts by case, without `.js`, behind `node --title x`,
  `npx tsx`, `pnpm exec`, `bun`, `deno`, plus `smoke.js --yes` and `orchestrate.js --heal`; (7) shells, `source` and `node` reading a process
  substitution, `/dev/stdin` or `-`; (8) the model editing `qa-config.json` (to raise a tier), `.qa-halt` (to lift the halt) or `.qa-ledger` (to erase the
  audit), now refused for Bash mutators and redirections and for the Write, Edit, MultiEdit and NotebookEdit tools (the hook is wired on both matchers).
- **Limits, stated so nobody leans on them.** The gate reads Bash text and file-tool paths. It does not see what a script or `node -e` / `python -c` does
  inside a process it allowed, so the real boundary is the headless session's short allow-list (slice 5), with this gate behind it. A copy or symlink of a
  harness script under another name (`ln -s scripts/tracker/cli.js x.js`) is not recognised. The protected-name rule is by name, so a rename of the
  file first (`mv`, which is refused) is the only route. Whether the harness treats a hook that times out as blocking was not measured; the work cap
  keeps the gate far inside its 5 seconds.

### Slice 3: proposals and approval

- **`scripts/autonomy/propose.js --plan plan.json [--drafts-dir DIR] [--tier action=tier] [--dry-run]`** writes `<ledger>/proposals/<runId>/<n>.json` for every
  plan step that would write (`file-bug`, `file-regression`, `comment-existing`) whose effective tier is `propose`. `off` proposes nothing; `auto` proposes
  nothing either, because `act.js` (slice 4) does that write and a proposal would be a second way to make it. A dry run turns `auto` into `propose`, so it still shows
  what it would have done. A comment needs `postResults` and `fileBug` both, the same rule the gate applies to `cli.js comment`. It talks to no tracker.
- **The model drafts, code acts.** A plan has no input for a new bug, because the model writes the text. `--drafts-dir` holds one `<fingerprint token>.json` per bug
  (`title`, `body`, optional `priority` and `labels`). The key and the fingerprint marker are put in by code (a draft cannot choose its own key), and a comment's
  input comes from the plan, never from a draft. A bug with no draft, or one the tracker contract refuses, is still proposed, with `input: null` and the reason,
  so a person sees it; approval refuses it (`NO_INPUT`) until a good draft exists and `propose.js` is run again. Running it again replaces pending proposals only.
- **What `approve.js` believes is the audit log, not the file.** `propose.js` writes a `proposal` record (`n`, `op`, `key`, `planHash`, `inputHash`, `expiresAt`) to
  `audit.jsonl` before the file, and `approve.js` refuses: a file with no matching record (`FORGED`, which includes a changed key or operation); an input that no longer
  hashes to the recorded one (`TAMPERED`); a proposal past the expiry **in the record**, so editing the file's date does nothing (`EXPIRED`, recorded as an `approval`
  with decision `expired`); one already rejected or expired (`ALREADY_HANDLED`); and one with no input (`NO_INPUT`). The records hold hashes, never the drafted text.
- **The approval is recorded before the write.** If the record cannot be written, nothing is written. The write is `runOnce` with the plan's own key, so approving
  twice writes once (the second call returns the first result without touching the tracker), and a write that failed leaves the proposal pending: approving again
  retries it, without the tracker check (the report that check would find is the one the first attempt may have made), and without a second `approval` record.
- **The tracker check at approval.** A comment needs its report to still be open (found by a search for the fingerprint token, `open: true`); a new bug needs no open
  report with the token to have appeared since (then the move is a comment, which is a different proposal). Anything else is `STALE`, changes nothing, and says why. A
  report that search cannot find is refused rather than assumed open: the cost is one more triage run, and the alternative is a comment on a closed ticket.
  The check is an injectable function, so the default is tested against the mock and the other cases against a stub.
- **A person, not the model.** `approve.js` refuses to run unless stdin is a terminal (a headless session has none; `QA_AUTONOMOUS` is checked too, but only as a second
  line, because `QA_AUTONOMOUS=0 node ...` switches an env check off), and the gate classifies it as never allowed at any tier (code `APPROVAL`, also under the kill switch). The design's "one-shot approval token the gate recognises" was dropped: a person running the command
  in a terminal needs no token, and a token would be one more thing for the model to look for. `propose.js` is not a write, so a run may use it.
- **Found while building it, and fixed here.** (1) Node's own flags were looked for anywhere in the command, so `node scripts/tracker/cli.js create-bug --stdin --help`
  (or `-h`, `-p`, `--version`) was taken for a node query and allowed. They now count only before the script. This was a bypass of the slice-2 gate for every script, with a
  test for each flag. (2) The gate protected the ledger by the name `.qa-ledger`, but the audit log is now what approvals trust and a project can set `ledger.dir`. The
  folder the config names is protected by where it is (resolved against the working directory) for Bash mutators, redirections and the file tools.
- **New record types:** `proposal` and `approval`, in `TYPES`, in `schemas/ledger-record.schema.json` and in the all-types test sample.
- **Not done here:** approval from a ticket or pull request comment (open question 3: CLI first, as decided); `act.js` for `auto` (slice 4); a way to list pending proposals
  (read `<ledger>/proposals/<runId>/`).
- **Limits.** The audit log and the proposal files are plain files. The gate keeps the model's tools away from them, but a script the model is allowed to run could
  still write to them, so this binding is as strong as the headless allow-list (slice 5) and no stronger; the hashes make a change detectable by a person afterwards.
- **Independent review, and what it changed.** A reviewer given only the code tried to get a write, or an approval, past it. Nine findings, each reproduced and each now
  fixed with a test: (1) `approve.js` was reachable through a glob (`appro?e.js`), a brace, or a copy of the script, and its env check was one `QA_AUTONOMOUS=0` from off:
  a glob or brace in a script name is now denied as unresolved, copying or moving a harness script is refused, and approval needs a real terminal; (2) an approval was matched
  by run and number only, so a re-propose after a failed write could change what a later approval wrote, with no expiry and no check: decisions are now bound to the input hash,
  `propose.js` leaves any proposal a person has decided on alone, and approval needs `--confirm` with the start of the input hash `propose.js` printed, so what is approved is what
  was shown even if the file was replaced in between; (3) the ledger protection could be sidestepped with `&>>`, `>|`, `<>`, `dd of=`, `$PWD`, a `cd` first, a glob, `find -delete`,
  upper case on a case-insensitive disk, or a symlink: redirections are read in every spelling, `KEY=path` words are read by value, a mutator given a variable, a glob or a path
  after `cd` is denied as unresolved (`UNRESOLVED_PATH`), `find -delete` is denied, paths are compared without case and through symlinks, and the harness's own gate code
  (`scripts/autonomy/`, `hooks/tier-guard.*`, `.claude/settings*.json`) is closed to the file tools; (4) a draft could carry another failure's key, tag or fingerprint
  and make that failure's bug a duplicate that was never filed: refused at propose time; (5) a reject and an approve could race and still write: the decision is recorded under
  a lock on the proposal after looking again, so whichever lands first stands; (6) expiry used the first record for the same content, not the latest; (7) `--reject` on an
  approved proposal reported the approval again; (8) a plan step named `constructor` crashed `propose.js` after it had written earlier proposals: steps are looked up as own
  properties and the whole plan is checked before the first write; (9) a `ledger.dir` of `.`, `..` or `/` made every write a denial: such a folder is not treated as the ledger.
- **Costs of that, stated.** A mutator (`rm`, `mv`, `cp`, `touch`, ...) given a variable, a glob or a path after `cd` is now denied in an autonomous run, so cleanup is written out in full.
  `ln -s` followed by a path through the new link is still not followed (the link does not exist when the command is checked). `node -e` and a library call to `approve()` are
  outside what the gate reads, as the slice 2 limits already say; the terminal check and the hash are what a model without a terminal is stopped by.

### Slice 4: `act.js` and `publish-heal.js`

- **A shared self-check, `scripts/autonomy/lib/may-write.js`.** The gate cannot see inside a script it has allowed, so a script that writes asks the gate's questions itself,
  in the gate's order: the kill switch (looked at again before every write, so a `.qa-halt` that appears mid-run stops the next one and is recorded as a `halt`), the inline
  boundary (`QA_CONTEXT_MODE` other than `config` writes nothing), then the tier (config, tightened by `--tier` and `QA_TIERS`, and by `--dry-run` and `QA_DRY_RUN`; the
  stricter of a flag and the environment wins; a loosening is a usage error, and a missing config is `NO_CONFIG`). Only `auto` writes. The gate's `haltSource` is the one
  implementation of the kill switch, imported rather than copied.
- **`act.js --plan plan.json [--drafts-dir DIR]`** runs the plan steps that write, at `auto` only, through `runOnce` (so once per ledger key, and a second run reports
  `deduplicated`). A comment needs `postResults` and `fileBug` both. `propose` and `off` steps are skipped and say which tier held them. Before each write the allowance is
  on the audit log as a `gate.allow` record (program `act.js`), and if that record cannot be written the step fails with `AUDIT` and writes nothing. One step failing does not
  stop the others; a halt stops all that remain. Exit 0 / 1 (a step failed) / 2 (usage) / 3 (halted).
- **A plan is input, and act.js does not take it on trust.** A step whose comment is not for the report the plan found, whose key is not `fp-<fingerprint>-<run>[-comment]`,
  or whose marker is for another token, is refused (`PLAN`) and nothing is written for it. Bug text still comes from drafts, with the same rules as `propose.js` (the key and the
  fingerprint marker are added by code, a draft cannot carry another failure's marker). What it cannot know is whether `plan.json` was edited after `plan.js` wrote it with a
  consistent but different target; the launcher (slice 5) runs `plan.js` and `act.js` in one process chain, and the model's file tools cannot reach the plan's folder to write
  a plan there only if the launcher keeps it somewhere they are denied. Stated here so nobody assumes more.
- **`publish-heal.js --branch qa/heal-...`** is the one code path that pushes. It publishes only a branch the ledger says `heal.js` kept (`heal.end` with outcome `kept`), and
  refuses, each with a code and a test: a name that is not `qa/` plus plain names (`BAD_BRANCH`: shell syntax, options, `..`, `//`, patterns, `.lock`, full ref names, upper
  case, over 100 characters); a remote that is not a plain name of this repository's (`BAD_REMOTE`); a base that is not a plain branch name (`BAD_BASE`); a tag or remote-only
  ref (`NO_SUCH_BRANCH`); a ref that is a symlink or under one (`BAD_REF`); a branch the ledger does not know (`NOT_A_HEAL`); a repository whose default branch cannot be found
  (`NO_DEFAULT_BRANCH`); and a branch with nothing beyond the default branch (`NOTHING_TO_PUBLISH`). The push names exactly one ref (`refs/heads/<b>:refs/heads/<b>`) and has
  no force, so a non-fast-forward is `PUSH_FAILED` and the remote is untouched. The pull request is opened by `gh pr create --base <default> --head <b>` with a body built by code
  from the branch's commit subjects; a failure after the push is `PR_FAILED` with `pushed: true`, and running it again finds the open pull request and does not open a second.
  `--preview` checks everything and writes nothing, at any tier. Runs only at `healTests=auto`.
- **What "a heal kept" means (review finding, reproduced).** A kept heal is a commit in a repository, not a branch name. `heal.js` now records `commit` (the tip it left the branch at) and `root`
  (the real top-level path of the repository) in `heal.end`; `publish-heal.js` publishes only when the branch's tip equals a kept record's commit and the repository is that root, and it pushes
  `<commit>:refs/heads/<branch>`, so a commit added afterwards, a branch deleted and made again, a different `--cwd`, or a kept record from before this was recorded (no commit) is `NOT_A_HEAL`.
- **The push is made by git, and git reads configuration.** The script runs git with every `GIT_*` variable removed from the environment, with `core.hooksPath=/dev/null`, `push.followTags=false`,
  `--no-verify --no-follow-tags --no-recurse-submodules`, and refuses (`RISKY_GIT_CONFIG`) a repository whose local config sets a push url or refspec, `url.*`, `push.*`, `include.*`, `core.hooksPath`,
  `core.sshCommand`, `credential.*`, `http.*` and the like, or whose push url differs from its fetch url. The reviewer reproduced a push that also sent a tag, one that went to a different
  repository, and a `pre-push` hook that force-pushed the default branch; each is now a test. A person's own global git settings are theirs and are not refused.
- **The gate, in step:** `GIT_CONFIG_*` anywhere among a command's leading assignments is denied (it was the first word only); `git config` or `git -c` for those push settings, and `git remote
  set-url|add|rename|remove`, are denied unless the command only reads; the kill switch looks in every place a halt file may be (next to the config in use, the project, and where the command runs),
  so `--config` elsewhere cannot step around it. The script's own checks are the boundary; these are the gate catching it earlier.
- **One reading of the design, flagged.** The design says the script refuses "any base branch that is the repository's default". A pull request based on the default branch is
  what a heal is for, and opening one merges nothing, so this is read as: the **pushed ref** may never be the default branch (it must be under `qa/`, and it is compared with the
  default as well). A person reviews and merges. If the intent was a different base for every heal pull request, `--base` already allows it.
- **The gate:** `act.js` is a write governed by `postResults` and `fileBug`; `publish-heal.js` is a write governed by `healTests` unless it is only previewing. Both appear in the
  gate's script table in every spelling the classifier knows, so the gate and the script's own check ask the same tiers. The gate's own `git push` and `gh pr create` denials
  stand: it never allows them from a command, only this script's internal calls make them.
- **Limits.** `publish-heal.js` publishes what the ledger says a heal kept; the ledger is a plain file, protected from the model's tools by the slice 2 and 3 rules but not from
  a script the model could run. A commit added to a heal branch after `heal.js` kept it is not published (the ledger holds the kept commit); the pull request is still where a person reads what was changed.
  Nothing here has run against a real GitHub: `gh` is a fake in the tests, git is real against a local bare remote.

### Slice 5: the launcher (`run-autonomous.sh`, `launch.js`) and the headless session

- **Where the logic is.** `scripts/run-autonomous.sh <ticket ID | pr N | nightly> [--config P] [--tier a=t] [--dry-run] [--skip-network] [-- orchestrate flags]` is a thin wrapper: it sets
  `QA_AUTONOMOUS=1` and `QA_CONTEXT_MODE=config` (whatever the caller's environment said) and runs `scripts/autonomy/launch.js`. `launch(...)` takes an injected `exec`, so a test sees
  every child process, its arguments and its environment, and no test starts a real one.
- **The order.** The kill switch; the project's config and ledger (a run with no ledger cannot tell a repeat from a new write: exit 2); `preflight.sh`; `ledger budget-check` (a lock or a
  cooldown: exit 4); `orchestrate.js` (**code**: a green run, or a run with nothing to plan, starts no model); one model session if a step needs words; `act.js` for the steps at `auto`, then
  `propose.js` for those at `propose` (each only if there is something for it); `publish-heal.js` for a kept heal at `healTests=auto`; `report.js`; `ledger budget-record`. The kill switch is
  looked at again before every stage that can write. A `HALTED` stage ends the run with exit 3, and the spend is still recorded.
- **What each child is given.** `QA_AUTONOMOUS=1`, `QA_CONTEXT_MODE=config`, `QA_RUN_ID`, and the tiers this run was asked for as `QA_TIERS` (flags merged with the caller's, stricter wins) and
  `QA_DRY_RUN`, so every script resolves the same tiers the launcher did. `QA_SLACK_WEBHOOK` is given to `report.js` alone, and only when it is to post. Self-heal (`--heal`) is asked for only at
  `healTests=auto`; otherwise `--no-heal`. A launcher-owned flag (`--heal`, `--run-id`, `--ticket`, `--config`, `--ledger-dir`, `--no-plan`, `--out`) cannot be smuggled in with the run flags.
- **The headless session is stricter than the design said.** The design called for an explicit, short allow-list. It is **no tools at all** (`--tools ""`), plus `--disable-slash-commands`,
  `--strict-mcp-config`, `--no-session-persistence`, a `--max-budget-usd` that is always set (the project's `budget.maxCostUsd`, or $1 when it set none: there is no uncapped session), and
  `--json-schema`. The session is shown the failures (as text, marked untrusted, capped in size and stripped of control characters) and answers with JSON drafts; **code** writes each draft to
  `<out>/drafts/<token>.json` after checking it (only a token it was asked about, once, a title and body of sane size, only the fields a draft may carry). So a failure text that tells the model to
  do something has nothing to do it with, and nothing in this stage depends on a hook being loaded.
- **Why that, and not an allow-list: two findings from the installed CLI (2.1.294).** (1) In a workspace the CLI has not trusted, headless mode prints "Ignoring N permissions.allow entries from
  .claude/settings.json" and may not load the project's hooks either; a design that needed an allow-list or the gate inside the model's session would pass an interactive trial and be wrong in CI.
  (2) `--bare` skips hooks. `buildClaudeArgs` never builds it, `assertSafeArgs` refuses it, any flag that skips permission checks, `--allowedTools`, and a session that has not had its tools taken away,
  and a bats test greps the launcher and wrapper for all of them. The tier gate, the production guard and the preflight wiring check remain, for the commands a person's own session runs.
- **`--max-turns` is not verified and is not passed.** It could not be tried from the session that built this: the CLI's login had expired ("Failed to authenticate"), so no model call was made and
  nothing was spent. `buildClaudeArgs` passes it only when told it was verified (`turnsVerified`); until then the cost cap, the wall-clock budget (Phase 3) and the empty tool set are the caps, and
  `budget.maxTurns` is recorded and not enforced. **To do before the first real `auto` run:** one live session to confirm `--max-turns`, `--tools ""`, `--json-schema` and that the result carries
  `structured_output` (the parser also accepts the answer as JSON text in `result`).
- **Exit codes:** 0 passed or nothing to do; 1 tests failed (triaged, acted on or proposed per tier); 2 harness error (preflight, a bad flag, no ledger, `act.js` or `propose.js` could not run);
  3 halted; 4 refused to start; 5 stopped by a budget (a wall clock, or the session's cost cap), with `complete: false`. A failed step inside `act.js`, or a refusal by `publish-heal.js`, is a warning
  in the output, not a harness error: the run still reports.
- **The gate:** `launch.js` and `run-autonomous.sh` are denied to a model session (`LAUNCHER`), in every spelling the classifier knows (`node`, `bash`, `sh`, direct, after a `cd`, inside `bash -c`), at every
  tier: a model that could start a run could choose its own tiers, or start one that outlives a halt. Reading the file is not running it.
- **Preflight** (autonomous runs only) now checks that the production guard and the tier gate are wired for Bash, and the tier gate for file writes, in `.claude/settings.json`, that the hook files
  exist, and that the ledger directory is writable.
- **Not in this slice, and said plainly:** posting the run summary to the **ticket** at `postResults=auto` (Slack is wired, through `report.js --slack-only-failures`); the `chooseModel(stage)` hook
  exists and returns nothing, so the agents' current models are used (the model-routing design plugs in there); real CI triggers (slice 6). Nothing was run against a real tracker, GitHub, or `claude`.

**What the slice 5 review changed (an independent read, every item reproduced before it was fixed).**

- The gate also denies `source`/`.` of a launch script, and any glob in a shell's operands (`bash scripts/run-aut*.sh`): the file that would run cannot be read from the command.
- Preflight's wiring check is exact: the tool is a member of the matcher (not a substring), the hook is `type: command` with no `if`, the command is the shipped `bash "$CLAUDE_PROJECT_DIR/hooks/<name>.sh"`, and `disableAllHooks` is NO-GO. `echo tier-guard.sh`, a trailing `|| true`, a `.bak` file and a `BashOutput` matcher no longer count as wired.
- A model's draft is dropped if it carries another failure's fingerprint token (plan.js decides "a bug already exists" by finding a token in its text), any `qa-harness-` marker, an image or fetching markup, or an `@everyone`/`@channel`/`@here` mention; a title has its control characters removed. The answer is parsed without a regex and not at all above 200 KB.
- A halt seen before the report ends the run as exit 3 (it had been a pass-shaped exit 1); the plan must be this run's own; the drafts folder is made fresh for every run (a stale draft, or a link planted where the folder goes, is never read); a heal is published from orchestrate's `--cwd`, only after a complete run (orchestrate exit 0), and never from a branch with `..` in it.
- The model session gets a short environment: its login and proxy settings and the run's own `QA_*`, no tracker token, cloud key (unless it is told to use that cloud) or webhook.
- `assertSafeArgs` refuses a second `--tools`, `--tools=...`, `--AllowedTools` in any case, and the flags that widen reach (`--settings`, `--mcp-config`, `--add-dir`, `--setting-sources`, `--plugin-dir`, `--agents`); a cost cap above $1000 is refused. `QA_DRY_RUN` accepts `1/true/yes/on` (it can only tighten).
- **Left as is, on purpose:** the gate matches `launch.js` and `run-autonomous.sh` by file name anywhere, so a different project's `launch.js` run by a model is also denied (a false deny, never a false allow); `node -e "require('launch.js')"` and `make`/`npm run` wrappers are the same class as the gate's existing `node -e` limit, documented in slice 2.

### Slice 6: CI templates, the docs, and the acceptance scenario

- **`templates/ci/`:** `qa-nightly.yml`, `qa-on-ticket.yml`, `qa-on-pr.yml`, installed by `/setup-ci` (GitHub Actions only; GitLab and Bitbucket are not offered). Every one starts with a
  **Halt check** step that reads the `QA_HALT` repository variable through an environment variable, and every later step waits on its result. Event data (a ticket id, a pull request
  number, a dispatch payload) and secrets reach commands only through `env:`, never inside a `run:` line; `tests/autonomy/templates.test.js` scans every `run:` value (one-liners, literal and folded blocks) for `${{`, parses the YAML for secret scope and the fork comparison, and **runs** the shell steps
  (the halt check, the harness-pin check, the git preparation, the exit-code handling) under bash; eleven mutations of the templates were each caught. No `pull_request_target`. Permissions are named: `contents: read` for the pull-request workflow; `contents: write` and `pull-requests: write`
  (only what publishing a heal branch needs) for the other two. The pull-request workflow is **read-only by default** (`--dry-run`, `--tier healTests=off`) and splits fork from
  same-repository pull requests: a fork gets no secret and runs the tests only. Concurrency: one group per ticket (an unrelated label gets its own, because GitHub cancels a *pending* run when a newer one joins its group) and one constant group for the nightly run, never
  cancelling a run in flight; the pull-request group does cancel (it writes nothing). The design said "one group per environment" for the nightly run; one repository has one nightly workflow, so it is
  one group. The ledger is kept between runs with `actions/cache/restore` and `actions/cache/save` (`if: always()`, a key per run, the newest restored, one prefix for all three kinds): a plain
  cache step saves only when the job succeeds, which loses exactly the runs that found failures. Exit 3 (halted) and 4 (refused) end the job green with a
  notice; any other non-zero exit fails it.
- **The acceptance scenario (`tests/autonomy/acceptance.test.js`)** runs the real launcher, the real `preflight.sh`, the ledger CLI, `orchestrate.js` (its plan step searching the tracker mock),
  `act.js`, `propose.js`, `publish-heal.js` (real git against a local bare remote) and `report.js`, in one process, with a scripted test result, a fake `claude` that answers with drafts, a fake
  `gh`, a fake Slack fetch and the GitHub mock. It shows: every tier `off` writes, pushes and posts nothing and starts no model; `propose` writes proposals and nothing remote; `auto` files one
  bug with the harness marker, pushes the heal branch and opens one pull request without touching the default branch, posts once to Slack, and a second run adds none of them; a green run starts
  no model; the kill switch stops a new run, and stops a run in flight between the model session and the first write. Mutation checks: disabling the halt check fails it; forcing the heal tier
  to `auto` in the launcher alone does not, because `publish-heal.js` refuses at the wrong tier by itself (two layers hold that line, and `launch.test.js` covers the launcher's).
- **What the scenario does not do:** run `heal.js` (its kept result is seeded in the ledger; heal has its own tests against real projects), draft or post test cases (the launcher has no stage for
  `draftTests` or `postTests` yet, though the gate governs them), post the summary to the **ticket** (Slack only), or talk to anything real. The v2 plan's wording, "results posted to the
  ticket and Slack", is met for Slack only.
- **A bug the scenario found in slice 5:** the launcher read the plan path orchestrate reported against its own working directory, not the directory orchestrate ran in. It now resolves it
  against the child's `cwd` (regression test in `launch.test.js`).
- **Docs and skills:** `docs/autonomy.md` (operator's guide: tiers, running, approving, CI, kill switch, the first live run, limits); `docs/prod-safety.md` (the tier gate is a second question beside the
  five layers); README "Autonomous Mode"; `CLAUDE.md` (an Autonomous mode paragraph, the `tier-guard.sh` hook row, the docs row); `/setup-ci` (an autonomous section that copies the templates and
  never edits the halt check, the concurrency group, the permissions or a `run:` line); `/reconfigure` (a seventh item, one action to `auto` at a time and only after the proposals have been read);
  `/init` (writes no `autonomy` block, and says so). No hash-pinned prose was edited, so there is no re-pin.

**What the slice 6 review changed (an independent read; each item reproduced or quoted).**

- **A heal could never be published from CI as first written.** `actions/checkout` creates no `origin/HEAD` (`publish-heal.js` needs it), its default persisted credential is a local `http.*.extraheader`
  that `publish-heal.js` rightly refuses, and `heal.js` commits with no author on a bare runner. The acceptance scenario had hidden all three (it sets the head, an author and no credential). The templates now
  check out without persisting credentials and run a "Prepare git" step: an author, `origin/HEAD` from the event's default branch, and the job token as a *global* extraheader (the refusal reads only the
  repository's own config). The step is run for real in `templates.test.js`, and `publish-heal.test.js` pins that a global credential is accepted and a local one refused. **Still unproven on a real runner.**
- The pull-request workflow failed preflight for any GitHub tracker (`gh auth status` with no `GH_TOKEN`): it now has the read-only job token in that step.
- Proposals could not be read from a CI run (only `qa-results/` and the audit log were uploaded): `.qa-ledger/proposals/` is uploaded too, and the approval route is written down.
- The ledger was saved only on success; any label could cancel a waiting `ready-for-qa` run; secrets and the write token sat in the environment of `npm ci`; an empty or branch `QA_HARNESS_REF` ran the harness's
  default branch with the secrets; the CLI version was unpinned; `head.repo.fork == false` coerces a deleted fork to "same repository". All fixed as described above, each with a test that fails without it.
- The template tests had blind spots the reviewer reproduced (a deleted `exit 0` in the halt check, `QA_PROCEED=0`, a swapped fork condition, a job-level secret, a github-script step, an expression in a
  `with:`); they are covered now. The acceptance scenario now uses git with no developer config, cleans up its temp directories, compares the proposal's exact adapter input, checks the filing's audit record,
  and runs a ticket-kind scenario with its cooldown.
- **Exit criteria that no test covers** (the design's Verification table, against what was built): a scripted model's attempted writes being denied by the gate, and hooks loading in a launched session (both
  superseded when slice 5 made the model session tool-less; the gate and the preflight wiring check remain for a person's own session); posting generated tests to a ticket (the launcher has no such stage);
  posting results to the **ticket**; `heal.js` producing the heal inside the scenario (seeded); a `pr`-kind run end to end; and the templates on real GitHub Actions.
- The acceptance scenario cannot show that `act.js` alone, with its own checks removed, would fail at `propose` (the launcher is a third layer): `act.test.js` and `tiers.test.js` hold those layers one by one.

**A second independent read of those fixes** found these, each fixed: the approval command in the guide used `--ledger-dir`, which `approve.js` refuses when the config names a ledger (it now says to extract the
artifact into the configured folder, and which run id to use); `upload-artifact` skips hidden files by default, so the proposals and audit log would not have been uploaded (`include-hidden-files: true`, a test); the
harness-pin check matched per line, so a value with a newline in it passed (bash's own anchored match now, with tests); the same-repository condition is compared as exact text; Dependabot pull requests, which get no
secrets, now take the tests-only path; a re-run of a workflow could not save its ledger because the key repeated (the attempt number is in the key); a run started by hand from another branch had no
`origin/<default>` for publish-heal (it is fetched); the acceptance scenario leaked the developer's global git config into publish-heal's own git calls, and did not assert that the second ticket run was refused for
the cooldown. The pull-request workflow keeps no ledger, so it has no cooldown: stated in the guide. Test mutations that survived the first rewrite (removed `persist-credentials`, `add-mask`, `include-hidden-files`, the
token input, the retention, a wrong header, an unpinned CLI, a branch-pinned action, a job-level token, step order) are each caught now. The one that cannot be seen on a Mac (GNU `base64` wrapping at 76 columns) is held
by a text check on the step instead of a behavioural one.

**What the whole-phase review changed.** The launcher passed `--dry-run` and `--tier` to no stage but its own, so a dry run over an `auto` config made `act.js` skip the step and `propose.js` (which reads
its own flags and the config) write nothing: safe, but the proposals a dry run is for were lost. They are forwarded now, and a scenario runs the real scripts to show it. The launcher also forced `--heal` at
`healTests=auto`, which overrode a project's `triage.selfHeal.enabled`; it now only ever turns healing off, as the schema and this design say. A halt now wins over a config that cannot be read (exit 3, not 2).
The guide no longer claims an "Autonomy" report section or a draftTests stage, and states what `propose` really records, that the launcher needs a `ledger` block, and which scripts only the hook protects.
A test that restored the environment after itself only removed keys it had added (it left `GIT_*` variables overwritten for the rest of its file) is fixed.

**Departures from the v2-plan outline, for the PR description:** `--max-turns` is not passed (a cost cap and a wall clock bound the session); the model session has **no tools** instead of an allowlist; approval is by
`approve.js` in a terminal, not by a comment on the ticket, a pull request or Slack; there is no `schemaVersion` bump (an absent block means `propose`); the `qa-on-ticket` workflow also starts on the GitHub
`issues` labelled event, not only on a dispatch; `examples/qa-config.closet.json` ships `fileBug: auto` for the sandbox pilot (decision 8), while the guide says not to go to `auto` before a first live run.
