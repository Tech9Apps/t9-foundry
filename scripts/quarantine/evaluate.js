#!/usr/bin/env node
'use strict';

// Runs the quarantine policy against the run ledger and says what it would change (design: docs/phase-5-design.md, "The policy" and "How a change is applied").
//
//   node scripts/quarantine/evaluate.js --run-id ID [--kind nightly|ticket|pr] [--quarantine-base REF] [--cwd D] [--config P] [--ledger-dir D] [--tier action=tier ...] [--dry-run]
//
// It reads the per-test history from the ledger and the current list (a pull request run reads it from the base, as the run itself did), and records one `quarantine.proposed`
// record per change in this run, with the numbers that justified it. What happens next is the `quarantine` tier's:
//   off      the policy is not run; nothing is recorded
//   propose  the changes are also written as ONE proposal (<ledger>/proposals/<run>/quarantine.json) for a person to approve with approve.js
//   auto     the records are all there is: the launcher then runs apply.js and publish-heal.js
// It does not run at all without a `triage.quarantine` block in qa-config.json. It writes nothing outside the ledger.
// Output: { ok, data: { status: off | disabled | evaluated, tier, source, changes[], held[], progress[], unseen[], cap, listHash, proposal? } }. Exit 0 = done, 1 = failed, 2 = usage.

const path = require('path');
const { usage, jsonPrinter, parseFlags } = require('../lib/cli');
const { isValidRunId } = require('../lib/ids');
const { enabledLedger } = require('../ledger/lib/enable');
const { testHistory } = require('../ledger/lib/views');
const { parseTierFlags } = require('../autonomy/lib/tiers');
const { writeGuard } = require('../autonomy/lib/may-write');
const { proposeQuarantine } = require('../autonomy/lib/quarantine-proposals');
const { propose } = require('./policy');
const { loadList } = require('./load');
const { normalizeSpec, listHash } = require('./file');
const { runKindArg } = require('./config');
const { quarantineSettings } = require('./settings');

const FLAGS = {
  '--run-id': { key: 'runId' },
  '--kind': { key: 'kind', parse: runKindArg },
  '--quarantine-base': { key: 'quarantineBase' },
  '--cwd': { key: 'cwd' },
  '--config': { key: 'config' },
  '--ledger-dir': { key: 'ledgerDir' },
  '--tier': { key: 'tier', list: true },
  '--dry-run': { key: 'dryRun', set: true },
};

// The policy's answer for this ledger and this list, as plain data (nothing is written). `root` is where the run started: spec paths compare relative to it.
function evaluate({ ledger, config, kind, root, base, git }) {
  const list = loadList({ config, kind, root, base, git });
  const history = testHistory(ledger, { normalize: (s) => normalizeSpec(s, root) });
  const result = propose({ history, entries: list.entries, config, root });
  return { source: list.source, present: list.present, listHash: listHash(list.entries), ...result };
}

const tierOf = (guard) => guard.tiers.actions.quarantine.effective;

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, now = Date.now, git } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: evaluate.js --run-id ID [--kind nightly|ticket|pr] [--quarantine-base REF] [--cwd D] [--config P] [--ledger-dir D] [--tier action=tier ...] [--dry-run]\n');
      return argv.length ? 0 : 2;
    }
    const opts = parseFlags(argv, FLAGS);
    if (!opts.runId || !isValidRunId(opts.runId)) throw usage('--run-id <this run> is required');
    const cwd = path.resolve(opts.cwd || process.cwd());
    const { config } = quarantineSettings({ configPath: opts.config, env });
    if (!config) { out({ ok: true, data: { status: 'disabled', reason: 'no `triage.quarantine` block in qa-config.json: the policy is not on' } }); return 0; }
    const guard = writeGuard({ env, configPath: opts.config, tierFlags: parseTierFlags(opts.tier), dryRun: opts.dryRun === true, cwd });
    const tier = tierOf(guard);
    if (tier === 'off') { out({ ok: true, data: { status: 'off', tier, reason: 'the quarantine tier is off: the policy was not run' } }); return 0; }
    const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
    if (!led) throw usage('the policy reads the run ledger: add a `ledger` block to qa-config.json or pass --ledger-dir');
    const r = evaluate({ ledger: led.ledger, config, kind: opts.kind || 'nightly', root: cwd, base: opts.quarantineBase, git });
    for (const c of r.changes) led.ledger.record(opts.runId, 'quarantine.proposed', { change: c.change, spec: c.spec, name: c.name, runs: c.evidence.runs, flips: c.evidence.flips, rate: c.evidence.rate, window: c.evidence.window });
    const proposal = tier === 'propose' ? proposeQuarantine({ ledger: led.ledger, runId: opts.runId, changes: r.changes, held: r.held, listHash: r.listHash, now }) : undefined;
    out({ ok: true, data: { status: 'evaluated', tier, source: r.source, changes: r.changes, held: r.held, progress: r.status, unseen: r.unseen, cap: r.cap, listHash: r.listHash, ...(proposal ? { proposal } : {}) } });
    return 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`evaluate.js: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message } });
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { evaluate, main, FLAGS };
