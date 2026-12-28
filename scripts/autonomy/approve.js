#!/usr/bin/env node
'use strict';

// A person's decision on one proposal that propose.js recorded. Run it yourself, in a terminal.
//
//   node scripts/autonomy/approve.js <runId> specs --show | --confirm <hash> | --reject [--config P] [--ledger-dir D] [--cwd D] [--base REF]
//   node scripts/autonomy/approve.js <runId> <n | quarantine> --confirm <hash> | --reject [--config P] [--ledger-dir D] [--source T] [--base-url U] [--timeout-ms N] [--cwd D] [--base REF]
//
// `quarantine` in place of a number is the quarantine proposal of that run (scripts/quarantine/evaluate.js wrote it): approving builds the qa/quarantine-<run> branch with apply.js and
// publishes it as a pull request (publish-heal.js --approved). --cwd and --base say where the repository is and which branch the change is built on (default: origin's default branch).
// A tracker is not involved. Everything below holds for it too.
//
// `specs` is the run's drafted automated tests (docs/phase-7-design.md). --show prints them and decides nothing. Approving checks them again and builds a LOCAL qa/draft-<ticket>
// branch of inert *.draft files on the default branch (or --base), without touching your checkout. Nothing is pushed: you do that, after reading them.
//
// Approving runs the stored input through the tracker adapter with the plan's own idempotency key, once. It refuses a proposal that propose.js did not
// write or that was changed since (the audit log is what it checks), one past its expiry (7 days), one already rejected, and one the tracker says is out
// of date (a comment on a report that has been closed; a new bug when an open report for the fingerprint exists). A refusal changes nothing.
// --confirm is the start of the input hash propose.js printed for the proposal (8 characters or more): what is approved is what the person was shown, even if
// the proposal file was replaced since. It refuses to run unless stdin is a terminal: an autonomous (headless) session has none, so a model cannot approve its
// own proposals, and an environment variable would not stop it (QA_AUTONOMOUS is checked as well, but only as a second line).
// Output: { ok, data: { runId, n, status, result? } } or { ok: false, error: { code, message } }. Exit 0 = done, 1 = refused or failed, 2 = usage.

const { usage, codedError, readJson, jsonPrinter, parseFlags } = require('../lib/cli');
const { connect, findConfig, CONNECT_FLAGS } = require('../tracker/lib/connect');
const { enabledLedger } = require('../ledger/lib/enable');
const path = require('path');
const { approve } = require('./lib/proposals');
const { approveQuarantine, NAME: QUARANTINE } = require('./lib/quarantine-proposals');
const { writeGuard } = require('./lib/may-write');
const specs = require('./lib/spec-proposals');
const { draftBranch, planDraftBranch, buildDraftBranch, dropDraftBranch, freeInTree, gitRunner: draftGit } = require('./lib/spec-branch');
const { e2eFolder, prodPatterns, contentProblem, pathsFor } = require('./lib/spec-draft');
const { specSettings } = require('./lib/spec-stage');
const { publish } = require('./publish-heal');
const { apply, resolveBase, gitRunner } = require('../quarantine/apply');
const { quarantineSettings } = require('../quarantine/settings');
const { loadList } = require('../quarantine/load');
const { listHash } = require('../quarantine/file');

const FLAGS = { ...CONNECT_FLAGS, '--ledger-dir': { key: 'ledgerDir' }, '--reject': { key: 'reject', set: true }, '--confirm': { key: 'confirm' }, '--cwd': { key: 'cwd' }, '--base': { key: 'base' }, '--show': { key: 'show', set: true } };

