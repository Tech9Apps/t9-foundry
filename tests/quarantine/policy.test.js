'use strict';

// Phase 5, slice 1: the quarantine policy (scripts/quarantine/policy.js; design: docs/phase-5-design.md, "The policy"). It is pure: it reads the history a
// ledger view returns and the current list, and returns PROPOSED changes. Every test builds its history by hand, so the numbers are all visible here.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { propose } = require('../../scripts/quarantine/policy');
const { validate } = require('../../scripts/quarantine/config');

// One run of one test, as testHistory returns it. P = passed in every phase, F = failed in every phase (no pass anywhere), X = flipped (a pass and a fail in
// different phases), E = failed and triage said environment.
function run(letter, i) {
  const base = { runId: `r${i}`, at: `2026-12-01T10:${String(i % 60).padStart(2, '0')}:00.000Z`, flipped: false, failedEverywhere: false, allPassed: false, environment: false };
  if (letter === 'P') return { ...base, allPassed: true };
  if (letter === 'F') return { ...base, failedEverywhere: true };
  if (letter === 'X') return { ...base, flipped: true };
  if (letter === 'E') return { ...base, failedEverywhere: true, environment: true };
  throw new Error(`not a run letter: ${letter}`);
}
const history = (spec, name, letters) => ({ spec, name, history: [...letters].map(run) });
const view = (tests, suiteSize = 100) => ({ runsConsidered: 30, suiteSize, tests });
const entry = (spec, name) => ({ spec, name, since: '2026-11-01T00:00:00.000Z', reason: 'flaky', evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 }, by: 'policy' });
// small numbers keep the histories short; the defaults themselves are checked in config.test.js
const cfg = (over = {}) => validate({ minRate: 0.3, minRuns: 10, cleanRuns: 5, consistentFailRuns: 3, maxFraction: 0.5, maxTests: 10, ...over }, 'test');
const keys = (r, change) => r.changes.filter((c) => c.change === change).map((c) => `${c.spec}::${c.name}`);

describe('quarantining a flaky test', () => {
  test('proposes a test whose flip rate reaches minRate over minRuns runs, with the numbers that justified it', () => {
    const r = propose({ history: view([history('a.spec.ts', 'flaky one', 'PXPPXPPXPP')]), entries: [], config: cfg() });
    assert.deepEqual(r.changes, [{ change: 'add', spec: 'a.spec.ts', name: 'flaky one', evidence: { runs: 10, flips: 3, rate: 0.3, window: 10 } }]);
  });

  test('a rate just under minRate is left alone', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'PXPPXPPPPP')]), entries: [], config: cfg() });
    assert.deepEqual(r.changes, []);
  });

  test('fewer than minRuns runs is noise: nothing is proposed however often it flipped', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'XXXXXXXXX')]), entries: [], config: cfg() });
    assert.deepEqual(r.changes, []);
  });

  test('only the most recent minRuns runs count', () => {
    const old = 'XXXXXXXXXX'; // ten flips, long ago
    const r = propose({ history: view([history('a.spec.ts', 'x', `${old}PPPPPPPPPP`)]), entries: [], config: cfg() });
    assert.deepEqual(r.changes, []);
  });

  test('a test that is already quarantined is not proposed again', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'XXXXXPPPPP')]), entries: [entry('a.spec.ts', 'x')], config: cfg() });
    assert.deepEqual(keys(r, 'add'), []);
  });

  test('the default numbers are the conservative set: 0.3 over 20 runs', () => {
    const six = `${'P'.repeat(14)}${'X'.repeat(6)}`; // 6 of 20 = 0.3
    const five = `${'P'.repeat(15)}${'X'.repeat(5)}`; // 5 of 20 = 0.25
    const c = validate({}, 'test');
    assert.equal(propose({ history: view([history('a', 'six', six)], 200), entries: [], config: c }).changes.length, 1);
    assert.equal(propose({ history: view([history('a', 'five', five)], 200), entries: [], config: c }).changes.length, 0);
  });
});

describe('a consistent failure is not a flake', () => {
  test('a test that has failed everywhere for its last consistentFailRuns runs is never quarantined, and says why', () => {
    const r = propose({ history: view([history('a.spec.ts', 'broken', 'PXPPXPPXFFF')]), entries: [], config: cfg() });
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.held, [{ spec: 'a.spec.ts', name: 'broken', reason: 'consistent-failure', evidence: { runs: 10, flips: 3, rate: 0.3, window: 10 } }]);
  });

  test('two failing runs are not yet a pattern', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'PXPXPXPPFF')]), entries: [], config: cfg() });
    assert.equal(r.changes.length, 1);
  });

  test('a quarantined test that starts failing everywhere comes back out', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'XPXPPFFF')]), entries: [entry('a.spec.ts', 'x')], config: cfg() });
    assert.deepEqual(keys(r, 'resurface'), ['a.spec.ts::x']);
    assert.deepEqual(keys(r, 'lift'), []);
  });

  test('a quarantined test that fails twice and then passes stays in', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'XPXFFP')]), entries: [entry('a.spec.ts', 'x')], config: cfg() });
    assert.deepEqual(r.changes, []);
  });
});

