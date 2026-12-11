'use strict';

// The quarantine policy (design: docs/phase-5-design.md, "The policy"). Pure and deterministic: it reads the per-test history a ledger view returns
// (`testHistory` in scripts/ledger/lib/views.js) and the current list, and returns PROPOSED changes. It never applies one and never touches the disk; whether a
// proposal is written down for a person or goes out as a pull request is the `quarantine` tier's business, and the policy does not run at all without a
// `triage.quarantine` block (scripts/quarantine/config.js).
//
//   add        a test that flips at least `minRate` of its last `minRuns` runs, and is not simply broken
//   lift       a quarantined test with `cleanRuns` clean runs in a row
//   resurface  a quarantined test that has failed everywhere for `consistentFailRuns` runs in a row: it is a regression now, so it stops being discounted
//
// Runs where triage called a test's failure `environment` are set aside before anything is counted: an outage says nothing about flakiness, so it neither
// quarantines a test, nor lifts one, nor resurfaces one. Choosing to drop them (rather than count them as clean or as flips) errs toward NOT changing the list.
const path = require('node:path');
const { normalizeSpec, keyOf } = require('./file');

const EPSILON = 1e-9;
const round = (n) => Math.round(n * 1e6) / 1e6;

// One run, once. Two spellings of one spec in the SAME run (the same run id and start time) must not count as two runs, or minRuns could be met by counting a run
// twice. The ledger view is asked to normalise specs itself, so this should not happen; if it does, the merged run is the cautious reading of both: it flipped if either
// did, and it was clean or failing-everywhere only if both were. (A run id used twice is two runs: they differ in their start time.)
function collapse(history) {
  const byRun = new Map();
  const out = [];
  for (const r of history) {
    const k = `${r.runId}\u0000${r.at}`;
    const prev = byRun.get(k);
    if (!prev) { const c = { ...r }; byRun.set(k, c); out.push(c); continue; }
    prev.flipped = prev.flipped || r.flipped;
    prev.failedEverywhere = prev.failedEverywhere && r.failedEverywhere;
    prev.allPassed = prev.allPassed && r.allPassed;
    prev.environment = prev.environment || r.environment;
  }
  return out;
}

// The history regrouped by normalised key. Two spellings of one spec path (absolute, ./-prefixed) are one test; their runs are merged oldest first.
function group(tests, root) {
  const map = new Map();
  for (const t of tests) {
    const spec = normalizeSpec(t.spec, root);
    const k = keyOf({ spec, name: t.name });
    if (!map.has(k)) map.set(k, { spec, name: t.name, history: [] });
    map.get(k).history.push(...t.history);
  }
  for (const t of map.values()) {
    t.history.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
    t.history = collapse(t.history);
  }
  return map;
}

// The list holds repository paths only (file.js refuses anything else), so a test with no file, or one outside the repository, can never be listed.
const unlistable = (spec) => (spec === '' ? 'no-spec' : path.posix.isAbsolute(spec) || spec === '..' || spec.startsWith('../') ? 'outside-repository' : null);

const tail = (list, n) => list.slice(Math.max(0, list.length - n));
const cmp = (a, b) => b.evidence.rate - a.evidence.rate || b.evidence.flips - a.evidence.flips || (a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// propose({ history, entries, config, root }) -> { changes, held, status, unseen, cap }
//   history  what testHistory returns: { suiteSize, tests: [{ spec, name, history: [{ runId, at, flipped, failedEverywhere, allPassed, environment }] }] }
//   entries  the current list (qa-quarantine.json), as file.read returns it
//   config   a validated `triage.quarantine` block
//   root     the repository root, so spec paths compare repository-relative
// changes: [{ change, spec, name, evidence: { runs, flips, rate, window } }], most flaky first.
// held:    things the policy would have proposed but did not, with the reason ('consistent-failure', 'over-cap', 'no-spec' or 'outside-repository'), so the report can say so.
// status:  for each quarantined test the ledger knows, how far it has got toward a lift (clean runs since it was listed).
// unseen:  quarantined tests the ledger has no history for (renamed, deleted, or an evicted cache): reported, never lifted on no evidence.
// cap:     { allowed, current, suiteSize }.
function propose({ history, entries, config, root }) {
  const tests = group(history.tests, root);
  const listed = new Map(entries.map((e) => [keyOf({ spec: normalizeSpec(e.spec, root), name: e.name }), e]));
  const changes = [];
  const held = [];
  const status = [];
  const unseen = [];
  const candidates = [];
  const frees = [];

  for (const [key, t] of tests) {
    const sample = t.history.filter((r) => !r.environment);
    const failing = sample.length >= config.consistentFailRuns && tail(sample, config.consistentFailRuns).every((r) => r.failedEverywhere);
    if (listed.has(key)) {
      if (failing) {
        const c = { change: 'resurface', spec: t.spec, name: t.name, evidence: { runs: config.consistentFailRuns, flips: 0, rate: 0, window: config.consistentFailRuns } };
        changes.push(c); frees.push(c);
        continue;
      }
      // only runs from the moment it was listed count: a test someone listed by hand is not lifted for how it behaved before they listed it
      const since = Date.parse(listed.get(key).since);
      let streak = 0;
      for (let i = sample.length - 1; i >= 0 && sample[i].allPassed && Date.parse(sample[i].at) >= since; i -= 1) streak += 1;
      if (streak >= config.cleanRuns) {
        const c = { change: 'lift', spec: t.spec, name: t.name, evidence: { runs: config.cleanRuns, flips: 0, rate: 0, window: config.cleanRuns } };
        changes.push(c); frees.push(c);
      } else {
        status.push({ spec: t.spec, name: t.name, cleanRunsSoFar: streak, cleanRunsNeeded: config.cleanRuns });
      }
      continue;
    }
    const runs = tail(sample, config.minRuns);
    if (runs.length < config.minRuns) continue;
    const flips = runs.filter((r) => r.flipped).length;
    if (flips / runs.length < config.minRate - EPSILON) continue;
    const evidence = { runs: runs.length, flips, rate: round(flips / runs.length), window: runs.length };
    const why = unlistable(t.spec);
    if (why) held.push({ spec: t.spec, name: t.name, reason: why, evidence });
    else if (failing) held.push({ spec: t.spec, name: t.name, reason: 'consistent-failure', evidence });
    else candidates.push({ change: 'add', spec: t.spec, name: t.name, evidence });
  }

  for (const [key, e] of listed) if (!tests.has(key)) unseen.push({ spec: normalizeSpec(e.spec, root), name: e.name });

  // The cap: a wave of "flakes" is a regression wave. Over it, nothing is added and every candidate is held with the reason.
  const allowed = Math.min(config.maxTests, Math.floor(history.suiteSize * config.maxFraction + EPSILON));
  const current = entries.length;
  candidates.sort(cmp);
  if (candidates.length && current - frees.length + candidates.length > allowed) {
    for (const c of candidates) held.push({ spec: c.spec, name: c.name, reason: 'over-cap', evidence: c.evidence });
  } else {
    changes.push(...candidates);
  }

  changes.sort((a, b) => (a.change === b.change ? cmp(a, b) : a.change < b.change ? -1 : 1));
  const byName = (a, b) => (a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  held.sort(cmp);
  status.sort(byName);
  unseen.sort(byName);
  return { changes, held, status, unseen, cap: { allowed, current, suiteSize: history.suiteSize } };
}

module.exports = { propose };
