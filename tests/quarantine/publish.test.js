'use strict';

// Phase 5, slice 2: publish-heal.js publishes "the action this branch belongs to". A branch is a heal when the ledger holds a heal.end that kept it, and a quarantine
// change when it holds a quarantine.end that kept it, matched on branch, commit AND root. The tier checked is that action's own: a quarantine branch is never published
// under healTests, nor a heal under quarantine. Real git against a local bare remote; `gh` is a recording fake.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const { writeGuard } = require('../../scripts/autonomy/lib/may-write');
const { publish } = require('../../scripts/autonomy/publish-heal');

const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-qpub-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// a repo with an origin, a heal branch qa/heal-1 and a quarantine branch qa/quarantine-1, each kept by its own ledger record
function setup({ actions = { healTests: 'auto', quarantine: 'auto' }, keep = { 'qa/heal-1': 'heal', 'qa/quarantine-1': 'quarantine' } } = {}) {
  const dir = tmp();
  const remote = path.join(dir, 'remote.git');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com'); git(repo, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'spec.js'), 'x\n');
  git(repo, 'add', 'spec.js'); git(repo, 'commit', '-q', '-m', 'start');
  git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-q', 'origin', 'main'); git(repo, 'remote', 'set-head', 'origin', 'main');
  for (const b of Object.keys(keep)) {
    git(repo, 'checkout', '-q', '-b', b);
    fs.writeFileSync(path.join(repo, b.includes('quarantine') ? 'qa-quarantine.json' : 'spec.js'), `${b}\n`);
    git(repo, 'add', '-A', '.'); git(repo, 'commit', '-q', '-m', `qa: change on ${b}`);
    git(repo, 'checkout', '-q', 'main');
  }
  const config = path.join(repo, 'qa-config.json');
  fs.writeFileSync(config, JSON.stringify({ ledger: { dir: '.qa-ledger' }, autonomy: { actions } }));
  const ledger = openLedger({ dir: path.join(repo, '.qa-ledger') });
  const root = fs.realpathSync(repo);
  const kept = (b, commit = git(repo, 'rev-parse', `refs/heads/${b}`)) => ({ branch: b, outcome: 'kept', commit, root });
  for (const [b, kind] of Object.entries(keep)) {
    if (kind === 'heal') { ledger.record('run-h', 'heal.begin', { branch: b, baseSha: 'abc' }); ledger.record('run-h', 'heal.end', kept(b)); } else if (kind === 'quarantine') ledger.record('run-q', 'quarantine.end', kept(b));
  }
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[1] === 'list') return '[]';
    if (args[1] === 'create') return 'https://github.example/o/r/pull/9\n';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const remoteRefs = () => git(remote, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean);
  const run = (branch, over = {}) => publish({ branch, cwd: repo, ledger, runId: 'run-p', gh, warn: () => {}, guard: writeGuard({ env: { CLAUDE_PROJECT_DIR: repo }, configPath: config, tierFlags: over.flags || {} }), ...over.args });
  return { dir, repo, remote, ledger, gh, calls, remoteRefs, run, kept };
}
const rejectedWith = (promise, code) => assert.rejects(promise, (e) => (code instanceof RegExp ? code.test(e.code) : e.code === code), `expected ${code}`);

describe('a quarantine branch', () => {
  test('is pushed under the quarantine tier, with its own audit record, key and pull request text', async () => {
    const w = setup();
    const r = await w.run('qa/quarantine-1');
    assert.equal(r.status, 'published');
    assert.deepEqual(w.remoteRefs().sort(), ['refs/heads/main', 'refs/heads/qa/quarantine-1']);
    const events = w.ledger.readAudit().events;
    const allow = events.find((e) => e.type === 'gate.allow');
    assert.deepEqual([allow.action, allow.tier, allow.program, allow.op], ['quarantine', 'auto', 'publish-heal.js', 'push+pr']);
    assert.equal(events.find((e) => e.type === 'action.claimed').key, 'publish-quarantine/qa/quarantine-1');
    const create = w.calls.find((c) => c[1] === 'create');
    assert.match(create[create.indexOf('--title') + 1], /^QA quarantine: qa\/quarantine-1$/);
    assert.match(create[create.indexOf('--body') + 1], /quarantine/);
    assert.doesNotMatch(create[create.indexOf('--body') + 1], /self-heal/);
  });

  test('is NOT published under the healTests tier: with quarantine off and healTests auto it is refused, and nothing is pushed', async () => {
    const w = setup({ actions: { healTests: 'auto', quarantine: 'off' } });
    await rejectedWith(w.run('qa/quarantine-1'), /^TIER_(OFF|PROPOSE)$/);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
    assert.equal(w.ledger.readAudit().events.filter((e) => e.type === 'gate.allow').length, 0);
  });

  test('at the default tier (propose) it is not published either: a person approves it', async () => {
    const w = setup({ actions: { healTests: 'auto' } });
    await rejectedWith(w.run('qa/quarantine-1'), /^TIER_(OFF|PROPOSE)$/);
  });

  test('--preview checks everything at any tier and writes nothing', async () => {
    const w = setup({ actions: { quarantine: 'off' } });
    const r = await w.run('qa/quarantine-1', { args: { preview: true } });
    assert.equal(r.status, 'preview');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });
});