// A quarantine proposal: what is approved is a change to the committed list, and approving builds the branch (apply) and publishes it (publish-heal.js's publish, with this approval as
// its authority). No tracker is involved, so none is connected.
async function approveQuarantineProposal({ opts, runId, led, env, now, stderr, gh, git }) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  let settings = {};
  let guard = null;
  if (!opts.reject) {
    settings = quarantineSettings({ configPath: opts.config, env });
    if (!settings.config) throw usage('there is no `triage.quarantine` block in qa-config.json: the policy is not on, so there is nothing to approve');
    guard = writeGuard({ env, configPath: opts.config, cwd });
    // a person's approval is the authority a `propose` tier waits for; it is not a way past `off`, the kill switch or the inline boundary. Checked before anything is decided or built
    const may = guard.check(['quarantine'], { approved: true });
    if (may.code === 'HALTED') { try { led.ledger.audit(runId, 'halt', { source: may.source, action: 'quarantine', program: 'approve.js' }); } catch (e) { stderr.write(`approve.js: ledger: ${e.message}\n`); } }
    if (!may.ok) throw Object.assign(new Error(`${may.reason}. Nothing was approved or built`), { code: may.code });
  }
  const run = git || gitRunner(cwd);
  // the pull request goes to the branch the change was built on: --base origin/release is release (a ref that is not a remote branch of origin leaves the default)
  const prBase = typeof opts.base === 'string' && opts.base.startsWith('origin/') ? opts.base.slice('origin/'.length) : undefined;
  return approveQuarantine({
    ledger: led.ledger, runId, reject: opts.reject === true, confirm: opts.confirm, now, by: env.USER || env.USERNAME,
    recheck: (p) => {
      const { baseRef } = resolveBase({ git: run, base: opts.base });
      const list = loadList({ config: { ...settings.config, readFrom: 'base' }, kind: 'nightly', root: cwd, base: baseRef });
      return listHash(list.entries) === p.input.listHash ? { ok: true } : { ok: false, reason: `the quarantine list on ${baseRef} is not the one the policy read: it changed since` };
    },
    branchExists: (b) => { try { run(['show-ref', '--verify', '--quiet', `refs/heads/${b}`]); return true; } catch { return false; } },
    apply: ({ changes, expectListHash }) => apply({ ledger: led.ledger, runId, cwd, config: settings.config, base: opts.base, changes, expectListHash, now, git: run }),
    publish: ({ branch }) => publish({ branch, ...(prBase ? { base: prBase } : {}), cwd, ledger: led.ledger, runId, guard, approved: runId, ...(gh ? { gh } : {}), warn: (m) => stderr.write(`approve.js: ${m}\n`) }),
  });
}

// The text a person is shown before approving, with anything that could rewrite a terminal taken out.
const printable = (s) => String(s).replace(/[^\n\t\u0020-\u007e\u00a0-\u024f]/g, '?');
// Every line of a file is set off with `| `, so nothing in it can pass for a line of this program's own.
const oneLine = (s) => printable(s).replace(/[\n\t]/g, ' ');
function showSpecs({ p, recorded }, stderr) {
  stderr.write(`${p.input.files.length} file(s) for ticket ${oneLine(p.input.ticket)}. Test cases: ${oneLine(p.input.casesState)}. Nothing has run or parsed these files.\n`);
  stderr.write(`To approve exactly what is shown here: --confirm ${String(recorded.inputHash).slice(0, 12)}\n`);
  for (const f of p.input.files) stderr.write(`\n===== ${oneLine(f.path)} (${f.cases.map(oneLine).join(', ')}) =====\n${printable(f.content).replace(/\n$/, '').replace(/^/gm, '| ')}\n`);
}

const commitMessage = (input, runId) => [
  `qa: draft tests for ${String(input.ticket).replace(/[^\u0020-\u007e]/g, ' ')} (not run)`,
  '',
  `Drafted by the QA harness in run ${runId}. Nothing has run or parsed these files, and the checks they passed are not a sandbox: read them as you would code from a stranger.`,
  'To accept one, rename it without .draft, read it, and merge it.',
  { approved: 'The test cases they cover were posted under postTests=auto.', waiting: 'The test cases they cover are NOT YET APPROVED: they wait for a person.', 'not-posted': 'The test cases they cover are NOT APPROVED: they were not posted.' }[input.casesState] || 'The test cases they cover are not approved.',
  '',
  ...input.files.map((f) => `- ${f.path} (${f.cases.join(', ') || 'no case named'})`),
  '',
].join('\n');

