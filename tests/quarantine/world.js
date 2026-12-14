'use strict';

// Shared by the slice 3 tests: a git repository with a local bare origin, a qa-config.json that turns the quarantine policy on, a ledger, and a way to give the ledger a
// history of runs in which one test flips. Not a test file.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const file = require('../../scripts/quarantine/file');

const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-qworld-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-11-01T02:00:00Z');

// `runs` completed runs in the ledger at `dir`, a day apart. `flaky` maps "spec :: name" to the runs (0-based) in which that test flips (fails in main, passes on the re-run); `failing` the
// runs in which one fails in both phases; `stable` more tests always pass.
function seedHistory(dir, { runs = 20, flaky = {}, failing = {}, stable = 39 } = {}) {
  let clock = START;
  const ledger = openLedger({ dir, now: () => clock });
  for (let i = 0; i < runs; i += 1) {
    const id = `hist-${String(i).padStart(3, '0')}`;
    clock = START + i * DAY;
    ledger.record(id, 'run.start', { pid: 1, host: 'h' });
    const result = (spec, name, status, phase) => ledger.record(id, 'test.result', { spec, name, status, phase });
    for (let s = 0; s < stable; s += 1) result(`e2e/s${s}.spec.ts`, `stable ${s}`, 'passed', 'main');
    for (const [k, at] of Object.entries(flaky)) {
      const [spec, name] = k.split(' :: ');
      if (at.includes(i)) { result(spec, name, 'failed', 'main'); result(spec, name, 'passed', 'rerun-1'); } else result(spec, name, 'passed', 'main');
    }
    for (const [k, at] of Object.entries(failing)) {
      const [spec, name] = k.split(' :: ');
      if (at.includes(i)) { result(spec, name, 'failed', 'main'); result(spec, name, 'failed', 'rerun-1'); } else result(spec, name, 'passed', 'main');
    }
    ledger.record(id, 'run.end', { exit: 0, complete: true });
  }
}

function world({ list, autonomy = { actions: { quarantine: 'propose' } }, quarantine = {} } = {}) {
  const dir = tmp();
  const remote = path.join(dir, 'remote.git');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com'); git(repo, 'config', 'user.name', 'T');
  const config = path.join(repo, 'qa-config.json');
  fs.writeFileSync(config, JSON.stringify({ ledger: { dir: '.qa-ledger' }, triage: { quarantine }, ...(autonomy ? { autonomy } : {}) }));
  fs.writeFileSync(path.join(repo, '.gitignore'), '.qa-ledger/\n');
  git(repo, 'add', 'qa-config.json', '.gitignore');
  if (list !== undefined) { fs.writeFileSync(path.join(repo, 'qa-quarantine.json'), file.serialize(list)); git(repo, 'add', 'qa-quarantine.json'); }
  git(repo, 'commit', '-q', '-m', 'start');
  git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-q', 'origin', 'main'); git(repo, 'remote', 'set-head', 'origin', 'main');
  let clock = START;
  const ledger = openLedger({ dir: path.join(repo, '.qa-ledger'), now: () => clock });
  const history = (opts = {}) => { seedHistory(path.join(repo, '.qa-ledger'), opts); clock = START + (opts.runs === undefined ? 20 : opts.runs) * DAY; };
  const branches = () => git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort();
  const remoteRefs = () => git(remote, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean).sort();
  const audit = (type) => openLedger({ dir: path.join(repo, '.qa-ledger') }).readAudit().events.filter((e) => !type || e.type === type);
  return { dir, repo, remote, config, ledger, history, branches, remoteRefs, audit, now: () => clock, setNow: (t) => { clock = t; } };
}

// a test that flips in 8 of the first 20 runs: rate 0.4 over 20 runs, which the default policy proposes to quarantine
const FLAKY = { 'e2e/a.spec.ts :: logs in': [0, 2, 4, 6, 8, 10, 12, 14] };

module.exports = { world, seedHistory, git, tmp, FLAKY, DAY, START };
