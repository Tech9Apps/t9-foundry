'use strict';

// The `autonomy` block of qa-config.json (schema: qa-config.schema.json; design: docs/phase-4-design.md, "Tiers and configuration"). One tier per action:
//   off      never
//   propose  write what would be done to the ledger's proposals and wait for approval; nothing remote happens
//   auto     do it, then audit it
// An absent block or an absent action is `propose`: never `auto`, and never `off` by the accident of leaving it out. A command-line flag or --dry-run may
// TIGHTEN what the project set and never loosen it, as the Phase 3 budget flags do. This file only decides; the gate (slice 2) and the executors
// (slice 4) act on what it decides, and the kill switch, which beats everything here, is the gate's.
const { findConfig } = require('../../tracker/lib/connect');
const { usage, readJson } = require('../../lib/cli');

// The six things an unattended run can do that reach beyond the working tree. The order is the design's, and the order of the result. `quarantine` is Phase 5
// (docs/phase-5-design.md, decision 13): changing the committed list of discounted tests, by pull request. It does nothing without a `triage.quarantine` block.
const ACTIONS = ['draftTests', 'postTests', 'postResults', 'fileBug', 'healTests', 'quarantine'];
// From tightest to loosest: a tier's place in this list is how loose it is.
const TIERS = ['off', 'propose', 'auto'];
const DEFAULT_TIER = 'propose';
const KNOWN = ['dryRun', 'actions'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isAction = (a) => ACTIONS.includes(a);
const isTier = (t) => typeof t === 'string' && TIERS.includes(t);

function looseness(tier) {
  const n = TIERS.indexOf(tier);
  if (n === -1) throw new Error(`not a tier: ${JSON.stringify(tier)} (the tiers are ${TIERS.join(', ')})`);
  return n;
}

function validate(block, where) {
  const b = block === undefined ? {} : block;
  if (!isObject(b)) throw usage(`${where}: "autonomy" must be an object`);
  for (const k of Object.keys(b)) if (!KNOWN.includes(k)) throw usage(`${where}: unknown key "autonomy.${k}" (known: ${KNOWN.join(', ')})`);
  if (b.dryRun !== undefined && typeof b.dryRun !== 'boolean') throw usage(`${where}: "autonomy.dryRun" must be true or false`);
  if (b.actions !== undefined) {
    if (!isObject(b.actions)) throw usage(`${where}: "autonomy.actions" must be an object`);
    for (const a of Object.keys(b.actions)) {
      if (!isAction(a)) throw usage(`${where}: unknown action "autonomy.actions.${a}" (known: ${ACTIONS.join(', ')})`);
      if (!isTier(b.actions[a])) throw usage(`${where}: "autonomy.actions.${a}" must be one of ${TIERS.join(', ')}`);
    }
  }
  return b;
}

// { file, present, dryRun, actions, explicit }. `actions` has all six, the configured tier or `propose`; `explicit` says which the project actually wrote.
// A config that cannot be read is "no autonomy block" (the other loaders report it, as they always did); a malformed block is a usage error naming the key.
function autonomyConfig({ configPath, env = process.env } = {}) {
  const file = findConfig(configPath, env);
  let raw;
  if (file) {
    let doc;
    try { doc = readJson(file, { fail: usage }); } catch { doc = undefined; }
    raw = isObject(doc) ? doc.autonomy : undefined;
  }
  const b = validate(raw, file || 'qa-config.json');
  const written = b.actions === undefined ? {} : b.actions;
  const actions = {};
  const explicit = {};
  for (const a of ACTIONS) { explicit[a] = Object.hasOwn(written, a); actions[a] = explicit[a] ? written[a] : DEFAULT_TIER; }
  return { file: file || null, present: raw !== undefined, dryRun: b.dryRun === true, actions, explicit };
}

// `--tier action=tier` flags, as a list of "action=tier" strings, to { action: tier }. One per action: two for the same action is a contradiction, not a choice.
function parseTierFlags(list) {
  const out = {};
  for (const item of list === undefined ? [] : list) {
    const at = typeof item === 'string' ? item.indexOf('=') : -1;
    if (at < 1) throw usage(`--tier takes action=tier (for example fileBug=off), not ${JSON.stringify(item)}`);
    const action = item.slice(0, at);
    const tier = item.slice(at + 1);
    if (!isAction(action)) throw usage(`--tier: unknown action ${JSON.stringify(action)} (known: ${ACTIONS.join(', ')})`);
    if (!isTier(tier)) throw usage(`--tier ${action}: ${JSON.stringify(tier)} is not a tier (the tiers are ${TIERS.join(', ')})`);
    if (Object.hasOwn(out, action)) throw usage(`--tier ${action} was given twice`);
    out[action] = tier;
  }
  return out;
}

// Resolution order: a flag (tightening only) over the config over the `propose` default; then dry-run, which turns `auto` into `propose` for the run.
// Returns { dryRun, actions: { <action>: { configured, flagged, tier, effective } } }:
//   configured  what the project set (the default when it set nothing)
//   flagged     what a --tier flag asked for, or null
//   tier        after the flag: what this run was asked to be allowed
//   effective   after dry-run: what the gate must enforce
function resolve({ config, tierFlags = {}, dryRun = false } = {}) {
  const dry = config.dryRun === true || dryRun === true; // the flag can turn dry-run on and never off
  const actions = {};
  for (const a of ACTIONS) {
    const configured = config.actions[a];
    const flagged = Object.hasOwn(tierFlags, a) ? tierFlags[a] : null;
    if (flagged !== null && looseness(flagged) > looseness(configured)) {
      throw usage(`--tier ${a}=${flagged} would loosen the ${config.explicit[a] ? 'configured' : 'default'} tier "${configured}" for ${a}: a flag may only tighten`);
    }
    const tier = flagged === null ? configured : flagged;
    actions[a] = { configured, flagged, tier, effective: dry && tier === 'auto' ? 'propose' : tier };
  }
  return { dryRun: dry, actions };
}

module.exports = { autonomyConfig, validate, parseTierFlags, resolve, looseness, ACTIONS, TIERS, DEFAULT_TIER, KNOWN };
