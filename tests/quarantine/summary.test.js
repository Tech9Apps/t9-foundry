'use strict';

// Phase 5, slice 2: the run summary lists the quarantined tests under their own heading, and does not count them as failures.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { summarize, renderMarkdown, renderSlack } = require('../../scripts/ledger/lib/summary');

const T0 = Date.parse('2026-12-11T10:00:00Z');
const E = (type, fields = {}, at = 0) => ({ v: 1, ts: new Date(T0 + at).toISOString(), runId: 'r1', type, ...fields });
const START = E('run.start', { pid: 1, host: 'h', framework: 'node' });
const res = (name, status, extra = {}) => E('test.result', { spec: 'checkout.spec.ts', name, status, phase: 'main', ...extra });
const END = (counts) => E('run.end', { exit: 0, complete: true, counts }, 1000);

describe('the quarantined section', () => {
  const events = [START, res('a', 'failed', { quarantined: true }), res('b', 'passed', { quarantined: true }), res('c', 'passed'), res('a', 'failed', { quarantined: true, phase: 'rerun-1' }), END({ total: 3, passed: 2, failed: 0, skipped: 0, quarantined: 1 })];

  test('the model counts main-run results only, by outcome, and the run is green: a set-aside failure is not a failure', () => {
    const m = summarize({ runId: 'r1', events });
    assert.deepEqual([m.quarantined.failed, m.quarantined.passed, m.quarantined.skipped], [1, 1, 0]);
    assert.deepEqual(m.quarantined.tests.map((t) => [t.name, t.status]), [['a', 'failed'], ['b', 'passed']]);
    assert.equal(m.green, true);
    assert.equal(m.outcome, 'passed');
  });

  test('the markdown says so under its own heading, and the totals row says how many were set aside', () => {
    const md = renderMarkdown(summarize({ runId: 'r1', events }));
    assert.match(md, /### Quarantined \(2\)/);
    assert.match(md, /Quarantined: failed 1, passed 1/);
    assert.match(md, /- a \(checkout\.spec\.ts\): failed/);
    assert.match(md, /0 failed, 1 quarantined/);
  });

  test('a run with no quarantined test has no heading at all', () => {
    const md = renderMarkdown(summarize({ runId: 'r1', events: [START, res('c', 'passed'), END({ total: 1, passed: 1, failed: 0, skipped: 0 })] }));
    assert.doesNotMatch(md, /Quarantined/);
  });

  test('the Slack text carries one line', () => {
    const text = renderSlack(summarize({ runId: 'r1', events }));
    assert.match(text, /quarantined: 1 failed, 1 passed/);
  });

  test('the list is capped and a name cannot carry markup into it', () => {
    const many = Array.from({ length: 40 }, (_, i) => res(i === 0 ? '<!channel> [x](http://e.com)' : `t${i}`, 'failed', { quarantined: true }));
    const md = renderMarkdown(summarize({ runId: 'r1', events: [START, ...many, END({ total: 40, passed: 0, failed: 0, skipped: 0, quarantined: 40 })] }));
    assert.match(md, /…and \d+ more\./);
    assert.match(md, /\\<!channel\\>/, 'the angle brackets are escaped, the same as every other cell');
    assert.doesNotMatch(md, /:\/\/|(?<!\\)<!channel/, 'no bare link and no unescaped mention');
  });
});

// Phase 5, slice 3: what the policy proposed in THIS run, and where it stands. It never changes the run's result.
describe('the quarantine changes section', () => {
  const proposed = [E('quarantine.proposed', { change: 'add', spec: 'e2e/a.spec.ts', name: 'logs in', runs: 20, flips: 8, rate: 0.4, window: 20 })];
  const base = [START, res('c', 'passed'), ...proposed, END({ total: 1, passed: 1, failed: 0, skipped: 0 })];
  const rec = (type, fields) => ({ v: 1, ts: new Date(T0).toISOString(), runId: 'r1', type, ...fields });
  const audit = { proposed: [rec('proposal', { n: 0, op: 'quarantine', key: 'quarantine/r1', planHash: 'p', inputHash: 'h', expiresAt: 'x' })] };
  audit.approved = [...audit.proposed, rec('approval', { n: 0, decision: 'approved', key: 'quarantine/r1', inputHash: 'h' })];
  audit.rejected = [...audit.proposed, rec('approval', { n: 0, decision: 'rejected', key: 'quarantine/r1', inputHash: 'h' })];

  test('a proposal waiting for a person says how to approve it, and the run is still green', () => {
    const m = summarize({ runId: 'r1', events: base, audit: audit.proposed });
    assert.equal(m.quarantineChange.state, 'proposed');
    assert.equal(m.green, true);
    const md = renderMarkdown(m);
    assert.match(md, /### Quarantine changes proposed \(1\)/);
    assert.match(md, /waiting for a person: approve it with approve\.js <run> quarantine/);
    assert.match(md, /- add logs in \(e2e\/a\.spec\.ts\): 8 flips in 20 runs/);
  });

  test('the decision on it is shown: approved, or rejected', () => {
    assert.equal(summarize({ runId: 'r1', events: base, audit: audit.approved }).quarantineChange.state, 'approved');
    assert.equal(summarize({ runId: 'r1', events: base, audit: audit.rejected }).quarantineChange.state, 'rejected');
  });

  test('at auto the branch the harness built is shown, and a record with neither is just recorded', () => {
    const kept = [...base.slice(0, -1), E('quarantine.end', { branch: 'qa/quarantine-r1', outcome: 'kept', commit: 'abc', root: '/r' }), END({ total: 1, passed: 1, failed: 0, skipped: 0 })];
    const m = summarize({ runId: 'r1', events: kept });
    assert.deepEqual([m.quarantineChange.state, m.quarantineChange.branch], ['branch', 'qa/quarantine-r1']);
    assert.equal(summarize({ runId: 'r1', events: base }).quarantineChange.state, 'recorded');
  });

  test('the count is the real one when more were proposed than are listed', () => {
    const many = Array.from({ length: 25 }, (_, i) => E('quarantine.proposed', { change: 'add', spec: `s${i}.spec.ts`, name: `t${i}`, runs: 20, flips: 8, rate: 0.4, window: 20 }));
    const m = summarize({ runId: 'r1', events: [START, res('c', 'passed'), ...many, END({ total: 1, passed: 1, failed: 0, skipped: 0 })], audit: audit.proposed });
    assert.match(renderMarkdown(m), /### Quarantine changes proposed \(25\)/);
    assert.match(renderSlack(m), /quarantine: 25 change\(s\)/);
  });

  test('another run\'s proposal is not this run\'s, and a run that proposed nothing has no section', () => {
    const other = audit.proposed.map((e) => ({ ...e, runId: 'r2' }));
    assert.equal(summarize({ runId: 'r1', events: base, audit: other }).quarantineChange.state, 'recorded');
    const none = summarize({ runId: 'r1', events: [START, res('c', 'passed'), END({ total: 1, passed: 1, failed: 0, skipped: 0 })] });
    assert.equal(none.quarantineChange, null);
    assert.doesNotMatch(renderMarkdown(none), /Quarantine changes/);
  });

  test('the names are escaped like everywhere else, and Slack gets one line', () => {
    const evil = [START, res('c', 'passed'), E('quarantine.proposed', { change: 'add', spec: 'a.spec.ts', name: '<img src=x> [x](http://e.example)', runs: 20, flips: 8, rate: 0.4, window: 20 }), END({ total: 1, passed: 1, failed: 0, skipped: 0 })];
    const m = summarize({ runId: 'r1', events: evil, audit: audit.proposed });
    assert.doesNotMatch(renderMarkdown(m), /(^|[^\\\\])<img/m, 'no unescaped markup');
    assert.match(renderMarkdown(m), /\\<img/);
    assert.match(renderSlack(m), /quarantine: 1 change\(s\) proposed \(proposed\)/);
  });
});
