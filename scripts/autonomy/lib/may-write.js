'use strict';

// May this process write to a remote? The tier gate (hooks/lib/tier-guard.js) answers that for a Bash command, but it cannot see inside a script it has
// allowed. A script that writes (act.js, publish-heal.js) therefore asks the same questions itself, in the same order and with the same answers:
//   1. the kill switch (QA_KILL=1, or a .qa-halt file next to qa-config.json), looked at again at every write so a halt that appears mid-run stops the next one;
//   2. the inline boundary (QA_CONTEXT_MODE): a run whose context was resolved without a qa-config.json may not write anything;
//   3. the tier of the action (config, tightened by --tier / QA_TIERS, and by dry-run / QA_DRY_RUN): only `auto` writes.
// `check(actions)` never throws; it says { ok, code, reason, tier, source? }. Building the guard throws when the tiers cannot be read (no config, a bad block, a
// flag or QA_TIERS that would loosen a tier): the script then does not start, which is failing closed.

const fs = require('fs');
const { findConfig } = require('../../tracker/lib/connect');
const { codedError } = require('../../lib/cli');
const { autonomyConfig, parseTierFlags, resolve, looseness } = require('./tiers');
const { haltSource, dryRunOn } = require('../../../hooks/lib/tier-guard');

const stricter = (a, b) => (looseness(a) <= looseness(b) ? a : b);
const strictest = (list) => list.reduce(stricter, 'auto');

function writeGuard({ env = process.env, configPath, tierFlags = {}, dryRun = false, cwd = process.cwd() } = {}) {
  const file = findConfig(configPath, env);
  if (!file || !fs.existsSync(file)) throw codedError('NO_CONFIG', 'qa-config.json was not found, so the tiers cannot be read: nothing is written');
  const config = autonomyConfig({ configPath: file, env: {} });
  const fromEnv = env.QA_TIERS ? parseTierFlags(env.QA_TIERS.split(',').map((s) => s.trim()).filter(Boolean)) : {};
  const flags = { ...fromEnv };
  for (const [action, tier] of Object.entries(tierFlags)) flags[action] = Object.hasOwn(flags, action) ? stricter(flags[action], tier) : tier;
  const tiers = resolve({ config, tierFlags: flags, dryRun: dryRun === true || dryRunOn(env.QA_DRY_RUN) });

  // `approved`: a person approved a proposal for this very action (approve.js), which is the authority a `propose` tier waits for. It never reaches `off`, the kill switch or the inline boundary.
  function check(actions, { approved = false } = {}) {
    // `cwd` says where the work happens (approve.js --cwd); a .qa-halt where the command itself runs counts too, so naming another directory cannot hide one
    const at = (dir) => haltSource({ env, configFile: file, projectDir: env.CLAUDE_PROJECT_DIR || '', cwd: dir });
    const halted = at(cwd) || at(process.cwd());
    if (halted) return { ok: false, code: 'HALTED', source: halted.source, reason: `the kill switch is on (${halted.where}): autonomous writes are stopped` };
    const mode = env.QA_CONTEXT_MODE || 'config';
    if (mode !== 'config') {
      return { ok: false, code: mode === 'inline' ? 'INLINE_CONTEXT' : 'BAD_CONTEXT_MODE', reason: mode === 'inline'
        ? 'this run\'s context was resolved inline (no qa-config.json production patterns), so it may draft manual tests and nothing else'
        : `QA_CONTEXT_MODE=${JSON.stringify(mode)} is not a mode the harness knows` };
    }
    const tier = strictest(actions.map((a) => tiers.actions[a].effective));
    if (tier !== 'auto' && !(approved && tier === 'propose')) return { ok: false, code: `TIER_${tier.toUpperCase()}`, tier, reason: `the tier is ${tier}, and only auto writes` };
    return { ok: true, tier };
  }
  // flags and dryRun are what a launcher hands on to the scripts it starts (QA_TIERS, QA_DRY_RUN), so they resolve to the same tiers it did
  return { file, tiers, check, flags, dryRun: dryRun === true || dryRunOn(env.QA_DRY_RUN) };
}

module.exports = { writeGuard, strictest };