describe('a heal branch', () => {
  test('is not published under the quarantine tier: with healTests off and quarantine auto it is refused', async () => {
    const w = setup({ actions: { healTests: 'off', quarantine: 'auto' } });
    await rejectedWith(w.run('qa/heal-1'), /^TIER_(OFF|PROPOSE)$/);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('is still pushed under healTests exactly as before (audit action, key and title)', async () => {
    const w = setup({ actions: { healTests: 'auto', quarantine: 'off' } });
    await w.run('qa/heal-1');
    const events = w.ledger.readAudit().events;
    assert.equal(events.find((e) => e.type === 'gate.allow').action, 'healTests');
    assert.equal(events.find((e) => e.type === 'action.claimed').key, 'publish-heal/qa/heal-1');
    const create = w.calls.find((c) => c[1] === 'create');
    assert.equal(create[create.indexOf('--title') + 1], 'QA self-heal: qa/heal-1');
  });
});

describe('what keeps a branch', () => {
  test('a branch the ledger does not say was kept by either is refused', async () => {
    const w = setup({ keep: { 'qa/heal-1': 'heal', 'qa/quarantine-1': 'quarantine', 'qa/mine': 'none' } });
    await rejectedWith(w.run('qa/mine'), 'NOT_A_HEAL');
  });

  test('a quarantine.end that is not "kept", or names another commit or another repository, keeps nothing', async () => {
    const w = setup({ keep: { 'qa/quarantine-1': 'none' } });
    const tip = git(w.repo, 'rev-parse', 'refs/heads/qa/quarantine-1');
    w.ledger.record('run-q', 'quarantine.end', { branch: 'qa/quarantine-1', outcome: 'reverted', commit: tip, root: fs.realpathSync(w.repo) });
    await rejectedWith(w.run('qa/quarantine-1'), 'NOT_A_HEAL');
    w.ledger.record('run-q', 'quarantine.end', { branch: 'qa/quarantine-1', outcome: 'kept', commit: 'f'.repeat(40), root: fs.realpathSync(w.repo) });
    await rejectedWith(w.run('qa/quarantine-1'), 'NOT_A_HEAL');
    w.ledger.record('run-q', 'quarantine.end', { branch: 'qa/quarantine-1', outcome: 'kept', commit: tip, root: '/somewhere/else' });
    await rejectedWith(w.run('qa/quarantine-1'), 'NOT_A_HEAL');
  });

  test('a commit added after the quarantine branch was kept is not what was kept', async () => {
    const w = setup();
    git(w.repo, 'checkout', '-q', 'qa/quarantine-1');
    fs.writeFileSync(path.join(w.repo, 'extra.txt'), 'x'); git(w.repo, 'add', 'extra.txt'); git(w.repo, 'commit', '-q', '-m', 'smuggled');
    git(w.repo, 'checkout', '-q', 'main');
    await rejectedWith(w.run('qa/quarantine-1'), 'NOT_A_HEAL');
  });

  test('a branch that BOTH a heal and a quarantine record keep is refused as ambiguous: it would pick its own tier', async () => {
    const w = setup({ keep: { 'qa/heal-1': 'heal' } });
    w.ledger.record('run-q', 'quarantine.end', w.kept('qa/heal-1'));
    await rejectedWith(w.run('qa/heal-1'), 'AMBIGUOUS_BRANCH');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });
});

describe('the refs that were always refused still are', () => {
  test('a default branch, a ref outside qa/, an option and a name with a shell character, for either kind', async () => {
    const w = setup();
    for (const b of ['main', 'origin/main', 'release/1', '--force', 'qa/quarantine-1; rm -rf /', 'qa/$(x)', 'qa//x', 'qa/../main', 'refs/heads/qa/quarantine-1']) {
      await rejectedWith(w.run(b), 'BAD_BRANCH');
    }
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('the push names one ref and has no force: a quarantine branch that is not a fast-forward is refused', async () => {
    const w = setup();
    const other = path.join(w.dir, 'other');
    execFileSync('git', ['clone', '-q', w.remote, other]);
    git(other, 'config', 'user.email', 'o@example.com'); git(other, 'config', 'user.name', 'O');
    git(other, 'checkout', '-q', '-b', 'qa/quarantine-1');
    fs.writeFileSync(path.join(other, 'x.txt'), 'x'); git(other, 'add', 'x.txt'); git(other, 'commit', '-q', '-m', 'other'); git(other, 'push', '-q', 'origin', 'qa/quarantine-1');
    const before = git(w.remote, 'rev-parse', 'refs/heads/qa/quarantine-1');
    await rejectedWith(w.run('qa/quarantine-1'), 'PUSH_FAILED');
    assert.equal(git(w.remote, 'rev-parse', 'refs/heads/qa/quarantine-1'), before);
  });
});