describe('environment failures say nothing about flakiness', () => {
  test('runs triaged as environment are left out of the sample, so an outage cannot quarantine a test', () => {
    // 10 runs, 4 of them an outage that also flipped the test: without the exclusion that is a rate of 0.4
    const letters = 'PPPPPPEEEE';
    const h = history('a.spec.ts', 'x', letters);
    h.history = h.history.map((r) => (r.environment ? { ...r, flipped: true, failedEverywhere: false } : r));
    const r = propose({ history: view([h]), entries: [], config: cfg() });
    assert.deepEqual(r.changes, []); // and only 6 runs are left, under minRuns
  });

  test('an outage does not un-quarantine a test: its failures are not a consistent failure', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'XPPPPEEE')]), entries: [entry('a.spec.ts', 'x')], config: cfg() });
    assert.deepEqual(keys(r, 'resurface'), []);
  });
});

describe('lifting a quarantine', () => {
  test('lifts a test after cleanRuns clean runs in a row', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'XXPPPPP')]), entries: [entry('a.spec.ts', 'x')], config: cfg() });
    assert.deepEqual(r.changes, [{ change: 'lift', spec: 'a.spec.ts', name: 'x', evidence: { runs: 5, flips: 0, rate: 0, window: 5 } }]);
  });

  test('one flip in the last cleanRuns runs keeps it in, and the report says how far it has got', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'PPPPXPPP')]), entries: [entry('a.spec.ts', 'x')], config: cfg() });
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.status, [{ spec: 'a.spec.ts', name: 'x', cleanRunsSoFar: 3, cleanRunsNeeded: 5 }]);
  });

  test('the default bar is 20 clean runs, stricter than the 10 that loosens a tier', () => {
    const c = validate({}, 'test');
    const nineteen = propose({ history: view([history('a', 'x', 'P'.repeat(19))]), entries: [entry('a', 'x')], config: c });
    const twenty = propose({ history: view([history('a', 'x', 'P'.repeat(20))]), entries: [entry('a', 'x')], config: c });
    assert.equal(nineteen.changes.length, 0);
    assert.equal(twenty.changes.length, 1);
  });

  test('an outage in the middle does not reset the count and does not count as a clean run either', () => {
    const r = propose({ history: view([history('a.spec.ts', 'x', 'XPPEEPPP')]), entries: [entry('a.spec.ts', 'x')], config: cfg() });
    assert.deepEqual(keys(r, 'lift'), ['a.spec.ts::x']); // 5 clean runs once the outage runs are set aside
  });

  test('only runs after the entry was made count toward lifting it: a test a person listed by hand is not lifted for behaving before they listed it', () => {
    const e = { ...entry('a.spec.ts', 'x'), since: '2026-12-02T00:00:00.000Z', by: 'jo' }; // the runs below are all on 2026-12-01
    const r = propose({ history: view([history('a.spec.ts', 'x', 'PPPPPPPPPP')]), entries: [e], config: cfg(), root: '/repo' });
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.status, [{ spec: 'a.spec.ts', name: 'x', cleanRunsSoFar: 0, cleanRunsNeeded: 5 }]);
  });

  test('a quarantined test the ledger has never seen is reported, not lifted', () => {
    const r = propose({ history: view([]), entries: [entry('gone.spec.ts', 'x')], config: cfg() });
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.unseen, [{ spec: 'gone.spec.ts', name: 'x' }]);
  });
});