// Approving drafted specs: what was recorded is checked again against the project as it is now, then committed to a local branch (lib/spec-branch.js). No tracker, no push.
function approveSpecDrafts({ opts, runId, led, env, now, stderr }) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  if (opts.show) { showSpecs(specs.recordedSpecs(led.ledger, runId), stderr); return { runId, n: specs.NAME, status: 'shown' }; }
  let gate; let check;
  if (!opts.reject) {
    const file = findConfig(opts.config, env);
    if (!file || !specSettings(file).on) throw usage('there is no `specDrafting` block in qa-config.json: drafting is not on, so there is nothing to approve');
    const config = readJson(file, { fail: usage });
    const guard = writeGuard({ env, configPath: opts.config, cwd });
    // a person's approval is the authority a `propose` tier waits for; it is not a way past `off`, the kill switch or the inline boundary
    gate = () => {
      const may = guard.check(['draftTests'], { approved: true });
      if (may.code === 'HALTED') { try { led.ledger.audit(runId, 'halt', { source: may.source, action: 'draftTests', program: 'approve.js' }); } catch (e) { stderr.write(`approve.js: ledger: ${e.message}\n`); } }
      if (!may.ok) throw codedError(may.code, `${may.reason}. Nothing was approved or built`);
    };
    check = (input) => {
      const where = e2eFolder({ config, configDir: path.dirname(file), runCwd: cwd });
      const prod = prodPatterns(config);
      const stale = (why) => codedError('STALE', `the spec proposal of run ${runId} no longer passes: ${why}. Nothing was done`);
      if (where.reason || where.dir !== input.dir) throw stale(where.reason || 'the e2e folder is not the one the files were drafted for');
      if (!prod) throw stale('a production URL pattern cannot be read');
      if (!Array.isArray(input.files) || !input.files.length) throw stale('it holds no file');
      for (const f of input.files) {
        if (!pathsFor(f.kind, f.name, where.dir).includes(f.path)) throw stale(`${f.path} is not a path this harness chooses`);
        const problem = contentProblem(f.content, f.path, where.dir, prod);
        if (problem) throw stale(`${f.path}: ${problem}`);
        const git = draftGit(where.top);
        if (!freeInTree(git, 'HEAD', f.path)) throw stale(`${f.path} is taken: nothing is overwritten`);
      }
      // the base, the branch name and the paths on the base, so that an approval is not recorded for a branch that cannot be made
      planDraftBranch({ cwd, base: opts.base, branch: draftBranch(input.ticket), files: input.files });
      return input.files;
    };
  }
  return specs.approveSpecs({
    ledger: led.ledger, runId, reject: opts.reject === true, confirm: opts.confirm, now, by: env.USER || env.USERNAME, gate, check,
    build: ({ input, files }) => buildDraftBranch({ cwd, base: opts.base, branch: draftBranch(input.ticket), files, message: commitMessage(input, runId), gate }),
    drop: (kept) => dropDraftBranch({ cwd, branch: kept.branch, commit: kept.commit }),
  });
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, fetch = globalThis.fetch, now = Date.now, stdin = process.stdin, gh, git } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: approve.js <runId> <n | quarantine | specs> (--confirm <hash> | --reject | --show) [--config P] [--ledger-dir D] [--source T] [--base-url U] [--timeout-ms N] [--cwd D] [--base REF]\n');
      return argv.length ? 0 : 2;
    }
    if (env.QA_AUTONOMOUS !== undefined && env.QA_AUTONOMOUS !== '' && env.QA_AUTONOMOUS !== '0') throw usage('approving is a person\'s act: this is an autonomous run (QA_AUTONOMOUS is set), so nothing was approved');
    if (!stdin || stdin.isTTY !== true) throw usage('approving is done by a person at a terminal (stdin is not one here), so nothing was approved. Run it yourself in a terminal');
    const opts = parseFlags(argv, FLAGS, { positionals: true });
    if (opts._.length !== 2) throw usage('give the run id and the proposal number: approve.js <runId> <n>');
    const [runId, n] = opts._;
    const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
    if (!led) throw usage('proposals live in the run ledger: add a `ledger` block to qa-config.json or pass --ledger-dir');
    if (n === specs.NAME) { out({ ok: true, data: approveSpecDrafts({ opts, runId, led, env, now, stderr }) }); return 0; }
    if (opts.show) throw usage('--show is for `specs`; a numbered proposal is a file you can read in the ledger');
    if (n === QUARANTINE) { out({ ok: true, data: await approveQuarantineProposal({ opts, runId, led, env, now, stderr, gh, git }) }); return 0; }
    // rejecting touches no tracker, so it needs no credentials
    const adapter = opts.reject ? null : connect({ configPath: opts.config, source: opts.source, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs, env, fetch });
    const guard = opts.reject ? null : writeGuard({ env, configPath: opts.config, cwd: path.resolve(opts.cwd || process.cwd()) });
    const mayWrite = guard ? (actions) => {
      const may = guard.check(actions, { approved: true });
      if (may.code === 'HALTED') { try { led.ledger.audit(runId, 'halt', { source: may.source, action: actions.join('+'), program: 'approve.js' }); } catch (e) { stderr.write(`approve.js: ledger: ${e.message}\n`); } }
      return may;
    } : undefined;
    const data = await approve({ ledger: led.ledger, runId, n, adapter, mayWrite, reject: opts.reject === true, confirm: opts.confirm, now, by: env.USER || env.USERNAME, warn: (m) => stderr.write(`approve.js: ${m}\n`) });
    out({ ok: true, data });
    return 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`approve.js: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message } });
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { main, FLAGS };
