#!/usr/bin/env node
'use strict';

// Execute the steps of a triage plan whose tier is `auto`: code acts, the model only drafts text. The pinned command prose (/file-bug, /post-tests) is written for a
// person at the keyboard and is not run by an autonomous session; this script calls the tracker adapters directly, through the run ledger, so a step happens once per key.
//
//   node scripts/autonomy/act.js --plan plan.json [--drafts-dir DIR] [--config P] [--ledger-dir D] [--tier action=tier ...] [--dry-run]
//                                [--source T] [--base-url U] [--timeout-ms N]
//
// plan.json is what scripts/triage/plan.js wrote. The steps that write are file-bug, file-regression (fileBug) and comment-existing (postResults and fileBug: the
// stricter governs), and post-report (postResults: the run summary on its ticket, a one-step plan the launcher writes). A step runs only when its effective tier is `auto`; the others are reported as skipped (`propose` is for propose.js). Before each write the
// script asks the same questions the tier gate asks of a command and that it cannot ask of a script (lib/may-write.js): the kill switch, the inline boundary, the
// tier. A plan that contradicts itself (a comment whose target is not the report the plan found, a key that is not this fingerprint's for this run) is refused
// step by step. A bug's text comes from DIR/<fingerprint token>.json, as for propose.js; a step with no usable draft is skipped with the reason. Every write is
// recorded in the ledger's audit log as an allowed write (`gate.allow`, program act.js) before the adapter is called.
// Output: { ok, data: { runId, done[], skipped[], refused[], failed[], halted } }. Exit 0 = done (nothing failed), 1 = a step failed or a tracker could not be
// reached, 2 = usage, 3 = halted by the kill switch.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { usage, readJson, jsonPrinter, parseFlags } = require('../lib/cli');
const { runPart, reportKey } = require('../lib/ids');
const { connect, CONNECT_FLAGS } = require('../tracker/lib/connect');
const { runOnce } = require('../tracker/lib/once');
const { enabledLedger } = require('../ledger/lib/enable');
const { autonomyConfig, parseTierFlags } = require('./lib/tiers');
const { writeGuard, strictest } = require('./lib/may-write');
const { inputFor, checkRunId, own, STEP_OP, STEP_ACTIONS } = require('./lib/proposals');
const { readDrafts } = require('./propose');

const TOKEN = /^qafp[0-9a-f]{12}$/;
const FINGERPRINT = /^[0-9a-f]{8,64}$/;
const FLAGS = {
  ...CONNECT_FLAGS,
  '--plan': { key: 'plan' },
  '--drafts-dir': { key: 'draftsDir' },
  '--ledger-dir': { key: 'ledgerDir' },
  '--tier': { key: 'tier', list: true },
  '--dry-run': { key: 'dryRun', set: true },
  '--report': { key: 'report', set: true },
};

// A plan is input, and input can be wrong or forged. What act.js is about to write must agree with what the plan says it found.
function contradiction(action, runId, ticket) {
  if (action.step === 'post-report') {
    const c = action.commentInput;
    if (!c || typeof c !== 'object') return 'a report step with no comment input';
    if (typeof ticket !== 'string' || String(c.id) !== ticket) return 'the summary is not for the ticket the plan names';
    if (c.idempotencyKey !== reportKey(runId, ticket)) return 'the summary\'s key is not this run\'s for this ticket';
    return null;
  }
  const run = runPart(runId);
  if (!FINGERPRINT.test(String(action.fingerprint)) || !TOKEN.test(String(action.token))) return 'the step has no fingerprint and fingerprint token of the kind plan.js makes';
  if (action.step === 'comment-existing') {
    const c = action.commentInput;
    if (!c || typeof c !== 'object') return 'a comment step with no comment input';
    if (!action.existing || String(action.existing.id) !== String(c.id)) return 'the comment is not for the report the plan found';
    if (c.idempotencyKey !== `fp-${action.fingerprint}-${run}-comment`) return 'the comment\'s key is not this fingerprint\'s for this run';
    return null;
  }
  if (action.idempotencyKey !== `fp-${action.fingerprint}-${run}`) return 'the bug\'s key is not this fingerprint\'s for this run';
  if (action.marker !== `qa-harness-fingerprint: ${action.token}`) return 'the bug\'s marker is not for this fingerprint token';
  return null;
}

const hashOf = (op, key) => crypto.createHash('sha256').update(`${op}\n${key}`).digest('hex').slice(0, 16);

