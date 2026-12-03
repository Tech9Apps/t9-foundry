# Resume guard design: a retry after an unknown outcome must not trust a listing that lags

Status: **built (see "What the build changed" at the bottom). Decisions 1 to 4 accepted as recommended (2026-12-03).** Written and reviewed before the code, like [phase-3-design.md](./phase-3-design.md) and
[evidence-capture-design.md](./evidence-capture-design.md). When the build changes the design, a "What the build changed" section is added at the bottom; the plan above it is not
rewritten.

Parent: [phase-3-design.md](./phase-3-design.md), "Idempotency and resume". This closes a weakness that document named and left open: "index lag on very recent items, is reported
rather than hidden". The code does not report it today. It is a refinement of the ledger's claim protocol, not a new phase.

## Why: what the Closet pilot and a reproduction showed

On a real GitHub repo (the Closet pilot, 2026-12-02) a new issue took about **8 s** to appear in the issue list, filtered by label or not, while fetching it by number worked at
once ([tracker-adapters.md](./tracker-adapters.md), "What the first real GitHub runs found"). The adapter's idempotency lookup (`findByKey`) reads that list, so it cannot see an
item created in the last several seconds. The run ledger covers a retry of a write it knows finished: it skips the key without asking the tracker. That leaves the cases where it does
**not** know: the earlier attempt's outcome is unknown.

I reproduced the gap on the mock, with `listLag` on (the mock's new issues are missing from every list call, as GitHub's were) and a create whose response is lost after the tracker
committed it (`afterCommit`), then an immediate retry of the same run:

| Step | Exit | Items on the tracker |
|---|---|---|
| first run: one create commits, its response is lost | 1 | 10 |
| immediate re-run, same run id | 0 | **11**, one title twice |
| re-run after the list catches up | 0 | 11 |

The retry took over the **failed** claim, asked the lagging list for the key's marker, saw nothing, and created a second item. Two things in that result matter for the design:

- It is not only the "crash, then resume" case. Any attempt whose outcome is unknown does this: `TIMEOUT`, `NETWORK`, `UPSTREAM_ERROR` (a 5xx can still have committed), an
  `UNEXPECTED` error after the request went out, and a claim whose owner died (`OWNER_GONE`). The HTTP layer never retries a write by itself, so the retry is a person or an agent
  running the command again. Seconds later is plausible.
- The mock proves the **mechanism**. How often it happens in real use is not known: it needs an unknown outcome and a retry inside the lag window. Only GitHub's window has been
  measured, on one repo. The other trackers are unmeasured (see [tracker-adapters.md](./tracker-adapters.md)).

## What this does and does not change

Does: when a retry follows an attempt whose outcome is unknown and recent, and the key's marker is not found, `runOnce` waits out the rest of the lag window and looks once more
before it creates anything. Reported, not silent.

Does not:

- Change the adapters, `findByKey`, the mocks of the other four trackers, or any normal path. A first attempt, a retry after a definitive failure, a key the ledger knows is done,
  and a claim older than the window never wait.
- Cover two processes that do not share a ledger (two machines, or a lost `.qa-ledger/`). With no record of the earlier attempt there is nothing to anchor on. This stays the
  honest limit already in [phase-3-design.md](./phase-3-design.md) and [tracker-adapters.md](./tracker-adapters.md).
- Measure any tracker's lag. That needs a token per tracker and `smoke.js`.
- Edit `.claude/commands/*` or `.claude/memory/failure-triage-rules.md`, so the pinned safety policy needs no re-pin. The agent sees a normal result with one extra field and warning.

## Design

All of it in `scripts/tracker/lib/once.js`, tracker-agnostic, plus one additive ledger field.

### 1. Know that the earlier attempt was ambiguous, and when it could have created the item

Two paths reach a retry, and `runOnce` already sees both:

- **A failed claim taken over.** `ledger.claim` returns `tookOverFailed` and writes the new claim with `previousFailure: <error>`. Add the failed claim's `completedAt` and
  `claimedAt` to `previousFailure` (additive; a claim file written before this has neither). The earlier attempt is ambiguous when `previousFailure.code` is one of
  `TIMEOUT`, `NETWORK`, `UPSTREAM_ERROR`, `UNEXPECTED`. Any other code is a definitive answer: the tracker said no (`VALIDATION`, `FORBIDDEN`, `UNAUTHENTICATED`, `NOT_FOUND`,
  `CONFIG`, `RATE_LIMITED`), so nothing was created and nothing waits.
- **A dead or stale owner resumed.** `runOnce` marks the dead claim `OWNER_GONE` and claims again. That failure's timestamp is "now", not when the write happened, so the anchor is
  the **dead claim's own `claimedAt`**, which `runOnce` has in hand before it calls `fail`.

### 2. The one rule

`latestCreate` is the latest moment the earlier attempt could have created the item:

- failed claim: its `completedAt` (we stopped listening then; a stalled request can commit up to that point);
- dead owner: `min(now, claimedAt + WRITE_BOUND_MS)`. The owner died at some unknown time at or before now, and no write outlives `WRITE_BOUND_MS` (60 s, four times the 15 s request
  timeout; the ledger already treats a claim older than 15 minutes as abandoned for the same reason).

`waitMs = latestCreate + window - now`. If it is zero or less, nothing waits. The wait never exceeds `window`, because `latestCreate` is never later than now.

A claim with no usable timestamp (written before this change, or unreadable) counts as just now: the full window.

### 3. Look first, wait only on a miss

Before `run`:

