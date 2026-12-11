'use strict';

// Questions that need many runs at once, answered from the events (never from extra state, so they cannot drift from the log): how often a
// test flips, how many times a heal has been tried for a failure, and which heal began and never said how it ended.
// All of them read through ledger.readAllRuns({ types }), which streams the files, keeps only the record types asked for and never throws on a
// damaged ledger. A run is one run.start to its run.end, even when a run id was used twice and both runs share a file.

const DAY_MS = 24 * 60 * 60 * 1000;
const testKey = (r) => `${r.spec}\u0000${r.name}`;

// Self-heal attempts that began and never ended: the run died (SIGKILL, a crash, a power cut) while its branch existed, so `qa/heal-*` may still be there.
function staleHeals(ledger) {
  const out = [];
  for (const run of ledger.readAllRuns({ types: ['heal.begin', 'heal.end'] })) {
    for (const b of run.events.filter((e) => e.type === 'heal.begin')) {
      const ended = run.events.some((e) => e.type === 'heal.end' && e.branch === b.branch && e.ts >= b.ts);
      if (!ended) out.push({ runId: run.runId, branch: b.branch, baseSha: b.baseSha, since: b.ts, tokens: b.tokens || [] });
    }
  }
  return out;
}

// { token: n }: how many heals began since `sinceMs` for each failure token. One heal is one attempt, however many times its record names a token.
// A heal that began and never ended counts (a crash used the attempt).
function healAttempts(ledger, { sinceMs, tokens }) {
  const counts = Object.fromEntries(tokens.map((t) => [t, 0]));
  for (const run of ledger.readAllRuns({ types: ['heal.begin'] })) {
    for (const e of run.events) {
      if (e.type !== 'heal.begin' || !(Date.parse(e.ts) >= sinceMs)) continue;
      for (const t of new Set(e.tokens || [])) if (Object.hasOwn(counts, t)) counts[t] += 1;
    }
  }
  return counts;
}

