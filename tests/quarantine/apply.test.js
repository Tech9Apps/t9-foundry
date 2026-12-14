'use strict';

// Phase 5, slice 3: apply.js turns a run's proposed quarantine changes into a LOCAL branch with one commit, and puts the checkout back. Real git in a temporary repository with a
// local bare origin; nothing is pushed.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const file = require('../../scripts/quarantine/file');
const { apply, main } = require('../../scripts/quarantine/apply');
const { quarantineBranch } = require('../../scripts/quarantine/branch');
const { DEFAULTS } = require('../../scripts/quarantine/config');

const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-qapply-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const NOW = Date.parse('2026-12-14T02:00:00Z');
const entry = (spec, name, extra = {}) => ({ spec, name, since: '2026-11-01T00:00:00Z', reason: 'flaky: 7 flips in 20 runs (rate 0.35)', evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 }, by: 'policy', ...extra });
const change = (kind, spec, name, flips = 7) => ({ change: kind, spec, name, evidence: { runs: 20, flips, rate: flips / 20, window: 20 } });
const config = { ...DEFAULTS };

// a repo whose main holds `list` (or no list file), with an origin, a ledger and a qa-config.json that turns the policy on
function setup({ list, autonomy = { actions: { quarantine: 'auto' } } } = {}) {
  const dir = tmp();
  const remote = path.join(dir, 'remote.git');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com'); git(repo, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x\n');
  fs.writeFileSync(path.join(repo, 'qa-config.json'), JSON.stringify({ ledger: { dir: '.qa-ledger' }, triage: { quarantine: {} }, ...(autonomy ? { autonomy } : {}) }));
  git(repo, 'add', 'a.txt', 'qa-config.json');
  if (list !== undefined) { fs.writeFileSync(path.join(repo, 'qa-quarantine.json'), typeof list === 'string' ? list : file.serialize(list)); git(repo, 'add', 'qa-quarantine.json'); }
  git(repo, 'commit', '-q', '-m', 'start');
  git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-q', 'origin', 'main'); git(repo, 'remote', 'set-head', 'origin', 'main');
  const ledger = openLedger({ dir: path.join(repo, '.qa-ledger') });
  const propose = (runId, ...changes) => { for (const c of changes) ledger.record(runId, 'quarantine.proposed', { change: c.change, spec: c.spec, name: c.name, runs: c.evidence.runs, flips: c.evidence.flips, rate: c.evidence.rate, window: c.evidence.window }); };
  const branches = () => git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort();
  const listOn = (ref) => file.parse(git(repo, 'show', `${ref}:qa-quarantine.json`));
  const ended = () => ledger.readRun('run-1').events.filter((e) => e.type === 'quarantine.end');
  return { dir, repo, remote, ledger, propose, branches, listOn, ended, run: (over = {}) => apply({ ledger, runId: 'run-1', cwd: repo, config, now: () => NOW, ...over }) };
}
const rejects = (fn, code) => assert.throws(fn, (e) => (code instanceof RegExp ? code.test(e.code) : e.code === code), `expected ${code}`);

