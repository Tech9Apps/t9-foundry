'use strict';

// Phase 5, slice 2: scripts/results/run.js honours the quarantine list. A listed test still runs and is still in result.json, marked `quarantined: true`; its failure
// is not the run's failure. The playwright fixture has two failing tests (TC-002 and TC-005) and one flaky one (TC-003) in checkout.spec.ts.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { main } = require('../../scripts/results/run');
const { serialize } = require('../../scripts/quarantine/file');

const FIX = path.join(__dirname, '..', 'fixtures', 'results');
const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-runq.'));
const TC002 = 'DEMO-101/TC-002: rejects an expired code [chromium]';
const TC005 = 'DEMO-101/TC-005: hangs [chromium]';
const TC003 = 'DEMO-101/TC-003: flaky network banner [chromium]';
// the fixture cut down to its one passing spec: a run in which nothing failed
function greenReport(dir) {
  const file = path.join(dir, 'green.json');
  const doc = JSON.parse(fs.readFileSync(path.join(FIX, 'playwright.json'), 'utf8'));
  doc.suites[0].suites[0].specs = doc.suites[0].suites[0].specs.slice(0, 1);
  fs.writeFileSync(file, JSON.stringify(doc));
  return file;
}
const entry = (spec, name) => ({ spec, name, since: '2026-12-01T10:00:00.000Z', reason: 'flaky', evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 }, by: 'policy' });

function fakeSpawn({ code = 1, report = 'playwright.json' } = {}) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
    setImmediate(() => {
      const target = options.env.PLAYWRIGHT_JSON_OUTPUT_NAME;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.resolve(FIX, report), target);
      child.emit('close', code, null);
    });
    return child;
  };
}

// a project directory with a qa-config.json (triage.quarantine set) and, optionally, the list
function project({ list, quarantine = {}, configExtra = {} } = {}) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'qa-config.json'), JSON.stringify({ triage: { quarantine }, ...configExtra }));
  if (list) fs.writeFileSync(path.join(dir, 'qa-quarantine.json'), serialize(list));
  return dir;
}

async function run(dir, extra = [], { code = 1, env = {} } = {}) {
  let out = ''; let err = '';
  const exit = await main({
    argv: ['--framework', 'playwright', '--out', path.join(dir, 'qa'), '--cwd', dir, '--config', path.join(dir, 'qa-config.json'), ...extra],
    env, spawn: fakeSpawn({ code }), stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  return { exit, err, json: out ? JSON.parse(out) : null };
}
const byName = (json) => Object.fromEntries(json.data.tests.map((t) => [t.name, t]));

test('both failures quarantined: exit 0, ok, the failures stay in the result marked quarantined, and the totals say what was set aside', async () => {
  const dir = project({ list: [entry('checkout.spec.ts', TC002), entry('checkout.spec.ts', TC005)] });
  const r = await run(dir);
  assert.equal(r.exit, 0);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.data.totals, { total: 5, passed: 2, failed: 0, skipped: 1, flaky: 1, quarantined: 2 });
  const t = byName(r.json);
  assert.deepEqual([t[TC002].status, t[TC002].quarantined, t[TC005].status, t[TC005].quarantined], ['failed', true, 'failed', true]);
  assert.equal(t[TC003].quarantined, undefined);
  assert.deepEqual(r.json.data.quarantine.failed, 2);
  assert.equal(r.json.data.quarantine.source, 'worktree');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'qa', 'result.json'), 'utf8')), r.json);
  assert.equal((r.json.warnings || []).length, 0);
});

test('one failure quarantined, one not: still exit 1, the failed count is only the one that counts', async () => {
  const dir = project({ list: [entry('checkout.spec.ts', TC002)] });
  const r = await run(dir);
  assert.equal(r.exit, 1);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.data.totals.failed, 1);
  assert.equal(r.json.data.totals.quarantined, 1);
});

test('no quarantine block in the config: nothing is read and the run is exactly as before', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'qa-config.json'), '{}');
  fs.writeFileSync(path.join(dir, 'qa-quarantine.json'), serialize([entry('checkout.spec.ts', TC002), entry('checkout.spec.ts', TC005)]));
  const r = await run(dir);
  assert.equal(r.exit, 1);
  assert.deepEqual(r.json.data.totals, { total: 5, passed: 2, failed: 2, skipped: 1, flaky: 1 });
  assert.equal(r.json.data.quarantine, undefined);
});

test('a quarantined test that passes is marked, counted as passed, and nothing is set aside', async () => {
  const dir = project({ list: [entry('checkout.spec.ts', TC003)] });
  const r = await run(dir);
  assert.equal(r.exit, 1); // the two unlisted failures still fail the run
  assert.equal(byName(r.json)[TC003].quarantined, true);
  assert.equal(r.json.data.totals.quarantined, undefined);
  assert.deepEqual([r.json.data.quarantine.failed, r.json.data.quarantine.passed], [0, 1]);
});

