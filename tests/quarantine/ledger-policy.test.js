'use strict';

// Phase 5, slice 1: the policy fed by the REAL ledger view, end to end: runs written to a ledger, read back by testHistory, proposed on by the policy, applied to the
// file, and the file read back. Nothing here is mocked; it is the only test that would catch the two halves disagreeing about a field name or a key.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const { testHistory } = require('../../scripts/ledger/lib/views');
const { propose } = require('../../scripts/quarantine/policy');
const { validate } = require('../../scripts/quarantine/config');
const { read, write, applyChanges, normalizeSpec } = require('../../scripts/quarantine/file');

let work;
let clock;
beforeEach(() => { work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-qpolicy-')); clock = Date.parse('2026-12-01T10:00:00Z'); });
afterEach(() => fs.rmSync(work, { recursive: true, force: true }));

const ROOT = '/repo';
const SPEC = '/repo/e2e/cart.spec.ts'; // as the runner gave it: absolute
const WINDOW = 4; // runs: a short window keeps the scenario readable
const cfg = validate({ minRuns: WINDOW, minRate: 0.5, cleanRuns: 3, maxFraction: 1, maxTests: 5 }, 'test');

// one completed run. `tests` is { name: 'P' | 'F' | 'X' | 'E' } with the letters the policy tests use; E is a failure triage called an environment failure.
function record(l, id, tests) {
  clock += 60 * 1000;
  l.record(id, 'run.start', { pid: 1, host: 'h' });
  for (const [name, c] of Object.entries(tests)) {
    const phases = c === 'P' ? [['main', 'passed']] : c === 'X' ? [['main', 'failed'], ['rerun-1', 'passed']] : [['main', 'failed'], ['rerun-1', 'failed']];
    for (const [phase, status] of phases) l.record(id, 'test.result', { spec: SPEC, name, status, phase });
    if (c === 'E') l.record(id, 'test.verdict', { spec: SPEC, name, class: 'environment' });
    if (c === 'F') l.record(id, 'test.verdict', { spec: SPEC, name, class: 'product-bug' });
  }
  l.record(id, 'run.end', { exit: 0, complete: true });
}

describe('from runs to a file and back', () => {
  test('a flaky test is proposed, applied to the file, and then read back as quarantined', () => {
    const l = openLedger({ dir: path.join(work, 'ledger'), now: () => clock });
    record(l, 'r1', { 'adds an item': 'X', steady: 'P' });
    record(l, 'r2', { 'adds an item': 'P', steady: 'P' });
    record(l, 'r3', { 'adds an item': 'X', steady: 'P' });
    record(l, 'r4', { 'adds an item': 'X', steady: 'P' });
    const file = path.join(work, 'qa-quarantine.json');
    const first = propose({ history: testHistory(l, { normalize: (s) => normalizeSpec(s, ROOT) }), entries: read(file).entries, config: cfg, root: ROOT });
    assert.deepEqual(first.changes, [{ change: 'add', spec: 'e2e/cart.spec.ts', name: 'adds an item', evidence: { runs: 4, flips: 3, rate: 0.75, window: 4 } }]);

    write(file, applyChanges(read(file).entries, first.changes, { now: () => clock }).entries);
    assert.deepEqual(read(file).entries.map((e) => [e.spec, e.name, e.by]), [['e2e/cart.spec.ts', 'adds an item', 'policy']]);

    // proposing again, from the file as written, changes nothing: the absolute spec in the ledger and the relative one in the file are the same test
    const second = propose({ history: testHistory(l, { normalize: (s) => normalizeSpec(s, ROOT) }), entries: read(file).entries, config: cfg, root: ROOT });
    assert.deepEqual(second.changes, []);
    assert.deepEqual(second.unseen, []);
  });

  test('three clean runs later it is proposed for lifting, and applying that empties the file', () => {
    const l = openLedger({ dir: path.join(work, 'ledger'), now: () => clock });
    const file = path.join(work, 'qa-quarantine.json');
    record(l, 'r1', { t: 'X' }); record(l, 'r2', { t: 'X' }); record(l, 'r3', { t: 'X' }); record(l, 'r4', { t: 'X' });
    write(file, applyChanges([], propose({ history: testHistory(l, { normalize: (s) => normalizeSpec(s, ROOT) }), entries: [], config: cfg, root: ROOT }).changes, { now: () => clock }).entries);
    record(l, 'r5', { t: 'P' }); record(l, 'r6', { t: 'P' });
    assert.deepEqual(propose({ history: testHistory(l, { normalize: (s) => normalizeSpec(s, ROOT) }), entries: read(file).entries, config: cfg, root: ROOT }).status, [{ spec: 'e2e/cart.spec.ts', name: 't', cleanRunsSoFar: 2, cleanRunsNeeded: 3 }]);
    record(l, 'r7', { t: 'P' });
    const lift = propose({ history: testHistory(l, { normalize: (s) => normalizeSpec(s, ROOT) }), entries: read(file).entries, config: cfg, root: ROOT });
    assert.deepEqual(lift.changes.map((c) => c.change), ['lift']);
    write(file, applyChanges(read(file).entries, lift.changes, { now: () => clock }).entries);
    assert.deepEqual(read(file).entries, []);
  });

  test('an outage run does not make a flake, and a test that is simply broken is held, not quarantined', () => {
    const l = openLedger({ dir: path.join(work, 'ledger'), now: () => clock });
    // six runs: the outage test fails for environment reasons every time; the broken one flips twice, passes once, then fails three runs running
    const broken = ['X', 'X', 'P', 'F', 'F', 'F'];
    broken.forEach((c, i) => record(l, `r${i + 1}`, { outage: 'E', broken: c }));
    const r = propose({ history: testHistory(l, { normalize: (s) => normalizeSpec(s, ROOT) }), entries: [], config: validate({ minRuns: 6, minRate: 0.3, maxFraction: 1, maxTests: 5 }, 'test'), root: ROOT });
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.held.map((h) => [h.name, h.reason]), [['broken', 'consistent-failure']]);
  });
});