// How often each test flipped within a run, over its last `window` COMPLETED runs. A flip is a pass and a fail of the same test in DIFFERENT phases of
// one run (the main run against a re-run), or the runner's own "flaky" mark (it passed after retries). Two tests that merely share a title in one file
// and disagree in the same phase are not a flip. A run that did not complete says nothing reliable (its re-runs may never have happened), so it is not
// counted. Report-only: it is the old, counts-only view; the quarantine policy reads testHistory below.
function flakeRates(ledger, { window = 20, includeStable = false } = {}) {
  const runs = ledger.readAllRuns({ types: ['test.result'] }).filter((r) => r.complete);
  const perTest = new Map();
  for (const run of runs) {
    const seen = new Map();
    for (const e of run.events) {
      if (e.type !== 'test.result' || e.status === 'skipped') continue;
      const k = testKey(e);
      if (!seen.has(k)) seen.set(k, { spec: e.spec, name: e.name, passedIn: new Set(), failedIn: new Set(), marked: false });
      const t = seen.get(k);
      (e.status === 'passed' ? t.passedIn : t.failedIn).add(e.phase);
      if (e.flaky) t.marked = true;
    }
    for (const [k, t] of seen) {
      if (!perTest.has(k)) perTest.set(k, { spec: t.spec, name: t.name, history: [] });
      const flipped = t.marked || [...t.passedIn].some((p) => [...t.failedIn].some((q) => q !== p));
      perTest.get(k).history.push({ runId: run.runId, at: run.startedAt, flipped });
    }
  }
  const tests = [...perTest.values()].map((t) => {
    const last = t.history.slice(-window);
    const flips = last.filter((h) => h.flipped);
    return { spec: t.spec, name: t.name, runsSeen: last.length, flips: flips.length, rate: flips.length / last.length, lastFlipAt: flips.length ? flips[flips.length - 1].at : null };
  }).filter((t) => includeStable || t.flips > 0)
    .sort((a, b) => b.rate - a.rate || b.flips - a.flips || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { window, runsConsidered: runs.length, tests };
}

// Every test's history, run by run, for the quarantine policy (scripts/quarantine/policy.js; docs/phase-5-design.md). Where flakeRates answers "how many flips",
// this keeps WHAT happened in each completed run, because the policy also needs the last few runs in order (is it failing everywhere now?) and which runs were an
// environment failure (set aside). `normalize` (spec -> spec) is applied to every spec before tests are told apart, so two spellings of one spec path (absolute,
// ./-prefixed; a runner may give a different one for a re-run) are ONE test within a run and across runs: pass the policy's own normaliser. One entry per test per completed run, oldest first, the most recent `window` kept:
//   flipped           a pass and a fail in different phases of the run, or the runner's own flaky mark (the same definition flakeRates uses)
//   failedEverywhere  failed, and passed in no phase (not even after a re-run): a consistent failure, which is not a flake
//   allPassed         passed in every phase it ran, with no flaky mark: a clean run
//   environment       triage called a failure of this test in this run an environment failure (a `test.verdict` record; runs from before it existed say false)
// `suiteSize` is the largest number of distinct tests in any of the last ten completed runs: the policy's cap is a share of it, and one partial run (a ticket's few
// specs) must not shrink the cap. A run that did not complete says nothing reliable and is left out. Skipped results are not results.
const RECENT_RUNS = 10;
function testHistory(ledger, { window = 200, normalize = (s) => s } = {}) {
  const runs = ledger.readAllRuns({ types: ['test.result', 'test.verdict'] }).filter((r) => r.complete);
  const perTest = new Map();
  const sizes = [];
  for (const run of runs) {
    const seen = new Map();
    const environment = new Set();
    for (const e of run.events) {
      if (e.type === 'test.verdict') { if (e.class === 'environment') environment.add(testKey({ spec: normalize(e.spec), name: e.name })); continue; }
      if (e.type !== 'test.result' || e.status === 'skipped') continue;
      const spec = normalize(e.spec);
      const k = testKey({ spec, name: e.name });
      if (!seen.has(k)) seen.set(k, { spec, name: e.name, passedIn: new Set(), failedIn: new Set(), marked: false });
      const t = seen.get(k);
      (e.status === 'passed' ? t.passedIn : t.failedIn).add(e.phase);
      if (e.flaky) t.marked = true;
    }
    sizes.push(seen.size);
    for (const [k, t] of seen) {
      if (!perTest.has(k)) perTest.set(k, { spec: t.spec, name: t.name, history: [] });
      const flipped = t.marked || [...t.passedIn].some((p) => [...t.failedIn].some((q) => q !== p));
      perTest.get(k).history.push({
        runId: run.runId, at: run.startedAt, flipped,
        failedEverywhere: !t.marked && t.failedIn.size > 0 && t.passedIn.size === 0,
        allPassed: !t.marked && t.failedIn.size === 0 && t.passedIn.size > 0,
        environment: environment.has(k),
      });
    }
  }
  const tests = [...perTest.values()].map((t) => ({ spec: t.spec, name: t.name, history: t.history.slice(-window) }))
    .sort((a, b) => (a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { runsConsidered: runs.length, suiteSize: sizes.length ? Math.max(...sizes.slice(-RECENT_RUNS)) : 0, tests };
}

// The run of a ticket that ended most recently (any run.end counts, complete or not): { runId, endedAt, exit, complete } or null. What the cooldown reads.
// An end later than `now` is a clock that was wrong: it is left out HERE, so that it cannot win over a later genuine end and hide it.
function lastRunEnd(ledger, { ticket, now = Date.now() }) {
  let best = null;
  for (const run of ledger.readAllRuns({ types: [] })) { // run.start and run.end are always kept: they are all this needs
    const start = run.events.find((e) => e.type === 'run.start');
    const end = run.events.find((e) => e.type === 'run.end');
    if (!start || !end || start.ticket !== ticket) continue;
    const at = Date.parse(end.ts);
    if (!Number.isFinite(at) || at > now) continue;
    if (!best || at > Date.parse(best.endedAt)) best = { runId: run.runId, endedAt: end.ts, exit: end.exit, complete: end.complete };
  }
  return best;
}

module.exports = { staleHeals, healAttempts, flakeRates, testHistory, lastRunEnd, DAY_MS };
