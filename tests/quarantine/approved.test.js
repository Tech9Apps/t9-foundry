'use strict';

// Phase 5, slice 3: publish-heal.js --approved <run>. A person's approval of a quarantine proposal is the authority a `propose` tier waits for, and it is narrow: it covers one quarantine
// branch (the one that run's proposal builds), never a heal, never another branch, never a tier of off, never a halt; it is read from the audit log, and refused under QA_AUTONOMOUS.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { world, git } = require('./world');
const { writeGuard } = require('../../scripts/autonomy/lib/may-write');
const { publish, main } = require('../../scripts/autonomy/publish-heal');
const { decide } = require('../../hooks/lib/tier-guard');
const { quarantineBranch } = require('../../scripts/quarantine/branch');

const hash = 'a'.repeat(64);
// a repo with a heal branch and a quarantine branch (qa/quarantine-q1), each kept by its own record; the ledger can be given the proposal and approval records
function setup({ tier = 'propose', approve = 'approved', record = true } = {}) {
  const w = world({ autonomy: { actions: { quarantine: tier, healTests: 'auto' } } });
  for (const b of ['qa/heal-1', 'qa/quarantine-q1', 'qa/quarantine-q2']) {
    git(w.repo, 'checkout', '-q', '-b', b);
    fs.writeFileSync(path.join(w.repo, b.includes('quarantine') ? 'qa-quarantine.json' : 'spec.js'), `${b}\n`);
    git(w.repo, 'add', '-A', '.'); git(w.repo, 'commit', '-q', '-m', `qa: ${b}`); git(w.repo, 'checkout', '-q', 'main');
  }
  const root = fs.realpathSync(w.repo);
  const tip = (b) => git(w.repo, 'rev-parse', `refs/heads/${b}`);
  w.ledger.record('run-h', 'heal.end', { branch: 'qa/heal-1', outcome: 'kept', commit: tip('qa/heal-1'), root });
  w.ledger.record('q1', 'quarantine.end', { branch: 'qa/quarantine-q1', outcome: 'kept', commit: tip('qa/quarantine-q1'), root });
  w.ledger.record('q2', 'quarantine.end', { branch: 'qa/quarantine-q2', outcome: 'kept', commit: tip('qa/quarantine-q2'), root });
  const exp = new Date(Date.now() + 86400000).toISOString();
  if (record) w.ledger.audit('q1', 'proposal', { n: 0, op: 'quarantine', key: 'quarantine/q1', planHash: 'p', inputHash: hash, expiresAt: exp });
  if (approve) w.ledger.audit('q1', 'approval', { n: 0, decision: approve, key: 'quarantine/q1', inputHash: hash, by: 'dana' });
  w.calls = [];
  w.gh = (args) => { w.calls.push(args); return args[1] === 'list' ? '[]' : 'https://github.example/o/r/pull/9\n'; };
  w.run = (branch, { approved = 'q1', env = {}, flags = {} } = {}) => publish({ branch, cwd: w.repo, ledger: w.ledger, runId: 'run-p', gh: w.gh, warn: () => {}, ...(approved === null ? {} : { approved }),
    guard: writeGuard({ env: { CLAUDE_PROJECT_DIR: w.repo, ...env }, configPath: w.config, tierFlags: flags }) });
  return w;
}
const refused = (p, code) => assert.rejects(p, (e) => e.code === code, `expected ${code}`);