1. If the earlier attempt is ambiguous and `waitMs > 0`, call the adapter's own lookup once (`findByKey`, or `findCommentByKey` for a comment).
2. **Found:** do nothing special. `run` finds it again and returns it deduplicated, with no wait.
3. **Not found:** sleep `waitMs`, then let `run` do its normal lookup-then-create. That second lookup is what the wait is for.

The cost is one extra read, only in the rare case. The wait happens only when the listing could not have caught up yet.

### 4. Say so

- The result gains `lagWaitMs` (number, present only when it waited) and, if the second lookup still found nothing, `lagUnconfirmed: true`.
- A warning is added when it waited and still created: "no item with this key was visible after waiting Ns; created under the same key (the marker will dedupe a later retry)". This is
  the message [phase-3-design.md](./phase-3-design.md) promised ("could not confirm; retrying under the same key").
- The wait is an injected `sleep` (like the injected `now` that `runOnce` already takes), so tests never really wait.

## Decisions (all four accepted as recommended, 2026-12-03)

Each had a recommendation, in the order I would take them.

| # | Decision | Recommend | Alternative, and why not |
|---|---|---|---|
| 1 | **What counts as "ambiguous"** | `TIMEOUT`, `NETWORK`, `UPSTREAM_ERROR`, `UNEXPECTED`, `OWNER_GONE`. Definitive 4xx codes never wait. | Treat every failure as ambiguous: simpler, but a validation error then waits 30 s for nothing. Only `OWNER_GONE`: leaves the reproduced case open. |
| 2 | **What the guard does** | Look first; wait out the rest of the window only on a miss, then let `run` look again. | Always wait: slower and the lookup is cheap. Refuse with a retry-later error (like `IN_PROGRESS`): no blocking, but it pushes the work onto the caller and into the pinned command prose, which needs a review and a re-pin. |
| 3 | **Window length and where it is set** | `ledger.listLagWindowMs`, default **30000** (about four times GitHub's one measured sample of ~8 s), `0` turns the guard off, capped at 300000. One value for every tracker. | A value per tracker: right in principle, but only GitHub is measured. Add per-tracker overrides when `smoke.js` has measured a second tracker. A 30 s default for the other four is a guess, and the docs say so. |
| 4 | **How it is reported** | `lagWaitMs` and `lagUnconfirmed` on the result, plus a warning when it waited and created anyway. No new audit event type in v1. | A new audit record: more surface in a closed schema. Add it if the ledger's history should show the waits. |

## Verification

Test first, then the change. The reproduction above becomes the first failing test. The mock already has `listLag` and `afterCommit`; the GitHub mock is the one with lag, so the lag
tests run there, and the claim-path tests run on every mock.

1. Lost response, lagging list, immediate retry: **no duplicate** (the injected `sleep` calls `settle()`, so the second lookup finds the item).
2. The item is visible at once: `sleep` is never called.
3. A claim younger than the window waits; one older than the window does not; a dead owner anchors on its own `claimedAt`.
4. A definitive failure (a 4xx) retries with no wait. A fresh key never waits and makes no extra lookup.
5. The wait elapses and the list still misses: the item is created, with the warning and `lagUnconfirmed`.
6. `listLagWindowMs: 0` is exactly today's behaviour.
7. A comment takes the same path through `findCommentByKey`.
8. A claim file without the new timestamps still resumes, treated as just now.

Plus the full suite (`bash tests/run-tests.sh`) and a mutation check on the two guards that matter (the ambiguous-code set and the `latestCreate` anchor).

## Limits

- Different machine or no shared ledger: not covered (above).
- The 30 s default is derived from one GitHub sample. For ClickUp, Azure DevOps, GitLab and Bitbucket it is a guess until `smoke.js --source <type> --yes` has measured them.
- Comments: `findCommentByKey` lists a ticket's comments. Its lag is **unmeasured on every tracker, GitHub included**. The guard applies to it with the same window, as a precaution.
- The wait blocks the CLI for up to the window. A caller with a shorter command timeout than 30 s (none of the pinned commands) would need a smaller `listLagWindowMs`.
- ClickUp's create is several calls (task, checklist, items). The guard runs before `run` and does not change that path.

## What the build changed

The plan above held. What the build added or found:

- **`ledger.claim` returned the wrong object.** It returned the claim it built, not the one it wrote, so `previousFailure` (written to the file only) was invisible to the
  caller. It now returns what it wrote. Without this the guard would have had nothing to anchor a failed attempt on, and every test of that path would still have
  looked plausible; the claim-path tests read it back from the real ledger.
- **One clock.** The guard compares the ledger's timestamps with `runOnce`'s `now`, so `post-tests` now passes its `now` to `runOnce` as well as to the ledger. The CLI
  uses the default for both.
- **`latestCreate` is clamped to now.** A claim dated after now (a clock that moved) would otherwise wait longer than the window; a test holds the cap.
- **Reported on `post-tests` entries too**, as `lagWaitMs` and `lagUnconfirmed`, and in the three result schemas. The decision-4 list said "the result"; the per-case
  report is where a person reads it.
- **A cost the design under-stated:** a dead owner that died *before* it wrote also waits (up to the window) and then creates once, because nothing can tell that
  case from a lagging list. A test holds it. It happens only on a young abandoned claim.
- **Mutation check:** six guards were broken one at a time (the ambiguous set, the dead-owner anchor, the clamp to now, the first lookup, the ambiguity test, the
  comment lookup). Five were caught at once; the sixth (a comment looked up as an item) survived until the stub's item lookup was made to fail, then was caught.
