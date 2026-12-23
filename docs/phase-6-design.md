# Phase 6: closing the acceptance scenario

**Status:** Built (Parts A and B), verified against mocks only. Written 2026-12-22. Follows the "design doc first" rule in [v2-plan.md](./v2-plan.md#delivery):
this merges before any code.

## The gap

The v2 definition of done says a ticket entering "Ready for QA" gets tests **generated and posted**, the suite runs, and results are
posted to the **ticket** and Slack. Phase 4's acceptance test does everything else, and says so
([phase-4-design.md](./phase-4-design.md#what-the-build-changed)): the launcher has no stage for `draftTests` or `postTests`, and results
go to Slack only. The tier gate already governs both.

## Part A: results on the ticket (no model)

`report.js --comment-out FILE` already writes `{ id, body, idempotencyKey }`, keyed by run and ticket. Nothing posts it.

- For a **ticket** run only, the launcher passes `--comment-out`. A `pr-N` id is not a tracker ticket.
- The tier is `postResults`, the same one that governs Slack (Phase 4 read it as covering both).
  - `auto`: post with the `comment` operation through the run ledger, then audit.
  - `propose`: write one proposal holding the exact input; `approve.js` runs it under the same key.
  - `off` or dry run: the file is written and nothing is posted.
- The kill switch is checked immediately before the post.
- A failed post is a warning. It does not change the run's exit code, which describes the tests.
- `report.js` writes no comment file for Azure (its comments are HTML). That stays, and the run says so.

## Part B: draft and post manual test cases

A new stage for ticket runs, after the budget check and before `orchestrate.js`. It is code around one model session:

1. **Skip if done.** If this ticket already has posted cases (the ledger's `<ticket>-TC-001` key, then the tracker's marker, because a CI
   cache can be lost), start no model. Case keys are positional, so redrafting different text would be silently matched to the old items.
2. **Skip if off.** `draftTests` must be `auto`; `propose` records that drafting would happen and starts no model.
3. **Fetch** the ticket with the adapter (code). No acceptance criteria and no description means no drafting, and the run says why. The
   harness never invents criteria.
4. **Draft** in one session with `--tools ""`, like the bug-title session. The ticket text is untrusted data in the prompt.
5. **Check and render** in code: a JSON schema, size and count caps, the existing unsafe-text check, then the markdown format
   `parseTestCases` reads, written under the run's results folder.
6. **Post** at `postTests=auto` with `post-tests.js` (ledger keys, resumable). At `propose`, keep the file and write proposals.

A drafting or posting failure is a warning; the suite still runs. A cost cap or a halt stops the run as it does today. One session cap
(`budget.maxCostUsd`) must cover this session and the bug-title session together, so the launcher passes the second one what is left.

This changes one Phase 4 promise: a **green** ticket run with `draftTests=auto` now starts a model.

## Verification

Mocks and a fake `claude` only, as before. `tests/autonomy/acceptance.test.js` is extended so that at `auto` one ticket run creates and
links the cases and posts one comment; a second run adds neither cases nor a second comment for the same run; at `propose` nothing
remote is written; with `off` no session starts; a halt between drafting and posting posts nothing. Each guard gets a mutation check.
Nothing here is shown live until someone runs it against the sandbox tracker.

## Delivery

One design PR (this), then two code PRs: Part A first (small, no model), then Part B.

## Decisions

1. **Human review gate (decided 2026-12-22).** Setting `postTests=auto` is the approval that `.claude/memory/ai-usage-rules.md` section 3
   asks for, for unattended runs of that project. Interactive sessions still present the cases and wait. Part B's code PR amends the
   rule's text to say so, so the rule changes when the behaviour does.
2. **Code context (decided 2026-12-22).** The prompt holds the ticket text plus a size-capped set of source files picked by code (paths the
   ticket names, then the impact module), never `.env` or files git ignores. Application source is therefore sent to the model.
3. **Automated tests (decided 2026-12-22).** Not in this phase. Later, specs arrive as a `qa/draft-*` pull request and never run before a
   person merges it. Until then the "automated" half of the definition of done is unmet.
4. **Edited tickets (decided 2026-12-22).** Cases are not redrafted when a ticket changes after posting. A person deletes them and runs
   `ledger forget`.
5. **Proposals for cases (decided 2026-12-22).** One per case, reusing the per-operation approval; the link step follows each approval.

## What the build changed

### Part A

- The comment is a plan step, `post-report`: the launcher writes a one-step plan and hands it to `act.js` or `propose.js`, so the kill switch,
  the tier, the allow record, the ledger key and `approve.js` are the ones bug comments already use.
- Its proposal is number `999999` of the run, so it cannot overwrite a triage proposal. `approve.js` rechecks only that the ticket is still there.
- A dry run over `auto` saves a proposal (the design said "nothing is posted", which still holds), like every other write.
- The comment file lives in a new temporary folder, removed after the step, because the project's tests run before it.
- A run that was halted, stopped by a budget or ended in a harness error posts no comment. That includes the wall-clock budget, after
  which Slack still posts.
- `act.js` and `propose.js` take a summary only with `--report`, so one planted in a triage plan is ignored. A long summary is cut to 30,000
  characters.
- Jira and `none` have no adapter: at `propose` their proposal cannot be approved, and at `auto` the run warns.
- Verified against mocks only.


### Part B

- The code is `draft-tests.js` (`prepare`, `render`, `propose`) around the session, sequenced by `lib/case-stage.js`; posting is `post-tests.js`.
- `post-tests.js` had no check of its own. Under `QA_AUTONOMOUS=1` it now asks for the kill switch and `postTests=auto` before every case and records each write, so a halt
  mid-post stops the next one. It also took `--only-if-none`, checked under the ticket lock: it posts nothing if the ledger or the tracker has cases for the ticket, or proposals wait,
  so a second draft cannot add cases under the first one's keys. `--expect-hash` makes the finishing command refuse a cases file that changed.
- A ticket with unexpired proposals waiting for a person is not drafted again either, or two drafts' positional keys could be approved as a mix.
- Proposals for cases are written by `draft-tests.js`, not from a plan (a plan lies in a folder the tests can write to). They are numbers `900001` up.
- "Paths the ticket names, then the impact module": the second is the files `coverage/impact.js` says the current branch changes against `origin/HEAD`. On a default-branch checkout that is nothing.
- The ticket's comments are not sent to the model.
- A partly failed post is not finished by a later run (the ledger says the ticket has cases); the warning names the `post-tests.js` command that does. When nothing was posted it names none, and a later run drafts again.
- A drafting session whose cost cannot be read is taken to have spent the whole cap, so no bug text is drafted after it.
- The stage's time is not counted against the wall-clock budget `orchestrate.js` applies to the test run.
- The summary reports what the stage did, as warnings.
- Verified against mocks and a fake `claude` only.
