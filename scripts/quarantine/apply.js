#!/usr/bin/env node
'use strict';

// Turns what the quarantine policy proposed into a LOCAL branch with one commit (design: docs/phase-5-design.md, "How a change is applied"). It never pushes: publishing is
// scripts/autonomy/publish-heal.js, which holds the branch to the `quarantine.end` record this script writes.
//
//   node scripts/quarantine/apply.js --run-id ID [--config P] [--ledger-dir D] [--cwd D] [--base REF] [--expect-list-hash H] [--tier action=tier ...] [--dry-run]
//
// In a clean checkout it creates qa/quarantine-<run id> from the default branch (or --base), applies the run's `quarantine.proposed` changes to the list file there, commits it,
// goes back to the branch it started on and records `quarantine.end { branch, outcome: "kept", commit, root }`. It refuses a dirty tree, a detached HEAD, a branch that already
// exists, a base it cannot find, a list that does not read as a quarantine list, and a changed list when it was told what list the proposal was computed against
// (expectListHash: the person approved THAT change). On any failure it puts the checkout back as it found it and records `reverted`.
// As a command it is the autonomous path: it runs only at the `quarantine` tier `auto`, with the kill switch off, and a model's shell call of it is denied by the gate. A person's
// approval does not run this command: approve.js calls apply() itself, after a check of its own.
// Output: { ok, data: { status: kept | nothing, branch?, commit?, base, applied[], skipped[] } } or { ok: false, error }. Exit 0 = done, 1 = refused or failed, 2 = usage, 3 = halted.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { usage, codedError, jsonPrinter, parseFlags } = require('../lib/cli');
const { isValidRunId } = require('../lib/ids');
const { enabledLedger } = require('../ledger/lib/enable');
const { parseTierFlags } = require('../autonomy/lib/tiers');
const { writeGuard } = require('../autonomy/lib/may-write');
const file = require('./file');
const { validRef } = require('./load');
const { quarantineBranch, proposedChanges } = require('./branch');
const { quarantineSettings } = require('./settings');

const FLAGS = {
  '--run-id': { key: 'runId' },
  '--config': { key: 'config' },
  '--ledger-dir': { key: 'ledgerDir' },
  '--cwd': { key: 'cwd' },
  '--base': { key: 'base' },
  '--expect-list-hash': { key: 'expectListHash' },
  '--tier': { key: 'tier', list: true },
  '--dry-run': { key: 'dryRun', set: true },
};

const MAX_LISTED = 20;
const firstLine = (e) => String((e && (e.stderr || e.message)) || e).trim().split('\n')[0];
// git with no GIT_* variable from the caller's environment (a GIT_DIR or GIT_WORK_TREE would point it somewhere else), no prompting, and `input` on stdin when given
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)).concat([['GIT_TERMINAL_PROMPT', '0']]));
const gitRunner = (cwd) => (args, input) => execFileSync('git', args, { cwd, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv() }).trim();
const plain = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200);

function commitMessage(changes, runId) {
  const count = (k) => changes.filter((c) => c.change === k).length;
  const parts = [['add', 'quarantine'], ['lift', 'lift'], ['resurface', 'resurface']].filter(([k]) => count(k)).map(([k, w]) => `${w} ${count(k)}`);
  const lines = changes.slice(0, MAX_LISTED).map((c) => `- ${c.change} ${plain(c.spec)} :: ${plain(c.name)} (${c.evidence.flips} flips in ${c.evidence.runs} runs, rate ${c.evidence.rate})`);
  if (changes.length > MAX_LISTED) lines.push(`- and ${changes.length - MAX_LISTED} more`);
  return [`qa: ${parts.join(', ')} (quarantine list)`, '', ...lines, '', `Proposed by the QA harness from run ${plain(runId)}. A quarantined test still runs and is recorded; its failure does not fail the run. Review the evidence, then merge or close.`, ''].join('\n');
}

