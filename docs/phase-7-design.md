# Phase 7: drafting automated tests unattended

**Status:** The first of the two code pull requests is built ([what the build changed](#what-the-build-changed)); publishing is not. Written and decided 2026-12-28. Follows the "design doc first" rule in [v2-plan.md](./v2-plan.md#delivery): this merges before any code.

## The gap

The v2 definition of done says a ticket entering "Ready for QA" gets manual **and automated** tests generated and posted. Phase 6 drafts
and posts the manual cases. No unattended run drafts a spec. [Phase 6, decision 3](./phase-6-design.md#decisions) set the shape: specs
arrive as a `qa/draft-*` pull request and never run before a person merges it.

## What is different about code

A drafted case is text a person reads. A drafted spec is a program, written by a model that was given untrusted ticket text, which runs
with whatever credentials the test job holds. No check in code can show that it is safe. So the design does not try to: it keeps the file
from running until a person has read it, and the person's merge is the control.

A pull request alone does not do that. CI usually runs a pull request's code **before** it is merged: `qa-on-pr.yml` runs tests for a
same-repository pull request, and the project's own workflows may run on any push. So the drafted files are committed **inert**: each
name ends in `.draft` (`checkout.spec.ts.draft`), which no runner or bundler picks up. Accepting one means renaming it and merging
([decision 1](#decisions)).

## The stage

A new stage for ticket runs, `lib/spec-stage.js`, after the test-case stage and before `orchestrate.js`. Code around one model session:

1. **Off unless configured.** It needs a `specDrafting` block, `draftTests=auto` and a `publishSpecs` tier that is not `off`. Without the
   block, behaviour is exactly what it is today, and no project starts a new model session by upgrading.
2. **Skip if done.** A ticket with a `draft.end` ledger record, a proposal still waiting for a person, or an open or closed pull request from
   `qa/draft-<ticket>` is not drafted again. The last check is needed because a CI ledger cache can be lost.
3. **Input.** The checked cases file of this run, the ticket text, and a size-capped set of files picked by code: the project's Playwright
   config, existing page objects and fixtures, and the source files Part B already picks, all under Part B's ignore and secret-name
   filters. With no cases file
   in this run, nothing is drafted, and the run says why. Cases still waiting for a person are used, and the pull
   request says so ([decision 5](#decisions)).
4. **Draft** in one session with `--tools ""`. The answer is JSON: files, each with a kind (`spec` or `page`), a short name and content,
   and the case IDs it covers.
5. **Check** in code. A file that fails any check is dropped:
   - code chooses the path, from the kind and a slug of the name, under the configured e2e folder; a path that exists is refused, so
     nothing is ever overwritten;
   - caps on file count and size;
   - imports limited to `@playwright/test` and relative paths that stay inside the e2e folder;
   - no production URL (the project's `prodUrlPatterns`) or literal credential, and no `child_process`, `eval`, `Function` or raw network
     call;
   - every spec names at least one case ID from the input.

   These catch mistakes and crude injection. They are **not** a sandbox, and the pull request says so.
6. **Commit without checking out.** Git plumbing (`hash-object`, a temporary index, `commit-tree`, `update-ref`) builds
   `qa/draft-<ticket>` on the default branch. The files are never written into the working tree, so this run's tests cannot pick them up,
   and the branch exists before any project code runs.
7. **Publish.** `publish-heal.js` gains a third kind: ledger record `draft.end`, action `publishSpecs`. It keeps its existing rules (only
   the recorded commit, no force, never the default branch, a person merges). The pull request body lists the case IDs, how to accept the
   files and that nothing has run them. At `auto` this happens before the tests.
8. **Tell the ticket.** The run's result comment (Phase 6, Part A) gains the pull request's link.

A failure in the stage is a warning and the suite still runs. A halt or the cost cap stops the run, as for cases.

## Tiers and cost

`publishSpecs` is a seventh action, not a reuse of `postTests`: a project that set `postTests=auto` approved posting **cases**, and that
must not silently become approval to push code.

| `publishSpecs` | What happens |
|---|---|
| `off` | no spec session starts |
| `propose` (default) | the checked files are saved in a proposal; `approve.js` builds and publishes the branch from the hashed content |
| `auto` | the branch is pushed and the pull request opened, then audited |

`budget.maxCostUsd` stays one cap for the run. Order: cases, specs, bug text. The spec session gets at most half of what the cases session
left, so a long draft cannot leave nothing for the bug text.

## Limits of the first version

- Playwright only. Other frameworks report that drafting is not supported.
- GitHub-hosted repositories only (`publish-heal.js` uses `gh`), with the tests in the repository the run is in.
- **Nothing checks that a draft even parses before a person opens it.** Loading a spec runs it, and `playwright test --list` loads specs.
  A parse-only check needs a TypeScript parser the harness does not have ([decision 3](#decisions)).
- Only new files. A draft cannot extend an existing page object or fixture.
- A failed draft is retried only by a later run that drafts cases again, which a ticket with posted cases does not do ([decision 4](#decisions)).

## Verification

Mocks, a fake `claude` and a mock `gh`. `tests/autonomy/acceptance.test.js` is extended so that one ticket run at `auto` pushes one
`qa/draft-*` branch holding only `.draft` files and opens one pull request; a second run adds neither; the working tree and the suite's
results are unchanged by drafting; `propose` pushes nothing; no `specDrafting` block, `off` and a halt start no session or push nothing.
Each check in step 5 gets a test and a mutation check. This is R3 work under `CLAUDE.md` (a new tier and the gate hook).

To confirm on a real repository before `auto`: that a `.draft` file is ignored by the project's runner and build, and which workflows a
push and a pull request made with the job token actually start.

## What "green" will mean

The acceptance scenario then generates and posts both halves. "Posted" for automated tests means an open pull request linked from the
ticket. The drafted specs do not run in that scenario, by design. Tagging `v2.0.0` accepts that reading of the definition of done.

## Delivery

One design PR (this), then two code PRs: the stage up to a local branch and proposal (no push), then publishing and the `publishSpecs`
tier.

## What the build changed

The first code pull request: the stage, the proposal and the local branch. No push, no pull request, no `publishSpecs` tier.

- **No `publishSpecs` tier yet, so drafts are only ever proposed.** This is what the tier's default, `propose`, will do. The stage needs the `specDrafting` block and `draftTests=auto`; `publish-heal.js`, the tier gate and `ACTIONS` are unchanged, and it refuses a `qa/draft-*` branch.
- **The run itself makes no branch.** `approve.js <run> specs` builds `qa/draft-<ticket>` and writes the `draft.end` record. At `publishSpecs=auto` the stage will call the same builder (`lib/spec-branch.js`).
- **The base is this clone's `origin`.** The builder ignores replacement objects and checks that the commit adds exactly the approved blobs, and records the base ref and sha. Nothing checks that the base is what the server has: **the publishing pull request must compare `baseSha` with the real remote before it pushes**, or a local commit under `refs/remotes/origin/` goes out with the drafts.
- **Approval is refused** when a run has two spec proposals with different contents, and the base, branch name and paths are checked before the approval is recorded. An approval whose branch was never built can be rejected.
- **What authorizes approval for now:** `draftTests` not `off`, the kill switch off, and the `specDrafting` block. The next pull request replaces the first with `publishSpecs`.
- **`approve.js <run> specs --show`** prints the drafts, so a person can read what the hash stands for.
- **The block takes no keys** (`{}`); anything else turns the stage off with a warning.
- **Stricter than step 5:** any literal `http`, `ws` or `ftp` URL is refused, not only a production one; so are escaped and invisible characters, the `request` fixture and `page.request`, `.constructor`, and `process` other than `process.env.NAME`.
- **"Already drafted"** is a `draft.end` record, a waiting proposal, or the branch existing locally or as `origin`'s remote-tracking ref. The pull request check (`gh`) comes with publishing.
- **The ticket is fetched again** for this stage, and the session's working files are in a temporary folder outside the project. The proposal, in the run ledger, holds the drafted text.
- **The result comment** carries the stage's note (how many files wait, and the approval command), not a link; there is no pull request to link.
- **Not yet enforced:** GitHub-hosted only (nothing here uses `gh`).

## Decisions

All decided 2026-12-28.

1. **Inert files.** Drafts are committed as `*.draft`. Ordinary `.ts` files would be less work to accept, but would rely on each project
   keeping `qa/draft-*` out of its CI, and one missed workflow would run unreviewed code with the job's secrets.
2. **A separate `publishSpecs` action.** It is not folded into `postTests`.
3. **No parse check.** The harness does not take on its first runtime dependency for it.
4. **No retry** of a failed draft in the first version. Posted cases are not read back from the tracker.
5. **Unapproved cases.** At `postTests=propose`, specs are still drafted from the waiting cases, and the pull request says the cases are
   not yet approved.
