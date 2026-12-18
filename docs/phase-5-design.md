# Phase 5 design: quarantine, change-driven coverage and exploratory testing

Status: **planned, not built.** This document is the plan, written and reviewed *before* the code, so that anyone can see what was
intended and compare it with what shipped. When the build changes the design, a "What the build changed" section is added at the bottom
(as in [phase-4-design.md](./phase-4-design.md)); the plan above it is not rewritten.

Parent plan: [v2-plan.md](./v2-plan.md), "Phase 5". Phases 0-4 are on `main` (Phase 4 merged 2026-12-11 as PR #29). Written 2026-12-11.
The owner answered the eleven open questions at the end on 2026-12-11; the answers are decisions 10-20 below. Code starts only after this
merges and the owner says go.

## Decisions already made

| # | Decision | Answer |
|---|---|---|
| 1 | How v2 is documented | One design doc per phase, merged to `main` before the phase's code. This is that doc for Phase 5. |
| 2 | Verification of the build | **Mocks only**, as in Phases 1-4: the build is verified against in-process mocks, synthetic hook payloads and a fake `claude`. Nothing in this phase can be verified against a live model by the build itself; the live checks are *gates before anything is turned on*, outside the build (see "Gates before anything is turned on"). |
| 3 | Autonomy is configuration, enforced by a hook | Per-action tiers `off \| propose \| auto`, enforced by a hook, **not** by prompt wording. New capability extends the tier table; it does not bypass it. |
| 4 | Fail closed | An unattended run that cannot read its policy does nothing remote. |
| 5 | New capability is off until opted into | An interactive session, and a project that does not opt in, sees no change. |
| 6 | Exploratory findings can only *propose* bugs at first | From the parent plan: "it can only *propose* bugs initially". Made concrete below as a cap in code, not a default. |
| 7 | Phase 5 is gated on Phase 4's acceptance scenario | **Met:** the scenario is merged and green against mocks (468 tests, PR #29). |
| 8 | Loosening a tier | 10 autonomous runs in a row with zero unexpected denials, zero duplicates and zero reverted actions (Phase 4, decision 12). Phase 5 reuses that bar for "N clean runs" rather than inventing a second one. |
| 9 | Pilot | `jgifford78/Closet`, a sandbox. Nothing in Phase 5 is turned on for a real team before it has run there. |
| 10 | Scope (open question 1) | One PR for all three parts; exploratory testing is built but off by default. |
| 11 | Quarantine storage (Q2) | A committed `qa-quarantine.json`, changed only by pull request. |
| 12 | Quarantine numbers (Q3) | **The conservative set, not the first proposal:** `minRate` 0.3 over `minRuns` 20; cap 5% of the suite or 3 tests, whichever is smaller; lifted after 20 clean runs. `consistentFailRuns` stays 3. All tunable per project. |
| 13 | Quarantine switch (Q4) | A sixth tier, `quarantine`, default `propose`. |
| 14 | Browser server (Q5) | The Playwright MCP server (allowlist in `explore.tools`); it must offer an origin lock or be fronted by a proxy, or the stage does not run. |
| 15 | Exploratory mode (Q6) | `observe` by default; `interact` is opt-in and only against declared disposable data. |
| 16 | Exploratory trigger (Q7) | Weekly plus manual dispatch only; never on a pull request or a ticket. |
| 17 | Exploratory findings (Q8) | Always proposals, even under `fileBug=auto`; no setting changes this in Phase 5. |
| 18 | Change-driven coverage (Q9) | Report only in the PR workflow, with an optional `draftTests` feed; no new tier. |
| 19 | Authentication (Q10) | Unauthenticated pages, or an owner-supplied storage-state file; no agent-driven login. |
| 20 | Pilot order (Q11) | Run the exploratory session by hand on Closet first, then decide whether a scheduled run is worth wiring. |

## What the earlier phases hand over, and what is not true yet

Checked against `main` at `4c598f2` and the installed CLI (2.1.294) before writing this, so the design does not rest on memory:

- **Flake rates exist and are report-only.** `scripts/ledger/lib/views.js` `flakeRates` counts a flip (a pass and a fail of one test in
  different phases of one run, or the runner's own "flaky" mark) over a test's last N *completed* runs. Its own comment reads "Report-only:
  quarantine is Phase 5." Nothing reads the result to change behaviour.
- **The ledger is not a durable store.** It is gitignored (`.qa-ledger/`), and in CI it is a cache restored by key prefix and saved with
  `if: always()` (Phase 4, `qa-nightly.yml`). A cache can be evicted. Anything that must survive, and be reviewed, cannot live only there.
- **The model session today has no tools.** Phase 4's launcher runs `claude -p --tools ""` and validates JSON drafts in code. Exploratory
  testing needs a browser, so it is the first thing in v2 that gives a model tools. That is the largest risk in this phase.
- **No hook sees an MCP tool call.** `.claude/settings.json` registers `prod-guard.sh` and `tier-guard.sh` on the `Bash` matcher and
  `env-detector.sh` / `tier-guard.sh` on `Write|Edit|MultiEdit(|NotebookEdit)`. `prod-guard.sh` reads `tool_input.command` and nothing
  else. A browser tool from an MCP server (a navigate call carrying a URL) therefore passes through **no production check at all** today.
  This is the single most important fact for the exploratory design.
- **CLI flags that exist** (in `claude --help`): `--allowedTools`, `--disallowedTools`, `--tools`, `--mcp-config`, `--strict-mcp-config`,
  `--max-budget-usd`, `--permission-mode`. `--max-turns` is still not in `--help` (Phase 4 did not pass it; that has not changed).
- **`/catchup-e2e` is a skill** (`.claude/skills/catchup-e2e.md`) and `/generate-regression-pack` is a command; both are interactive
  prose for a person, and neither is something an unattended run may execute (Phase 4's "code acts, the model drafts").
- **Pinned prose** (`/run-and-triage`, `/file-bug`, the orchestrator agent, the triage rubric) needs a human read to change. This design
  does not propose editing any of it; every new behaviour lands in scripts or new files. If a slice finds it must, it says so in its PR.
- **Nothing has run on real Actions, a real tracker or a live `claude`.** Phase 4 ended with that list. Phase 5 inherits it: see "Gates
  before anything is turned on".

## What this phase is for

| Left open by | What closes it here |
|---|---|
| Phase 3: flake rates are computed and nothing acts on them | a quarantine policy that turns a persistent flake into a reviewed, reversible change |
| Phase 4: a green nightly run says the *existing* tests pass, not that the changed code is tested | a change-driven impact report: diff -> affected modules -> missing or stale tests |
| Everything so far runs written tests | an exploratory agent that looks for what nobody wrote a test for, and can only propose |
| Phase 4: the gate and the production guard see Bash and file writes | the same two checks on the browser tools an exploratory session uses |

Not in this phase: headless Jira, a webhook relay, replacing a team's test runner, and any claim of a coverage *percentage* (the impact
report is a static heuristic; it names gaps, it does not measure coverage).

## Three parts, built in this order

The parts are independent, ordered by how much they can hurt:

1. **Quarantine** (deterministic, no model). Smallest blast radius; closes the flake loop Phase 3 opened.
2. **Change-driven coverage** (deterministic analysis, optional model drafting through the existing `draftTests` tier).
3. **Exploratory testing** (a model with tools). Built last, off by default, and the only part that needs a live smoke before it is turned on.

## Part 1: quarantine

### What "quarantined" means

A quarantined test **still runs**, and its result is still recorded, but its failure does not fail the run, does not become a `file-bug`
step, and does not trigger a heal. Skipping it would be simpler and wrong: a skipped test produces no evidence, so it could never earn its
way back. Running it and discounting it keeps the evidence flowing, and makes "auto-unquarantine after N clean runs" computable.

### Where the list lives

A committed file, `qa-quarantine.json`, at the project root (next to `qa-config.json`; the path is `triage.quarantine.file`). Not the ledger.

- It is the one place a person can read, review and revert the policy, and it is what a reviewer sees in a pull request.
- The ledger is a gitignored cache in CI, so using it as the source of truth would let an evicted cache silently un-quarantine
  everything, or a stale one quarantine tests that were fixed.
- Each entry: `{ "spec", "name", "since", "reason", "evidence": { "runs", "flips", "rate", "window" }, "by": "policy" | "<person>" }`.

The ledger still records the *events* (a proposed, applied or lifted quarantine, with the numbers that justified it) so the audit trail and
the "reverted by a person" signal (decision 8) can be computed.

### The policy (pure, deterministic, unit-testable)

**The policy runs only when `triage.quarantine` is present in `qa-config.json`.** With no such block it does not run at all (decision 5: a
project that does not opt in sees no change); the `propose` default of the new action only decides what happens to a proposal once the policy
is on. A new `scripts/quarantine/policy.js`, reading `flakeRates` and the quarantine file, returns **proposed changes**, never applies them:

| Rule | Default | Why |
|---|---|---|
| Quarantine a test when its flip rate is at least `minRate` over at least `minRuns` completed runs | `minRate` 0.3, `minRuns` 20 (decision 12) | A flake that flips about one run in three is costing real triage; fewer than twenty runs is noise. |
| Never quarantine a test that is *consistently* failing | a test with no pass in any phase for its last `consistentFailRuns` (3) runs is a regression, not a flake | The whole point of the classifier is to tell these apart; quarantine must not hide a real break. |
| Cap the quarantined set | at most `maxFraction` (5%) of the suite or `maxTests` (3), whichever is smaller | A wave of "flakes" after a deploy is a regression wave. Over the cap, quarantine proposes nothing and reports why. |
| Ignore runs that failed for environment reasons | runs whose triage said `environment` for that test are not counted as flips | An outage must not quarantine half the suite. |
| Lift a quarantine after `cleanRuns` clean completed runs | 20 consecutive runs with no flip and no failure | Deliberately stricter than decision 8's 10 (decision 12): a quarantined test has to earn its way back. |
| Re-surface a quarantined test that fails consistently | `consistentFailRuns` (3) in a row with no pass anywhere | A quarantined test that is now simply broken must stop being discounted. |

Every proposed change carries its evidence (the runs counted and the flips found), so a reviewer can disagree with it.

**What the policy can and cannot read today** (checked in `scripts/ledger/lib/views.js` and `ledger.js`): `flakeRates` returns only counts per
test, and a `test.result` event carries no triage class. So slice 1 adds (a) a new view over the raw events that returns, per test, each
run's phases and outcomes, and (b) one new event, `test.verdict { spec, name, class }`, written by `orchestrate.js` beside the `test.result` records it already writes, which is
what the "environment" exclusion and the "last three runs" rule read. The flake definition stays the existing, intra-run one (a pass and a fail
of one test in different phases of one run, or the runner's own mark). A test that fails in both phases of a run and passes in the next is
**not** counted as a flip: that is indistinguishable from a fix, and the consistent-failure rule handles it. Lifting a quarantine counts clean
runs from the ledger; if the cache was evicted the count restarts, which errs toward keeping a test quarantined longer.

### How a change is applied: a new tier, `quarantine`

`autonomy.actions` gains a sixth action, `quarantine`, with the same `off | propose | auto` meaning as the others:

- `off` -- the policy is not run.
- `propose` (the default when `autonomy` is absent, as for every action) -- the proposal is written to `.qa-ledger/proposals/` and
  shown in the run report; a person approves it with `approve.js`, which applies it and opens the pull request (next section).
- `auto` -- the change goes out as a pull request on a `qa/quarantine-*` branch through the **same single push path** as heals
  (`publish-heal.js`, generalised). Never a push to a default branch, never merged by the harness.

**What actually builds the branch** (the review of this doc found the first draft left a gap): `approve.js` today only replays a stored
input through a tracker adapter, and `publish-heal.js` refuses unless the tier is `auto` and the ledger holds a `heal.end` "kept" record for
that exact commit. Neither can publish a quarantine as it stands. So slice 3 adds `scripts/quarantine/apply.js`, which in a clean checkout
creates `qa/quarantine-<runId>` from the default branch, writes the file, commits, and records `quarantine.end { branch, commit, outcome: "kept" }`.
`publish-heal.js` is generalised to accept either a `heal.end` or a `quarantine.end` record, and to check the tier of the action the record
belongs to. For `propose`, a person's `approve.js --confirm <hash>` is the authority to publish: it runs `apply.js`, then the publish step
with `--approved <proposal id>`. That flag is safe only if it cannot be self-issued, so: the id must match an **`approval`** audit record
(written by `proposals.js` when a person confirms), not a `proposal` record; the flag is **refused when `QA_AUTONOMOUS=1`**; and the gate
treats a shell call carrying it as denied. Also, `approve.js` and `approve()` are tracker-only today (`connect`, `defaultRecheck`, `runOnce`), so
slice 3 adds a separate proposal kind in `proposals.js` with its own re-check ("the list file on the default branch still matches what the
proposal was computed against") and its own execution branch. A heal can still never be published under the `quarantine` tier, nor the reverse.

The gate's allowlist for `git push` / `gh pr create` already means "only from `publish-heal.js`'s own process". That script's ref check
already accepts any plain name under `refs/heads/qa/` (checked in the code), so the ref rule does not change. What is heal-specific today
is its tier (`healTests`), the one ledger record it reads (`heal.end`, matched on branch, commit **and root**), its usage text (`--branch
qa/heal-...`), the pull request title and body ("QA self-heal"), the audit key (`publish-heal/<branch>`) and the `BAD_BRANCH` message. Branch
names embed the run id and are capped at 100 characters. Slice 2 generalises these to "the action this branch belongs to" (heal or
quarantine; `quarantine.end` carries `root` too), and a test proves a raw `git push`, a ref outside
`qa/`, and a quarantine branch published under the `healTests` tier are all still refused.

### Who may change the file, and where a run reads it from

- **A model-driven write to it is denied.** The gate's protected set today is `qa-config.json`, `.qa-halt` and `.qa-ledger` (`PROTECTED` in
  `hooks/lib/tier-guard.js`); `qa-quarantine.json` joins it, so file tools and shell mutators are denied on it. The intended writer is
  `scripts/quarantine/apply.js`, run by the launcher or `approve.js` on a `qa/quarantine-*` branch. The first draft said only `apply.js`
  could write it, which is stronger than the gate gives (the checked list of known scripts, `SCRIPTS`, has no entry for it, and the
  harness-file set `HARNESS` covers only `scripts/autonomy`, `tier-guard.sh` and `tier-guard.js`). So slice 2 also adds `apply.js` to
  `classifyScript` as **denied for a model's shell call**, and extends `HARNESS` to `scripts/quarantine/`, `scripts/explore/`,
  `hooks/lib/url-guard.js` and the new explore hooks, so file tools cannot rewrite the machinery that enforces these rules.
- **A pull request run reads the list from the base branch, not its own working tree** (`git show origin/<base>:qa-quarantine.json`; setting
  `triage.quarantine.readFrom`, default `base` for the `pr` kind and `worktree` otherwise). Without this a change could quarantine its own
  failing tests in the same pull request that breaks them.
- Spec paths in the file and in results are normalised to repository-relative before they are compared (today `orchestrate.js` keeps a
  spec path as the runner gave it, which differs between machines).

### How the run honours the list

`scripts/results/run.js` (not the pinned prose) reads `qa-quarantine.json` (from where the previous section says) after normalising the results and marks matching tests
`quarantined: true` in `result.json`. `classify.js` / `plan.js` / `report.js` then:

- exclude a quarantined test's failures from the exit code, from `file-bug` steps and from heal candidates;
- list them in the report under their own heading ("Quarantined: failed N, passed M, clean runs so far K of 20");
- never hide them from the ledger.

A quarantined test that **passes** adds to its clean-run count; the policy lifts it when the count reaches `cleanRuns`.

## Part 2: change-driven coverage

### What it produces

A new `scripts/coverage/impact.js`: given a base and head (`--base origin/main --head HEAD`, or the pull request's own refs), it writes
`coverage-impact.json`:

1. **Changed source files** from `git diff --name-only`, filtered to `codeRepository.sourceDirs` and not tests.
2. **Modules**: each changed file mapped to a module by its directory under `sourceDirs` (the same notion `/generate-regression-pack` uses).
3. **Covering tests**: for each module, the test files that reference it, found statically (an import or require of a path inside the
   module for JS/TS; a path or name match otherwise). No code is executed.
4. **Findings**, each with its evidence:
   - `uncovered` -- a changed module with no referencing test;
   - `stale` -- a referencing test whose file did not change while the module's exported names or route strings did;
   - `new-untested` -- a new module with no test.

### What it does *not* claim

It is a **static heuristic**, not coverage measurement. It cannot see a test that reaches code through a dynamic import, a framework
convention or an HTTP call, so it will miss real coverage and sometimes report a gap that is not one. Every finding says "no static
reference found", never "not tested". Language support starts with JavaScript/TypeScript imports; other stacks get path/name matching
only and the report says so.

### How it is used

- In `qa-on-pr.yml`, the analysis runs in the existing **read-only** PR workflow and its summary goes to the step summary (and to a PR
  comment only if `postResults` allows it). It writes nothing to the tracker and opens no pull request.
- Optionally, findings feed the **existing** `draftTests` tier: a model session (still tool-less) drafts test-case text for an
  `uncovered` finding, and `postTests` governs where it goes. No new tier is needed.
- The interactive `/catchup-e2e` skill is unchanged. The autonomous path never runs it.

## Part 3: exploratory testing

### What it is

A bounded, unattended session in which a model drives a browser against `environments.testEnvironmentBaseUrl`, looking for broken
behaviour, console errors, failed network calls, dead links and visible error states. It returns **findings**, not tests and not tickets.

### The constraint that shapes everything

It is the first v2 feature that gives a model tools, and no existing hook covers the tool it would use. So the design adds the control
*before* the capability, and the capability is built last.

### The guard: the browser first, a hook second

Two reviews of this section's first draft found the same weakness: a hook in `.claude/settings.json` is not a safe place to put the whole
defence. Phase 4 recorded that a headless `claude -p` in an untrusted workspace may not load project hooks, and that is why its model
session has no tools at all. And a hook sees a tool's *arguments*: a click carries an element reference, not a URL, so a hook cannot know
what a click will request. The design therefore has three layers, and does not rely on any one:

1. **The browser itself is origin-locked (primary).** The launcher generates the MCP configuration for one browser server and starts it with
   an origin allowlist for the test environment's origin (scheme, host, port) and nothing else, so an off-origin or production request is
   refused by the browser whatever the model clicks. Which server and which option is a **slice-5 verification step** (the Playwright MCP
   server has origin allow and block options; that is recalled, not checked here). If the chosen server has no such option, the launcher puts
   a small filtering proxy in front of it; if neither can be arranged, the exploratory stage does not run (fail closed).
2. **A hook, passed explicitly (second line).** The hook is supplied with `--settings <file the launcher generates>` instead of depending on
   the project's settings loading, and it matches the MCP tool names (`mcp__.*`). It is active only when `QA_AUTONOMOUS=1` and `QA_EXPLORE=1`.
   **Proof that it ran:** each decision (allow or deny) appends a line to a per-run guard log. Phase 4's `parseSession` reads only the final JSON
   document, which carries `num_turns` and no tool-call count (and one turn can hold several parallel calls), so the exploratory session runs
   with `--output-format stream-json` and its own parser counts the `tool_use` blocks. If that count and the guard-log lines differ, the
   launcher discards the findings and exits as a harness error. A hook that never loaded is therefore a failed run, not a silent bypass. That
   `--settings` hooks load in an untrusted workspace is **still unverified** (gate 4 below); this proof is what stops an unverified
   assumption from becoming a silent hole.
3. **A PostToolUse tripwire.** After each call, a PostToolUse hook reads the page URL the tool returns; if the origin is wrong it writes a
   tripwire file, and the PreToolUse hook then denies every later call (a hook cannot end a session, so "deny everything after" is the
   mechanism). This narrows the redirect and script-built-hostname gap; it cannot undo a request already sent, which is why layer 1 is
   primary.

What the PreToolUse hook checks, with the same `decide()` in `hooks/lib/url-guard.js` that `prod-guard.sh` uses:

- **Navigation URLs:** `decide(url, cfg)` must say `allow` and the origin must equal `testEnvironmentBaseUrl`'s exactly. A configured
  `prodUrlPatterns` match blocks in both modes. An allowlisted URL is not enough; it must also be the test environment's own origin.
- **The tool allowlist, fail closed** (`explore.tools`; an MCP tool not on it is denied, and so is an unreadable payload). Default
  `explore.mode: "observe"`: navigate (a GET by nature), snapshot, screenshot, console messages, network requests, back/forward, wait. **No
  click**, no typing, no form fill, no script evaluation, no file upload. The first draft allowed clicks in `observe`; a click on a submit or
  delete control changes data, and a hook cannot tell it from a link click (the tool gives a free-text description, not a verified role), so
  `observe` reaches pages by navigating to URLs it reads from snapshots.
- `explore.mode: "interact"` adds click and typing into non-password fields, and **requires** `explore.disposableData: true` in the config
  (an explicit statement that the test environment holds data nobody minds losing); the validator refuses `interact` without it.
- **The step budget:** `explore.maxSteps` (default 40). Hooks are separate processes, so the count is a line appended to a per-run file for
  each allowed call (a small append is atomic) and the hook denies once the line count reaches the limit; parallel calls could overshoot by at
  most the number of calls made at once.
- **The kill switch:** the same `QA_KILL` / `.qa-halt` check as the tier gate, on every call.

### The session

A second kind of headless session, beside Phase 4's tool-less one, started by the launcher with:

- `--strict-mcp-config --mcp-config <generated file>` so only the one browser server is loaded;
- `--tools ""` plus `--allowedTools` naming only that server's allowed browser tools (the flags exist in the installed CLI; their exact
  interaction is a **slice-6 verification step**, not an assumption);
- `--max-budget-usd` from the configured `budget.maxCostUsd` (the launcher's existing session cap, with its own default when unset), and the
  launcher's wall clock;
- no Bash, no file tools, no network tools of its own. The only thing the session can *do* is look at the test site.

It returns a JSON array of findings on stdout. **Code**, not the model, validates it, writes it, and does everything after.

**This needs its own argument builder.** Phase 4's `headless.js` `assertSafeArgs` deliberately refuses `--allowedTools`, `--mcp-config` and
`--settings`, and demands exactly one `--tools ""`; its tests and bats checks encode that. The exploratory session gets a separate
`buildExploreArgs` and a separate `assertSafeExploreArgs` (it permits exactly the generated MCP file, the generated settings file and the
allowlist, and still refuses `--bare`, permission-skipping flags and any extra tool), and a test proves the draft session still refuses all three
flags. Phase 4's assertion is not loosened.

### Findings and how they become proposals

A finding is `{ kind, title, url, steps[], observed, expected?, evidence: { consoleErrors[], failedRequests[] } }`, where `kind` is a
closed list (`console-error`, `failed-request`, `dead-link`, `error-state`, `broken-render`). The first draft routed findings "through the
same machinery as a failing test"; the review showed that does not fit: `classify.js` works on runs, re-runs and a result `format`, and a
finding has none of them, while adding an `exploratory` entry to `triage`'s `FORMATS` list would make it something a config could put in
`trustedFormats`. So findings are **not** passed through `classify.js`. Instead:

- A small `scripts/explore/verdicts.js` builds each verdict **directly, in code**, with `class` fixed and a confidence no higher than 0.6, and
  `exploratory` is not added to `FORMATS`.
- **The cap must produce something that can be approved.** The second review checked how a "propose" verdict flows today: `plan.js` turns an
  `action: 'propose'` verdict into a `step: 'propose'` entry, which is display-only; `STEP_OP` in `proposals.js` knows only `file-bug`,
  `file-regression` and `comment-existing`; and `propose.js` and the launcher filter on `STEP_OP`. A verdict "capped at propose" would therefore
  be shown and never be approvable. So `verdicts.js` emits a real **`file-bug` plan step** carrying `origin: "exploratory"`, and the cap is
  enforced where steps are executed: the tier resolver treats any step with `origin: "exploratory"` as `propose` for `fileBug` whatever the
  configured tier, `act.js` **refuses** such a step even when invoked directly, and `propose.js` records it, so `approve.js` is the only way it
  reaches a tracker (the same ledger keys, so a repeat is one finding). A test proves that a `fileBug=auto` config still yields a proposal, that
  `act.js` refuses the step, and that there are zero tracker writes.
- **Fingerprint on URL path plus `kind`**, not on page text. `fingerprint.js` hashes an identity plus a masked error signature, which is
  unstable for free text; a model's wording would make the same defect a new finding every night.
- **Model text is sanitised like a draft.** Every free-text field goes through the same `unsafeDraft` check Phase 4 applies to drafts
  (markup, harness markers, mentions, size limits). A model-supplied path is never read: any screenshot is one the launcher's own browser
  configuration wrote into a directory the launcher created, and code attaches it by listing that directory.
- **Code validates the structure, not just the words.** `url` and every URL in `steps[]` must be on the test environment's origin, or the finding
  is dropped. `evidence.failedRequests[]` and `consoleErrors[]` have query strings and token-looking values masked with the same
  `redactSecrets` the triage code uses. `unsafeDraft` does not block plain markdown links, so free-text fields additionally reject links. It
  is also not exported from `headless.js` today; slice 6 moves it to a shared module so both session kinds use one function.
- Page text a person would not want pasted into a tracker follows the existing `triage.attachSnapshot` rule: off by default, kept on the
  machine, excerpted into `plan.json` only when enabled.
- There is no new tier for exploration; its cap is a property of its *origin*, not a configuration choice.

### Authentication

A session that cannot type cannot log in. The first cut explores what an unauthenticated visitor can reach, or starts from a storage-state
file the owner supplies (`explore.storageStatePath`, read-only, outside the repository, never created by the harness, and treated like a
credential: its contents are never logged or sent to the model as text). Anything beyond that, such as an account created or a login form
filled by the agent, is out of scope for this phase.

### When it runs

Not on pull requests and not on tickets: a new workflow template, `templates/ci/qa-explore.yml`, on a **weekly schedule and manual dispatch**
only, with the same halt check, pin check, concurrency group and secret handling as `qa-nightly.yml`. The launcher gains a fourth kind,
`explore`, with its own exit codes mapping to the existing ones.

## Build plan

One PR for the phase, built as **seven commits** a reviewer can read in order, each test-first with mocks only, each independently
reviewed before commit (the standing rule). Parts are ordered by risk, and the PR description lists, per part, what was and was not
verified.

| Slice | What | Mostly new code in |
|---|---|---|
| 1 | `quarantine` policy (pure, runs only with a `triage.quarantine` block), `qa-quarantine.json` reader/writer, ledger events (`test.verdict`, `quarantine.*`), schema (`triage.quarantine`, the sixth action) | `scripts/quarantine/`, `scripts/autonomy/lib/tiers.js`, schema |
| 2 | Run honours the list (`run.js` marks, classify/plan/report discount, base-branch read), `publish-heal.js` generalised to heal and quarantine records, `qa-quarantine.json` protected, gate tests that raw `git push` is still denied | `scripts/results/`, `scripts/triage/`, `scripts/autonomy/`, `hooks/lib/tier-guard.js` (`PROTECTED`, `classifyScript` for `publish-heal`, the `ACTIONS` loops) |
| 3 | `apply.js`; quarantine through the launcher and `approve.js` (propose and auto); acceptance scenario part A | `scripts/quarantine/`, `scripts/autonomy/`, `tests/autonomy/acceptance.test.js` |
| 4 | `impact.js` and its schema; `qa-on-pr.yml` step; optional `draftTests` feed | `scripts/coverage/`, `templates/ci/` |
| 5 | The explore hooks (Pre and PostToolUse), generated settings, the guard log, the origin-lock choice (server option or proxy), fail-closed and origin/mode/budget/tripwire tests from synthetic hook inputs | `hooks/`, `scripts/explore/` |
| 6 | The exploratory session in the launcher (own argument builder and assertion), findings schema, `verdicts.js` with the hard cap, `qa-explore.yml`, a fake `claude` that returns scripted findings | `scripts/autonomy/`, `scripts/explore/`, `templates/ci/` |
| 7 | Docs (`docs/autonomy.md`, `docs/prod-safety.md`, README, `CLAUDE.md`), `/init` + `/reconfigure` learn the new fields, acceptance scenario part B | docs, skills |

## Verification

Mocks only, by decision 2. In particular:

- **Quarantine policy:** unit tests on constructed ledgers: threshold edges, the "consistent failure is not a flake" rule, the cap, the
  environment exclusion, lifting after N clean runs, a quarantined test that starts failing consistently re-surfacing.
- **A quarantined failure never files a bug and never fails the run**, and a regression under the same name in a *different* spec is not
  swallowed (the key is spec plus name).
- **Raw `git push` is still denied** after `publish-heal.js` publishes quarantine branches; a ref outside `refs/heads/qa/` is still
  refused, and a quarantine branch cannot be published under the `healTests` tier (or a heal under `quarantine`).
- **The explore hooks:** synthetic PreToolUse and PostToolUse payloads for each browser tool: off-origin URL denied; a `prodUrlPatterns` match
  denied in both modes; an unknown MCP tool denied; `click`/`type`/`evaluate` denied in `observe`; `interact` refused by the validator without
  `disposableData`; the step after `maxSteps` denied (concurrent appends may overshoot by at most the number of simultaneous calls, and a test asserts that bound); a halt denies; an unreadable payload denies; a
  wrong page URL in a PostToolUse payload sets the tripwire and the next call is denied; the hook fires from a foreign working directory.
- **The machinery is protected:** a file-tool or shell write to `qa-quarantine.json`, to `scripts/quarantine/`, to `scripts/explore/` and to the explore
  hooks is denied in an autonomous run; a shell call to `apply.js` is denied; `--approved` is refused under `QA_AUTONOMOUS=1` and when the id is
  a `proposal` record rather than an `approval` record.
- **The guard log:** a fake `claude` whose stream shows N `tool_use` blocks while the log holds fewer lines makes the launcher discard the findings and
  exit as a harness error (a hook that never loaded is a failure).
- **Argument builders:** the explore builder passes only its generated MCP and settings files and the allowlist; the Phase 4 draft builder
  still refuses `--allowedTools`, `--mcp-config` and `--settings`.
- **Exploratory findings cap:** with `fileBug=auto`, a finding from a fake `claude` yields a proposal and zero tracker writes.
- **Acceptance scenario, extended:** the Phase 4 scenario gains a quarantine cycle (flaky test quarantined by PR, run discounts it, lifted
  after twenty clean runs) and an explore stage (fake `claude` findings -> proposals), against the same mocks, in CI.
- **Mutation checks** on the guard and the policy, as in Phases 3 and 4 (drop a check, see a test fail).

### Gates before anything is turned on

Not part of the build, and stated so nobody mistakes "green against mocks" for "safe":

1. A live smoke of `claude -p` (including the tools-plus-MCP flags used by the exploratory session) and a real GitHub Actions run, both
   still outstanding from Phase 4.
2. The exploratory session run **by hand, once, on the Closet sandbox** with the guard in `enforce` mode, reading its findings before
   any scheduled run exists.
3. `quarantine` stays at `propose` until the Closet pilot has produced real flake history, because the policy's thresholds are guesses until
   they meet real data.
4. The browser-origin lock (the chosen server's option or the proxy) and the explicit `--settings` hook are each shown to refuse an
   off-origin request in a live session before any scheduled exploratory run exists.

## Limits (documented now, not fixed)

- **The impact report is a static heuristic** and will be wrong in both directions. It is a prompt for a person, not a measurement.
- **Flake rates need history.** A new project, or one whose CI cache is evicted, has too few completed runs, and the policy proposes nothing.
- **A hook sees tool arguments, not what the page does.** The browser's own origin lock is the primary control for that reason. A page that
  redirects, a hostname built in script, or DNS that points a test name at production can still defeat a check on names; the browser lock and
  the tripwire narrow that and do not close it.
- **Prompt injection through the page is the new, real risk.** A model reading a page can be told to do something by that page's text. The
  design limits what an injected instruction can *do* (a tool-less-except-browser session, an origin lock, an allowlist, a step cap, observe
  by default, findings validated by code), and does not claim the model cannot be influenced.
- **`--max-turns` is still unverified**; the step counter in the hook and the cost cap are what bound the session.
- **Quarantine can hide a real intermittent bug.** The cap, the consistent-failure rule, the report heading and the pull-request review
  are the mitigations; the ledger keeps counting its results.
- **Not verified against a real service, tracker, browser MCP server or live model**, by decision 2.

## Open questions for review

**All eleven were answered on 2026-12-11** (decisions 10-20 above): every proposal was accepted except question 3, where the owner chose the
conservative numbers. The questions are kept as they were asked.

1. **Build all three parts in one PR (proposed), or ship quarantine and impact first and hold exploratory until a live smoke exists?**
   Proposed: one PR with the exploratory part built but off by default, because the gates above stop it being used early.
2. **Quarantine storage:** a committed `qa-quarantine.json` changed only by pull request (proposed), or ledger-only?
3. **Quarantine numbers:** `minRate` 0.2 over `minRuns` 10, cap 10% or 5 tests, lifted after 10 clean runs, a consistent failure
   re-surfaces after 3 (proposed). Tunable per project. **Answered: not this proposal.** The conservative set applies: 0.3 over 20 runs,
   cap 5% or 3 tests, lifted after 20 clean runs, re-surface after 3 (decision 12).
4. **Quarantine as a sixth tier** with the default `propose` (proposed), rather than a flag under `triage`.
5. **Which browser MCP server?** Proposed: the Playwright MCP server, because the suites already use Playwright; the allowlist is
   configuration (`explore.tools`), so another server can be used. Whatever is chosen must offer an origin lock, or the launcher fronts it
   with a proxy; with neither, the exploratory stage does not run.
6. **Exploratory default mode:** `observe` (navigation and reading only: no click, typing, forms, script or upload) with `interact` opt-in and
   only against declared disposable data (proposed).
7. **Exploratory trigger:** weekly plus manual dispatch only, never on a pull request or a ticket (proposed).
8. **Exploratory cap is a property of origin, not configuration:** even `fileBug=auto` yields a proposal for an exploratory finding, with
   no setting to change it in this phase (proposed). Say so if you want it configurable once the Closet pilot has data.
9. **Change-driven coverage:** report only in the PR workflow, with an optional `draftTests` feed and no new tier (proposed).
10. **Authentication:** unauthenticated pages, or an owner-supplied storage-state file, in the first cut; no agent-driven login (proposed).
11. **Pilot:** run the exploratory session by hand on Closet first (the `http://localhost:4173/Closet/` preview), then decide whether a
    scheduled run is worth wiring.

## What the build changed

Added as the build goes, as in [phase-4-design.md](./phase-4-design.md); the plan above is not rewritten. Each entry says which slice changed it and why.

### Slice 1 (the policy, the file, the ledger events, the schema)

An independent review of the slice found two defects and three smaller gaps, all fixed with tests; the rest of this list is where the build departs from, or adds to, the plan.

- **`test.verdict` is written on every run**, not only when `triage.quarantine` is set. The policy needs history that already exists on the day a project opts in, including which runs were environment failures. Runs from before this change have no `test.verdict`, so their outages read as flips; that errs toward proposing, and the cap and the minimum run count bound it.
- **The ledger view takes a spec normaliser.** `testHistory(ledger, { normalize })` tells tests apart after normalising, so two spellings of one spec path (absolute, `./`-prefixed, or a re-run reported differently) are one test within a run. Without that, one run could be counted twice and `minRuns` met by two real runs. The policy also collapses same-run duplicates as a second line of defence (a run id used twice is still two runs: they differ in start time). `suiteSize` is the largest count in the last ten completed runs, so a ticket's few specs do not shrink the cap.
- **The file holds repository paths only, written one plain way** (no `./`, no absolute path, no backslashes, `//` or `..`), so what the policy proposes always matches what the file holds. A test with no file location, or outside the repository, is reported as held (`no-spec`, `outside-repository`) instead of being proposed.
- **Lifting counts only runs after the entry was listed** (not in the plan). Otherwise a test a person listed by hand would be lifted on the next pass for how it behaved before. For an automatic entry this is slightly stricter than the plan's "20 clean runs".
- **The writer will not overwrite a file that is not already a quarantine list**, and a missing file is the only empty case. `triage.quarantine.file` could otherwise name `package.json`. The `.git` and `.qa-ledger` checks ignore case, because a Mac or Windows checkout does not tell `.git` from `.GIT`.
- **Two record types beyond `test.verdict`:** `quarantine.proposed` (the change with the numbers that justified it) and `quarantine.end` (mirrors `heal.end`, with `branch`, `outcome`, `commit`, `root`; slice 3 writes it).

Limits found in this slice and left as they are:

- **A suite under 20 tests can never quarantine anything.** The cap is the smaller of 5% and 3 tests, rounded down, and 5% of 19 is 0. The report says so (`cap.allowed: 0`) rather than hiding it. A project with a small suite sets `maxFraction` higher.
- **An environment run is set aside entirely.** The classifier can call a suite-wide regression `environment` (rule ENV-3, confidence 0.6), and those runs are then invisible to the consistent-failure rule, so a quarantined test that is broken only during such runs does not resurface. The choice errs toward changing nothing.
- **A quarantined test that no longer runs can still be lifted** by its old clean runs; only a test with no history at all is reported as unseen.
- **Only the last path component is checked for a symbolic link,** and the check and the open are separate steps. Acceptable for a committed repository file; tighter handling is not planned.
- **`test.verdict` shares the per-run cap on `verdict` records.** Past it, later environment failures read as ordinary ones.

### Slice 2 (a run honours the list, one publish path for two kinds of branch, the gate)

- **The list is read in `run.js`, as planned, and the orchestrator only passes two flags through** (`--run-kind`, `--quarantine-base`). Nothing launches a run with them yet: the launcher passes them in slice 3, so a pull request run started by hand without `--run-kind pr` still reads its working tree. A run whose list cannot be read (invalid file, a base ref that is not there, no base named when one is needed) quarantines nothing and says why in its warnings, so every failure counts: the strict direction.
- **A quarantined test's failure leaves the totals; its test stays in the result.** `totals.failed` counts only the failures that count, and a new `totals.quarantined` counts the ones set aside, so `passed + failed + skipped + quarantined` is still `total`. The runner's own exit code is judged against what it reported *before* the list was applied: a runner that exits 1 because quarantined tests failed is not "contradicting its report", but a runner that exits non-zero with no failures at all still is (exit 3).
- **`test.result` gains an optional `quarantined` flag**, so the policy keeps seeing a listed test pass (that is how it is lifted) and the summary can list it. The report's "Quarantined" heading gives counts and names. The plan's "clean runs so far K of 20" is not there yet: it needs the policy's status, which slice 3's `apply.js` computes.
- **Excluded from triage in three places:** `classify` (no verdict, and not counted toward the "everything fails the same way" check), the orchestrator (not re-run, not planned, not healed; a quarantined test that is only flaky is not triaged either), and the heal's regression check (a listed test failing in the validation run is not the rename's doing).
- **`publish-heal.js` publishes "the action this branch belongs to", decided by the ledger.** A heal branch is one a `heal.end` kept; a quarantine branch is one a `quarantine.end` kept, both matched on branch, commit and root. The tier checked is that action's own, with its own audit action, key (`publish-quarantine/<branch>`) and pull request title. A branch both records claim is refused as ambiguous, since it could choose its own tier. The script's name and its `NOT_A_HEAL` code are kept (the launcher and the tests know them).
- **The gate still asks for `healTests` for a model's shell call of `publish-heal.js`, for either kind.** That is stricter than the branch's own tier, which the script then checks, so it can only deny more. Splitting it by branch name in the gate would put a second classifier on the same decision.
- **The gate's protected set gains the list (by name, and by where the project keeps it) and the machinery.** `qa-quarantine.json` joins `PROTECTED`; a list kept under another name (`triage.quarantine.file`) is protected by its resolved path, the way a moved ledger is, and an unusable name protects nothing extra. `HARNESS` gains `scripts/quarantine/`, `scripts/explore/`, `hooks/lib/url-guard.js` and `hooks/explore-*` (the last three do not exist until slices 5 and 6). `apply.js` is classified as denied for a model's shell call, by its bare name too, so a project's own `apply.js` run by a model during an autonomous run is also refused.
- **Review fixes (slice 2).** (1) A non-zero runner exit is excused only when it is exactly 1 and every failure in the report is quarantined; a kill (137), a signal or another code is exit 3, as it was before the list existed. A runner that exits 1 for a reason other than a failing test (a coverage threshold) while one reported failure is quarantined is indistinguishable from the ordinary case and passes: a limit. (2) `--run-kind` must be `pr`, `nightly` or `ticket` (anything else would have read the working tree). (3) A pull request run reads the base **whatever `triage.quarantine.readFrom` says**: the setting is in the pull request's own `qa-config.json`, so honouring `worktree` would let a change switch off its own protection. This changes the earlier sentence that a project may set it for a pull request; `readFrom` now only matters for the other kinds. (4) A run whose every non-quarantined test failed or was skipped verified nothing, and is exit 3 like an all-skipped run.

Limits found in slice 2 and left as they are:

- **The gate is name-based with a closed list of mutators** (the phase-4 limit). `node -e`, `python -c`, `git checkout <ref> -- qa-quarantine.json`, `git apply`, `curl -o` and `awk -i inplace` are not recognised as writing the protected names. This is the first protected file where a model's write would silence its own failure, and ticket and nightly runs read their working tree, so it matters more here. Mitigations that do not depend on the gate: a nightly or ticket run that writes the list shows it in the diff of a pull request a person reviews, and the pull request run reads the base. Closing the gap properly (a read-only checkout, or comparing the file's hash before and after the session) is slice 3's launcher work and is noted there.
- **One entry covers every browser project.** A test's identity is its spec and name, so a list entry for a test that runs under chromium and firefox hides both; a firefox-only regression of a quarantined test is not seen.
- **An unfinished run's summary counts quarantined failures as failed** (no `run.end` counts to read): stricter than a finished run, not hiding anything.

### Slice 3: `apply.js`, the policy stage, approving a quarantine proposal

- **`scripts/quarantine/evaluate.js` runs the policy.** It reads `testHistory` and the list (a `pr` run from the base), records one `quarantine.proposed` per change with its evidence, and at `propose` writes ONE proposal (`<ledger>/proposals/<run>/quarantine.json`, audit record `proposal` with `n: 0`, `op: "quarantine"`) holding the changes and the hash of the list the policy read. At `off` nothing runs; without a `triage.quarantine` block it says `disabled`. Decision made here: the launcher runs it **after a completed nightly run only** (red or green), never for a ticket or a pull request run, since the list is the repository's and a person-sized change to it belongs to the scheduled run.
- **`scripts/quarantine/apply.js` builds a local branch, and never pushes.** In a clean checkout it creates `qa/quarantine-<run>` from `origin`'s default branch (or `--base`), applies the run's `quarantine.proposed` records with `applyChanges`, commits, goes back to the branch it started on and records `quarantine.end { kept, commit, root }`. Any failure puts the checkout back and records `reverted`. It refuses a dirty tree, a detached HEAD, an existing branch, a base it cannot find, a list that does not read as a list, a list file that is untracked or ignored, and (when told what list the change was computed against) a list that differs. As a command it runs only at `quarantine=auto` with the kill switch off; the gate denies a model's call of it.
- **Approving is its own kind.** `approve.js <run> quarantine --confirm <hash>` (a terminal, never `QA_AUTONOMOUS`): the same FORGED / TAMPERED / EXPIRED / ALREADY_HANDLED / CONFIRM rules as a tracker proposal, a re-check that the list on the base is still the one the policy read (STALE, before the decision is recorded), a tier of `off` or a halt refusing it before anything is decided, then the `approval` record, then `apply()`, then `publish()` with `approved`. A retry after a failed pull request reuses the built branch; a branch recorded as kept but gone is built again.
- **`publish-heal.js --approved <run>` is narrow.** It covers the one branch `quarantineBranch(<run>)` names, only when the audit log's latest decision for that run is `approved` and a `proposal` record with the same input hash exists, only when the `quarantine.end` that kept this very commit was written by THAT run (run ids that share their first 40 characters name one branch), never a heal, never at tier `off`, never past a halt or an inline context. It needs a terminal and is refused under `QA_AUTONOMOUS`; the gate denies a model's shell call carrying it. The allowance is audited as `push+pr:approved` with the effective tier.
- **The launcher.** `--run-kind` is the launcher's (a run flag cannot set it) and `--quarantine-base REF` is a launcher option (plain ref names only); both reach the run so a `pr` run reads the base. The stage passes `apply.js` the hash of the list `evaluate.js` read. **The list tripwire:** the list file is hashed before the run, before the stage and at the end; a change (written, deleted, replaced by a link) is a harness error, nothing is acted on, and the report is still written. This is the slice 2 gate limit's answer for every writer the name-based gate does not recognise.
- **The report** gains "Quarantine changes proposed (N)" (the true count, up to 20 listed) with the state: waiting for a person, approved, rejected, expired, or the branch built.
- **Review (independent, Sonnet) found no way for an autonomous run to approve, publish or change the list.** It found, and these are fixed with tests: an approval was not tied to the run that built the branch (the 40-character collision above); `apply.js` would read and overwrite an untracked list file; the autonomous path had no staleness guard; `--approved` had no terminal check; a kept record that could not be written left an unpublishable branch (now a failed apply); a recorded-but-deleted branch was treated as built.
- **Limits.** `apply.js` killed (SIGKILL, the launcher's timeout) after the commit can leave the checkout on the quarantine branch, as `heal.js` can (no `begin` record is written). Approving with `--base` other than `origin/<branch>` builds on that ref but opens the pull request against the default branch. Nothing was run against a live GitHub, `claude` or a real nightly: real git with a local bare remote, `gh` and Slack are doubles. `qa-on-pr.yml` does not yet pass `--quarantine-base` (slice 4 edits that file); until then a `pr` run in CI with a `triage.quarantine` block warns that it has no base and quarantines nothing.

### Slice 4: `impact.js` and the pull-request workflow

- **`scripts/coverage/impact.js --base REF [--head REF]`** writes `coverage-impact.json` (default `qa-results/`, schema `schemas/coverage-impact.schema.json`) and a Markdown summary (`--markdown-out`, and the step summary inside Actions through the same safe appender `report.js` uses, now `scripts/lib/step-summary.js`). It diffs from the **merge base** (a base that moved on is not this change), and reads the repository **as it is at the head, from git's objects**, never the working tree. It runs no code of the project, makes no request and starts no model; it writes only its own output files. It reports and never judges: exit 0 whatever it finds.
- **Modules and findings as designed.** A changed file's module is the folder under its source dir (the file itself, without extension, when it sits directly in one). `codeRepository.sourceDirs` takes every value of the map; without it any non-test code file outside build folders counts. Findings: `uncovered`, `new-untested` (no file of the module existed at the merge base), `stale` (a referencing test did not change while the module's exported names or route strings did; never for a new module). Evidence always reads "no static reference found".
- **How "references" is decided.** JavaScript and TypeScript: `import`/`export ... from`, `require()` and `import()` with a literal, relative paths only, resolved against the head tree (folders to `index`, `.js` to `.ts`), comments blanked first. A test that imports a **barrel** (an index file that says `export * from './cart'`) is followed through `export ... from` up to 3 levels and counted as `via: barrel`. Other languages: the test's file name has the module's name as a **word** (`test_cart.py`, not `application` for `app`) or the test text names the module's **whole** path; a module that is a single name is matched by file name only (reported as such in `notes`). Only test files are searched (by file name, by a test folder, or `testFramework.testDir`).
- **Bounds.** 500 changed files, 5000 test files, 2000 barrel files, 256 KB a file, 48 MB per read; what is cut or skipped is named in `notes` and `truncated`. Paths with a line break are left out. All text that reaches the summary goes through the run summary's `plain()` escaping (a diff is somebody's data).
- **`qa-on-pr.yml`.** The checkout takes the full history; the base branch name (from the event, through `env`, never into a script from an expression) is checked as a plain ref name, and a bad one is a warning that leaves out both uses of it. The coverage step is secret-free and read-only, runs for fork pull requests too, is `continue-on-error` with its own 5-minute limit, and runs before the model CLI is installed. A base name that is not a plain ref name (letters, digits and `. _ / -` only, the launcher's own rule) leaves out both uses of it: there is no coverage report, and a run with a quarantine block refuses to start for want of a base (it never guesses a list). The same-repository run now passes `--quarantine-base "$QA_BASE"`, so the run reads the list from the base branch and a pull request cannot quarantine its own failing test (slice 2's rule, wired here).
- **Decisions and limits.**
  - The **optional `draftTests` feed is not built**: `coverage-impact.json` is the input such a feed would read, and a model session in the pull-request workflow would add cost to every push. It can be added later without changing this report.
  - **No pull request comment** is posted: the report goes to the step summary and the results artifact only, so `postResults` is not involved.
  - The tier gate does not list `scripts/coverage/` as protected machinery: nothing in it can act, and the harness is pinned in CI, outside a model session's reach.
  - The heuristic misses tests that reach code through a path alias (counted and reported), a dynamic path, a framework convention or an HTTP call, and a name-only match can be a coincidence. TypeScript path aliases and monorepo package imports are not resolved.
  - Nothing ran in a real Actions workflow: the template is tested as YAML and the report against real git in a temporary repository.
  - **Review (independent, Sonnet) found, and these are fixed with tests:** a regular expression that backtracked cubically (the word `import` and a few thousand spaces took seconds, a larger run did not finish), which a pull request could use to stall the job: replaced by a scanner that looks ahead a bounded distance, with every other pattern bounded and time tests on adversarial files; a `qa-results` committed as a link was written through (now any link below the working directory is refused); a barrel re-export was not followed (a common false `uncovered`); non-JavaScript name matching matched substrings (`app` in `application`); a bare baseUrl import was dropped without being counted; the read budget could reach the buffer size; the step had no time limit of its own.
  - **Still a limit:** only `export ... from` carries a test across a barrel (not `import` then `export {x}`), and monorepo package imports are not resolved.

### Slice 5: the explore hooks, generated settings and the origin lock

- **The verification step the design asked for found that layer 1 as written is not a boundary.** The published README of `@playwright/mcp` 0.0.87 (read for this slice, not recalled) says of `--allowed-origins` and `--blocked-origins` that they do not serve as a security boundary and do not affect redirects, and says outright that Playwright MCP is not a security boundary. The design allowed for this ("if the chosen server has no such option, the launcher puts a small filtering proxy in front of it; if neither can be arranged, the stage does not run"), and the build takes that branch: **the boundary is a filtering forward proxy the launcher owns** (`scripts/explore/proxy.js`), the browser is told to use it (`--proxy-server`, with `--proxy-bypass '<-loopback>'` so Chromium does not skip the proxy for `localhost`, which is Closet's test URL), and `--allowed-origins` is added as a second line only. Nothing relies on it.
- **The proxy** listens on 127.0.0.1 on a port it picks, forwards plain HTTP only in absolute form to an allowed host and port, tunnels `CONNECT` only to an allowed host and port, refuses `Upgrade`, and records every refusal in `denied` for the launcher to report. It does not open TLS: the origin is the host and port. An empty or malformed allow list is refused (a proxy that allows nothing, or everything, is a mistake). Slice 6 starts it, reads `denied` after the run, and treats any entry as a finding in the report; if it cannot start, the stage does not run.
- **`hooks/lib/explore-guard.js` and `hooks/explore-guard.sh pre|post|fail`** (layers 2 and 3). Active only with `QA_AUTONOMOUS=1` and `QA_EXPLORE=1`. PreToolUse order: unreadable payload, no state folder, the kill switch (`haltSource`), the tripwire, the config (a missing, unreadable or invalid one, or one with no `explore` block, denies), the tool allowlist for the mode (`mcp__<server>__<tool>`; built-ins and other servers denied; the matcher is `.*` so they reach the hook), arguments (a `filename` argument writes a file, and a `url`/`uri`/`href` on a tool that is not for navigating are denied; typing that submits, or into a field whose name looks like a password, key, card or SSN, is denied), a navigation URL that must be exactly the test environment's origin and pass `decide()` in enforce mode (production patterns win), and the step budget. A denied call does not use a step. PostToolUse reads every `Page URL:` in the response and trips the wire on another origin, another scheme or a production pattern (`about:blank` and the browser's error page do not trip it); a post hook that cannot read what came back, or whose reader gave no answer, leaves the wire tripped.
- **The guard log** (`guard.log`, one JSON line per decision, model-chosen text cut and made one line) is the proof the hook ran. `readGuardLog(dir)` returns `{ pre, allow, deny, post, tripped, torn }`; slice 6 compares `pre` with the stream-json `tool_use` count and discards the findings on a mismatch or a torn line.
- **`scripts/explore/config.js`** validates the `explore` block (absent = the stage does not run; `{}` = observe, 40 steps; `interact` needs `disposableData: true`), resolves the three tool classes and `allowedTools`; `qa-config.schema.json` has the same block. Default tools were read from the README, not recalled: **navigate** `browser_navigate`; **observe** snapshot, take_screenshot, console_messages, network_requests, network_request, navigate_back (the design said back/forward; this server has no forward tool), wait_for; **interact** click, type, hover, handle_dialog. In no class: evaluate, `run_code_unsafe`, file_upload, press_key, fill_form, select_option, drag, tabs (opens a URL), cookies, storage, routes, network_state_set, resize, close.
- **`scripts/explore/settings.js`** builds the `--settings` file (two hooks, `matcher: ".*"`, each command setting its own environment, paths shell-quoted, written create-only with mode 0600 and never over a link) and **`scripts/explore/mcp.js`** builds the `--mcp-config` (pinned version, `--isolated`, `--headless`, the proxy, the origin option, an output folder; it never carries `--allow-unrestricted-file-access`, `--caps`, `--no-sandbox`, init scripts or a user data dir).
- **The tier gate** now also protects `hooks/lib/explore-guard.js` (the pattern had `hooks/explore-*` and `hooks/lib/url-guard.js` but not the library under `hooks/lib/`); `scripts/explore/` was already protected.
- **Decisions and limits.**
  - **Nothing in slice 5 starts a session.** The proxy, the generated files and the hooks exist and are tested from synthetic payloads and real loopback sockets; slice 6 wires them into the launcher with `claude -p`.
  - Whether `--settings` hooks load in an untrusted workspace, and whether Chromium really sends loopback traffic through the proxy with `<-loopback>`, are **live gates**: neither can be shown against mocks.
  - The proxy cannot see inside TLS, so for an `https` test environment the lock is host and port, not path. A page on the allowed origin can still send data to that origin (the point of the origin is that it is the test environment). DNS that points the test name at production is not caught by a name check; the proxy connects to the name it is given, so a test hostname that resolves to production is the owner's configuration to avoid, and the `prodUrlPatterns` check is the same limit as in `prod-guard.sh`.
  - The hook cannot undo a request already sent; that is the proxy's job, which is why it is the boundary and the hook is not.
  - **Review (independent, Sonnet) found no way to reach another origin through the hook's URL check** (23 URL probes and 13 response probes against the real functions; the proxy was read, not run, in its sandbox). It found, and these are fixed with tests: the **step budget was racy** (30 hooks at once against `maxSteps: 5` allowed 15, because the count was read before the append; it now appends first and counts after, so at most `maxSteps` calls are ever allowed, and a test runs 30 real hook processes at once); the **post hook read only the first 200,000 characters** of a response, so a page-controlled console or network listing could push the `Page URL:` line out of view (it now reads up to 5 MB and **trips the wire** on anything larger or more deeply nested, since it cannot check what it did not read); **several trailing dots were collapsed** (`host..` was taken for `host`; now at most one, in the hook and the proxy); and **typing checks were weak** (a newline in `text` presses Enter and can submit; the secret-field check read only the model-written `element`; the check ran only for tools named `*type`). Interact tools are now held to one rule set by their arguments: no `submit: true`, `text` one line of at most 200 characters with no control characters, and `element`, `target` and `ref` all checked for secret-looking names.
  - **Limits it raised and are left, for slice 6 or the live gates:** a call that navigates off-origin and then errors fires `PostToolUseFailure`, which the hook handles (since 2026-12-17) only to mark the page as changed: that event carries no page URL, so it trips nothing (the proxy still refuses the request); the hook timeout is not a deny, so a stalled `node` start would allow the call (the guard log count catches it afterwards); the post hook matches the label `Page URL:` and a newer server that renames it would stop it tripping (pinning the version, and the guard-log proof, bound this); other open tabs are not scanned; **WebRTC UDP does not go through an HTTP proxy**, so the launcher should add the Chromium switch that disables non-proxied UDP (slice 6, and a live check); `npx -y @playwright/mcp@x.y.z` has no integrity pin; the launcher must pass `--strict-mcp-config` and an empty built-in tool set as the design says (no launcher exists yet); denied calls are unbounded and each writes a log line.

### Slice 6: the exploratory session in the launcher

The launcher's fourth kind, `explore` (`run-autonomous.sh explore`), takes no id and no flags for `orchestrate.js` (there is no test run). With no `explore` block in `qa-config.json` it does nothing and exits 0 (no preflight, no proxy, no model); a bad block, a test environment that is not an http(s) URL or that matches a production pattern, or a storage state inside the repository or missing, is a harness error before anything starts.

**What was built**

- `scripts/explore/session.js`: `buildExploreArgs` and `assertSafeExploreArgs` (stream-json, `--verbose`, `--tools ""`, `--strict-mcp-config`, exactly the generated `--mcp-config` and `--settings`, `--allowedTools` last and naming only the one server's browser tools, a cost cap), `explorePrompt`, `parseStream` (counts `tool_use` blocks, de-duplicated by id) and `reconcile` (the proof). Phase 4's `assertSafeArgs` is untouched and a test proves the draft session still refuses all three flags.
- `scripts/explore/findings.js`: the findings schema and `parseFindings`. `scripts/explore/verdicts.js`: the plan steps. `scripts/explore/run.js`: the stage. `scripts/lib/draft-text.js`: `unsafeDraft` and `hasLink`, moved out of `headless.js` so both session kinds use one function.
- `launch.js`: the `explore` branch in place of the orchestrate stage, then the existing act/propose and report/budget stages. `proposals.capTier` and an `act.js` refusal for the cap. `realExec` gained `group: true`.
- `templates/ci/qa-explore.yml`: weekly and manual, read-only permissions, the model key as its only secret, no tracker token, no push credential, and the browser's own output folder is not uploaded.

**Decisions**

1. **No second model session.** The words of a finding are written by code from the validated fields (`verdicts.js`), so an exploratory run starts one session, not two. `draftable` excludes exploratory steps.
2. **A sixth kind that only the launcher can produce.** The design says any request the proxy refused is a finding; the model's closed list stays at five, and `off-origin-request` is built from `proxy.denied` (once per host and port, at most ten). A test build that calls a production host is exactly what this reports.
3. **The proof has a floor, not just a match.** `reconcile` requires the hook's decision count to equal the stream's `tool_use` count, no torn line, no tripwire, and also at least one tool call, one completed response, and one response that showed a `Page URL` on the test origin (`page: true` in the guard log, `pages` in `readGuardLog`). Without the floor, a browser that never started, or a site that was down, makes zero or useless calls, answers `{"findings":[]}`, and reads as a clean site.
4. **An answer that is not a findings document is a failed session**, not "nothing found" (prose, an array, `{}` and `{"findings": "x"}` are harness errors).
5. **Where the session runs.** In a fresh `mkdtemp` folder outside the project, so the project's settings, hooks and memory are not loaded from the working directory (print mode loads them from where it runs, and `--setting-sources` is refused). The launcher refuses a temporary folder inside the project. The session is started with `group: true`, so a timeout takes the browser server and the browser down with it.
6. **Where the state lives.** `qa-results/explore/<runId>/`: `guard/` (the hook's state), `browser/` (the server's own output), `mcp.json`, `settings.json`, `browser.json`, `plan.json`, `findings.json`. All created fresh, 0700 and 0600. The CI template uploads `plan.json` and `findings.json` and the proposals, never `browser/`.
7. **WebRTC.** `browser.json` (passed with `--config`) sets `launchOptions.args` to `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`. That the switch is honoured is a live check.
8. **Everything a page can influence is words.** Finding fields, the page address (a path may hold only characters that cannot make link syntax, and no token or marker), proxy-refused host names, and evidence lines all go through `unsafeDraft`. `unsafeDraft` itself was widened by the review: more fetching tags, reference-style link definitions, any `@mention` (an address like `a@b.co` is left alone), and a closing keyword followed by `#N`. This also tightens Phase 4's draft check.
9. **Exit codes.** 0 nothing found (or not configured), 1 findings (proposed), 2 the proof did not hold or the session failed (findings discarded), 3 halted, 5 the cost cap. The template lets 1 fail the job: something was found and a person should look.
10. **The cap.** `capTier` keys on `origin: "exploratory"`: `propose.js` records such a step at fileBug=auto, `act.js` refuses it (`EXPLORATORY`), and the launcher's tiering uses the same function. A finding is never looked up in the tracker at plan time, so a defect that is still open is proposed again each week until it is fixed; `approve.js`'s recheck is what stops a second open report.

**What the review of this slice found, and what was done** (an independent Sonnet review, then fixed test-first)

- An unparseable answer exited 0 as "nothing found", and a run that never reached a page on the test origin could pass the proof: decisions 3 and 4.
- The finding's page address and a page-chosen host name reached a tracker body without the word checks (a markdown link target, a foreign fingerprint token): decision 8.
- The session ran inside the project, where print mode loads its settings: decision 5.
- Gaps in `unsafeDraft` that page text could use: decision 8.
- `assertSafeExploreArgs` checked only the value after `--mcp-config` and `--settings`, and did not require `--allowedTools` to be last (both take lists), and did not refuse `--chrome`, `--permission-mode` or any `--dangerously-*` flag: all now refused.
- A timeout left the browser server and the browser running: `group: true`.
- Left as they are, and recorded under limits: the CI job's `GH_TOKEN` (read-only, dropped from the model session by `MODEL_ENV`, and preflight may need it) and the transitive dependencies of `npx -y @playwright/mcp@<ver>`, which no lockfile pins.

**Gates this slice adds, none checkable from here** (a live run is the only test of each; the proof turns a surprise into a failed run, never a silent pass):

1. `--output-format stream-json` needs `--verbose` in print mode, and `structured_output` is on the result line.
2. `--tools ""` with `--allowedTools mcp__…` leaves exactly those tools, and the generated `--settings` hooks load in an untrusted workspace and fire for every `tool_use` (including one for an unknown tool name).
3. The browser, started with `--proxy-server` and `--proxy-bypass '<-loopback>'`, really sends `localhost` through the proxy, and refuses an off-origin request live; `--config` with `launchOptions.args` is honoured and the WebRTC switch holds.
4. The browser build `QA_PLAYWRIGHT_VERSION` installs is the one `@playwright/mcp@0.0.87` launches.

### Slice 7: docs, the skills, acceptance part B, and what building them found

- **Acceptance part B** (`tests/autonomy/acceptance.test.js`, same mocks, real launcher, `approve.js`, `propose.js`, ledger and git; a fake model session that writes the guard log the hook would have written, and a stand-in for the proxy):
  a quarantined test that stays clean for twenty runs is proposed for lifting, a person approves, the pull request is merged and the next run proposes nothing; at `fileBug=auto` an exploratory finding is a proposal and zero tracker writes,
  the model session's environment holds no tracker token or webhook and its folder is outside the project, a person approves it and the bug is filed once, and the same finding the next week is proposed again and refused at approval (`STALE`);
  a request the proxy refused is a proposed finding; a hook log that disagrees with the session, a run that never reached a page on the origin, and a session that made no calls each end as exit 2 with nothing proposed and the proxy closed;
  at `fileBug=off` the run still explores and reports but proposes nothing, and a halted project is not explored. Run discounting of a quarantined failure inside a real run stays covered by slice 2's tests: the acceptance world stubs the test runner.
- **Found by writing part B: an exploratory run was not in the ledger.** `budget-record` refuses a run with no events, so an exploratory run's spend never reached the budget history and `report.js` could not find the run (both showed only as warnings).
  The launcher now records `run.start` (with `framework: "explore"`) before the stage and `run.end` after it (`exit` 0 and `complete` true when the stage worked, findings or not, as `orchestrate.js` does for a red run; the launcher's own exit 1 for CI is separate). Flake history is built from `test.result` records only, so this adds nothing to the quarantine policy's input.
- **Docs.** `docs/autonomy.md` gains the sixth action, the `explore` launcher kind and its exit codes, the fourth workflow and three sections (quarantine, change-driven coverage, exploratory testing), the live checks Phase 5 adds, and the limits;
  `docs/prod-safety.md` a subsection on the exploratory origin lock; the README and `CLAUDE.md` describe the three parts. `tests/autonomy/docs.test.js` keeps them honest: every action in the schema, every workflow template and every launcher kind is named, the counts
  agree, the live checks are listed, and every internal link and anchor lands (so the day a seventh action is added, a page that forgot it fails a test).
- **The skills.** `/init` writes neither new block (each turns a part on by existing) and says so; `/reconfigure` gains "Flaky-test quarantine" and "Exploratory testing" (never `interact` without the engineer saying the data is disposable and writing `disposableData: true`; the storage-state path is theirs, outside the repository, and no
  password is ever asked for) and lists all six actions; `/setup-ci` offers `qa-explore.yml` and says it has no tracker token and needs a test environment the runner can reach.
- **Preflight checks both blocks** (not in the plan; the skills needed it to be true): `scripts/preflight.sh` runs the explore and quarantine validators the run uses, so a bad block is a NO-GO before the first scheduled run. Absent blocks print nothing.
- **Not done, and why.** The `draftTests` feed from the coverage report (slice 4's decision). A `## Phase 5` section in `report.js` for explore runs beyond the ledger fix above. No acceptance part for the coverage report: it has no tier and nothing to approve, and its own tests run real git.
- **Review of this slice (independent, Sonnet); all fixed with tests unless listed under limits.**
  - A required CI variable was missing from the setup instructions: `QA_PLAYWRIGHT_VERSION` is not in `docs/autonomy.md`'s variables list or `/setup-ci`, and `qa-explore.yml` fails without it. `docs.test.js` now reads each template's `vars.` names and requires both pages to name them, so the next template cannot repeat it.
  - Once an exploratory run was in the ledger, `report.js` read its `run.end exit 1` as "ended with an error", and a run with no tests as "ran no tests" and not green (so every clean weekly run would have been posted to Slack as a failure at `postResults=auto`). The run now records exit 0, and `summary.js` says "explored the test environment" for a run whose `run.start` has `framework: "explore"` (green when it exits 0, so Slack stays quiet: the findings reach people as proposals).
  - Doc claims the code did not back: explore spend "counts toward the budget" (limits are per run; nothing sums them), "uploads only plans, findings and proposals" (it also uploads `audit.jsonl`), "all three kinds" of workflow share a cache prefix (there are four), a skill saying the exploratory job "gets no token" (it has the read-only `GH_TOKEN`, which the model session never sees), and no mention that an exploratory run takes no environment lock. All corrected, and a test refuses the budget claim.
  - `/reconfigure` carried an example that set `maxTests = 5`, which loosens the default of 3 if applied as written: replaced by "turn it on with the defaults, then set only the keys the engineer named". `docs.test.js` refuses a numeric example.
  - Preflight: a `triage` that is not an object made the quarantine check skip silently (a `jq` error): guarded and tested. The new blocks are NO-GO for **every** run kind, a nightly run included; that is stricter than before for a bad quarantine block (it was a warning that nothing was quarantined) and is documented, as is that the test URL and storage-state file are checked only when the exploratory run starts.
  - Weak tests tightened: the exit-code check read the CI bullet instead of the exit-code table; the `/reconfigure` action check passed on the menu heading; the anchor slug dropped underscores; the audit-allow check missed a joined action name.
  - **Limits left:** `run.end` is written before the later stages, so a `propose.js` failure or a halt before the report can leave the ledger saying `complete: true` for a launcher exit of 2 or 3 (`orchestrate.js` behaves the same way). A clean exploratory run is "green" in the report whether or not it found something (the count lives in `findings.json` and the proposals).

### The first live runs (2026-12-17): what the gates showed, and the two defects they found

Run by hand against Closet's local production build (`vite preview` on 4173), with `claude` 2.1.294, `@playwright/mcp@0.0.87` and the browser build of `playwright@1.66.0-alpha-2026-12-10` (the version the server pins), `fileBug` held at `propose`. Six sessions in all; nothing was filed.

- **Shown:** stream-json needs and works with `--verbose`; `--tools ""` with `--allowedTools mcp__playwright__…` left the session the browser tools plus one tool of the CLI's own; the generated `--settings` hooks loaded in an untrusted workspace and fired for every call (the hook's decision count equalled the stream's tool-call count, so the proof held); `structured_output` arrives on the result line; the pinned browser build starts.
- **Defect 1, found by the first run (exit 2):** `--json-schema` makes the CLI give the model a built-in tool named `StructuredOutput`, and the findings document is that call's input. The hook denied it (`TOOL_NOT_ALLOWED`), so the session could never answer. The guard now allows exactly that name: logged like any call (the count proof needs that), not a step against `maxSteps`, still subject to the kill switch, the tripwire and the config checks. The proof "an answer that is not a findings document is a failed run" is what turned this into a loud failure and not a clean site.
- **Defect 2, found by the second and third runs:** the proxy's refusal list held only Chromium's **own** background requests (autofill, component updates, connectivity checks: `content-autofill.googleapis.com`, `www.gstatic.com`, `clients2.google.com`, `www.google.com`), which appear nowhere in Closet's source or build, and each became a proposed bug. A page's own off-origin requests never reached the proxy at all: the browser server's `--allowed-origins` blocked them first (`net::ERR_BLOCKED_BY_CLIENT`), so the design's "every refusal is a finding" was true only of the noise. Turning off Chromium's background networking with launch switches was tried and did not help (the hosts changed from run to run), and was removed.
  What the build does now: the post hook records the page's own network log (`network-log` in the guard folder: `read`, `seen <host:port>`, `blocked <host:port>`). A host the log shows as blocked (`ERR_BLOCKED_BY_CLIENT` or `ERR_TUNNEL_CONNECTION_FAILED`, and not the test origin) is proposed as an `off-origin-request` finding by code; a proxy refusal is proposed only if its host is also in the log; the rest are named in a warning and in `findings.json` (`refusedUnattributed`); a session that never read the log gets a warning, and the prompt asks it to read the log before answering.
- **Shown after the fix:** against Closet itself, exit 0, no proposals, the browser's two hosts named in a warning. Against a copy of Closet with a `fetch` and an `<img>` to two other hosts injected, exit 1 and exactly two proposals, one per host, with the model itself reporting nothing.
- **What the independent review of that fix found, all fixed test-first:** the line pattern was not anchored, so a page title, a header or a body in a response could carry a forged request line and so a forged finding (now: only a line that starts with `<n>. [METHOD] <url>` counts, and only the list tool is read, not the detail tool); `browser_network_requests` lists only what came after the **last navigation** unless `all: true` is passed, and a `filter` hides requests, so the hook now denies a read that is not `all: true` or carries a filter, and a page loaded or acted on after the last read makes the log incomplete (a warning); a response over the 2000-host cap was cut without a word (now a `truncated` line and a warning); and a proxy refusal with no host and port (a malformed CONNECT, an upgrade) was dropped from `findings.json` without a trace (now counted in a warning and in `refusedUnparsed`).
- **What a second independent review of those fixes found, all fixed test-first:** (1) the anchor stopped a title or a header from passing for a request line, but not a **line break inside text the page wrote**: a dialog's message is printed raw in the "Modal state" section, and in observe mode the dialog stays pending, so every later response carried it (now only the lines of the first section, "### Result", count, and only if the response begins with it); (2) `nav` was written only for navigate and interact tools, so `browser_navigate_back` and `browser_wait_for`, which are in the observe class, left the log marked complete (now every tool of the browser server except the pure observers counts, so a tool a project adds is not assumed harmless); (3) a call that failed, such as a navigation that timed out, fires `PostToolUseFailure`, which was not registered (now it is, as `explore-guard.sh fail`, and it only marks the page as changed); (4) the post hooks of calls that overlap finish in any order, so a change could be written before the read it overlapped (now a read is bracketed by a `readstart` line written when it is allowed, and a change after that point is not covered by it).
- **A count mismatch, found and explained by the diagnostics:** an injected-site run ended "the session made 6 tool call(s) and the hook decided 5" and the next three were clean. The launcher now writes `session-tools.json` (names in order, and a one-line note on any call whose result was an error) into the run folder, and a mismatch names the calls and the first errors in its message. The next mismatch (run 10) named it: the session's first `StructuredOutput` call was turned down by the CLI itself (`InputValidationError`: the findings document could not be parsed as JSON) before any hook ran, and its retry went through. The CLI's own answer tool is checked by the CLI first, so a call of it that came back as an error is not one the hook should have decided. Only that tool is exempt, once per call, and a browser call that errored still must have a hook decision (tests for both). The proof is otherwise unchanged.
- **A test that had become a time bomb on `main`:** the quarantine acceptance test approved a proposal written under the launcher's fake clock (2026-12-10) with the real clock, so once seven days passed (2026-12-17T02:00Z) its `EXPIRED` check failed every run. The approve call now gets the same fake clock.
- **Limits left, none shown:** that `localhost` itself goes through the proxy (the `<-loopback>` bypass: a refusal list shows the proxy is in the path, not that loopback traffic uses it), the WebRTC switch, whether `--max-turns` is enforced, and a real Actions run. One machine, one app, one run each after the fixes. A page's request is found only if the session reads the log (the prompt asks; a run that does not says so); a redirect or a request that fails with another error is not counted as blocked.