describe('the cap', () => {
  const flaky = (n) => Array.from({ length: n }, (_, i) => history(`s${i}.spec.ts`, `t${i}`, 'PXPPXPPXPP'));

  test('the allowance is the smaller of maxFraction of the suite and maxTests', () => {
    assert.deepEqual(propose({ history: view(flaky(1), 100), entries: [], config: cfg({ maxFraction: 0.05, maxTests: 3 }) }).cap, { allowed: 3, current: 0, suiteSize: 100 });
    assert.deepEqual(propose({ history: view(flaky(1), 40), entries: [], config: cfg({ maxFraction: 0.05, maxTests: 3 }) }).cap, { allowed: 2, current: 0, suiteSize: 40 });
  });

  test('a wave of flakes over the cap proposes nothing and says so (it looks like a regression, not flakiness)', () => {
    const r = propose({ history: view(flaky(4), 100), entries: [], config: cfg({ maxFraction: 0.05, maxTests: 3 }) });
    assert.deepEqual(r.changes, []);
    assert.equal(r.held.length, 4);
    assert.ok(r.held.every((h) => h.reason === 'over-cap'));
  });

  test('exactly the cap is allowed', () => {
    const r = propose({ history: view(flaky(3), 100), entries: [], config: cfg({ maxFraction: 0.05, maxTests: 3 }) });
    assert.equal(r.changes.length, 3);
  });

  test('tests already quarantined use up the allowance', () => {
    const entries = [entry('q1', 'a'), entry('q2', 'b'), entry('q3', 'c')];
    const r = propose({ history: view(flaky(1), 100), entries, config: cfg({ maxFraction: 0.05, maxTests: 3 }) });
    assert.deepEqual(keys(r, 'add'), []);
    assert.equal(r.held[0].reason, 'over-cap');
  });

  test('a lift made in the same proposal frees its place', () => {
    const entries = [entry('q1', 'a'), entry('q2', 'b'), entry('q3', 'c')];
    const hist = [...flaky(1), history('q1', 'a', 'PPPPP')];
    const r = propose({ history: view(hist, 100), entries, config: cfg({ maxFraction: 0.05, maxTests: 3 }) });
    assert.deepEqual(keys(r, 'lift'), ['q1::a']);
    assert.equal(keys(r, 'add').length, 1);
  });

  test('a small suite can have a cap of zero, and then nothing is quarantined (stated, not hidden)', () => {
    const r = propose({ history: view(flaky(1), 12), entries: [], config: cfg({ maxFraction: 0.05, maxTests: 3 }) });
    assert.equal(r.cap.allowed, 0);
    assert.deepEqual(r.changes, []);
    assert.equal(r.held[0].reason, 'over-cap');
  });
});

describe('the result', () => {
  test('is deterministic: highest rate first, then by name, whatever order the history came in', () => {
    const a = history('s.spec.ts', 'b', 'XXXPPPPPPP');
    const b = history('s.spec.ts', 'a', 'XXXPPPPPPP');
    const c = history('s.spec.ts', 'c', 'XXXXPPPPPP');
    const one = propose({ history: view([a, b, c]), entries: [], config: cfg() });
    const two = propose({ history: view([c, b, a]), entries: [], config: cfg() });
    assert.deepEqual(one, two);
    assert.deepEqual(one.changes.map((x) => x.name), ['c', 'a', 'b']);
  });

  test('never changes its inputs', () => {
    const v = view([history('a', 'x', 'PXPPXPPXPP')]);
    const e = [entry('q', 'y')];
    const before = JSON.stringify([v, e]);
    propose({ history: v, entries: e, config: cfg() });
    assert.equal(JSON.stringify([v, e]), before);
  });

  test('the same test under two spec spellings is one test (specs are compared repository-relative)', () => {
    const v = view([history('/repo/e2e/a.spec.ts', 'x', 'PXPPXP'), history('e2e/a.spec.ts', 'x', 'PXPPXPPXPP')]);
    const e = [entry('./e2e/a.spec.ts', 'x')];
    const r = propose({ history: v, entries: e, config: cfg(), root: '/repo' });
    assert.deepEqual(keys(r, 'add'), []); // it is already in the list, under another spelling
    assert.deepEqual(r.unseen, []);
  });

  test('a spec outside the repository keeps its name (so it cannot collide with a repository path) and cannot be quarantined: the list holds repository paths only', () => {
    const v = view([history('/elsewhere/a.spec.ts', 'x', 'PXPPXPPXPP'), history('a.spec.ts', 'x', 'PPPPPPPPPP')]);
    const r = propose({ history: v, entries: [], config: cfg(), root: '/repo' });
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.held.map((h) => [h.spec, h.reason]), [['/elsewhere/a.spec.ts', 'outside-repository']]);
  });

  test('a test the runner gave no file for cannot be listed (an entry needs a spec), and the report says so', () => {
    const r = propose({ history: view([history('', 'x', 'PXPPXPPXPP')]), entries: [], config: cfg(), root: '/repo' });
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.held.map((h) => h.reason), ['no-spec']);
  });

  test('two spellings of one spec in the SAME run are one run, not two: minRuns cannot be met by counting a run twice', () => {
    const v = view([history('/repo/a.js', 'x', 'XXXXXXXXXX'), history('a.js', 'x', 'XXXXXXXXXX')]); // the same ten runs under two spellings
    const r = propose({ history: v, entries: [], config: cfg({ minRuns: 20 }), root: '/repo' });
    assert.deepEqual(r.changes, [], 'ten real runs are under minRuns 20');
    const ok = propose({ history: v, entries: [], config: cfg({ minRuns: 10 }), root: '/repo' });
    assert.deepEqual(ok.changes.map((c) => c.evidence), [{ runs: 10, flips: 10, rate: 1, window: 10 }]);
  });

  test('two runs that share a run id (an id used twice) are still two runs', () => {
    const a = history('a.js', 'x', 'XX');
    a.history[1] = { ...a.history[1], runId: a.history[0].runId, at: '2026-12-01T11:00:00.000Z' };
    const r = propose({ history: view([a]), entries: [], config: cfg({ minRuns: 2, minRate: 1 }), root: '/repo' });
    assert.equal(r.changes.length, 1);
  });
});
