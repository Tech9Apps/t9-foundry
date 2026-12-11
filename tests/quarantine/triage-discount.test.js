'use strict';

// Phase 5, slice 2: a quarantined test's failure is left out of triage. scripts/results/run.js marks it (see run-quarantine.test.js); classify, the heal's regression
// check and the orchestrator must then act on that mark. It still runs and is still recorded in the ledger, marked, so the policy can see it pass.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classify } = require('../../scripts/triage/classify');
const { orchestrate } = require('../../scripts/triage/orchestrate');
const { openLedger } = require('../../scripts/ledger/lib/ledger');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-qdisc-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const ASSERT = { kind: 'failure', message: 'a second application of the code should be rejected', details: '' };
const T = (name, status, extra = {}) => ({ name, status, ...extra });
const failing = (n, extra = {}) => T(`DEMO-101/TC-00${n}: x`, 'failed', { ticket: 'DEMO-101', caseId: `TC-00${n}`, file: `/w/tests/c${n}.test.js`, error: ASSERT, ...extra });
const run = (...tests) => ({ format: 'tap', totals: {}, tests });

describe('classify', () => {
  test('gives a quarantined failure no verdict, and still judges the others', () => {
    const r = classify({ runs: [run(failing(5, { quarantined: true }), failing(6)), run(failing(5, { quarantined: true }), failing(6))] });
    assert.deepEqual(r.verdicts.map((v) => v.test.name), ['DEMO-101/TC-006: x']);
  });

  test('a quarantined test does not count toward the "everything fails the same way" blast-radius check', () => {
    // 3 of 4 fail the same way: a blast. With two of those three quarantined, one real failure of three tests is not.
    const errs = (n, q) => failing(n, q ? { quarantined: true } : {});
    const runs = [run(errs(1, true), errs(2, true), errs(3, false), T('ok', 'passed', { file: '/w/tests/ok.test.js' }))];
    const r = classify({ runs });
    assert.deepEqual(r.verdicts.map((v) => v.test.name), ['DEMO-101/TC-003: x']);
    assert.notEqual(r.verdicts[0].rule, 'ENV-3');
  });
});

describe('the orchestrator', () => {
  const answer = (tests, quarantine) => async () => ({
    code: tests.some((t) => t.status === 'failed' && !t.quarantined) ? 1 : 0,
    doc: { ok: true, data: { format: 'tap', totals: { total: tests.length, passed: tests.filter((t) => t.status === 'passed').length, failed: tests.filter((t) => t.status === 'failed' && !t.quarantined).length, ...(quarantine ? { quarantined: quarantine.failed } : {}) }, tests, ...(quarantine ? { quarantine } : {}) } },
  });
  async function go(tests, quarantine, args = {}) {
    const dir = path.join(tmp(), 'ledger');
    const cfg = path.join(tmp(), 'qa-config.json');
    fs.writeFileSync(cfg, '{}');
    const calls = [];
    const runResults = async (argv, env) => { calls.push(argv); return answer(tests, quarantine)(argv, env); };
    const r = await orchestrate({ specs: [], reruns: 2, out: tmp(), config: cfg, noPlan: true, framework: 'node', runId: 'run-1', ledgerDir: dir, ...args }, { env: {}, runResults });
    return { ...r, calls, events: () => openLedger({ dir }).readRun('run-1').events };
  }
  const Q = { source: 'worktree', failed: 1, passed: 0, skipped: 0, tests: [{ spec: '/w/tests/c5.test.js', name: 'DEMO-101/TC-005: x', status: 'failed' }] };

  test('a run whose only failures are quarantined is green, runs no re-run, says what it set aside, and starts no triage', async () => {
    const r = await go([failing(5, { quarantined: true }), T('ok', 'passed', { file: '/w/tests/ok.test.js' })], Q);
    assert.equal(r.code, 0);
    assert.equal(r.doc.data.status, 'green');
    assert.deepEqual(r.doc.data.quarantine, Q);
    assert.equal(r.calls.length, 1, 'no re-run of a test whose failure does not count');
  });

  test('with a real failure beside a quarantined one, only the real one is re-run and judged', async () => {
    const r = await go([failing(5, { quarantined: true }), failing(6), T('ok', 'passed', { file: '/w/tests/ok.test.js' })], Q);
    assert.equal(r.doc.data.status, 'triaged');
    assert.deepEqual(r.doc.data.verdicts.map((v) => v.test), ['DEMO-101/TC-006: x']);
    assert.deepEqual(r.doc.data.quarantine, Q);
    const reruns = r.calls.slice(1);
    assert.ok(reruns.length > 0);
    for (const argv of reruns) assert.deepEqual(argv.filter((a, i) => argv[i - 1] === '--spec'), ['/w/tests/c6.test.js']);
  });

  test('a quarantined FLAKY test that passed is not sent to triage either', async () => {
    const r = await go([T('flaky one', 'passed', { flaky: true, quarantined: true, file: '/w/tests/f.test.js' })], { source: 'worktree', failed: 0, passed: 1, skipped: 0, tests: [] });
    assert.equal(r.doc.data.status, 'green');
  });

  test('the ledger still records it, marked, so the policy can see it pass', async () => {
    const r = await go([failing(5, { quarantined: true }), T('ok', 'passed', { file: '/w/tests/ok.test.js' })], Q);
    const results = r.events().filter((e) => e.type === 'test.result');
    assert.deepEqual(results.map((e) => [e.name, e.status, e.quarantined === true]), [['DEMO-101/TC-005: x', 'failed', true], ['ok', 'passed', false]]);
  });

  test('--run-kind and --quarantine-base reach the test run (so the PR run reads the base)', async () => {
    const r = await go([T('ok', 'passed', { file: '/w/tests/ok.test.js' })], null, { runKind: 'pr', quarantineBase: 'origin/main' });
    const argv = r.calls[0];
    assert.deepEqual([argv[argv.indexOf('--run-kind') + 1], argv[argv.indexOf('--quarantine-base') + 1]], ['pr', 'origin/main']);
  });
});