describe('publish-heal.js --approved', () => {
  test('publishes the quarantine branch of the approved run at a propose tier, and the audit record says it was approved', async () => {
    const w = setup();
    const r = await w.run('qa/quarantine-q1');
    assert.equal(r.status, 'published');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main', 'refs/heads/qa/quarantine-q1']);
    const allow = w.audit('gate.allow').pop();
    assert.deepEqual([allow.action, allow.tier, allow.op], ['quarantine', 'propose', 'push+pr:approved']);
  });

  test('without --approved the same branch at a propose tier is still refused: only auto writes', async () => {
    const w = setup();
    await refused(w.run('qa/quarantine-q1', { approved: null }), 'TIER_PROPOSE');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('an approval is no way past a tier of off', async () => {
    const w = setup({ tier: 'off' });
    await refused(w.run('qa/quarantine-q1'), 'TIER_OFF');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('nor past the kill switch', async () => {
    const w = setup();
    fs.writeFileSync(path.join(w.repo, '.qa-halt'), '');
    await refused(w.run('qa/quarantine-q1'), 'HALTED');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('nor past a context that was not resolved from a config', async () => {
    const w = setup();
    await refused(w.run('qa/quarantine-q1', { env: { QA_CONTEXT_MODE: 'inline' } }), 'INLINE_CONTEXT');
  });

  test('a run with no approval on record, a rejected one, or an approval of nothing the harness proposed is NOT_APPROVED', async () => {
    await refused(setup({ approve: null }).run('qa/quarantine-q1'), 'NOT_APPROVED');
    await refused(setup({ approve: 'rejected' }).run('qa/quarantine-q1'), 'NOT_APPROVED');
    await refused(setup({ record: false }).run('qa/quarantine-q1'), 'NOT_APPROVED');
  });

  test('it covers the branch of the approved run and no other: q1\'s approval does not publish q2', async () => {
    const w = setup();
    await refused(w.run('qa/quarantine-q2'), 'NOT_APPROVABLE');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('it never covers a heal, whatever run id is named', async () => {
    const w = setup();
    await refused(w.run('qa/heal-1'), 'NOT_APPROVABLE');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('run ids that share their first 40 characters name one branch, and run B\'s approval does not publish run A\'s change', async () => {
    const w = setup({ approve: null });
    const A = `${'x'.repeat(40)}-A`; const B = `${'x'.repeat(40)}-B`;
    const branch = quarantineBranch(A);
    assert.equal(branch, quarantineBranch(B), 'the premise: one branch name for both');
    git(w.repo, 'checkout', '-q', '-b', branch); fs.writeFileSync(path.join(w.repo, 'qa-quarantine.json'), 'a\n'); git(w.repo, 'add', '-A', '.'); git(w.repo, 'commit', '-qm', 'A'); git(w.repo, 'checkout', '-q', 'main');
    w.ledger.record(A, 'quarantine.end', { branch, outcome: 'kept', commit: git(w.repo, 'rev-parse', branch), root: fs.realpathSync(w.repo) });
    w.ledger.audit(B, 'proposal', { n: 0, op: 'quarantine', key: `quarantine/${B}`, planHash: 'p', inputHash: hash, expiresAt: new Date(Date.now() + 86400000).toISOString() });
    w.ledger.audit(B, 'approval', { n: 0, decision: 'approved', key: `quarantine/${B}`, inputHash: hash });
    await refused(w.run(branch, { approved: B }), 'NOT_APPROVABLE');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('a later decision wins: approved, then rejected, is not approved', async () => {
    const w = setup();
    w.ledger.audit('q1', 'approval', { n: 0, decision: 'rejected', key: 'quarantine/q1', inputHash: hash });
    await refused(w.run('qa/quarantine-q1'), 'NOT_APPROVED');
  });

  test('a tracker proposal\'s approval (n 1, 2, ...) is not a quarantine approval', async () => {
    const w = setup({ approve: null });
    w.ledger.audit('q1', 'approval', { n: 1, decision: 'approved', key: 'quarantine/q1', inputHash: hash });
    await refused(w.run('qa/quarantine-q1'), 'NOT_APPROVED');
  });
});

describe('--approved as a command and in the gate', () => {
  const cli = async (w, argv, env = {}, tty = true) => {
    let text = ''; let err = '';
    const code = await main({ argv: ['--cwd', w.repo, '--config', w.config, '--run-id', 'run-p', ...argv], env: { CLAUDE_PROJECT_DIR: w.repo, ...env }, stdout: { write: (s) => { text += s; return true; } }, stderr: { write: (s) => { err += s; return true; } }, stdin: { isTTY: tty }, gh: w.gh, now: w.now });
    return { code, text, err };
  };

  test('the command refuses it under QA_AUTONOMOUS, and a value that is not a run id', async () => {
    const w = setup();
    const r = await cli(w, ['--branch', 'qa/quarantine-q1', '--approved', 'q1'], { QA_AUTONOMOUS: '1' });
    assert.equal(r.code, 2);
    assert.match(r.err, /autonomous/);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
    assert.equal((await cli(w, ['--branch', 'qa/quarantine-q1', '--approved', 'bad\nid'])).code, 2);
  });

  test('and without a terminal: a pipe or a headless process is not a person', async () => {
    const w = setup();
    const r = await cli(w, ['--branch', 'qa/quarantine-q1', '--approved', 'q1'], { QA_AUTONOMOUS: '0' }, false);
    assert.equal(r.code, 2);
    assert.match(r.err, /terminal/);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('the command publishes with it when it is a person\'s run', async () => {
    const w = setup();
    const r = await cli(w, ['--branch', 'qa/quarantine-q1', '--approved', 'q1']);
    assert.equal(r.code, 0, r.err);
    assert.ok(w.remoteRefs().includes('refs/heads/qa/quarantine-q1'));
  });

  test('the gate denies a model\'s shell call that carries --approved, in either spelling', () => {
    const w = setup();
    const env = { QA_AUTONOMOUS: '1', QA_CONTEXT_MODE: 'config', CLAUDE_PROJECT_DIR: w.repo };
    for (const cmd of ['node scripts/autonomy/publish-heal.js --branch qa/quarantine-q1 --approved q1', 'node scripts/autonomy/publish-heal.js --branch qa/quarantine-q1 --approved=q1']) {
      const v = decide({ command: cmd, env, configPath: w.config, cwd: w.repo });
      assert.deepEqual([v.decision, v.code], ['deny', 'APPROVAL'], cmd);
    }
  });
});
