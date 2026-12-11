'use strict';

// Phase 4, slice 4: publish-heal.js is the ONE code path that pushes, and it pushes only a heal branch heal.js made (refs/heads/qa/…, kept in the ledger), never a
// default branch, never with force, and only at healTests=auto with the kill switch off. These tests use real git against a local bare remote; `gh` is a fake that
// records what it is asked, because nothing here talks to GitHub.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const { writeGuard } = require('../../scripts/autonomy/lib/may-write');
const { publish, main: publishMain } = require('../../scripts/autonomy/publish-heal');

const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-pub-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// A project repo with a bare "origin" whose default branch is main, a kept heal branch qa/heal-1, and a ledger that says heal.js made it.
function setup({ autonomy = { actions: { healTests: 'auto' } }, kept = ['qa/heal-1'], defaultBranch = 'main' } = {}) {
  const dir = tmp();
  const remote = path.join(dir, 'remote.git');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', '-b', defaultBranch, remote]);
  git(repo, 'init', '-q', '-b', defaultBranch);
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'spec.js'), 'click("#old-id")\n');
  git(repo, 'add', 'spec.js');
  git(repo, 'commit', '-q', '-m', 'start');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', defaultBranch);
  git(repo, 'remote', 'set-head', 'origin', defaultBranch);
  for (const b of kept) {
    git(repo, 'checkout', '-q', '-b', b);
    fs.writeFileSync(path.join(repo, 'spec.js'), `click("#new-id") // ${b}\n`);
    git(repo, 'commit', '-q', '-am', `qa: heal stale selector #old-id -> #new-id (${b})`);
    git(repo, 'checkout', '-q', defaultBranch);
  }
  const config = path.join(repo, 'qa-config.json');
  fs.writeFileSync(config, JSON.stringify({ ledger: { dir: '.qa-ledger' }, autonomy }));
  const ledger = openLedger({ dir: path.join(repo, '.qa-ledger') });
  const keep = (b) => { ledger.record('run-h', 'heal.begin', { branch: b, baseSha: 'abc' }); ledger.record('run-h', 'heal.end', { branch: b, outcome: 'kept', commit: git(repo, 'rev-parse', `refs/heads/${b}`), root: fs.realpathSync(repo) }); };
  for (const b of kept) keep(b);
  const env = { CLAUDE_PROJECT_DIR: repo };
  const calls = [];
  const existing = [];
  const gh = (args) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(existing);
    if (args[0] === 'pr' && args[1] === 'create') { const url = 'https://github.example/o/r/pull/7'; existing.push({ number: 7, url }); return `${url}\n`; }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const remoteRefs = () => git(remote, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean);
  const run = (over = {}) => publish({
    branch: 'qa/heal-1', cwd: repo, ledger, runId: 'run-p', gh, warn: () => {},
    guard: writeGuard({ env: { ...env, ...(over.env || {}) }, configPath: config, tierFlags: over.flags || {}, dryRun: over.dryRun }), ...over.args,
  });
  return { dir, repo, remote, config, ledger, env, gh, calls, remoteRefs, run, existing, keep };
}
const rejectedWith = (promise, code) => assert.rejects(promise, (e) => e.code === code, `expected ${code}`);

