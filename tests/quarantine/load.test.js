'use strict';

// Phase 5, slice 2: where a run reads the list from (scripts/quarantine/load.js; docs/phase-5-design.md, "Who may change the file, and where a run reads it
// from"). A pull request run reads it from the BASE branch, never from its own working tree, so a change cannot quarantine its own failing tests.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadList, validRef } = require('../../scripts/quarantine/load');
const { validate } = require('../../scripts/quarantine/config');
const { serialize } = require('../../scripts/quarantine/file');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-qload-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const entry = (spec, name) => ({ spec, name, since: '2026-12-01T10:00:00.000Z', reason: 'flaky', evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 }, by: 'policy' });
const cfg = (over = {}) => validate(over, 'test');
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

describe('the working tree', () => {
  test('reads the file next to the project, and says where it came from', () => {
    fs.writeFileSync(path.join(dir, 'qa-quarantine.json'), serialize([entry('a.spec.ts', 'x')]));
    const r = loadList({ config: cfg(), kind: 'nightly', root: dir });
    assert.deepEqual([r.source, r.present, r.entries.map((e) => e.name)], ['worktree', true, ['x']]);
  });

  test('a missing file is an empty list; an invalid one is an error (the caller decides what a run does about it)', () => {
    assert.deepEqual(loadList({ config: cfg(), kind: 'nightly', root: dir }), { source: 'worktree', present: false, entries: [] });
    fs.writeFileSync(path.join(dir, 'qa-quarantine.json'), '{ not json');
    assert.throws(() => loadList({ config: cfg(), kind: 'nightly', root: dir }), /qa-quarantine\.json/);
  });

  test('honours triage.quarantine.file', () => {
    fs.mkdirSync(path.join(dir, 'config'));
    fs.writeFileSync(path.join(dir, 'config', 'q.json'), serialize([entry('a.spec.ts', 'y')]));
    assert.deepEqual(loadList({ config: cfg({ file: 'config/q.json' }), kind: 'ticket', root: dir }).entries.map((e) => e.name), ['y']);
  });
});

describe('the base branch (a pull request run)', () => {
  function repo() {
    git(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'qa-quarantine.json'), serialize([entry('a.spec.ts', 'on main')]));
    git(dir, 'add', 'qa-quarantine.json');
    git(dir, 'commit', '-q', '-m', 'list');
    git(dir, 'checkout', '-q', '-b', 'feature');
    // the pull request's own change to the list: it adds the test it is breaking
    fs.writeFileSync(path.join(dir, 'qa-quarantine.json'), serialize([entry('a.spec.ts', 'on main'), entry('b.spec.ts', 'added by the pull request')]));
  }

  test('reads the list from the base ref, not from the working tree the pull request changed', () => {
    repo();
    const r = loadList({ config: cfg(), kind: 'pr', root: dir, base: 'main' });
    assert.deepEqual([r.source, r.entries.map((e) => e.name)], ['base', ['on main']]);
  });

  test('a list that does not exist on the base yet is empty, not an error (the pull request adds the very first one)', () => {
    git(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'README.md'), 'x');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-q', '-m', 'first');
    fs.writeFileSync(path.join(dir, 'qa-quarantine.json'), serialize([entry('a.spec.ts', 'only in the working tree')]));
    assert.deepEqual(loadList({ config: cfg(), kind: 'pr', root: dir, base: 'main' }), { source: 'base', present: false, entries: [] });
  });

  test('a base that is not there is an error, so a pull request run never quietly reads some other list', () => {
    repo();
    assert.throws(() => loadList({ config: cfg(), kind: 'pr', root: dir, base: 'nope' }), /base/);
  });

  test('a pull request run with no base named is an error (it must not fall back to its own working tree)', () => {
    repo();
    assert.throws(() => loadList({ config: cfg(), kind: 'pr', root: dir }), /base/);
  });

  test('a project can say base for another kind, but a pull request run reads the base whatever its own config says', () => {
    repo();
    assert.throws(() => loadList({ config: cfg({ readFrom: 'worktree' }), kind: 'pr', root: dir }), /base/, 'no base named: it does not fall back to the tree the change controls');
    assert.equal(loadList({ config: cfg({ readFrom: 'worktree' }), kind: 'pr', root: dir, base: 'main' }).entries.length, 1);
    assert.equal(loadList({ config: cfg({ readFrom: 'base' }), kind: 'nightly', root: dir, base: 'main' }).entries.length, 1);
  });

  test('works from a subdirectory of the repository (the run may be started there)', () => {
    repo();
    fs.mkdirSync(path.join(dir, 'app'));
    fs.writeFileSync(path.join(dir, 'app', 'qa-quarantine.json'), serialize([entry('a.spec.ts', 'sub')]));
    git(dir, 'add', 'app/qa-quarantine.json');
    git(dir, 'commit', '-q', '-m', 'sub');
    assert.deepEqual(loadList({ config: cfg(), kind: 'pr', root: path.join(dir, 'app'), base: 'HEAD' }).entries.map((e) => e.name), ['sub']);
  });
});

describe('the base ref', () => {
  test('is a plain ref name: no leading dash (it would be read as a git option), no spaces, no ".." and nothing that is not a ref', () => {
    for (const ok of ['main', 'origin/main', 'release/1.2', 'abc1234', 'HEAD~1', 'v1.0.0']) assert.equal(validRef(ok), true, ok);
    for (const bad of ['', '-x', '--upload-pack=x', 'a b', 'a..b', 'a;b', '$(x)', 'a\nb', 'x'.repeat(201), 3, undefined, 'a:b', 'a^{commit}']) assert.equal(validRef(bad), false, String(bad));
  });

  test('a bad ref is refused before git is asked anything', () => {
    let asked = 0;
    assert.throws(() => loadList({ config: cfg(), kind: 'pr', root: dir, base: '--upload-pack=x', git: () => { asked += 1; return { code: 0, stdout: '' }; } }), /base/);
    assert.equal(asked, 0);
  });

  test('git is asked with an argument list and never a shell string, with the file after --', () => {
    const calls = [];
    const fake = (args) => { calls.push(args); return args[0] === 'rev-parse' ? { code: 0, stdout: 'abc\n' } : args[0] === 'ls-tree' ? { code: 0, stdout: '' } : { code: 1, stdout: '' }; };
    loadList({ config: cfg(), kind: 'pr', root: dir, base: 'main', git: fake });
    assert.ok(calls.every((a) => Array.isArray(a)));
    assert.deepEqual(calls.find((a) => a[0] === 'ls-tree').slice(-2), ['--', 'qa-quarantine.json']);
  });
});
