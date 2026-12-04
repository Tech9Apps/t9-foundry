#!/usr/bin/env node
'use strict';

// A person's decision on one proposal that propose.js recorded. Run it yourself, in a terminal.
//
//   node scripts/autonomy/approve.js <runId> <n> --confirm <hash> | --reject [--config P] [--ledger-dir D] [--source T] [--base-url U] [--timeout-ms N]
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
const { approve } = require('./lib/proposals');

const FLAGS = { ...CONNECT_FLAGS, '--ledger-dir': { key: 'ledgerDir' }, '--reject': { key: 'reject', set: true }, '--confirm': { key: 'confirm' } };

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, fetch = globalThis.fetch, now = Date.now, stdin = process.stdin } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: approve.js <runId> <n> (--confirm <hash> | --reject) [--config P] [--ledger-dir D] [--source T] [--base-url U] [--timeout-ms N]\n');
      return argv.length ? 0 : 2;
    }
    if (env.QA_AUTONOMOUS !== undefined && env.QA_AUTONOMOUS !== '' && env.QA_AUTONOMOUS !== '0') throw usage('approving is a person\'s act: this is an autonomous run (QA_AUTONOMOUS is set), so nothing was approved');
    if (!stdin || stdin.isTTY !== true) throw usage('approving is done by a person at a terminal (stdin is not one here), so nothing was approved. Run it yourself in a terminal');
    const opts = parseFlags(argv, FLAGS, { positionals: true });
    if (opts._.length !== 2) throw usage('give the run id and the proposal number: approve.js <runId> <n>');
    const [runId, n] = opts._;
    const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
    if (!led) throw usage('proposals live in the run ledger: add a `ledger` block to qa-config.json or pass --ledger-dir');
    // rejecting touches no tracker, so it needs no credentials
    const adapter = opts.reject ? null : connect({ configPath: opts.config, source: opts.source, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs, env, fetch });
    const data = await approve({ ledger: led.ledger, runId, n, adapter, reject: opts.reject === true, confirm: opts.confirm, now, by: env.USER || env.USERNAME, warn: (m) => stderr.write(`approve.js: ${m}\n`) });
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
