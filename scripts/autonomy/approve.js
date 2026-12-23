#!/usr/bin/env node
'use strict';

// A person's decision on one proposal that propose.js recorded. Run it yourself, in a terminal.
//
//   node scripts/autonomy/approve.js <runId> <n | quarantine> --confirm <hash> | --reject [--config P] [--ledger-dir D] [--source T] [--base-url U] [--timeout-ms N] [--cwd D] [--base REF]
//
// `quarantine` in place of a number is the quarantine proposal of that run (scripts/quarantine/evaluate.js wrote it): approving builds the qa/quarantine-<run> branch with apply.js and
// publishes it as a pull request (publish-heal.js --approved). --cwd and --base say where the repository is and which branch the change is built on (default: origin's default branch).
// A tracker is not involved. Everything below holds for it too.
//
// Approving runs the stored input through the tracker adapter with the plan's own idempotency key, once. It refuses a proposal that propose.js did not
// write or that was changed since (the audit log is what it checks), one past its expiry (7 days), one already rejected, and one the tracker says is out
// of date (a comment on a report that has been closed; a new bug when an open report for the fingerprint exists). A refusal changes nothing.
// --confirm is the start of the input hash propose.js printed for the proposal (8 characters or more): what is approved is what the person was shown, even if
// the proposal file was replaced since. It refuses to run unless stdin is a terminal: an autonomous (headless) session has none, so a model cannot approve its
// own proposals, and an environment variable would not stop it (QA_AUTONOMOUS is checked as well, but only as a second line).
// Output: { ok, data: { runId, n, status, result? } } or { ok: false, error: { code, message } }. Exit 0 = done, 1 = refused or failed, 2 = usage.

const { usage, jsonPrinter, parseFlags } = require('../lib/cli');
const { connect, CONNECT_FLAGS } = require('../tracker/lib/connect');
const { enabledLedger } = require('../ledger/lib/enable');
const path = require('path');
const { approve } = require('./lib/proposals');
const { approveQuarantine, NAME: QUARANTINE } = require('./lib/quarantine-proposals');
const { writeGuard } = require('./lib/may-write');
const { publish } = require('./publish-heal');
const { apply, resolveBase, gitRunner } = require('../quarantine/apply');
const { quarantineSettings } = require('../quarantine/settings');
const { loadList } = require('../quarantine/load');
const { listHash } = require('../quarantine/file');

const FLAGS = { ...CONNECT_FLAGS, '--ledger-dir': { key: 'ledgerDir' }, '--reject': { key: 'reject', set: true }, '--confirm': { key: 'confirm' }, '--cwd': { key: 'cwd' }, '--base': { key: 'base' } };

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

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, fetch = globalThis.fetch, now = Date.now, stdin = process.stdin, gh, git } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: approve.js <runId> <n | quarantine> (--confirm <hash> | --reject) [--config P] [--ledger-dir D] [--source T] [--base-url U] [--timeout-ms N] [--cwd D] [--base REF]\n');
      return argv.length ? 0 : 2;
    }
    if (env.QA_AUTONOMOUS !== undefined && env.QA_AUTONOMOUS !== '' && env.QA_AUTONOMOUS !== '0') throw usage('approving is a person\'s act: this is an autonomous run (QA_AUTONOMOUS is set), so nothing was approved');
    if (!stdin || stdin.isTTY !== true) throw usage('approving is done by a person at a terminal (stdin is not one here), so nothing was approved. Run it yourself in a terminal');
    const opts = parseFlags(argv, FLAGS, { positionals: true });
    if (opts._.length !== 2) throw usage('give the run id and the proposal number: approve.js <runId> <n>');
    const [runId, n] = opts._;
    const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
    if (!led) throw usage('proposals live in the run ledger: add a `ledger` block to qa-config.json or pass --ledger-dir');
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
