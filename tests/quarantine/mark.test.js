'use strict';

// Phase 5, slice 2: marking a run's tests against the quarantine list (scripts/quarantine/mark.js). A quarantined test still runs and is still recorded; it is only
// marked, so the orchestrator can discount its failure. The key is spec plus name, compared repository-relative.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { markQuarantined, quarantinedSummary } = require('../../scripts/quarantine/mark');

const entry = (spec, name) => ({ spec, name, since: '2026-12-01T10:00:00.000Z', reason: 'flaky', evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 }, by: 'policy' });
const T = (name, status, file, extra = {}) => ({ name, status, ...(file === undefined ? {} : { file }), ...extra });

describe('marking', () => {
  test('marks the tests on the list, leaves the rest, and changes neither status nor anything else', () => {
    const tests = [T('adds an item', 'failed', 'e2e/cart.spec.ts', { error: { kind: 'failure', message: 'm' } }), T('removes an item', 'failed', 'e2e/cart.spec.ts'), T('adds an item', 'failed', 'e2e/other.spec.ts')];
    const marked = markQuarantined(tests, [entry('e2e/cart.spec.ts', 'adds an item')], { root: '/repo' });
    assert.deepEqual(marked.map((t) => [t.name, t.file, t.status, t.quarantined === true]), [
      ['adds an item', 'e2e/cart.spec.ts', 'failed', true], ['removes an item', 'e2e/cart.spec.ts', 'failed', false], ['adds an item', 'e2e/other.spec.ts', 'failed', false],
    ]);
    assert.deepEqual(marked[0].error, { kind: 'failure', message: 'm' });
  });

  test('is by spec AND name: one title in another file is a regression that must not be swallowed', () => {
    const marked = markQuarantined([T('x', 'failed', 'b.spec.ts')], [entry('a.spec.ts', 'x')], { root: '/repo' });
    assert.equal(marked[0].quarantined, undefined);
  });

  test('a runner that gives an absolute or ./ path still matches a repository-relative entry', () => {
    const tests = [T('x', 'failed', '/repo/e2e/a.spec.ts'), T('x', 'failed', './e2e/a.spec.ts'), T('x', 'failed', 'e2e\\a.spec.ts')];
    const marked = markQuarantined(tests, [entry('e2e/a.spec.ts', 'x')], { root: '/repo' });
    assert.deepEqual(marked.map((t) => t.quarantined === true), [true, true, true]);
  });

  test('a test with no file location can never match (an entry needs a spec)', () => {
    const marked = markQuarantined([T('x', 'failed')], [entry('a.spec.ts', 'x')], { root: '/repo' });
    assert.equal(marked[0].quarantined, undefined);
  });

  test('an empty list marks nothing and returns the tests as they were', () => {
    const tests = [T('x', 'failed', 'a.spec.ts')];
    assert.deepEqual(markQuarantined(tests, [], { root: '/repo' }), tests);
  });

  test('does not change its input', () => {
    const tests = [T('x', 'failed', 'a.spec.ts')];
    const before = JSON.stringify(tests);
    markQuarantined(tests, [entry('a.spec.ts', 'x')], { root: '/repo' });
    assert.equal(JSON.stringify(tests), before);
  });

  test('an entry cannot reach a test through a prototype key or a name that merely looks the same', () => {
    const marked = markQuarantined([T('__proto__', 'failed', 'a.spec.ts'), T('x ', 'failed', 'a.spec.ts')], [entry('a.spec.ts', 'x')], { root: '/repo' });
    assert.deepEqual(marked.map((t) => t.quarantined), [undefined, undefined]);
  });
});

describe('what the run says about them', () => {
  test('counts the quarantined tests by outcome and lists them, skipped ones apart', () => {
    const tests = [
      T('a', 'failed', 's.ts', { quarantined: true }), T('b', 'passed', 's.ts', { quarantined: true }), T('c', 'skipped', 's.ts', { quarantined: true }),
      T('d', 'failed', 's.ts'), T('e', 'passed', 's.ts', { quarantined: true, flaky: true }),
    ];
    const s = quarantinedSummary(tests);
    assert.deepEqual([s.failed, s.passed, s.skipped], [1, 2, 1]);
    assert.deepEqual(s.tests.map((t) => [t.name, t.status]), [['a', 'failed'], ['b', 'passed'], ['c', 'skipped'], ['e', 'passed']]);
    assert.deepEqual(s.tests[0], { spec: 's.ts', name: 'a', status: 'failed' });
  });

  test('the list is capped, and the counts still cover every test', () => {
    const tests = Array.from({ length: 120 }, (_, i) => T(`t${i}`, 'failed', 's.ts', { quarantined: true }));
    const s = quarantinedSummary(tests);
    assert.equal(s.failed, 120);
    assert.equal(s.tests.length, 100);
  });

  test('nothing quarantined is an empty summary', () => {
    assert.deepEqual(quarantinedSummary([T('a', 'failed', 's.ts')]), { failed: 0, passed: 0, skipped: 0, tests: [] });
  });
});
