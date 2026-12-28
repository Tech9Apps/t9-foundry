# Autonomous mode

An autonomous run is a QA run nobody starts by hand: a nightly schedule, a ticket reaching "Ready for QA", or a pull request. It runs the suite, triages the
failures, and then does only what you have **explicitly allowed it to write**. This page is the operator's guide. The reasoning behind it is in
[phase-4-design.md](./phase-4-design.md) (tiers, launcher, CI) and [phase-5-design.md](./phase-5-design.md) (quarantine, change-driven coverage, exploratory testing); the production protections it rests on are in [prod-safety.md](./prod-safety.md).

> **Status.** Almost everything here is verified against mocks and a fake `claude`: the acceptance scenario (`tests/autonomy/acceptance.test.js`, parts A and B) has not run against a real tracker or on a real runner.
> What has run live: the exploratory stage, driving a real browser with a real model session on one machine (2026-12-17), and the `qa-explore.yml` workflow on GitHub Actions, on a self-hosted runner (three runs, 2026-12-21; see
> [the model on your own machine](#the-model-on-your-own-machine-a-self-hosted-runner)). The nightly, ticket and pull-request workflows have never run on GitHub Actions, and no autonomous run has touched a real tracker. Exploration is off until the project
> writes an `explore` block, and its live checks are listed below. Before you turn any action to `auto`, or turn exploration on, on a real project, do the [first live run](#before-you-turn-anything-to-auto).

## The one idea: tiers

Every action that writes somewhere other than your working tree has a tier, set per project in `qa-config.json`:

```json
"autonomy": {
  "dryRun": false,
  "actions": {
    "draftTests":  "propose",
    "postTests":   "propose",
    "postResults": "propose",
    "fileBug":     "propose",
    "healTests":   "propose",
    "quarantine":  "propose"
  }
}
```

| Tier | What happens |
|---|---|
| `off` | The action never happens. |
| `propose` | The exact thing that would be written is saved under `.qa-ledger/proposals/` for a person to approve. **Nothing remote is written.** |
| `auto` | It is done, then recorded in the audit log. |

- **No `autonomy` block, or an action left out, means `propose`.** Silence never turns an action on.
- `dryRun: true` (or `--dry-run`) makes every `auto` behave as `propose` for that run.
- A flag can **tighten** and never loosen: `--tier fileBug=off` works; `--tier fileBug=auto` over a `propose` config is refused. The same holds for the
  `QA_TIERS` environment variable.
- The six actions and what each one governs:

| Action | Governs | At `auto` |
|---|---|---|
| `draftTests` | starting a model session to draft words | the launcher starts a session when a failure needs a bug written, and for a `ticket` run one that drafts the ticket's manual test cases ([below](#test-cases-for-a-ticket)) and, with a `specDrafting` block, one that drafts automated tests from them ([below](#automated-tests-for-a-ticket)) |
| `postTests` | creating test cases on the ticket | the drafted cases are created and linked, once each (ledger keys). **Nobody reviews them first:** setting `auto` is the approval |
| `postResults` | the run summary: to Slack, and on the ticket for a `ticket` run | both are posted; Slack is failure-only by default, the ticket gets one comment for every run |
| `fileBug` | filing a bug, or commenting on the one already filed for a failure | bugs are filed once per failure fingerprint |
| `healTests` | self-healing a stale selector, and publishing the result | the fix is pushed as a `qa/heal-*` branch and opened as a pull request. **A person merges it.** It also needs `triage.selfHeal.enabled` in `qa-config.json`: the launcher never turns healing on, it only turns it off. |
| `quarantine` | changing the committed list of quarantined flaky tests (`qa-quarantine.json`), see [Quarantining flaky tests](#quarantining-flaky-tests) | the change is built on a `qa/quarantine-*` branch and opened as a pull request. **A person merges it.** It also needs a `triage.quarantine` block: without one the policy does not run. |

**What `propose` records.** Only the steps that write to the tracker (filing a bug, a regression, a comment on a bug already filed) become a saved proposal for a person to approve. So does the ticket summary at
`postResults` = `propose`, as proposal number `999999` of the run (`approve.js <runId> 999999 --confirm <hash>`). The Slack post is not made at `propose`, and `healTests` at `propose` does nothing: the heal does not run. `--dry-run` and `--tier` go to every stage, so a dry run over an `auto` config saves the proposals that `auto` would have acted on.

A heal is never pushed to a default branch, never by a raw `git push`, and never with force: one script (`scripts/autonomy/publish-heal.js`) is the only
code path that pushes, and it pushes only the commit the heal kept.

## Starting a run

```bash
bash scripts/run-autonomous.sh nightly                       # the whole suite, no ticket
bash scripts/run-autonomous.sh ticket ABC-12                 # one ticket
bash scripts/run-autonomous.sh pr 42 --dry-run               # a pull request, read-only
bash scripts/run-autonomous.sh explore                       # an exploratory browser session against the test environment (needs an `explore` block)
bash scripts/run-autonomous.sh nightly --tier fileBug=off    # tighten one action for this run
bash scripts/run-autonomous.sh nightly -- --framework playwright --spec e2e/checkout.spec.ts   # flags after -- go to the orchestrator
```

The stages, in order: the kill switch; preflight; the budget check (a lock or a cooldown refuses the run); for a `ticket` run, the
[test cases](#test-cases-for-a-ticket) and then, if turned on, the [drafted automated tests](#automated-tests-for-a-ticket); the test run, re-runs and triage (plain code, no model); one model session, only if a failure needs a bug written up;
`act.js` for the actions at `auto`, `propose.js` for those at `propose`; `publish-heal.js`; the report; the budget record. A green run, or one with nothing to
write up, never starts a model, except a `ticket` run at `draftTests` = `auto`.

Every model session has **no tools at all**. The bug-writing one is shown the failures (marked untrusted, size-capped) and answers with JSON drafts; code validates each draft
(only a failure it was asked about, no other failure's fingerprint token, no harness marker, no image or fetching markup, no `@everyone`) and writes the files.
Text in a ticket that tells the model to do something has nothing to do it with.

## Test cases for a ticket

A `ticket` run at `draftTests` = `auto` drafts the ticket's **manual** test cases before the tests run. Automated tests are a [separate stage](#automated-tests-for-a-ticket).

1. **Not drafted twice.** A ticket with posted cases (the run ledger, then the tracker's own marker), or with proposals still waiting for a person, gets no new draft. A ticket
   with no description and no acceptance criteria gets none either: criteria are never invented. An edited ticket is not redrafted: delete its cases on the tracker, then
   `node scripts/ledger/cli.js forget --key <key>` for each.
2. **What the model is sent:** the ticket's title, description and criteria, and up to 10 committed source files (40,000 characters): the ones the ticket names by path, then
   the ones the current branch changes against `origin`'s default branch. **Your application source is therefore sent to the model.** Never `.env`, an ignored or untracked file,
   a file or folder named like a secret, or a test; secrets of a known shape, in a file or in the ticket's own text, are masked, which is not every secret. On a checkout of the default branch, a ticket that names no path sends no source.
3. **Checked by code:** at most 20 cases; a case that is too long, the wrong shape, or holds a link, markup, a mention, a marker, a leading `/command` or something like a credential is dropped whole.
4. **Posted** at `postTests` = `auto` with `post-tests.js`. At `propose`, one proposal per case (numbers from `900001`): approving one creates it and links it. At `off`, the
   file is only kept, in `qa-results/<runId>-cases/`.

A drafting or posting failure is a warning and the tests still run. The kill switch, or the session stopping at its cost cap, stops the run. One cost cap
(`budget.maxCostUsd`, or $1) covers both model sessions: the bug-writing one is given what the first did not spend. A post that only partly succeeded is **not finished
by a later run**; the warning names the command that finishes it. A post that put nothing on the ticket names no command: a later run drafts again.

| Exit | Meaning |
|---|---|
| 0 | passed, or nothing to do |
| 1 | tests failed (triaged, and acted on or proposed according to the tiers) |
| 2 | harness error: preflight failed, a bad flag, no ledger, or a stage could not run |
| 3 | **halted** by the kill switch |
| 4 | refused to start: another run holds the lock, or the ticket is inside its cooldown |
| 5 | stopped by a budget (wall clock, or the model session's cost cap) |

The `explore` kind has no test run, so its codes read differently: **0** nothing found (or no `explore` block: it says so and does nothing), **1** something was found (proposed, never filed),
**2** the session failed or the proof that the guard ran did not hold (its findings are thrown away), **3** halted, **5** the session hit its cost cap. See [Exploratory testing](#exploratory-testing).

## Automated tests for a ticket

Off unless `qa-config.json` has `"specDrafting": {}` (design: [phase-7-design.md](./phase-7-design.md)). **In this version nothing is pushed and no pull request is opened:** drafts wait as a proposal, and approving one builds a local branch.

It needs `draftTests` = `auto`, `testFramework.type` = `playwright`, an e2e folder inside the repository the run is in (`testOutput.e2eTestsPath`, else `testFramework.testDir`) and test cases drafted **in the same run**. After the test cases and before the tests:

1. **Not drafted twice:** not for a ticket whose branch was already built, whose drafts wait for a person, or whose `qa/draft-<ticket>` branch exists locally or as `origin`'s remote-tracking copy. A failed or rejected draft is not retried by a ticket that already has posted cases.
2. **What the model is sent:** the ticket, this run's test cases, the committed Playwright config, page objects and fixtures, and the source files the test-case session is chosen from, under the same ignore, secret-name, size and masking rules. The session has no tools and is given at most half of what the cases session left of the cost cap.
3. **Checked by code.** Code chooses every path (`<e2e>/tests/<name>.spec.ts.draft`, or `<e2e>/<name>.spec.ts.draft` when there is no `tests/` folder, and `<e2e>/pages/<name>.page.ts.draft`); a taken path is refused. At most 5 files. A file is dropped whole if it imports anything but `@playwright/test` or a file in the e2e folder, holds any literal URL, a production pattern or what looks like a literal credential (including one to fall back on, `?? 'x'`), takes anything but `test`, `expect` and types from `@playwright/test`, launches or connects to a browser, names a file by an absolute path or one with `..`, puts a name together inside `[...]`, escaped or invisible characters, `require`, a dynamic import, `eval`, `Function`, `fetch`, the `request` fixture or another network call, or uses `process` for anything but `process.env.NAME`. A spec must name a case of this run. **These catch mistakes and crude injection. They are not a sandbox, and nothing checks that a draft even parses.**
4. **Saved as a proposal.** Nothing is written into the working tree. A person reads and approves it at a terminal:

```bash
node scripts/autonomy/approve.js <runId> specs --show           # prints the drafted files and the hash of what it shows; decides nothing
node scripts/autonomy/approve.js <runId> specs --confirm <hash> # builds the local branch qa/draft-<ticket>
node scripts/autonomy/approve.js <runId> specs --reject
```

Approving checks the files again and commits them to `qa/draft-<ticket>` on `origin`'s default branch (or `--base REF`) with git plumbing, refusing if the commit holds anything but the approved files, and prints the base ref and sha it built on. That base is this clone's copy: check it against the real remote before pushing. Your checkout, index and `HEAD` are not touched and nothing is pushed. Every file name ends in `.draft`, which no runner picks up; to accept one, rename it without `.draft`, read it and merge it. `draftTests` = `off`, the kill switch or a missing `specDrafting` block refuse approval. The proposal lives in the run ledger, so approve it from a checkout that has that ledger. A run with two different spec proposals on record can only be rejected. A local branch named `qa` has to be renamed first.

A failure here is a warning and the tests still run; the kill switch or the session's cost cap stop the run.

## Approving a proposal

At `propose`, `propose.js` writes one file per pending action to `.qa-ledger/proposals/<runId>/<n>.json`. A person reads it and approves from a terminal:

```bash
node scripts/autonomy/approve.js <runId> <n> --confirm <hash>   # run the stored input once, under the same ledger key
node scripts/autonomy/approve.js <runId> <n> --reject
```

Approval needs a terminal (a person), the `--confirm` hash printed for that exact proposal, and a proposal that has not expired (7 days) and still matches the
audit log. A forged or edited proposal file is refused. A model session cannot approve, and the gate refuses the script to one.

An approval is the yes a `propose` tier waits for. It does not override the [kill switch](#stopping-everything-the-kill-switch) or a tier of `off`: with either, nothing is
written (`HALTED` or `TIER_OFF`) and the proposal stays pending until it expires. Approving therefore needs the project's `qa-config.json`; `--reject` works regardless.

## Quarantining flaky tests

A test that fails and then passes on a re-run costs everyone's attention every night. Quarantine sets such a test aside, **by a reviewed commit and not by a model's say-so**: the list is a file in the
repository, `qa-quarantine.json`, and it changes only through a pull request a person merges.

- **It is off until the project asks.** The policy runs only when `qa-config.json` has a `triage.quarantine` block (`{}` is enough: the defaults apply). Defaults: a test is proposed when it flips in at
  least **30%** of its last **20** runs; at most **5%** of the suite, or **3** tests (the smaller), may be quarantined; a quarantined test is proposed for lifting after **20** clean runs in a row;
  a test that has failed everywhere (no pass in any phase) for **3** runs in a row is a regression, not a flake, and is proposed for removal from the list (`resurface`). Every number is a key of the
  block (`minRate`, `minRuns`, `maxFraction`, `maxTests`, `cleanRuns`, `consistentFailRuns`); so are `file` and `readFrom`. A suite under 20 tests can never quarantine anything at the defaults
  (5% of 19 is 0, and the report says so): raise `maxFraction`.
- **What a run does with the list.** A failure of a listed test leaves the totals (`totals.quarantined` counts it), is not re-run, not triaged, not healed and files no bug, and the report lists it under
  "Quarantined". A pull request run reads the list **from the base branch** whatever `readFrom` says, so a change cannot quarantine its own failing test (`qa-on-pr.yml` passes `--quarantine-base`).
  The key is spec plus name: a regression of the same name in another spec is not swallowed.
- **Who proposes.** After a completed **nightly** run (never for a ticket or a pull request run), `scripts/quarantine/evaluate.js` reads the run history from the ledger and proposes `add`, `lift` and
  `resurface` changes, each with the numbers that justified it. A run that was an environment failure is set aside, not counted as flips.
- **The `quarantine` tier** decides what happens next. `off`: the policy does not run. `propose` (the default): ONE proposal per run, nothing built. `auto`: `apply.js` builds
  `qa/quarantine-<run>` from the default branch and `publish-heal.js` pushes it and opens the pull request. **It never pushes to a default branch, and a person merges.**
- **Approving a proposal** is its own command, from a terminal:

  ```bash
  node scripts/autonomy/approve.js <runId> quarantine --confirm <hash>
  ```

  It checks that the list on the base branch is still the one the policy read, builds the branch, and opens the pull request. A model session cannot do this: it is refused under `QA_AUTONOMOUS`
  and without a terminal, and the gate denies the command to a model.
- **Protected.** The gate denies a model's file or shell write to `qa-quarantine.json` and to `scripts/quarantine/`, and the launcher hashes the list before the run, before the stage and at the end: a change in
  between is a harness error and nothing is acted on.

## Change-driven coverage

`node scripts/coverage/impact.js --base origin/main` says which **changed** source modules no test is statically seen to reach, which modules are new and untested, and which referencing tests did not change
while the module's exports or routes did. `qa-on-pr.yml` runs it on every pull request and writes the result to the step summary and to `qa-results/coverage-impact.json`.

It is a **static heuristic** and says so: it reads imports and file names, so it misses tests that reach code through an alias, a dynamic path, a framework convention or an HTTP call, and it can name a gap that
is not one. Every finding reads "no static reference found", never "not tested". It is read-only (no project code runs, no model, no request), it reports and never judges (exit 0 whatever it finds), it posts
no pull request comment, and it has no tier. The optional feed that would turn a finding into a test draft is not built.

## Exploratory testing

A model drives a headless browser against your **test** environment and reports what looks broken (a console error, a failed request, a dead link, an error state, a broken render). It is **off until the project writes
an `explore` block** in `qa-config.json`; `{}` turns it on with the safe defaults:

```json
"explore": { "mode": "observe", "maxSteps": 40 }
```

`scripts/preflight.sh` checks the block (and a `triage.quarantine` block) with the validators the run uses, so a mistake in a key or a value is a NO-GO for every kind of run (a nightly run included) before the first exploratory one, not a failure during it. The test environment's URL and the storage-state file are checked when the exploratory run starts, not by preflight.

`mode: "observe"` (the default) allows navigation, snapshots, screenshots and console and network reads only. `"interact"` adds clicking and typing into fields that are not secrets and **refuses to start unless
`explore.disposableData` is `true`**, your statement that the environment holds data nobody minds losing. `server` and `serverVersion` (an exact `@playwright/mcp` version, never `latest`) and `tools` are the other keys.

```bash
bash scripts/run-autonomous.sh explore --config qa-config.json
```

**Three layers keep it on the test environment**, so that no one of them has to be perfect:

1. **The launcher's proxy.** The browser reaches the network only through a small filtering proxy the launcher starts, which forwards to the test environment's host and port and refuses everything else. This is the
   boundary. A request the page makes to another host is usually blocked even earlier, inside the browser, by the browser server's own origin setting (`net::ERR_BLOCKED_BY_CLIENT`), and never reaches the proxy. Either way the
   run reports it, by code, from **the page's own network log** (the session is asked to read it whole after the last page it loads, and the hook denies a read that is not `all: true` or that carries a filter; only the request lines at the top of the response are read, because the sections after them carry text the page wrote): each other host the log shows as blocked is proposed as an `off-origin-request` finding, so a test build that calls a production host is
   what you hear about. The browser's own background requests (autofill, updates, connectivity checks) also reach the proxy and are refused, but they are not in the page's log: they are named in a warning and in `findings.json` (`refusedUnattributed`),
   never proposed. A run says so in a warning when it cannot be sure it saw everything the page asked for: the session never read the log, a page was loaded, waited on, gone back on or acted on after its last read (a call that failed counts), the log was longer than the hook records (2000 hosts), or a refusal had no host and port to attribute (counted in `findings.json`).
2. **A hook on every tool call** (`hooks/explore-guard.sh`, loaded from a generated `--settings` file): it denies a tool outside the allowlist for the mode, a URL that is not exactly the test origin, a production
   pattern match, a file-writing argument, a submit or a password-looking field, and the call after `maxSteps`. It fails closed.
3. **A tripwire.** After each response the hook checks the page's own URL; a page that landed elsewhere trips a wire and every later call is denied.

**The run proves the guard ran, or its findings are thrown away.** The hook writes one line per decision. The launcher compares that count with the number of tool calls the session says it made, and also requires
at least one completed response and at least one response that showed a page **on the test origin**. A hook that never loaded, a browser that never started, a site that was down and a session that made no
calls all end the run as exit 2 with the findings discarded, instead of looking like a clean site. An answer that is not a findings document is the same failure.

**The model session has no built-in tools** (only the one browser server's tools, by name), runs in an empty temporary folder outside the project, in its own process group, with an environment that holds no tracker
token, webhook or cloud key (only its model key). The text a page shows it is untrusted, and so is everything it reports: a finding must pass a closed list of kinds and a text check (no off-origin URL, no token,
no marker, no markup, no mention, no link) or it is dropped, and the bug text is written by code from the validated fields, so there is no second model session.

**A finding is only ever a proposal.** Whatever `fileBug` says, an exploratory finding becomes a proposal (`origin: "exploratory"`, title `[exploratory] …`, confidence at most 0.6) that a person approves with
`approve.js <runId> <n> --confirm <hash>`, like any other; `act.js` refuses such a step even if invoked directly. At `fileBug: "off"` the run still explores and writes `findings.json`, and proposes nothing. The run does
not look in the tracker, so a defect still open is proposed again each week; approving it a second time is refused (`STALE`: comment on the bug already filed).

- **A logged-in user.** Supply a Playwright storage-state file you wrote yourself, **outside the repository**, and name it in `explore.storageStatePath` (an absolute path; inside the repository is refused). The agent
  never logs in, and no password reaches the model.
- **What a run leaves**: `qa-results/explore/<runId>/` with `plan.json`, `findings.json` and the generated configs (the browser's own output folder is never uploaded by CI). The run is in the ledger like any other, so its
  cost and wall clock are written to its record and `report.js` can find it (it reads "explored the test environment", not a test count). Budget limits apply to one run at a time (the session's cost cap and the wall clock), and nothing adds one
  run's spend to the next's. An exploratory run takes no environment lock, so it can overlap a nightly run; its own `concurrency:` group stops only a second exploratory run.
- **In CI**: `templates/ci/qa-explore.yml` runs weekly and on demand with read-only permissions, **no tracker token and no push credential**, the model key as its only secret, a pinned harness, CLI and Playwright
  version (`QA_PLAYWRIGHT_VERSION`), and uploads only the plans, findings, proposals and the audit log (`audit.jsonl`). Exit 1 (something found) fails the job on purpose: someone should look.

## Setting it up in CI

`/setup-ci` offers four workflows from `templates/ci/`: `qa-nightly.yml`, `qa-on-ticket.yml`, `qa-on-pr.yml` and `qa-explore.yml` (the last is [its own section](#exploratory-testing)). They are checked as text, as parsed YAML, and by running their shell steps
(`tests/autonomy/templates.test.js`); **only `qa-explore.yml` has been run on GitHub Actions** (and on a self-hosted runner, with edits), so the first run of each of the other three is a test of the workflow itself. That first run of `qa-explore.yml` found a real defect (the harness crashed inside an ES-module project; fixed in PR #33), which the text checks could not.

- **`qa-config.json` must be in the checkout.** The workflows run `--config "$GITHUB_WORKSPACE/qa-config.json"`, and the harness's own `.gitignore` ignores that file, so a project that
  runs in CI commits its own (it holds names of environment variables, never values; check it before you commit it). Set `codeRepository.localPath` to `.` there, and set
  `ticketSource.<type>.tokenEnvVar` to `QA_TRACKER_TOKEN`: if it is unset the GitHub adapter falls back to `GH_TOKEN`, the job's repository token, which cannot write issues.
- **Variables** (Settings → Secrets and variables → Actions → Variables): `QA_HARNESS_REPOSITORY`, `QA_HARNESS_REF`, `QA_CLAUDE_CLI_VERSION`, `QA_HALT`, and, for `qa-explore.yml` only, `QA_PLAYWRIGHT_VERSION` (an exact version of the `playwright` package that installs the browser: the job fails without it). The run **refuses to start** unless
  `QA_HARNESS_REF` is a full commit sha or a version tag (an empty ref would check out the harness's default branch and run it with your secrets) and `QA_CLAUDE_CLI_VERSION` is an exact version.
  A **commit sha is the only pin that cannot be moved**: a tag can be deleted and made again, and a branch can be named like one. Use a sha for anything that holds real secrets.
- **Secrets:** `ANTHROPIC_API_KEY`, `QA_TRACKER_TOKEN`, optionally `QA_SLACK_WEBHOOK`, and `QA_HARNESS_TOKEN` only if the harness repository is private. They are names in the workflow files,
  never values. A secret is given only to the `Run` step (and `QA_HARNESS_TOKEN` to the harness checkout), not to the install steps, so a dependency's install script does not see it.
- **Scope the tracker token to the sandbox project only** (for GitHub: a fine-grained token with Issues read/write on one repository). If it is stolen or misused, that is all it can reach.
- **Publishing a heal needs three things the workflow sets up**, and one it cannot: an author for the heal commit, the repository's default branch (`origin/HEAD`), and a credential. The credential is
  the job's `GITHUB_TOKEN` (`contents: write`, this repository), written to the runner's **global** git config, because `publish-heal.js` refuses a repository whose *own* config carries a
  credential. It is readable there by the project's tests for the rest of the job. The thing it cannot do: turn on the repository setting **"Allow GitHub Actions to create and approve pull requests"**,
  without which the pull request cannot be opened. Not run on a real runner yet.
- **At `propose`, read the proposals from the run's artifact.** Each run uploads `qa-results/`, `.qa-ledger/audit.jsonl` and `.qa-ledger/proposals/` as the `qa-results` artifact (14 days; the upload names hidden files on purpose, because `.qa-ledger` starts with a dot).
  To approve: download the artifact and extract `audit.jsonl` and `proposals/` into the **`.qa-ledger/` folder your `qa-config.json` names** (its `ledger.dir`) in a checkout of the project, then run
  `node scripts/autonomy/approve.js <runId> <n> --confirm <hash>` from a terminal, with **no** `--ledger-dir`: `approve.js` refuses a ledger folder other than the one the config names. `<runId>` is the
  run id inside the files (for example `auto-nightly-20261210T020000Z`), not the lowercased folder name under `proposals/`. `approve.js` checks the proposal against that `audit.jsonl`; the write it
  makes is recorded in your copy, not in CI's cached ledger, so the tracker's own dedupe is what stops the next nightly run from filing it again.
- The workflows never use `pull_request_target`; a pull request from a fork runs with no secrets and runs the tests only. A same-repository pull request runs the project's tests **with the
  secrets in the environment**, so only people you would trust with those secrets should be able to open one. That workflow is read-only by default (`--dry-run`, self-heal off). A pull request opened by Dependabot gets no secrets from GitHub, so it takes the tests-only path as a fork does. This workflow keeps **no
  ledger between runs**, so it has no cooldown or budget history: every push starts a model session, capped only by `--max-budget-usd`. Watch the cost on a busy repository.
- Ticket text, labels and dispatch payloads reach the run only through environment variables, never inside a `run:` line; a test checks the templates for that. A label other than
  `ready-for-qa` gets a concurrency group of its own, so it cannot cancel a waiting run.
- `concurrency:` groups exclude overlapping runs of **one workflow** (the ledger's file lock covers one machine). A nightly run and a ticket run can overlap, and so can two ticket runs for
  different tickets.
- **The run ledger** (cooldowns, budget history, what was filed) is kept between runs with the Actions cache, restored before the run and saved after it **even when the run failed**.
  All the ledger-keeping workflows share one key prefix; two runs that overlap each save their own copy and the later one is the one restored, so the other's records can be missing. The tracker's search and the
  open-pull-request check still stop a duplicate bug or pull request; a cooldown or a budget total may not see the lost run.
- The harness is checked out into `.qa-harness/` inside the workspace, and Node reads each `.js` file's module type from the nearest `package.json` above it. The harness's `scripts/package.json` and `hooks/package.json` say `"type": "commonjs"` so a project of
  `"type": "module"` (most Vite and modern React apps) does not turn the harness into ES modules. (They are not at the repository root: that would stop Node detecting the ESM syntax of the TypeScript templates, which the guard tests rely on.) Without it, the first real GitHub Actions run, on exactly such an app, crashed in `launch.js` with "require is not defined in ES module scope" before doing anything
  (`tests/autonomy/esm-host.test.js` now checks this). If your test runner scans the whole repository for specs (Playwright's default `testDir` can), point it at your tests'
  folder so it does not pick up the harness's own files.
- The install steps (`npm ci`, `setup-node`) and the fork step (`npx playwright test`) assume a Node project with Playwright; edit them for another stack.
- Exit 3 (halted) and 4 (refused) end the job green with a notice; any other non-zero exit fails it.

## The model on your own machine: a self-hosted runner

The templates pass `ANTHROPIC_API_KEY` to the run step, a separate console account that no design decision had chosen ([the reasoning and the other options](./local-runner-design.md)). If you would rather the model stage use only the Claude account you already sign in to, run it on **a machine where you are signed in to `claude`**: a self-hosted GitHub runner started by hand. The run then holds no model credential in GitHub at all.

Make the variant from the shipped exploratory template with `node scripts/autonomy/localize-workflow.js templates/ci/qa-explore.yml --out .github/workflows/qa-explore.yml` (`--labels` sets the runner labels, default `self-hosted,macOS,qa-local`; `--out` writes the file only when the whole variant was made, which a shell redirect would not). It makes **`qa-explore.yml` only**, and it refuses the others for what they do: **`qa-on-pr.yml` and `qa-on-ticket.yml`** start on events other people can cause (a pull request, a label), which on your machine would run their text as you; **`qa-nightly.yml`** has a git step that writes the runner's **global git config** (your git identity and an auth header, left in `~/.gitconfig` of a machine that persists between runs), so it is not offered until that step uses a per-job config. What the variant changes: `runs-on` is the labelled runner; no schedule, so a person dispatches it; a step that **checks** the signed-in `claude` reports exactly `QA_CLAUDE_CLI_VERSION` instead of installing one over yours; no `ANTHROPIC_API_KEY` (in the step or the header's secrets list); `playwright install` without `--with-deps`; and a banner at the top saying so. The finished text is checked as well: its only trigger is `workflow_dispatch`, every job is on a self-hosted runner, and the model key is not named anywhere (an expression is expanded even inside a shell comment). Spellings it does not recognise are refused, and the git-config refusal is a heuristic against the known shape, not a proof. The file is derived, so change the template and make it again rather than editing the differences. **It does not add steps that build and start your app** (needed when the test URL is `localhost`) **or stop it afterwards**: add them yourself, as the runs on 2026-12-21 did.

- **Register the runner to one private repository with no other collaborators, and never to a public one.** A runner runs the repository's workflows as you, with your login; a pull request from a stranger on a public repository would run on your machine. Give the workflow `workflow_dispatch` only.
- **Start it by hand in a normal terminal (`./run.sh`), from a shell where `claude` resolves** (the runner records `PATH` when you configure it). Running it as a background service was not tried; the login is in your keychain, which a service may not read.
- Anyone who can push a branch to that repository can edit the workflow and run it on your machine (a `workflow_dispatch`-only workflow can still be dispatched from a branch): keep write access to yourself.
- The run installs and builds the project (`npm ci`, `npm run build`), which runs the project's install scripts as you.
- If `ANTHROPIC_API_KEY` is set in the shell that starts the runner, `claude` may use it in place of your login and bill that account instead: unset it first.
- It uses your plan's limits, and only runs while it is running and the machine is awake. The configured cost cap limits one session.
- What the three runs showed, and what they did not, is in [local-runner-design.md](./local-runner-design.md): the setup steps, a clean exploratory run, and an injected run that found both seeded off-origin hosts and wrote two pending proposals, nothing filed.

## Stopping everything: the kill switch

Any one of these halts autonomous work:

1. **`.qa-halt`** (an empty file) next to `qa-config.json` or in the project directory. Checked before every stage that can write and by the gate on every command,
   so it stops a run **already in flight**: the next write is denied and the run ends with exit 3.
2. **`QA_KILL=1`** in the environment of a new run.
3. **`QA_HALT=1`** as a repository variable. The workflows read it first and do nothing. It stops *new* jobs only; it cannot reach a job already running.
   To stop one, cancel it in the Actions UI.

`.qa-halt` and `QA_KILL` also stop `approve.js`. `QA_HALT` does not: it is read only by the workflows.

A halt is written to the audit log. Clearing the switch does not resume a halted run; the next trigger starts a fresh one.

## What to look at when something went wrong

- `.qa-ledger/audit.jsonl`: every allowed write (`gate.allow`), every denial (`gate.deny`), each proposal and approval, each halt. `report.js` summarises
  the run's test results; it does not yet have a section for the autonomy records (read `audit.jsonl` for those).
- `qa-results/plan.json`: what the run decided to do, step by step. `qa-results/drafts/`: the model's drafts, as code accepted them.
- A step that failed inside `act.js` or a refused push appears as a warning in the launcher's JSON output; the run still reports.

## Before you turn anything to `auto`

1. Run `node scripts/tracker/smoke.js --source <type> --yes` against the sandbox project (it needs the token). Only GitHub has been through it, and only
   partly; the other four trackers are mock-verified only (see [tracker-adapters.md](./tracker-adapters.md#verification-status)).
2. Run one live model session by hand and confirm what this build could not: that `--tools ""` leaves the session with no tools, that `--json-schema` answers in
   `structured_output`, and whether `--max-turns` is enforced (the launcher does not pass it until that is known; the cost cap and wall clock are what hold).
3. Run the launcher at `propose` for a week and read the proposals. Promote one action at a time, starting with `fileBug`, on the sandbox project.
4. Decide who may flip `QA_HALT` and test it once. Before `postTests` = `auto`, read a week of proposed cases: at `auto` nobody reads them first.
5. **Quarantine:** run the policy at `propose` for a few weeks and read what it would list before moving `quarantine` to `auto`. Check that a listed test's failure really leaves the totals in your runner's output.
6. **Exploration, by hand, against your test environment, before the first scheduled run.** None of these can be shown against a mock, and the proof turns a surprise into a failed run, never a silent pass:
   - `claude -p --output-format stream-json` needs `--verbose`, and the findings arrive as `structured_output` on the result line;
   - `--tools ""` together with `--allowedTools mcp__<server>__…` leaves the session exactly the browser tools, and the generated `--settings` hooks load in a workspace the CLI does not trust and fire for **every** tool call;
   - Chromium, started with `--proxy-bypass '<-loopback>'`, really sends `localhost` through the proxy: point the test environment at a page that links to another host and expect an `off-origin-request` finding, and no request to it;
   - the browser's `--config` file with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` is honoured, because WebRTC's UDP does not go through an HTTP proxy;
   - the browser build `QA_PLAYWRIGHT_VERSION` installs is the one `@playwright/mcp@0.0.87` launches (a mismatch makes the session unable to start a browser: the run fails with "no response showed a page").

   **Shown live on 2026-12-17** (one machine, `claude` 2.1.294, `@playwright/mcp@0.0.87`, Closet's local build, then a copy of it with two requests to other hosts injected; details in [phase-5-design.md](./phase-5-design.md), "The first live runs"):
   stream-json with `--verbose`; `--tools ""` with `--allowedTools mcp__…` leaving only the browser tools and the CLI's own answer tool; the `--settings` hooks loading and firing for every call (the hook's count matched the stream's); `structured_output` on the result line;
   the pinned browser build starting; and an injected off-origin request found and proposed. **Not yet shown:** that `localhost` itself goes through the proxy (the `<-loopback>` bypass), that the WebRTC switch holds, and whether `--max-turns` is enforced.

   **Shown on GitHub Actions on 2026-12-21** (a self-hosted macOS runner, `qa-explore.yml` with the edits above, harness pinned to a full commit): a clean run (5 tool calls, no findings, the proof held, artifact and ledger cache saved) and, on a branch with two requests to other hosts injected, both hosts found and two pending proposals written with `audit.jsonl` in the artifact; nothing was filed. The first run of the three failed on the CommonJS defect above. Still **not shown on a runner**: the nightly, ticket and pull-request workflows, a tracker write, and the WebRTC and `--max-turns` items.

## Limits

- The gate sees commands, not intent. It cannot tell that an allowed script is being misused, which is why the writes sit behind a few scripts with their own
  checks, and the model session has no tools.
- `QA_HALT` as a repository variable cannot stop a job already running.
- Prompt injection through ticket text is **reduced, not eliminated**: the design limits what an injected instruction can do, not whether the model is influenced.
- The ticket summary is posted only for a `ticket` run (a `pr` run has no tracker ticket) and not on Azure DevOps, whose comments are HTML. A post that fails is a warning; the exit code still describes the tests.
- **Automated tests:** drafts only, as a local proposal; publishing them as a pull request is not built. Playwright only, new files only (a draft cannot extend an existing page object). The checks read text rather than parse it, so they miss a password passed as a plain argument (`login('jo', 'hunter22')`) and a name put together in a variable first, and they also refuse some harmless specs (a title that sets a literal next to the word "password", a literal URL in a comment).
- **Test cases:** manual. The drafting stage's time is not taken from the wall-clock budget of the test run that follows it. Two runs for one ticket started at the same moment can both draft; only the first one's cases are posted when they share a ledger, or once the other's cases are visible on the tracker; two machines that post at the same moment can still mix them.
- Only the gate hook protects `scripts/ledger/cli.js create-*` and `comment` and `report.js --slack`: they have no check of their own (`act.js`, `publish-heal.js` and, under `QA_AUTONOMOUS=1`, `post-tests.js` do). The launcher's
  model sessions have no tools and so cannot run them; a person running a Claude Code session with `QA_AUTONOMOUS=1` is covered by the hook.
- `publish-heal.js` checks the kill switch once, before it pushes: a halt that arrives between the push and the pull request does not stop the pull request.
- **The launcher needs a `ledger` block** in `qa-config.json` and exits 2 without it. `/init` writes one; a project configured before it did needs `ledger: { "dir": ".qa-ledger" }` added by hand. The CI templates keep and upload `.qa-ledger`, so keep `ledger.dir` at `.qa-ledger`.
- List lag on every tracker (GitHub's measured at about 8 s) is mitigated by the resume guard, not removed.
- Heal production (`heal.js`) is covered by its own tests; the acceptance scenario seeds its kept result.
- **Quarantine:** one list entry covers every browser project of a test (a firefox-only regression of a quarantined test is not seen); a run whose runner exits 1 for a reason other than a failing test while one failure is quarantined looks the same as the ordinary case; the gate is name-based, so the list's protection against a model's write rests on the launcher's hash check as well.
- **Coverage:** a static heuristic (see above); TypeScript path aliases and monorepo package imports are not resolved.
- **Exploration:** the proxy cannot see inside TLS, so for an `https` test environment the lock is host and port, not path; a test hostname that resolves to production is not caught by name; the hook cannot undo a request already sent (the proxy is the boundary); `npx -y @playwright/mcp@<version>` pins the top-level package only, so its dependencies are resolved at run time with no lockfile; an exploratory finding is checked as text but a page can still persuade the model to report something false (a person approves each one); CI's `qa-explore.yml` keeps the job's read-only `GH_TOKEN` (the model session never gets it).
