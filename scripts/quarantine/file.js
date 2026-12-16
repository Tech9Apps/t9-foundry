'use strict';

// The quarantine file, `qa-quarantine.json` (design: docs/phase-5-design.md, "Where the list lives"). It is committed and changed only by a pull request, so:
//   - it is written the same way every time (sorted, two-space JSON, a trailing newline): a rewrite with no real change is no diff;
//   - it is read strictly: an unreadable or invalid file is an ERROR, never an empty list, because "the policy could not be read" must not look like "there is
//     no policy" (decision 4, fail closed); a missing file is the one empty case;
//   - it is never read or written through a symbolic link.
// Pure helpers (`parse`, `serialize`, `applyChanges`, `normalizeSpec`, `keyOf`) sit beside the two that touch the disk (`read`, `write`).
const fs = require('node:fs');
const path = require('node:path');
const { usage } = require('../lib/cli');

const VERSION = 1;
const MAX_ENTRIES = 1000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TEXT = 500;
const ENTRY_KEYS = ['spec', 'name', 'since', 'reason', 'evidence', 'by'];
const EVIDENCE_KEYS = ['runs', 'flips', 'rate', 'window'];
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// A spec path as the runner gave it, made comparable: forward slashes, no leading ./, no .. or // inside, and repository-relative when it lies under `root`.
// A path outside the root (or one that climbs out of it) keeps its full form, so it can never collide with a repository path.
function normalizeSpec(spec, root) {
  if (typeof spec !== 'string' || spec === '') return '';
  const p = path.posix.normalize(spec.replace(/\\/g, '/'));
  if (!root || !path.posix.isAbsolute(p)) return p;
  const rel = path.posix.relative(path.posix.normalize(root.replace(/\\/g, '/')), p);
  return rel === '' || rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel) ? p : rel;
}

// The identity of a test: its spec plus its name, so one title in another file is another test. A NUL cannot occur in either.
const keyOf = (t) => `${t.spec}\u0000${t.name}`;

function checkText(v, what, where, { max = MAX_TEXT } = {}) {
  if (typeof v !== 'string' || v.length === 0) throw usage(`${where}: ${what} must be a non-empty string`);
  if (v.length > max) throw usage(`${where}: ${what} is longer than ${max} characters`);
  if (CONTROL.test(v)) throw usage(`${where}: ${what} must not contain control characters`);
}

function checkEntry(e, i, where) {
  const at = `entry ${i + 1}`;
  if (!isObject(e)) throw usage(`${where}: ${at} must be an object`);
  for (const k of Object.keys(e)) if (!ENTRY_KEYS.includes(k)) throw usage(`${where}: ${at} has an unknown field "${k}"`);
  checkText(e.spec, `${at} "spec"`, where);
  // one plain spelling, so what the policy proposes always matches what the file holds (the policy compares repository-relative, normalised paths)
  if (normalizeSpec(e.spec) !== e.spec || path.posix.isAbsolute(e.spec) || e.spec === '..' || e.spec.startsWith('../')) throw usage(`${where}: ${at} "spec" must be repository-relative and written plainly (e2e/a.spec.ts, not ./e2e/a.spec.ts, an absolute path, backslashes, // or ..)`);
  checkText(e.name, `${at} "name"`, where);
  checkText(e.reason, `${at} "reason"`, where);
  checkText(e.by, `${at} "by"`, where, { max: 100 });
  if (typeof e.since !== 'string' || !ISO_TS.test(e.since) || !Number.isFinite(Date.parse(e.since))) throw usage(`${where}: ${at} "since" must be an ISO 8601 UTC time`);
  const ev = e.evidence;
  if (!isObject(ev)) throw usage(`${where}: ${at} "evidence" must be an object`);
  for (const k of Object.keys(ev)) if (!EVIDENCE_KEYS.includes(k)) throw usage(`${where}: ${at} "evidence" has an unknown field "${k}"`);
  for (const k of EVIDENCE_KEYS) if (typeof ev[k] !== 'number' || !Number.isFinite(ev[k]) || ev[k] < 0) throw usage(`${where}: ${at} "evidence.${k}" must be a number, 0 or more`);
  if (ev.flips > ev.runs || ev.rate > 1) throw usage(`${where}: ${at} "evidence" is impossible (more flips than runs, or a rate above 1)`);
}

function checkEntries(entries, where) {
  if (!Array.isArray(entries)) throw usage(`${where}: "tests" must be a list`);
  if (entries.length > MAX_ENTRIES) throw usage(`${where}: more than ${MAX_ENTRIES} entries is not a quarantine list`);
  const seen = new Set();
  entries.forEach((e, i) => {
    checkEntry(e, i, where);
    const k = keyOf({ spec: normalizeSpec(e.spec), name: e.name });
    if (seen.has(k)) throw usage(`${where}: "${e.name}" in ${e.spec} is listed twice`);
    seen.add(k);
  });
  return entries;
}