describe('apply.js builds a local branch from what the policy proposed', () => {
  test('adds a test: one commit on qa/quarantine-<run>, the checkout put back, the record written', () => {
    const w = setup();
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'));
    const r = w.run();
    assert.equal(r.status, 'kept');
    assert.equal(r.branch, 'qa/quarantine-run-1');
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');
    assert.equal(git(w.repo, 'status', '--porcelain', '--untracked-files=no'), '');
    assert.equal(git(w.repo, 'rev-list', '--count', 'origin/main..qa/quarantine-run-1'), '1');
    const listed = w.listOn('qa/quarantine-run-1');
    assert.deepEqual(listed.map((e) => [e.spec, e.name, e.by]), [['e2e/a.spec.ts', 'logs in', 'policy']]);
    assert.equal(listed[0].since, new Date(NOW).toISOString());
    const [end] = w.ended();
    assert.deepEqual([end.branch, end.outcome, end.commit, end.root], ['qa/quarantine-run-1', 'kept', git(w.repo, 'rev-parse', 'qa/quarantine-run-1'), fs.realpathSync(w.repo)]);
  });

  test('the base branch and its list are untouched, and nothing is pushed', () => {
    const w = setup({ list: [entry('e2e/old.spec.ts', 'old')] });
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'));
    const before = git(w.repo, 'rev-parse', 'main');
    w.run();
    assert.equal(git(w.repo, 'rev-parse', 'main'), before);
    assert.deepEqual(w.listOn('main').map((e) => e.name), ['old']);
    assert.deepEqual(git(w.remote, 'for-each-ref', '--format=%(refname)').split('\n'), ['refs/heads/main']);
  });

  test('applies an add, a lift and a resurface together, each to the list it found', () => {
    const w = setup({ list: [entry('e2e/old.spec.ts', 'to lift'), entry('e2e/broken.spec.ts', 'to resurface'), entry('e2e/keep.spec.ts', 'stays')] });
    w.propose('run-1', change('add', 'e2e/new.spec.ts', 'fresh'), change('lift', 'e2e/old.spec.ts', 'to lift', 0), change('resurface', 'e2e/broken.spec.ts', 'to resurface', 0));
    w.run();
    assert.deepEqual(w.listOn('qa/quarantine-run-1').map((e) => e.name).sort(), ['fresh', 'stays']);
  });

  test('is built from the default branch even when another branch is checked out, and goes back to that one', () => {
    const w = setup({ list: [entry('e2e/old.spec.ts', 'old')] });
    git(w.repo, 'switch', '-q', '-c', 'feature');
    fs.writeFileSync(path.join(w.repo, 'qa-quarantine.json'), file.serialize([entry('e2e/old.spec.ts', 'old'), entry('e2e/mine.spec.ts', 'mine')]));
    git(w.repo, 'commit', '-qam', 'on feature');
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'));
    w.run();
    assert.equal(git(w.repo, 'branch', '--show-current'), 'feature');
    assert.deepEqual(w.listOn('qa/quarantine-run-1').map((e) => e.name).sort(), ['logs in', 'old']);
  });

  test('the commit message carries the evidence a reviewer needs', () => {
    const w = setup();
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in', 9));
    w.run();
    const msg = git(w.repo, 'log', '-1', '--format=%B', 'qa/quarantine-run-1');
    assert.match(msg, /^qa: quarantine 1 \(quarantine list\)/);
    assert.match(msg, /add e2e\/a\.spec\.ts :: logs in \(9 flips in 20 runs, rate 0\.45\)/);
    assert.match(msg, /run run-1/);
  });

  test('a run that proposed nothing makes no branch and no record', () => {
    const w = setup();
    const r = w.run();
    assert.equal(r.status, 'nothing');
    assert.deepEqual(w.branches(), ['main']);
    assert.equal(w.ended().length, 0);
  });

  test('changes already in effect on the base make no branch: the checkout is as it was', () => {
    const w = setup({ list: [entry('e2e/a.spec.ts', 'logs in')] });
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'), change('lift', 'e2e/never.spec.ts', 'not listed', 0));
    const r = w.run();
    assert.equal(r.status, 'nothing');
    assert.equal(r.skipped.length, 2);
    assert.deepEqual(w.branches(), ['main']);
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');
    assert.equal(w.ended().length, 0);
  });
});