describe('publish-heal: the one push', () => {
  test('pushes the kept heal branch to the remote and opens a pull request against the default branch, which a person merges', async () => {
    const w = setup();
    const r = await w.run();
    assert.equal(r.status, 'published');
    assert.equal(r.url, 'https://github.example/o/r/pull/7');
    assert.deepEqual(w.remoteRefs().sort(), ['refs/heads/main', 'refs/heads/qa/heal-1']);
    assert.equal(git(w.remote, 'rev-parse', 'refs/heads/qa/heal-1'), git(w.repo, 'rev-parse', 'refs/heads/qa/heal-1'));
    const create = w.calls.find((c) => c[1] === 'create');
    assert.deepEqual([create[create.indexOf('--base') + 1], create[create.indexOf('--head') + 1]], ['main', 'qa/heal-1']);
    assert.match(create[create.indexOf('--body') + 1], /heal stale selector/, 'the body lists what the branch changes, from its commits');
  });

  test('the allowance is on the audit log before the push, and the result after', async () => {
    const w = setup();
    await w.run();
    const types = w.ledger.readAudit().events.map((e) => e.type);
    assert.deepEqual(types.filter((t) => ['gate.allow', 'action.claimed', 'action.done'].includes(t)), ['gate.allow', 'action.claimed', 'action.done']);
    const allow = w.ledger.readAudit().events.find((e) => e.type === 'gate.allow');
    assert.deepEqual([allow.action, allow.tier, allow.program, allow.op], ['healTests', 'auto', 'publish-heal.js', 'push+pr']);
  });

  test('running it again publishes nothing new: the push is a no-op and the open pull request is found', async () => {
    const w = setup();
    await w.run();
    const again = await w.run();
    assert.equal(again.status, 'published');
    assert.equal(again.deduplicated, true);
    assert.equal(w.calls.filter((c) => c[1] === 'create').length, 1);
  });

  test('--preview checks everything and does nothing: no push, no pull request, no audit record, whatever the tier', async () => {
    const w = setup({ autonomy: { actions: { healTests: 'off' } } });
    const r = await w.run({ args: { preview: true } });
    assert.equal(r.status, 'preview');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
    assert.equal(w.calls.length, 0);
    assert.equal(w.ledger.readAudit().events.filter((e) => e.type === 'gate.allow').length, 0);
  });

  test('a push that is not a fast-forward is refused, and never forced', async () => {
    const w = setup();
    // somebody else already put a different qa/heal-1 on the remote
    const other = path.join(w.dir, 'other');
    execFileSync('git', ['clone', '-q', w.remote, other]);
    git(other, 'config', 'user.email', 'o@example.com'); git(other, 'config', 'user.name', 'O');
    git(other, 'checkout', '-q', '-b', 'qa/heal-1');
    fs.writeFileSync(path.join(other, 'x.txt'), 'x'); git(other, 'add', 'x.txt'); git(other, 'commit', '-q', '-m', 'other'); git(other, 'push', '-q', 'origin', 'qa/heal-1');
    const before = git(w.remote, 'rev-parse', 'refs/heads/qa/heal-1');
    await rejectedWith(w.run(), 'PUSH_FAILED');
    assert.equal(git(w.remote, 'rev-parse', 'refs/heads/qa/heal-1'), before);
    assert.equal(w.calls.filter((c) => c[1] === 'create').length, 0, 'no pull request for a branch that was not pushed');
  });

  test('a pull request that cannot be opened after the push is reported with what was pushed, and a retry opens it', async () => {
    const w = setup();
    let fail = true;
    const flaky = (args) => { if (fail && args[1] === 'create') { fail = false; throw new Error('gh: rate limited'); } return w.gh(args); };
    await assert.rejects(w.run({ args: { gh: flaky } }), (e) => e.code === 'PR_FAILED' && e.pushed === true);
    assert.ok(w.remoteRefs().includes('refs/heads/qa/heal-1'));
    const r = await w.run({ args: { gh: flaky } });
    assert.equal(r.url, 'https://github.example/o/r/pull/7');
  });
});

