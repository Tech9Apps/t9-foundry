#!/usr/bin/env node
'use strict';

// Record what a run would write to the tracker, for a person to approve. Nothing here talks to the tracker.
//
//   node scripts/autonomy/propose.js --plan plan.json [--drafts-dir DIR] [--config P] [--ledger-dir D] [--tier action=tier ...] [--dry-run]
//
// plan.json is what scripts/triage/plan.js wrote. Each step that would write (file-bug, file-regression, comment-existing) whose tier is `propose`
// becomes <ledger>/proposals/<runId>/<n>.json and a `proposal` record in the ledger's audit log. A tier of `off` proposes nothing; `auto` is act.js's
// to do. A bug's text is drafted by the model: put each draft in DIR/<fingerprint token>.json ({ "title", "body", "priority"?, "labels"? }). A bug with
// no draft is proposed without input, and a person cannot approve it until there is one. A person then runs scripts/autonomy/approve.js.
// Output: { ok, data: { runId, planHash, written[], skipped[] } }. Exit 0 = done, 1 = unreadable input, 2 = usage.

const fs = require('fs');
const path = require('path');
const { usage, readJson, jsonPrinter, parseFlags } = require('../lib/cli');
const { enabledLedger } = require('../ledger/lib/enable');
const { autonomyConfig, parseTierFlags, resolve } = require('./lib/tiers');
const { propose, STEP_OP } = require('./lib/proposals');

const TOKEN = /^qafp[0-9a-f]{12}$/;
const FLAGS = {
  '--plan': { key: 'plan' },
  '--drafts-dir': { key: 'draftsDir' },
  '--config': { key: 'config' },
  '--ledger-dir': { key: 'ledgerDir' },
  '--tier': { key: 'tier', list: true },
  '--dry-run': { key: 'dryRun', set: true },
  '--report': { key: 'report', set: true },
};

// A draft is read by the fingerprint token of the action it is for (a word the plan checked, never free text), so a file name cannot reach outside DIR.
function readDrafts(dir, actions) {
  const drafts = {};
  if (!dir) return drafts;
  for (const a of actions) {
    if (!Object.hasOwn(STEP_OP, a.step) || a.step === 'comment-existing' || !TOKEN.test(String(a.token))) continue;
    const file = path.join(dir, `${a.token}.json`);
    if (!fs.existsSync(file)) continue;
    try { drafts[a.token] = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { drafts[a.token] = null; } // null: reported as an unusable draft
  }
  return drafts;
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, now = Date.now } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: propose.js --plan <plan.json> [--drafts-dir DIR] [--config P] [--ledger-dir D] [--tier action=tier ...] [--dry-run]\n');
      return argv.length ? 0 : 2;
    }
    const opts = parseFlags(argv, FLAGS);
    if (!opts.plan) throw usage('--plan <plan.json> is required');
    const plan = readJson(opts.plan, { unwrap: true });
    if (!plan || typeof plan.runId !== 'string' || !Array.isArray(plan.actions)) throw usage(`${opts.plan} is not a plan (scripts/triage/plan.js writes one)`);
    const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
    if (!led) throw usage('proposals live in the run ledger: add a `ledger` block to qa-config.json or pass --ledger-dir');
    const tiers = resolve({ config: autonomyConfig({ configPath: opts.config, env }), tierFlags: parseTierFlags(opts.tier), dryRun: opts.dryRun === true });
    const data = propose({ report: opts.report === true, plan, ledger: led.ledger, tiers, drafts: readDrafts(opts.draftsDir, plan.actions), now });
    out({ ok: true, data });
    return 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`propose.js: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message } });
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { main, FLAGS, readDrafts };
