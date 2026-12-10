# Autonomous mode

An autonomous run is a QA run nobody starts by hand: a nightly schedule, a ticket reaching "Ready for QA", or a pull request. It runs the suite, triages the
failures, and then does only what you have **explicitly allowed it to write**. This page is the operator's guide. The reasoning behind it is in
[phase-4-design.md](./phase-4-design.md); the production protections it rests on are in [prod-safety.md](./prod-safety.md).

> **Status.** Everything here is verified against mocks and a fake `claude` only (the Phase 4 acceptance scenario, `tests/autonomy/acceptance.test.js`).
> Nothing has been run against a real tracker or a live model session in autonomous mode. Before you turn any action to `auto` on a real project, do the
> [first live run](#before-you-turn-anything-to-auto).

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
    "healTests":   "propose"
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
- The five actions and what each one governs:

| Action | Governs | At `auto` |
|---|---|---|
| `draftTests` | starting a model session to draft words | the launcher starts one session, only when a failure needs a bug written (there is no stage that drafts new tests yet) |
| `postTests` | creating test cases on the ticket | test cases are created, once each (ledger keys) |
| `postResults` | the run summary, to Slack (the ticket comment is not wired yet, see [limits](#limits)) | it is posted; failure-only by default |
| `fileBug` | filing a bug, or commenting on the one already filed for a failure | bugs are filed once per failure fingerprint |
| `healTests` | self-healing a stale selector, and publishing the result | the fix is pushed as a `qa/heal-*` branch and opened as a pull request. **A person merges it.** It also needs `triage.selfHeal.enabled` in `qa-config.json`: the launcher never turns healing on, it only turns it off. |

**What `propose` records.** Only the steps that write to the tracker (filing a bug, a regression, a comment on a bug already filed) become a saved proposal for a person to approve. `postResults` and
`healTests` at `propose` do nothing: the Slack post is not made and the heal does not run. `--dry-run` and `--tier` go to every stage, so a dry run over an `auto` config saves the proposals that `auto` would have acted on.

A heal is never pushed to a default branch, never by a raw `git push`, and never with force: one script (`scripts/autonomy/publish-heal.js`) is the only
code path that pushes, and it pushes only the commit the heal kept.

## Starting a run

```bash
bash scripts/run-autonomous.sh nightly                       # the whole suite, no ticket
bash scripts/run-autonomous.sh ticket ABC-12                 # one ticket
bash scripts/run-autonomous.sh pr 42 --dry-run               # a pull request, read-only
bash scripts/run-autonomous.sh nightly --tier fileBug=off    # tighten one action for this run
bash scripts/run-autonomous.sh nightly -- --framework playwright --spec e2e/checkout.spec.ts   # flags after -- go to the orchestrator
```

The stages, in order: the kill switch; preflight; the budget check (a lock or a cooldown refuses the run); the test run, re-runs and triage (plain code, no
model); **one** model session, only if a failure needs a bug written up; `act.js` for the actions at `auto`, `propose.js` for those at `propose`;
`publish-heal.js`; the report; the budget record. A green run, or one with nothing to write up, never starts a model.

The model session has **no tools at all**. It is shown the failures (marked untrusted, size-capped) and answers with JSON drafts; code validates each draft
(only a failure it was asked about, no other failure's fingerprint token, no harness marker, no image or fetching markup, no `@everyone`) and writes the files.
Text in a ticket that tells the model to do something has nothing to do it with.

| Exit | Meaning |
|---|---|
| 0 | passed, or nothing to do |
| 1 | tests failed (triaged, and acted on or proposed according to the tiers) |
| 2 | harness error: preflight failed, a bad flag, no ledger, or a stage could not run |
| 3 | **halted** by the kill switch |
| 4 | refused to start: another run holds the lock, or the ticket is inside its cooldown |
| 5 | stopped by a budget (wall clock, or the model session's cost cap) |

## Approving a proposal

At `propose`, `propose.js` writes one file per pending action to `.qa-ledger/proposals/<runId>/<n>.json`. A person reads it and approves from a terminal:

```bash
node scripts/autonomy/approve.js <runId> <n> --confirm <hash>   # run the stored input once, under the same ledger key
node scripts/autonomy/approve.js <runId> <n> --reject
```

Approval needs a terminal (a person), the `--confirm` hash printed for that exact proposal, and a proposal that has not expired (7 days) and still matches the
audit log. A forged or edited proposal file is refused. A model session cannot approve, and the gate refuses the script to one.

## Setting it up in CI

`/setup-ci` offers three workflows from `templates/ci/`: `qa-nightly.yml`, `qa-on-ticket.yml` and `qa-on-pr.yml`. They are checked as text, as parsed YAML, and by running their shell steps
(`tests/autonomy/templates.test.js`); **they have not been run on GitHub Actions**, so the first run of each is a test of the workflow itself.

- **`qa-config.json` must be in the checkout.** The workflows run `--config "$GITHUB_WORKSPACE/qa-config.json"`, and the harness's own `.gitignore` ignores that file, so a project that
  runs in CI commits its own (it holds names of environment variables, never values; check it before you commit it). Set `codeRepository.localPath` to `.` there, and set
  `ticketSource.<type>.tokenEnvVar` to `QA_TRACKER_TOKEN`: if it is unset the GitHub adapter falls back to `GH_TOKEN`, the job's repository token, which cannot write issues.
- **Variables** (Settings → Secrets and variables → Actions → Variables): `QA_HARNESS_REPOSITORY`, `QA_HARNESS_REF`, `QA_CLAUDE_CLI_VERSION`, `QA_HALT`. The run **refuses to start** unless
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
  All three kinds share one key prefix; two runs that overlap each save their own copy and the later one is the one restored, so the other's records can be missing. The tracker's search and the
  open-pull-request check still stop a duplicate bug or pull request; a cooldown or a budget total may not see the lost run.
- The harness is checked out into `.qa-harness/` inside the workspace. If your test runner scans the whole repository for specs (Playwright's default `testDir` can), point it at your tests'
  folder so it does not pick up the harness's own files.
- The install steps (`npm ci`, `setup-node`) and the fork step (`npx playwright test`) assume a Node project with Playwright; edit them for another stack.
- Exit 3 (halted) and 4 (refused) end the job green with a notice; any other non-zero exit fails it.

## Stopping everything: the kill switch

Any one of these halts autonomous work:

1. **`.qa-halt`** (an empty file) next to `qa-config.json` or in the project directory. Checked before every stage that can write and by the gate on every command,
   so it stops a run **already in flight**: the next write is denied and the run ends with exit 3.
2. **`QA_KILL=1`** in the environment of a new run.
3. **`QA_HALT=1`** as a repository variable. The workflows read it first and do nothing. It stops *new* jobs only; it cannot reach a job already running.
   To stop one, cancel it in the Actions UI.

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
4. Decide who may flip `QA_HALT` and test it once.

## Limits

- The gate sees commands, not intent. It cannot tell that an allowed script is being misused, which is why the writes sit behind a few scripts with their own
  checks, and the model session has no tools.
- `QA_HALT` as a repository variable cannot stop a job already running.
- Prompt injection through ticket text is **reduced, not eliminated**: the design limits what an injected instruction can do, not whether the model is influenced.
- `postResults` posts to Slack only. Posting the summary to the **ticket** at `auto` is not built; `report.js --comment-out` writes the comment file for a person
  or a later slice to post.
- `postTests` and `draftTests` are governed by the tiers and the gate, but the launcher does not yet run a test-drafting or test-posting stage of its own.
- Only the gate hook protects `scripts/ledger/cli.js create-*` and `comment`, `post-tests.js` and `report.js --slack`: they have no check of their own (`act.js`, `propose.js` and `publish-heal.js` do). The launcher's
  model session has no tools and so cannot run them; a person running a Claude Code session with `QA_AUTONOMOUS=1` is covered by the hook.
- `publish-heal.js` checks the kill switch once, before it pushes: a halt that arrives between the push and the pull request does not stop the pull request.
- **The launcher needs a `ledger` block** in `qa-config.json` (`/init` does not write one) and exits 2 without it. The CI templates keep and upload `.qa-ledger`, so set `ledger.dir` to `.qa-ledger`.
- List lag on every tracker (GitHub's measured at about 8 s) is mitigated by the resume guard, not removed.
- Heal production (`heal.js`) is covered by its own tests; the acceptance scenario seeds its kept result.