describe('publish-heal: what it refuses to push', () => {
  const refused = async (branch, code, setupOver = {}) => {
    const w = setup({ kept: ['qa/heal-1'], ...setupOver });
    await rejectedWith(w.run({ args: { branch } }), code);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main'], `${branch}: nothing was pushed`);
    assert.equal(w.calls.length, 0, `${branch}: no pull request`);
  };

  test('a ref outside qa/ is refused, including the default branch, a tag-like name and a full ref name', async () => {
    for (const b of ['main', 'feature/x', 'qa', 'qa/', 'refs/heads/qa/heal-1', 'refs/tags/qa/x', 'heads/qa/heal-1', 'QA/heal-1']) await refused(b, 'BAD_BRANCH');
  });

  test('a branch name that could be a shell command, an option, a path trick or a pattern is refused before git is asked anything', async () => {
    for (const b of ['qa/$(touch x)', 'qa/a b', 'qa/a;b', 'qa/`id`', 'qa/..', 'qa/a/../b', 'qa//a', 'qa/a/', '-qa/x', 'qa/-x', 'qa/x.lock', 'qa/x\n', 'qa/a*', 'qa/a?b', 'qa/a[1]', 'qa/a~1', 'qa/a^', 'qa/a:b', 'qa/@{x}', `qa/${'a'.repeat(120)}`, '']) await refused(b, 'BAD_BRANCH');
  });

  test('a branch heal.js did not make is refused: the ledger has to say a heal kept it, and a reverted heal does not count', async () => {
    const w = setup({ kept: ['qa/heal-1'] });
    git(w.repo, 'branch', 'qa/mine');
    await rejectedWith(w.run({ args: { branch: 'qa/mine' } }), 'NOT_A_HEAL');
    git(w.repo, 'checkout', '-q', '-b', 'qa/reverted');
    fs.writeFileSync(path.join(w.repo, 'z.txt'), 'z'); git(w.repo, 'add', 'z.txt'); git(w.repo, 'commit', '-q', '-m', 'z'); git(w.repo, 'checkout', '-q', 'main');
    w.ledger.record('run-h2', 'heal.begin', { branch: 'qa/reverted', baseSha: 'abc' });
    w.ledger.record('run-h2', 'heal.end', { branch: 'qa/reverted', outcome: 'reverted' });
    await rejectedWith(w.run({ args: { branch: 'qa/reverted' } }), 'NOT_A_HEAL');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('a ref that is not a local branch, or is a symlink, is refused', async () => {
    const w = setup();
    git(w.repo, 'tag', 'qa/atag');
    w.ledger.record('run-h', 'heal.end', { branch: 'qa/atag', outcome: 'kept', commit: git(w.repo, 'rev-parse', 'qa/atag'), root: fs.realpathSync(w.repo) });
    await rejectedWith(w.run({ args: { branch: 'qa/atag' } }), 'NO_SUCH_BRANCH');
    const ref = path.join(w.repo, '.git', 'refs', 'heads', 'qa', 'heal-1');
    fs.mkdirSync(path.dirname(ref), { recursive: true });
    fs.rmSync(ref, { force: true });
    fs.symlinkSync(path.join(w.repo, '.git', 'refs', 'heads', 'main'), ref);
    await rejectedWith(w.run(), 'BAD_REF');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('a branch with nothing on it beyond the default branch is refused', async () => {
    const w = setup({ kept: [] });
    git(w.repo, 'branch', 'qa/empty');
    w.keep('qa/empty');
    await rejectedWith(w.run({ args: { branch: 'qa/empty' } }), 'NOTHING_TO_PUBLISH');
  });

  test('when the default branch cannot be found out, nothing is pushed', async () => {
    const w = setup();
    git(w.repo, 'remote', 'set-head', 'origin', '--delete');
    await rejectedWith(w.run(), 'NO_DEFAULT_BRANCH');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('a remote name that is an option, or that is not a remote of this repository, is refused', async () => {
    for (const remote of ['--receive-pack=x', '-o', 'origin; id', 'nowhere', 'file:///tmp/x']) {
      const w = setup();
      await rejectedWith(w.run({ args: { remote } }), 'BAD_REMOTE');
      assert.deepEqual(w.remoteRefs(), ['refs/heads/main'], remote);
    }
  });

  test('a base for the pull request that is not a plain branch name is refused', async () => {
    for (const base of ['-x', 'a b', 'main;id', '$(x)', '..', 'a/../b']) {
      const w = setup();
      await rejectedWith(w.run({ args: { base } }), 'BAD_BASE');
    }
  });

  test('the push names exactly one ref and has no force: the remote\'s other branches are untouched', async () => {
    const w = setup({ kept: ['qa/heal-1', 'qa/heal-2'] });
    const mainBefore = git(w.remote, 'rev-parse', 'refs/heads/main');
    await w.run();
    assert.deepEqual(w.remoteRefs().sort(), ['refs/heads/main', 'refs/heads/qa/heal-1']);
    assert.equal(git(w.remote, 'rev-parse', 'refs/heads/main'), mainBefore);
  });
});

describe('publish-heal: a kept heal is a commit in a repository, and the push goes only where it looks like it goes', () => {
  const addCommit = (repo, branch, file = 'evil.sh') => {
    git(repo, 'checkout', '-q', branch); fs.writeFileSync(path.join(repo, file), 'x'); git(repo, 'add', file); git(repo, 'commit', '-q', '-m', 'not a heal'); git(repo, 'checkout', '-q', 'main');
  };
  const untouched = (w) => assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);

  test('a commit added to the branch after heal.js kept it is not published', async () => {
    const w = setup();
    addCommit(w.repo, 'qa/heal-1');
    await rejectedWith(w.run(), 'NOT_A_HEAL');
    untouched(w);
  });

  test('a branch deleted and made again with other history is not published, even under the same name', async () => {
    const w = setup();
    git(w.repo, 'branch', '-D', 'qa/heal-1');
    git(w.repo, 'checkout', '-q', '-b', 'qa/heal-1', 'main'); fs.writeFileSync(path.join(w.repo, 'other.txt'), 'o'); git(w.repo, 'add', 'other.txt'); git(w.repo, 'commit', '-q', '-m', 'other'); git(w.repo, 'checkout', '-q', 'main');
    await rejectedWith(w.run(), 'NOT_A_HEAL');
    untouched(w);
  });

  test('--cwd naming a different repository does not make this ledger\'s kept heal publishable there', async () => {
    const w = setup();
    const other = path.join(w.dir, 'other-repo');
    execFileSync('git', ['clone', '-q', w.remote, other]);
    git(other, 'config', 'user.email', 'o@example.com'); git(other, 'config', 'user.name', 'O');
    git(other, 'checkout', '-q', '-b', 'qa/heal-1'); fs.writeFileSync(path.join(other, 'a.txt'), 'a'); git(other, 'add', 'a.txt'); git(other, 'commit', '-q', '-m', 'a');
    git(other, 'remote', 'set-head', 'origin', 'main');
    await rejectedWith(w.run({ args: { cwd: other } }), 'NOT_A_HEAL');
    untouched(w);
  });

  test('a kept record with no commit or repository (one from before this was recorded) is not enough', async () => {
    const w = setup({ kept: [] });
    git(w.repo, 'checkout', '-q', '-b', 'qa/old'); fs.writeFileSync(path.join(w.repo, 'o.txt'), 'o'); git(w.repo, 'add', 'o.txt'); git(w.repo, 'commit', '-q', '-m', 'o'); git(w.repo, 'checkout', '-q', 'main');
    w.ledger.record('run-h', 'heal.end', { branch: 'qa/old', outcome: 'kept' });
    await rejectedWith(w.run({ args: { branch: 'qa/old' } }), 'NOT_A_HEAL');
  });

  test('the commit that was kept is the one pushed, by its id', async () => {
    const w = setup();
    await w.run();
    assert.equal(git(w.remote, 'rev-parse', 'refs/heads/qa/heal-1'), git(w.repo, 'rev-parse', 'refs/heads/qa/heal-1'));
  });

  test('a credential in the runner\'s GLOBAL git config does not stop a push (that is how the CI templates authenticate), while the same key in the repository\'s own config does', async () => {
    const home = tmp();
    fs.writeFileSync(path.join(home, '.gitconfig'), '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic eC1hY2Nlc3MtdG9rZW46dG9r\n');
    const was = process.env.HOME;
    process.env.HOME = home;
    try {
      const w = setup();
      assert.equal((await w.run()).status, 'published');
      const v = setup();
      git(v.repo, 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x');
      await rejectedWith(v.run(), 'RISKY_GIT_CONFIG');
    } finally { if (was === undefined) delete process.env.HOME; else process.env.HOME = was; }
  });

  test('repository git settings that redirect a push or add to it are refused: pushurl, pushInsteadOf, followTags, hooksPath, a remote push refspec', async () => {
    const settings = [['remote.origin.pushurl', '/tmp/elsewhere.git'], ['url./tmp/other.git.pushInsteadOf', 'x'], ['push.followTags', 'true'], ['core.hooksPath', '/tmp/hooks'], ['remote.origin.push', '+refs/heads/*:refs/heads/*'], ['core.sshCommand', 'true'], ['remote.origin.receivepack', 'x']];
    for (const [key, value] of settings) {
      const w = setup();
      git(w.repo, 'config', key, value);
      await rejectedWith(w.run(), 'RISKY_GIT_CONFIG');
      untouched(w);
    }
  });

  test('GIT_ variables in the environment (a planted config, ssh command, directory) do not reach git: the push goes to origin as always', async () => {
    const w = setup();
    const other = path.join(w.dir, 'other.git');
    execFileSync('git', ['init', '-q', '--bare', other]);
    const before = { ...process.env };
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remote.origin.pushurl', GIT_CONFIG_VALUE_0: other, GIT_SSH_COMMAND: 'false' });
    try { await w.run({ args: { git: undefined } }); } finally { for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k]; for (const [k, v] of Object.entries(before)) process.env[k] = v; }
    assert.ok(w.remoteRefs().includes('refs/heads/qa/heal-1'));
    assert.equal(git(other, 'for-each-ref', '--format=%(refname)'), '');
  });

  test('a pre-push hook in the repository is not run, so it cannot push anything else', async () => {
    const w = setup();
    const hook = path.join(w.repo, '.git', 'hooks', 'pre-push');
    fs.writeFileSync(hook, '#!/bin/sh\ngit push --force "$1" refs/heads/qa/heal-1:refs/heads/main\n', { mode: 0o755 });
    const mainBefore = git(w.remote, 'rev-parse', 'refs/heads/main');
    await w.run();
    assert.equal(git(w.remote, 'rev-parse', 'refs/heads/main'), mainBefore);
  });

  test('a default branch that has a heal-looking name is still refused as the pushed ref', async () => {
    const w = setup({ kept: [], defaultBranch: 'qa/trunk' });
    w.keep('qa/trunk');
    await rejectedWith(w.run({ args: { branch: 'qa/trunk' } }), 'BAD_BRANCH');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/qa/trunk']);
  });
});

describe('publish-heal: tier, kill switch, inline boundary', () => {
  test('only healTests=auto publishes: propose and off push nothing', async () => {
    for (const tier of ['propose', 'off']) {
      const w = setup({ autonomy: { actions: { healTests: tier } } });
      await rejectedWith(w.run(), `TIER_${tier.toUpperCase()}`);
      assert.deepEqual(w.remoteRefs(), ['refs/heads/main'], tier);
    }
    const w = setup();
    fs.writeFileSync(w.config, JSON.stringify({ ledger: { dir: '.qa-ledger' } })); // no autonomy block: propose
    await rejectedWith(w.run(), 'TIER_PROPOSE');
  });

  test('a tighter flag, dry-run, QA_DRY_RUN and QA_TIERS all hold a push back', async () => {
    for (const over of [{ flags: { healTests: 'propose' } }, { dryRun: true }, { env: { QA_DRY_RUN: '1' } }, { env: { QA_TIERS: 'healTests=off' } }]) {
      const w = setup();
      await assert.rejects(w.run(over), (e) => /^TIER_/.test(e.code), JSON.stringify(over));
      assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
    }
  });

  test('--tier cannot loosen what QA_TIERS tightened: the stricter of the two holds', async () => {
    const w = setup();
    await assert.rejects(w.run({ env: { QA_TIERS: 'healTests=off' }, flags: { healTests: 'auto' } }), (e) => e.code === 'TIER_OFF');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('the kill switch, as an env var or a file, stops it, and a halt is recorded', async () => {
    for (const how of ['env', 'file']) {
      const w = setup();
      if (how === 'file') fs.writeFileSync(path.join(w.repo, '.qa-halt'), '');
      await rejectedWith(w.run({ env: how === 'env' ? { QA_KILL: '1' } : {} }), 'HALTED');
      assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
      assert.equal(w.ledger.readAudit().events.find((e) => e.type === 'halt').source, how);
    }
  });

  test('an inline-context run publishes nothing', async () => {
    const w = setup();
    await rejectedWith(w.run({ env: { QA_CONTEXT_MODE: 'inline' } }), 'INLINE_CONTEXT');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('if the allow record cannot be written, nothing is pushed', async () => {
    const w = setup();
    const broken = { ...w.ledger, audit: () => { throw new Error('disk full'); } };
    await rejectedWith(w.run({ args: { ledger: broken } }), 'AUDIT');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });
});

describe('publish-heal: the command', () => {
  const cli = async (w, argv, { env, gh } = {}) => {
    let out = ''; let err = '';
    const code = await publishMain({ argv, env: env || w.env, gh: gh || w.gh, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err, json: out ? JSON.parse(out) : null };
  };

  test('publish-heal.js --branch pushes and prints the pull request', async () => {
    const w = setup();
    const r = await cli(w, ['--branch', 'qa/heal-1', '--cwd', w.repo, '--config', w.config]);
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(r.json.data.url, 'https://github.example/o/r/pull/7');
    assert.ok(w.remoteRefs().includes('refs/heads/qa/heal-1'));
  });

  test('a refusal is JSON with its code and exit 1; a missing --branch is usage, exit 2; a halt is exit 3', async () => {
    const w = setup();
    const refused = await cli(w, ['--branch', 'main', '--cwd', w.repo, '--config', w.config]);
    assert.equal(refused.code, 1);
    assert.equal(refused.json.error.code, 'BAD_BRANCH');
    assert.equal((await cli(w, ['--cwd', w.repo, '--config', w.config])).code, 2);
    fs.writeFileSync(path.join(w.repo, '.qa-halt'), '');
    assert.equal((await cli(w, ['--branch', 'qa/heal-1', '--cwd', w.repo, '--config', w.config])).code, 3);
  });

  test('publish-heal.js needs a ledger, because it publishes only what the ledger says a heal kept', async () => {
    const w = setup();
    fs.writeFileSync(w.config, JSON.stringify({ autonomy: { actions: { healTests: 'auto' } } }));
    const r = await cli(w, ['--branch', 'qa/heal-1', '--cwd', w.repo, '--config', w.config]);
    assert.equal(r.code, 2);
    assert.match(r.err, /ledger/);
  });
});