describe('apply.js refuses, and changes nothing', () => {
  const ready = (over) => { const w = setup(over); w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in')); return w; };

  test('a dirty tree', () => {
    const w = ready();
    fs.writeFileSync(path.join(w.repo, 'a.txt'), 'changed\n');
    rejects(() => w.run(), 'DIRTY_TREE');
    assert.deepEqual(w.branches(), ['main']);
  });

  test('a detached HEAD', () => {
    const w = ready();
    git(w.repo, 'checkout', '-q', '--detach');
    rejects(() => w.run(), 'DETACHED_HEAD');
  });

  test('a branch that already exists', () => {
    const w = ready();
    git(w.repo, 'branch', 'qa/quarantine-run-1');
    rejects(() => w.run(), 'BRANCH_EXISTS');
  });

  test('a base that is not there, one that is not a plain name, and a repository with no default branch known', () => {
    const w = ready();
    rejects(() => w.run({ base: 'origin/nope' }), 'NO_BASE');
    rejects(() => w.run({ base: '--output=x' }), 'BAD_BASE');
    git(w.repo, 'remote', 'set-head', 'origin', '-d');
    rejects(() => w.run(), 'NO_DEFAULT_BRANCH');
    assert.deepEqual(w.branches(), ['main']);
  });

  test('a list on the base that is not a quarantine list: reverted, never overwritten', () => {
    const w = ready({ list: '{"not": "a list"}\n' });
    assert.throws(() => w.run(), /qa-quarantine\.json/);
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');
    assert.deepEqual(w.branches(), ['main']);
    assert.equal(git(w.repo, 'status', '--porcelain', '--untracked-files=no'), '');
    assert.deepEqual(w.ended().map((e) => e.outcome), ['reverted']);
  });

  test('a list that changed since the proposal was computed (STALE): reverted, no branch', () => {
    const w = ready({ list: [entry('e2e/old.spec.ts', 'old')] });
    rejects(() => w.run({ expectListHash: file.listHash([]) }), 'STALE');
    assert.deepEqual(w.branches(), ['main']);
    assert.deepEqual(w.ended().map((e) => e.outcome), ['reverted']);
  });

  test('a list that is the one the proposal was computed against is applied', () => {
    const w = ready({ list: [entry('e2e/old.spec.ts', 'old')] });
    assert.equal(w.run({ expectListHash: file.listHash([entry('e2e/old.spec.ts', 'old')]) }).status, 'kept');
  });

  test('a list file that is a symbolic link is never written through', () => {
    const w = ready();
    fs.writeFileSync(path.join(w.repo, 'elsewhere.json'), file.serialize([]));
    fs.symlinkSync('elsewhere.json', path.join(w.repo, 'qa-quarantine.json'));
    git(w.repo, 'add', 'elsewhere.json', 'qa-quarantine.json'); git(w.repo, 'commit', '-qm', 'link'); git(w.repo, 'push', '-q', 'origin', 'main');
    assert.throws(() => w.run(), /symbolic link/);
    assert.deepEqual(w.branches(), ['main']);
    assert.equal(fs.readFileSync(path.join(w.repo, 'elsewhere.json'), 'utf8'), file.serialize([]));
  });

  test('a list file that is in the working tree but not tracked, or is ignored, is never built on or overwritten', () => {
    const w = ready();
    fs.writeFileSync(path.join(w.repo, 'qa-quarantine.json'), file.serialize([entry('e2e/mine.spec.ts', 'my draft')]));
    rejects(() => w.run(), 'UNTRACKED_LIST');
    fs.writeFileSync(path.join(w.repo, '.gitignore'), 'qa-quarantine.json\n');
    git(w.repo, 'add', '.gitignore'); git(w.repo, 'commit', '-qm', 'ignore'); git(w.repo, 'push', '-q', 'origin', 'main');
    rejects(() => w.run(), 'UNTRACKED_LIST');
    assert.deepEqual(file.parse(fs.readFileSync(path.join(w.repo, 'qa-quarantine.json'), 'utf8')).map((e) => e.name), ['my draft']);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('a record that cannot be written fails the apply: no branch is left that nothing could publish, and the checkout is as it was', () => {
    const w = ready();
    const broken = { readRun: w.ledger.readRun, record: (id, type, fields) => { if (type === 'quarantine.end' && fields.outcome === 'kept') throw new Error('disk full'); return w.ledger.record(id, type, fields); } };
    assert.throws(() => w.run({ ledger: broken }), /disk full|could not be made/);
    assert.deepEqual(w.branches(), ['main']);
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');
    assert.equal(git(w.repo, 'status', '--porcelain', '--untracked-files=no'), '');
  });

  test('a list path outside the repository', () => {
    const w = ready();
    rejects(() => w.run({ config: { ...config, file: '../outside.json' } }), 'BAD_LIST_PATH');
  });
});

describe('apply.js as a command (the autonomous path)', () => {
  const out = () => { const o = { text: '', err: '' }; o.stdout = { write: (s) => { o.text += s; return true; } }; o.stderr = { write: (s) => { o.err += s; return true; } }; return o; };
  const cli = async (w, extra = [], env = {}) => {
    const o = out();
    const was = process.cwd();
    process.chdir(w.repo);
    try { const code = await main({ argv: ['--run-id', 'run-1', '--config', path.join(w.repo, 'qa-config.json'), ...extra], env: { CLAUDE_PROJECT_DIR: w.repo, ...env }, stdout: o.stdout, stderr: o.stderr, now: () => NOW }); return { code, doc: o.text ? JSON.parse(o.text) : null, err: o.err }; } finally { process.chdir(was); }
  };

  test('at the auto tier it builds the branch', async () => {
    const w = setup();
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'));
    const r = await cli(w);
    assert.equal(r.code, 0);
    assert.equal(r.doc.data.status, 'kept');
    assert.ok(w.branches().includes('qa/quarantine-run-1'));
  });

  test('at propose or off it does nothing: only auto writes', async () => {
    for (const tier of ['propose', 'off']) {
      const w = setup({ autonomy: { actions: { quarantine: tier } } });
      w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'));
      const r = await cli(w);
      assert.equal(r.code, 1, tier);
      assert.equal(r.doc.error.code, `TIER_${tier.toUpperCase()}`);
      assert.deepEqual(w.branches(), ['main']);
    }
  });

  test('a --tier flag can tighten the tier and a --dry-run turns auto into propose', async () => {
    const w = setup();
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'));
    assert.equal((await cli(w, ['--dry-run'])).doc.error.code, 'TIER_PROPOSE');
    assert.equal((await cli(w, ['--tier', 'quarantine=off'])).doc.error.code, 'TIER_OFF');
    assert.deepEqual(w.branches(), ['main']);
  });

  test('the kill switch halts it (exit 3)', async () => {
    const w = setup();
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'));
    fs.writeFileSync(path.join(w.repo, '.qa-halt'), '');
    const r = await cli(w);
    assert.equal(r.code, 3);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('--expect-list-hash refuses a base whose list is not the one the policy read, and takes only a hash', async () => {
    const w = setup({ list: [entry('e2e/old.spec.ts', 'old')] });
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'));
    const stale = await cli(w, ['--expect-list-hash', file.listHash([])]);
    assert.equal(stale.code, 1);
    assert.equal(stale.doc.error.code, 'STALE');
    assert.equal((await cli(w, ['--expect-list-hash', 'nothex'])).code, 2);
    assert.deepEqual(w.branches(), ['main']);
    assert.equal((await cli(w, ['--expect-list-hash', file.listHash([entry('e2e/old.spec.ts', 'old')])])).code, 0);
  });

  test('without a triage.quarantine block the policy is not on: a usage error, nothing built', async () => {
    const w = setup();
    fs.writeFileSync(path.join(w.repo, 'qa-config.json'), JSON.stringify({ ledger: { dir: '.qa-ledger' }, autonomy: { actions: { quarantine: 'auto' } } }));
    const r = await cli(w);
    assert.equal(r.code, 2);
    assert.match(r.err, /triage\.quarantine/);
  });

  test('a context that was not resolved from a config may not write', async () => {
    const w = setup();
    w.propose('run-1', change('add', 'e2e/a.spec.ts', 'logs in'));
    const r = await cli(w, [], { QA_CONTEXT_MODE: 'inline' });
    assert.equal(r.code, 1);
    assert.equal(r.doc.error.code, 'INLINE_CONTEXT');
  });
});

test('the branch name is the run id made safe, and one rule names it everywhere', () => {
  assert.equal(quarantineBranch('auto-nightly-20261214T020000Z'), 'qa/quarantine-auto-nightly-20261214T020000Z');
  assert.match(quarantineBranch('a b/c'), /^qa\/quarantine-[A-Za-z0-9._-]+$/);
  assert.ok(quarantineBranch('x'.repeat(200)).length <= 100);
});
