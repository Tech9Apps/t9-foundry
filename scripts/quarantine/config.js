'use strict';

// The `triage.quarantine` block of qa-config.json (schema: qa-config.schema.json; design: docs/phase-5-design.md, "Part 1: quarantine"). The block being ABSENT
// means the quarantine policy does not run at all (decision 5: a project that does not opt in sees no change); being present, even as `{}`, turns it on with
// the conservative numbers the owner chose (decision 12). Whether a proposal is then only written down or acted on is the `quarantine` tier, not this block.
const path = require('node:path');
const { usage } = require('../lib/cli');

const DEFAULTS = { file: 'qa-quarantine.json', readFrom: null, minRate: 0.3, minRuns: 20, maxFraction: 0.05, maxTests: 3, consistentFailRuns: 3, cleanRuns: 20 };
// [min, max] for each whole-number setting; a test holds the schema to this table.
const LIMITS = { minRuns: [2, 200], maxTests: [1, 50], consistentFailRuns: [2, 20], cleanRuns: [1, 200] };
const READ_FROM = ['base', 'worktree'];
const MAX_FILE_LENGTH = 200;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const isFraction = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1;

// A repository-relative path that stays inside the repository, is not in the run ledger, and names a .json file. The file is committed, and a person reviews it
// in a pull request, so it must not be able to point at the ledger (a cache that CI evicts) or at somewhere outside the checkout.
function isSafeFile(f) {
  if (typeof f !== 'string' || f.length === 0 || f.length > MAX_FILE_LENGTH || f.includes('\u0000') || f.includes('\\')) return false;
  if (path.posix.isAbsolute(f) || /^[A-Za-z]:/.test(f) || !f.endsWith('.json')) return false;
  if (f.split('/').includes('..')) return false; // any .. segment, however it would normalise: the schema's pattern says the same
  const first = path.posix.normalize(f).split('/')[0].toLowerCase(); // case-insensitive: a Mac or Windows checkout does not tell .git from .GIT
  return first !== '.qa-ledger' && first !== '.git';
}

// null when the block is absent; otherwise every key, the configured value or the default. `readFrom` stays null when unset: its default depends on the kind of run.
function validate(block, where) {
  if (block === undefined) return null;
  if (!isObject(block)) throw usage(`${where}: "triage.quarantine" must be an object`);
  for (const k of Object.keys(block)) if (!Object.hasOwn(DEFAULTS, k)) throw usage(`${where}: unknown key "triage.quarantine.${k}" (known: ${Object.keys(DEFAULTS).join(', ')})`);
  if (block.file !== undefined && !isSafeFile(block.file)) throw usage(`${where}: "triage.quarantine.file" must be a relative path to a .json file inside the repository (not in .qa-ledger or .git)`);
  if (block.readFrom !== undefined && !READ_FROM.includes(block.readFrom)) throw usage(`${where}: "triage.quarantine.readFrom" must be one of ${READ_FROM.join(', ')}`);
  for (const k of ['minRate', 'maxFraction']) if (block[k] !== undefined && !isFraction(block[k])) throw usage(`${where}: "triage.quarantine.${k}" must be a number above 0 and at most 1`);
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) if (block[k] !== undefined && !isInt(block[k], lo, hi)) throw usage(`${where}: "triage.quarantine.${k}" must be a whole number from ${lo} to ${hi}`);
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = block[k] === undefined ? DEFAULTS[k] : block[k];
  return out;
}

// The kinds of run (the launcher's own). A kind that is not one of these is refused where it is given, because anything but "pr" reads the working tree.
const RUN_KINDS = ['pr', 'nightly', 'ticket'];
function runKindArg(v, flag) {
  if (!RUN_KINDS.includes(v)) throw usage(`${flag} must be one of ${RUN_KINDS.join(', ')}`);
  return v;
}

// Where a run reads the list from: a pull request run ALWAYS reads it from the BASE branch (otherwise a change could quarantine its own failing tests in the very pull
// request that breaks them, and it could not be allowed to switch that off in its own qa-config.json either); every other kind reads its working tree unless the project
// says base.
function resolveReadFrom(config, kind) {
  if (kind === 'pr') return 'base';
  return config.readFrom || 'worktree';
}

module.exports = { validate, resolveReadFrom, isSafeFile, runKindArg, RUN_KINDS, DEFAULTS, LIMITS, READ_FROM };
