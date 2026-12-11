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