async function act({ plan, ledger, adapter, guard, drafts = {}, report = false, warn = () => {} }) {
  const runId = checkRunId(plan.runId);
  if (!Array.isArray(plan.actions) || plan.actions.some((a) => !a || typeof a !== 'object' || Array.isArray(a) || typeof a.step !== 'string')) throw usage('the plan has an action that is not an object with a step');
  const out = { runId, done: [], skipped: [], refused: [], failed: [], halted: false };
  let connected = null;
  const adapterNow = () => { if (!connected) connected = typeof adapter === 'function' ? adapter() : adapter; return connected; };

  for (const action of plan.actions) {
    const op = own(STEP_OP, action.step);
    if (!op) continue; // a step that writes nothing to the tracker
    // a triage plan lies in the results folder, which the tests can write to: a summary is taken only from the launcher's own plan (--report)
    if (action.step === 'post-report' && !report) { out.refused.push({ step: action.step, code: 'PLAN', reason: 'a summary is posted only from the launcher\'s own plan' }); continue; }
    const actions = own(STEP_ACTIONS, action.step);
    const about = { step: action.step, token: action.token };
    const tier = strictest(actions.map((a) => guard.tiers.actions[a].effective));
    // an exploratory step is never done by act.js, at any tier: it is only ever proposed, and a person's approval (approve.js) is the one way it reaches a tracker (docs/phase-5-design.md)
    if (action.origin === 'exploratory' && tier !== 'off') { out.refused.push({ ...about, code: 'EXPLORATORY', reason: 'the step came from an exploratory session, which may only propose: propose.js records it and a person approves it' }); continue; }
    if (tier !== 'auto') { out.skipped.push({ ...about, tier, reason: tier === 'off' ? 'its tier is off' : 'its tier is propose: propose.js records it for a person to approve' }); continue; }
    const wrong = contradiction(action, runId, plan.ticket);
    if (wrong) { out.refused.push({ ...about, code: 'PLAN', reason: `the plan contradicts itself: ${wrong}` }); continue; }
    const { input, draftProblem } = inputFor(action, drafts);
    if (input === null) { out.skipped.push({ ...about, tier, reason: draftProblem }); continue; }
    const key = input.idempotencyKey;

    const verdict = guard.check(actions);
    if (!verdict.ok) {
      if (verdict.code === 'HALTED') {
        try { ledger.audit(runId, 'halt', { source: verdict.source, action: actions.join('+'), program: 'act.js' }); } catch (e) { warn(`ledger: ${e.message}`); }
        out.halted = true;
        break; // writes stop; what was already done stands
      }
      out.refused.push({ ...about, code: verdict.code, reason: verdict.reason });
      continue;
    }
    try {
      ledger.audit(runId, 'gate.allow', { action: actions.join('+'), tier: 'auto', program: 'act.js', op, commandHash: hashOf(op, key) }); // the allowance is on record before the write
    } catch (e) {
      out.failed.push({ ...about, key, code: 'AUDIT', message: `the allow record could not be written, so nothing was written: ${e.message}` });
      continue;
    }
    const target = adapterNow();
    try {
      const result = await runOnce(target, op, input, { ledger, runId, warn });
      out.done.push({ ...about, op, key, ...(result.id !== undefined ? { id: String(result.id) } : {}), ...(result.url ? { url: result.url } : {}), ...(result.deduplicated ? { deduplicated: true } : {}) });
    } catch (err) {
      out.failed.push({ ...about, op, key, code: (err && err.code) || 'UNEXPECTED', message: String(err && err.message).split('\n')[0] });
    }
  }
  return out;
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, fetch = globalThis.fetch, now = Date.now } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: act.js --plan <plan.json> [--drafts-dir DIR] [--config P] [--ledger-dir D] [--tier action=tier ...] [--dry-run] [--source T] [--base-url U] [--timeout-ms N]\n');
      return argv.length ? 0 : 2;
    }
    const opts = parseFlags(argv, FLAGS);
    if (!opts.plan) throw usage('--plan <plan.json> is required');
    const plan = readJson(opts.plan, { unwrap: true });
    if (!plan || typeof plan.runId !== 'string' || !Array.isArray(plan.actions)) throw usage(`${opts.plan} is not a plan (scripts/triage/plan.js writes one)`);
    const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
    if (!led) throw usage('act.js writes through the run ledger: add a `ledger` block to qa-config.json or pass --ledger-dir');
    autonomyConfig({ configPath: opts.config, env }); // a bad block is a usage error here, before anything else
    const guard = writeGuard({ env, configPath: opts.config, tierFlags: parseTierFlags(opts.tier), dryRun: opts.dryRun === true });
    const data = await act({
      plan, ledger: led.ledger, guard, report: opts.report === true, drafts: readDrafts(opts.draftsDir, plan.actions), warn: (m) => stderr.write(`act.js: ${m}\n`),
      adapter: () => connect({ configPath: opts.config, source: opts.source, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs, env, fetch }),
    });
    out({ ok: !data.halted && !data.failed.length, data });
    return data.halted ? 3 : data.failed.length ? 1 : 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`act.js: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message } });
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { main, act, contradiction, FLAGS };