// The entries of a file's text. `where` names the file in every message.
function parse(text, where = 'qa-quarantine.json') {
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw usage(`${where}: not valid JSON (${e.message})`); }
  if (!isObject(doc)) throw usage(`${where}: must be a JSON object with "version" and "tests"`);
  for (const k of Object.keys(doc)) if (k !== 'version' && k !== 'tests') throw usage(`${where}: unknown key "${k}"`);
  if (doc.version !== VERSION) throw usage(`${where}: "version" must be ${VERSION}`);
  return checkEntries(doc.tests, where).map((e) => ({ spec: e.spec, name: e.name, since: e.since, reason: e.reason, evidence: { ...Object.fromEntries(EVIDENCE_KEYS.map((k) => [k, e.evidence[k]])) }, by: e.by }));
}

const order = (a, b) => (a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// The file's text for a list: sorted by spec then name, so the same list is always the same bytes.
function serialize(entries) {
  const sorted = [...entries].sort(order).map((e) => ({ spec: e.spec, name: e.name, since: e.since, reason: e.reason, evidence: Object.fromEntries(EVIDENCE_KEYS.map((k) => [k, e.evidence[k]])), by: e.by }));
  return `${JSON.stringify({ version: VERSION, tests: sorted }, null, 2)}\n`;
}

function refuseLink(file) {
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') throw usage(`${file}: cannot be read (${e.code || e.message})`); }
  if (st && st.isSymbolicLink()) throw usage(`${file}: is a symbolic link, which is not read or written (the list must be a real file in the repository)`);
  return st;
}

// { present, entries }. A missing file is { present: false, entries: [] }; anything else that is wrong is a thrown usage error.
function read(file) {
  const st = refuseLink(file);
  if (!st) return { present: false, entries: [] };
  if (!st.isFile()) throw usage(`${file}: is not a file`);
  if (st.size > MAX_FILE_BYTES) throw usage(`${file}: too large to be a quarantine list (over ${MAX_FILE_BYTES} bytes)`);
  return { present: true, entries: parse(fs.readFileSync(file, 'utf8'), file) };
}

// Writes the list (validated first: a list that would not read back is never written) through a temporary file in the same folder and a rename, so a reader never
// sees half a file. Creates the folder. Refuses a symbolic link at the target.
function write(file, entries) {
  checkEntries(entries, file);
  if (refuseLink(file)) read(file); // an existing file must already be a quarantine list: "file" in the config could name package.json, and this must never overwrite it
  const text = serialize(entries);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the temporary file is already gone */ }
    throw e;
  }
}

// The list after `changes` (what policy.propose returns): an add becomes an entry written by the policy, a lift or a resurface takes one out. Pure, idempotent
// (a change that is already in effect is skipped and says so), and an unknown kind of change is an error because it would silently do nothing.
function applyChanges(entries, changes, { now = Date.now, by = 'policy' } = {}) {
  const out = entries.map((e) => ({ ...e, evidence: { ...e.evidence } }));
  const applied = [];
  const skipped = [];
  for (const c of changes) {
    if (!['add', 'lift', 'resurface'].includes(c.change)) throw usage(`unknown quarantine change "${c.change}" (known: add, lift, resurface)`);
    const same = (t) => keyOf({ spec: normalizeSpec(t.spec), name: t.name }); // however an entry's spec was spelled
    const key = same(c);
    const at = out.findIndex((e) => same(e) === key);
    if (c.change === 'add') {
      if (at !== -1) { skipped.push({ ...c, why: 'already quarantined' }); continue; }
      const ev = c.evidence;
      out.push({ spec: c.spec, name: c.name, since: new Date(now()).toISOString(), reason: `flaky: ${ev.flips} flips in ${ev.runs} runs (rate ${ev.rate})`, evidence: { runs: ev.runs, flips: ev.flips, rate: ev.rate, window: ev.window }, by });
      applied.push(c);
    } else {
      if (at === -1) { skipped.push({ ...c, why: 'not quarantined' }); continue; }
      out.splice(at, 1);
      applied.push(c);
    }
  }
  return { entries: out.sort(order), applied, skipped };
}

// What the list holds, as one comparable value: the hash of its canonical text. A proposal records the hash of the list it was computed against, and apply.js refuses when the list on the branch it starts from has a different one.
const listHash = (entries) => require('node:crypto').createHash('sha256').update(serialize(entries)).digest('hex');

module.exports = { listHash, read, write, serialize, parse, applyChanges, normalizeSpec, keyOf, VERSION, MAX_ENTRIES, MAX_FILE_BYTES };