test('an unreadable list honours nothing (the strict direction) and says why', async () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, 'qa-quarantine.json'), '{ nope');
  const r = await run(dir);
  assert.equal(r.exit, 1);
  assert.equal(r.json.data.totals.failed, 2);
  assert.equal(r.json.data.quarantine, undefined);
  assert.match(r.json.warnings.join('\n'), /quarantine list could not be read.*nothing was quarantined/s);
});

test('an unreadable list on an otherwise passing run is a warning, not a failed run', async () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, 'qa-quarantine.json'), '{ nope');
  let out = '';
  const exit = await main({ argv: ['--framework', 'playwright', '--out', path.join(dir, 'qa'), '--cwd', dir, '--config', path.join(dir, 'qa-config.json')], env: {}, spawn: fakeSpawn({ code: 0, report: greenReport(dir) }), stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } });
  const json = JSON.parse(out);
  assert.equal(exit, 0);
  assert.equal(json.ok, true);
  assert.match(json.warnings.join('\n'), /quarantine list could not be read/);
});

test('a pull request run reads the base branch, and with no base named it honours nothing', async () => {
  const dir = project({ list: [entry('checkout.spec.ts', TC002), entry('checkout.spec.ts', TC005)] });
  const r = await run(dir, ['--run-kind', 'pr']);
  assert.equal(r.exit, 1);
  assert.equal(r.json.data.totals.failed, 2);
  assert.match(r.json.warnings.join('\n'), /base/);
});

test('a runner that exits non-zero with ONLY quarantined failures is not a contradiction', async () => {
  const dir = project({ list: [entry('checkout.spec.ts', TC002), entry('checkout.spec.ts', TC005)] });
  const r = await run(dir, [], { code: 1 });
  assert.equal(r.exit, 0);
  assert.equal(r.json.exitCode, 1); // what the runner itself said is kept as it was
  assert.equal((r.json.warnings || []).length, 0);
});

test('a runner that exits non-zero with NO failures at all is still a contradiction (exit 3), quarantine or not', async () => {
  const dir = project({ list: [entry('checkout.spec.ts', TC002)] });
  let out = '';
  const exit = await main({ argv: ['--framework', 'playwright', '--out', path.join(dir, 'qa'), '--cwd', dir, '--config', path.join(dir, 'qa-config.json')], env: {}, spawn: fakeSpawn({ code: 1, report: greenReport(dir) }), stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } });
  assert.equal(exit, 3);
  assert.match(JSON.parse(out).warnings.join('\n'), /no failures/);
});

test('--quarantine-base without a value, or a bad ref, is a usage error before anything runs', async () => {
  const dir = project();
  const r = await run(dir, ['--quarantine-base', '--upload-pack=x']);
  assert.equal(r.exit, 2);
  assert.match(r.err, /quarantine-base/);
});

test('a runner that is killed or crashes (exit 137, or a signal) with only quarantined failures in its report is NOT excused', async () => {
  for (const code of [137, 2, null]) {
    const dir = project({ list: [entry('checkout.spec.ts', TC002), entry('checkout.spec.ts', TC005)] });
    const r = await run(dir, [], { code });
    assert.equal(r.exit, 3, String(code));
    assert.match(r.json.warnings.join('\n'), /exited .*not the 1/, String(code));
  }
});

test('a pull request run cannot turn the base read off through its own config', async () => {
  const dir = project({ quarantine: { readFrom: 'worktree' }, list: [entry('checkout.spec.ts', TC002), entry('checkout.spec.ts', TC005)] });
  const r = await run(dir, ['--run-kind', 'pr']);
  assert.equal(r.exit, 1);
  assert.equal(r.json.data.totals.failed, 2);
});

test('--run-kind is pr, nightly or ticket: a misspelling is a usage error, never a quiet worktree read', async () => {
  const dir = project({ list: [entry('checkout.spec.ts', TC002), entry('checkout.spec.ts', TC005)] });
  for (const kind of ['PR', 'pull_request', 'pr ', '']) {
    const r = await run(dir, ['--run-kind', kind]);
    assert.equal(r.exit, 2, JSON.stringify(kind));
    assert.match(r.err, /run-kind/);
  }
});

test('a run in which every test that was not skipped is a quarantined failure verified nothing: exit 3, like an all-skipped run', async () => {
  const dir = project({ list: [entry('checkout.spec.ts', TC002), entry('checkout.spec.ts', TC005), entry('checkout.spec.ts', 'DEMO-101/TC-001: applies a valid code [chromium]'), entry('checkout.spec.ts', TC003)] });
  const r = await run(dir);
  assert.equal(r.exit, 3);
  assert.equal(r.json.error.code, 'NO_REPORT');
  assert.match(r.json.error.message, /quarantined/);
});