// The ref a change is built on, and the commit it is now: --base, or the default branch of origin. Plain names only (loadList's rule), and it has to exist here.
function resolveBase({ git, base }) {
  const tryGit = (args) => { try { return git(args); } catch { return null; } };
  let baseRef = base;
  if (baseRef === undefined) {
    const head = tryGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    if (!head) throw codedError('NO_DEFAULT_BRANCH', 'the default branch of origin is not known here (git remote set-head origin --auto), and no --base was given');
    baseRef = head;
  }
  if (!validRef(baseRef)) throw codedError('BAD_BASE', `the base ${JSON.stringify(String(baseRef).slice(0, 60))} is not a plain ref name`);
  const baseSha = tryGit(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  if (!baseSha) throw codedError('NO_BASE', `the base ${baseRef} was not found in this repository (fetch it, or name another base)`);
  return { baseRef, baseSha };
}

// { status: 'kept', branch, commit, base, applied, skipped } or { status: 'nothing', ... }. `changes` defaults to the run's own proposed changes in the ledger. `expectListHash`,
// when given, is the hash of the list the change was computed against (file.listHash): a list that differs on the base is a different list than the one a person approved.
function apply({ ledger, runId, cwd = process.cwd(), config, base, changes, expectListHash, now = Date.now, by = 'policy', git: runGit }) {
  if (!isValidRunId(runId)) throw codedError('BAD_RUN_ID', 'a run id is needed');
  const git = runGit || gitRunner(cwd);
  const tryGit = (args) => { try { return git(args); } catch { return null; } };
  if (tryGit(['rev-parse', '--git-dir']) === null) throw codedError('NOT_A_REPO', `${cwd} is not a git repository`);
  const root = fs.realpathSync(git(['rev-parse', '--show-toplevel']));
  const target = path.resolve(fs.realpathSync(cwd), config.file);
  const rel = path.relative(root, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw codedError('BAD_LIST_PATH', `${config.file} is not inside the repository at ${root}`);
  const relPosix = rel.split(path.sep).join('/');
  const original = git(['branch', '--show-current']);
  if (!original) throw codedError('DETACHED_HEAD', 'HEAD is detached; check out a named branch first, so the checkout can be put back');
  if (!/^[A-Za-z0-9._/-]+$/.test(original)) throw codedError('BAD_BRANCH', `the current branch name (${JSON.stringify(original).slice(0, 80)}) has characters that are not safe on a command line`);
  if (git(['status', '--porcelain', '--untracked-files=no'])) throw codedError('DIRTY_TREE', 'the working tree has uncommitted changes to tracked files; a quarantine change is never mixed with yours');

  const { baseRef, baseSha } = resolveBase({ git, base });
  const branch = quarantineBranch(runId);
  if (tryGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) !== null) throw codedError('BRANCH_EXISTS', `the branch ${branch} already exists; nothing was changed`);
  // a list file that is in the working tree but not tracked (or is ignored) is somebody's own: reading it would build a change on it, and the switch back would delete it
  let present = true;
  try { fs.lstatSync(target); } catch { present = false; }
  if (present && tryGit(['ls-files', '--error-unmatch', '--', relPosix]) === null) throw codedError('UNTRACKED_LIST', `${config.file} exists here but git does not track it: it is not built on or overwritten. Commit it, or move it away`);
  const wanted = changes || proposedChanges(ledger, runId);
  if (!wanted.length) return { status: 'nothing', reason: 'the run proposed no change', base: baseRef, applied: [], skipped: [] };

  let created = false; let back = false; let wrote = false; let existed = false; let ownCommit = null;
  const restore = () => {
    const problems = [];
    // only while ON the branch this made: once back on the original there is nothing of this to drop
    try { if (created && !back) git(['reset', '-q', '--hard']); } catch (e) { problems.push(firstLine(e)); }
    try { if (wrote && !existed) fs.rmSync(target, { force: true }); } catch (e) { problems.push(firstLine(e)); }
    try { git(['switch', '-q', original]); } catch (e) { problems.push(`could not switch back to ${original}: ${firstLine(e)}`); }
    try {
      if (created) { const tip = tryGit(['rev-parse', `refs/heads/${branch}`]); if (tip === baseSha || tip === ownCommit) git(['branch', '-q', '-D', branch]); }
    } catch (e) { problems.push(firstLine(e)); }
    try { if (git(['status', '--porcelain', '--untracked-files=no'])) problems.push('the working tree is not clean after the restore'); } catch (e) { problems.push(firstLine(e)); }
    return problems;
  };
  const ended = (outcome, extra = {}) => { try { ledger.record(runId, 'quarantine.end', { branch, outcome, ...extra }); } catch { /* the ledger is a record, not a precondition of the restore */ } };

  try {
    git(['switch', '-q', '-c', branch, '--no-track', baseSha]);
    created = true;
    const current = file.read(target); // an invalid list is an error here, never an empty one: nothing is overwritten
    existed = current.present;
    if (expectListHash !== undefined && file.listHash(current.entries) !== expectListHash) throw codedError('STALE', `the quarantine list on ${baseRef} is not the list this change was computed against (it changed since). Nothing was changed; run the policy again for a fresh proposal`);
    const result = file.applyChanges(current.entries, wanted, { now, by });
    if (!result.applied.length) {
      const problems = restore();
      if (problems.length) throw codedError('RESTORE_FAILED', problems.join('; '));
      return { status: 'nothing', reason: 'every proposed change is already in effect on the base', base: baseRef, applied: [], skipped: result.skipped };
    }
    file.write(target, result.entries);
    wrote = true;
    git(['add', '--', relPosix]);
    git(['commit', '-q', '-F', '-'], commitMessage(result.applied, runId));
    ownCommit = git(['rev-parse', 'HEAD']);
    git(['switch', '-q', original]);
    back = true;
    // the record is what publishing holds the branch to: a branch with no record cannot be published, so a record that cannot be written fails the apply (and the branch goes)
    ledger.record(runId, 'quarantine.end', { branch, outcome: 'kept', commit: ownCommit, root });
    return { status: 'kept', branch, commit: ownCommit, base: baseRef, applied: result.applied, skipped: result.skipped };
  } catch (e) {
    const problems = created ? restore() : [];
    if (created) ended('reverted');
    if (problems.length) throw Object.assign(codedError('RESTORE_FAILED', `${firstLine(e)}; and the checkout could not be put back (${problems.join('; ')}). You are on ${tryGit(['branch', '--show-current']) || 'an unknown branch'}`), { cause: e });
    if (e && (e.code || e.isUsage)) throw e;
    throw codedError('APPLY_FAILED', `the quarantine change could not be made: ${firstLine(e)}. The checkout was put back as it was`);
  }
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, now = Date.now } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: apply.js --run-id ID [--config P] [--ledger-dir D] [--cwd D] [--base REF] [--expect-list-hash H] [--tier action=tier ...] [--dry-run]\n');
      return argv.length ? 0 : 2;
    }
    const opts = parseFlags(argv, FLAGS);
    if (!opts.runId || !isValidRunId(opts.runId)) throw usage('--run-id <the run whose proposed changes are applied> is required');
    const cwd = path.resolve(opts.cwd || process.cwd());
    const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
    if (!led) throw usage('apply.js reads the changes the policy proposed from the run ledger: add a `ledger` block to qa-config.json or pass --ledger-dir');
    const { config } = quarantineSettings({ configPath: opts.config, env });
    if (!config) throw usage('there is no `triage.quarantine` block in qa-config.json: the policy is not on, so there is nothing to apply');
    const guard = writeGuard({ env, configPath: opts.config, tierFlags: parseTierFlags(opts.tier), dryRun: opts.dryRun === true, cwd });
    const verdict = guard.check(['quarantine']);
    if (!verdict.ok) { out({ ok: false, error: { code: verdict.code, message: verdict.reason } }); return verdict.code === 'HALTED' ? 3 : 1; }
    if (opts.expectListHash !== undefined && !/^[0-9a-f]{64}$/.test(opts.expectListHash)) throw usage('--expect-list-hash is the 64-character hash evaluate.js printed');
    const data = apply({ ledger: led.ledger, runId: opts.runId, cwd, config, base: opts.base, expectListHash: opts.expectListHash, now });
    out({ ok: true, data });
    return 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`apply.js: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message } });
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { apply, resolveBase, gitRunner, main, commitMessage, FLAGS };
