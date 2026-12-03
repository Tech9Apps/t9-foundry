# Evidence capture design: what a failing test saw

Status: **planned, not built. Decisions 1 to 4 accepted as recommended (2026-12-02).** Written and reviewed before the code, like the phase designs ([phase-2-design.md](./phase-2-design.md),
[phase-3-design.md](./phase-3-design.md)). When the build changes the design, a "What the build changed" section is added at the bottom;
the plan above it is not rewritten.

Parent: [v2-plan.md](./v2-plan.md), Phase 2 (triage). This refines how `classify.js` gets evidence; it is not a new phase.

## Why: what the Closet pilot showed

Three seeded regressions went through `orchestrate.js` on real Playwright. One was found. Two were not:

| Seeded regression | Verdict | Why |
|---|---|---|
| Formality rule loosened | `product-bug` 0.75, `PRD-2` | the assertion text itself carried the evidence |
| "Save" always saves, never unsaves | `undetermined` 0.4, `LOCATOR_NO_EVIDENCE` | a locator was not found; no page snapshot was supplied |
| "I wore this" sometimes logs nothing | `undetermined` 0.4, `LOCATOR_NO_EVIDENCE` | same |

`LOCATOR_NO_EVIDENCE` is documented as "go and get the evidence". Nothing does, and for these two failures the existing machinery
could not even use the evidence if it had it:

1. **`locators.js` only understands test ids** (`data-testid` and its variants). Closet has none: its tests locate by role and
   visible text (`locator('.sheet').getByText('Last worn today')`). That is common for apps that follow Playwright's own advice.
2. **The failures are about state, not selectors.** The element is missing because the app did not do what the test asked, not
   because someone renamed it. "Which test id looks like what it meant?" is the wrong question.
3. **Playwright already captured the evidence.** Version 1.65 writes `error-context.md` for each failed attempt: the error, the call
   log and an ARIA snapshot of the page at the moment of failure (8 KB in Closet). The JSON report lists it, with a screenshot and
   a trace, as an attachment with a path. Verified on the pilot's real report. In the failing "I wore this" run the snapshot shows the
   item editor open and the text "Not worn yet" where the test expected "Last worn today": most of a diagnosis, sitting unread.

   `normalize.js` drops attachments, so the paths never reach `triage.json`.

## What this does and does not change

**Does:** carry the evidence the framework already produced to where a person or an agent can see it.

**Does not:**
- Teach a program to decide *who is wrong* when an element is missing because of state. "The app did not log the outfit" and "the test
  expects the wrong text" look the same in a snapshot, and this document does not pretend a rule can tell them apart. Those verdicts
  stay `undetermined` and `propose`, now with the page state attached, so the human or the model reading them starts from the evidence.
- Add a verdict class, change a confidence, or let anything promote a `propose`. `classify.js` stays the only place a verdict is made.
- Capture evidence for other frameworks. Only Playwright is covered; Cypress and the others are a later recipe each.

## Design

### 1. Carry the attachment paths (no model, no classification change)

`playwright-json` parsing keeps, per attempt, the paths of attachments named `error-context`, `screenshot` and `trace`, as
`attachments: [{ kind, path }]` on the test in the run result (schema: `schemas/run-result.schema.json`, optional field, so existing
reports stay valid). Paths are stored as the report gives them; a path that does not exist when read is skipped with a warning, never an error.

### 2. Read the page snapshot where it is needed

`classify.js` gets a new input: the `error-context` text for a failing attempt. It is used for two things only:

- **Replace the reason.** `LOCATOR_NO_EVIDENCE` ("no snapshot supplied") becomes `LOCATOR_ABSENT_STATE` when the missing element's text or
  role name does not appear anywhere in the snapshot **and** the snapshot is otherwise a rendered page (not empty, not an error page).
  Same class (`undetermined`), same confidence, and it never acts. The reason now says what was found, e.g. "the page was rendered; the
  text 'Last worn today' is not on it; it contains 'Not worn yet'". That sentence is built from the snapshot, not by a model.
- **Stay silent on test-id locators.** They keep going through `locators.js` and TST-1 exactly as now.

The snapshot is **excerpted, not copied**: the landmark or container named in the locator (`.sheet`, a dialog, a list) plus its
neighbours, up to 2 KB. If the locator names no container, the first 2 KB of the page's `main`.

### 3. Attach it to what a person reads

A verdict's `evidence` list gets the excerpt, and the plan's bug or comment input carries it, so a filed bug or a `propose` shows the
page state next to the error. **Posting page text to a tracker is outward-facing**, so it is off by default:

- `evidence.attachSnapshot` in `qa-config.json` (default `false`). When `false`, `triage.json` and the ledger keep the excerpt locally and the
  tracker text says "page snapshot available in the run output" without including it.
- The reason for the default: a snapshot is whatever the page showed, which on a real client app can be customer names, emails or
  account numbers. The pilot app shows nothing sensitive in its page text; most targets will not be that lucky.

## Decisions (all four accepted as recommended, 2026-12-02)

| # | Question | Decision |
|---|---|---|
| 1 | Is "attach the evidence, keep the verdict a proposal" enough, or do you want a rule that tries to call state failures `product-bug`? | Enough. A rule that guesses who is wrong is the false-positive source this harness was built to avoid. Revisit after real runs. |
| 2 | Snapshot to the tracker: default off, as above? | Off, with `evidence.attachSnapshot` to turn it on per project. |
| 3 | Screenshots and traces: carry the paths only, or also upload? | Paths only. Uploading binary files to a tracker is a separate decision per adapter. |
| 4 | Where does the new reason sit in the closed list of reasons ([phase-2-design.md](./phase-2-design.md), "undetermined made strict")? | Replace `LOCATOR_NO_EVIDENCE` only when a snapshot was available; keep it for frameworks that have none. |

## Verification

- **Real output, not a mock**: the Closet report from the seeded run (trimmed, paths rewritten) becomes a fixture under
  `tests/fixtures/results/real/`, with its `error-context.md`, like the Vitest and Jest ones.
- Tests: attachments carried and missing-path tolerated; reason replaced only with a rendered snapshot; test-id locators unchanged;
  excerpt capped at 2 KB and starts at the named container; `attachSnapshot: false` keeps page text out of tracker input.
- Live: rerun the two seeded failures through `orchestrate.js` and show the reason and excerpt they now produce.

## Limits

- Playwright writes `error-context.md` only for failed attempts and only in versions that have the feature (1.65 here; the minimum
  version is not established and will be recorded when a second version is tried).
- The ARIA snapshot omits things a screenshot shows (colour, layout, an image's content).
- The excerpt is a heuristic: a locator with no recognisable container gets the top of `main`, which may not be the relevant part.
