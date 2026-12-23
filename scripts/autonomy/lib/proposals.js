'use strict';

// Proposals (Phase 4, slice 3). At the `propose` tier a run does not write to the tracker: it records what it WOULD write, in
// <ledger>/proposals/<runId>/<n>.json, and a person runs scripts/autonomy/approve.js to do it.
//
// Who may trust what. The model drafts (the text of a bug); code acts. So the proposal FILE is a convenience for the person reading it, and the
// AUDIT RECORD is what approve.js believes: propose.js writes a `proposal` record (plan hash, input hash, key, expiry) into audit.jsonl, a file the
// tiers' gate keeps the model's own tools away from. approve.js does nothing for a file with no matching record (FORGED), for an input that no longer
// hashes to the recorded one (TAMPERED), or past the recorded expiry (EXPIRED). The write itself goes through runOnce, with the plan's own idempotency
// key, so approving twice, or retrying after a failure, writes once.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { validate } = require('../../tracker/lib/contract');
const { runOnce } = require('../../tracker/lib/once');
const { run } = require('../../tracker/adapters');
const { stemOf } = require('../../ledger/lib/ledger');
const { writeJson, codedError } = require('../../lib/cli');
const { looseness } = require('./tiers');

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const VERSION = 1;
const MAX_FILE_BYTES = 1024 * 1024; // a proposal is a few lines of text; anything bigger is not one

// The plan steps that write to the tracker, the adapter operation each becomes, and the tiers that must all allow it. A comment is both a results
// post and a comment on a filed bug, so the stricter of the two governs (the same rule the gate applies to `cli.js comment`).
// `post-report` is the run summary on its ticket (docs/phase-6-design.md). The launcher writes that one-step plan itself, after report.js.
const STEP_OP = { 'file-bug': 'create-bug', 'file-regression': 'create-bug', 'comment-existing': 'comment', 'post-report': 'comment' };
const STEP_ACTIONS = { 'file-bug': ['fileBug'], 'file-regression': ['fileBug'], 'comment-existing': ['postResults', 'fileBug'], 'post-report': ['postResults'] };
// Proposals are numbered by position in a plan. The summary is proposed after the triage plan, from a plan of its own, so it has a number no triage plan reaches.
const REPORT_N = 999999;
// A ticket's test cases (docs/phase-6-design.md, Part B) are proposed one each, not from a triage plan: their own range of numbers, which no plan reaches.
const CASE_BASE = 900000;

const own = (table, key) => (typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined); // a plan step named "constructor" is not a step
const usageError = (message) => Object.assign(codedError('USAGE', message), { isUsage: true });
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const inputHashOf = (op, key, input) => (input === null || input === undefined ? null : sha(canonical({ op, key, input })));
const planHashOf = (plan) => sha(canonical(plan));

function checkRunId(runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(runId) || runId === '.' || runId === '..') throw usageError(`run id ${JSON.stringify(String(runId).slice(0, 40))} is not one this harness makes (letters, digits, ".", "_", "-")`);
  return runId;
}
function checkN(n) {
  const s = String(n);
  if (!/^[1-9][0-9]{0,5}$/.test(s)) throw usageError(`proposal number ${JSON.stringify(s.slice(0, 20))} is not a positive whole number`);
  return Number(s);
}

const proposalsDir = (ledger, runId) => path.join(ledger.dir, 'proposals', stemOf(runId));
const fileFor = (ledger, runId, n) => path.join(proposalsDir(ledger, runId), `${n}.json`);

function readProposal(ledger, runId, n) {
  const file = fileFor(ledger, runId, n);
  let text;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) throw codedError('NOT_FOUND', `${file} is not a proposal file`);
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'NOT_FOUND') throw e;
    throw codedError('NOT_FOUND', `no proposal ${n} for run ${runId} (looked for ${file})`);
  }
  try {
    const doc = JSON.parse(text);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('not an object');
    return doc;
  } catch (e) {
    throw codedError('FORGED', `proposal ${n} of run ${runId} is not readable JSON (${e.message})`);
  }
}

// What the tracker will be asked to do. A comment's input is the plan's own, complete. A bug's text is drafted by the model, so it comes from a
// draft (keyed by the fingerprint token); with none, or an invalid one, the proposal records that and approve refuses until there is a good one.
function inputFor(action, drafts) {
  if (own(STEP_OP, action.step) === 'comment') {
    try { return { input: validate('comment', action.commentInput) }; } catch (e) { return { input: null, draftProblem: `the plan's comment input is not valid: ${e.message}` }; }
  }
  const draft = drafts && Object.hasOwn(drafts, action.token) ? drafts[action.token] : undefined;
  if (draft === undefined) return { input: null, draftProblem: 'no draft: the bug text has not been written yet' };
  try {
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('a draft is a JSON object with a title and a body');
    const foreign = [draft.title, draft.body, ...(Array.isArray(draft.labels) ? draft.labels : [])].filter((t) => typeof t === 'string')
      .some((t) => /qa-harness-key:|qa-key-/.test(t) || [...t.matchAll(/qa-harness-fingerprint:\s*(\S+)/g)].some((m) => m[1] !== action.token));
    if (foreign) throw new Error('a draft may not carry an idempotency marker or tag, or another failure\'s fingerprint: the harness adds its own');
    const body = typeof draft.body === 'string' && action.marker && !draft.body.includes(action.marker) ? `${draft.body}\n\n${action.marker}` : draft.body;
    return { input: validate('create-bug', { ...draft, body, idempotencyKey: action.idempotencyKey }) };
  } catch (e) {
    return { input: null, draftProblem: `the draft was refused by the tracker contract: ${e.message}` };
  }
}

const strictest = (list) => list.reduce((worst, t) => (looseness(t) < looseness(worst) ? t : worst), 'auto');

// A step an exploratory session produced (`origin: "exploratory"`, set by scripts/explore/verdicts.js) is at most PROPOSED, whatever tier the project configured: its cap is a property of where it
// came from (docs/phase-5-design.md). `off` stays off. Any other step is untouched.
const capTier = (action, tier) => (action && typeof action === 'object' && action.origin === 'exploratory' ? strictest([tier, 'propose']) : tier);

function propose({ plan, ledger, tiers, drafts = {}, report = false, now = Date.now, ttlMs = TTL_MS }) {
  const runId = checkRunId(plan.runId);
  // the whole plan is read before anything is written: a bad step must not leave half of the proposals behind
  if (!Array.isArray(plan.actions) || plan.actions.some((a) => !a || typeof a !== 'object' || Array.isArray(a) || typeof a.step !== 'string')) throw usageError('the plan has an action that is not an object with a step');
  const planHash = planHashOf(plan);
  const decided = new Map(); // n -> the decision a person already made: the content of that proposal is not rewritten after it
  for (const e of ledger.readAudit().events) if (e.type === 'approval' && e.runId === runId) decided.set(e.n, e.decision);
  const written = [];
  const skipped = [];
  let n = 0;
  for (const action of plan.actions) {
    const op = own(STEP_OP, action.step);
    if (!op) continue; // a step that writes nothing to the tracker (a flaky report, a propose, a dismissal) has nothing to propose
    if (action.step === 'post-report' && !report) { skipped.push({ step: action.step, reason: 'a summary is proposed only from the launcher\'s own plan' }); continue; }
    if (action.step !== 'post-report') n += 1;
    const number = action.step === 'post-report' ? REPORT_N : n;
    const tier = capTier(action, strictest(own(STEP_ACTIONS, action.step).map((a) => tiers.actions[a].effective)));
    const about = { n: number, step: action.step, token: action.token };
    if (tier !== 'propose') {
      skipped.push({ ...about, tier, reason: tier === 'off' ? 'its tier is off: nothing is proposed and nothing is done' : 'its tier is auto: act.js does it, a proposal would be a second way to make the same write' });
      continue;
    }
    if (decided.has(number)) { skipped.push({ ...about, tier, reason: `already ${decided.get(number)}: left as it is` }); continue; }
    let prior = null;
    try { prior = readProposal(ledger, runId, number); } catch { /* none yet */ }
    if (prior && prior.status && prior.status !== 'pending') {
      skipped.push({ ...about, tier, reason: `already ${prior.status}: left as it is` });
      continue;
    }
    const { input, draftProblem } = inputFor(action, drafts);
    const key = op === 'comment' ? action.commentInput && action.commentInput.idempotencyKey : action.idempotencyKey;
    if (typeof key !== 'string') { skipped.push({ ...about, tier, reason: 'the plan gives this action no idempotency key, so it cannot be done once' }); continue; }
    // `report-` keys are the summary's, and approve.js rechecks them differently: no other step may carry one
    if (action.step !== 'post-report' && key.startsWith('report-')) { skipped.push({ ...about, tier, reason: 'the key is one only a run summary may carry' }); continue; }
    const createdAt = new Date(now()).toISOString();
    const expiresAt = new Date(now() + ttlMs).toISOString();
    const inputHash = inputHashOf(op, key, input);
    // the record first: a file with no record is unusable, a record with no file is harmless
    ledger.audit(runId, 'proposal', { n: number, op, key, planHash, ...(inputHash ? { inputHash } : {}), expiresAt });
    const doc = {
      v: VERSION, runId, n: number, status: 'pending', createdAt, expiresAt, op, step: action.step, key, token: action.token, fingerprint: action.fingerprint,
      test: action.test, ...(action.origin === 'exploratory' ? { origin: 'exploratory' } : {}), planHash, ...(inputHash ? { inputHash } : {}), input, ...(draftProblem ? { draftProblem } : {}),
      ...(action.evidence ? { evidence: action.evidence } : {}), ...(action.existing ? { existing: action.existing } : {}),
    };
    writeJson(fileFor(ledger, runId, number), doc);
    written.push({ ...about, op, key, expiresAt, ready: input !== null, ...(inputHash ? { hash: inputHash.slice(0, 12) } : {}), ...(draftProblem ? { draftProblem } : {}) });
  }
  return { runId, planHash, written, skipped };
}

// One proposal per drafted test case. Written by scripts/autonomy/draft-tests.js, never from a plan: a triage plan lies in a folder the tests can write to.
function proposeCases({ ledger, runId, ticket, keyPrefix, cases, now = Date.now, ttlMs = TTL_MS }) {
  checkRunId(runId);
  // read and checked as a whole before anything is written
  const inputs = cases.map((c) => validate('create-test', { parentId: ticket, tcId: c.tcId, title: c.title, description: c.description, ...(c.priority ? { priority: c.priority } : {}), steps: c.steps, idempotencyKey: `${keyPrefix}${c.tcId}` }));
  const planHash = planHashOf(inputs);
  const written = [];
  inputs.forEach((input, i) => {
    const number = CASE_BASE + i + 1;
    const key = input.idempotencyKey;
    const createdAt = new Date(now()).toISOString();
    const expiresAt = new Date(now() + ttlMs).toISOString();
    const inputHash = inputHashOf('create-test', key, input);
    ledger.audit(runId, 'proposal', { n: number, op: 'create-test', key, planHash, inputHash, expiresAt });
    writeJson(fileFor(ledger, runId, number), { v: VERSION, runId, n: number, status: 'pending', createdAt, expiresAt, op: 'create-test', step: 'post-test', key, test: input.title, planHash, inputHash, input });
    written.push({ n: number, op: 'create-test', key, expiresAt, hash: inputHash.slice(0, 12) });
  });
  return { runId, planHash, written };
}

// Is a case of this ticket still waiting for a person? Read from the audit log: a proposal not rejected, not expired and (the caller looks at the ledger) not yet written.
function pendingCases(ledger, keyPrefix, now = Date.now) {
  const events = ledger.readAudit().events;
  const closed = new Set(events.filter((e) => e.type === 'approval' && e.decision !== 'approved').map((e) => `${e.runId}\u0000${e.n}`));
  return events.some((e) => e.type === 'proposal' && e.op === 'create-test' && String(e.key).startsWith(keyPrefix) && !closed.has(`${e.runId}\u0000${e.n}`) && now() <= Date.parse(e.expiresAt));
}

// The actions whose tiers govern a stored write: STEP_ACTIONS again, but read from the op and key the audit record holds, never from the proposal file's `step`,
// which nothing hashes. An op not listed here has no known tier, so it is not written.
function actionsFor(op, key) {
  if (op === 'create-bug') return ['fileBug'];
  if (op === 'create-test') return ['postTests'];
  if (op === 'comment') return String(key).startsWith('report-') ? ['postResults'] : ['postResults', 'fileBug'];
  return null;
}

// Is the world still what the plan saw? A comment needs its report to be open still; a new bug needs there to be no open report for the fingerprint
// now (someone may have filed it since: then the right move is a comment, which is a different proposal).
async function defaultRecheck(adapter, p) {
  // a run summary has no fingerprint to look for: what must still be true is that the ticket is there (this throws if it is not)
  // a test case has no fingerprint either: its ticket must still be there
  if (p.op === 'create-test') { await run(adapter, 'fetch', { id: p.input.parentId }); return { ok: true }; }
  if (p.op === 'comment' && String(p.key).startsWith('report-')) { await run(adapter, 'fetch', { id: p.input.id }); return { ok: true }; }
  const { items } = await run(adapter, 'search', { query: p.token, kind: 'bug', limit: 20 });
  if (p.op === 'comment') {
    const id = p.input.id;
    const hit = items.find((i) => String(i.id) === String(id));
    if (!hit) return { ok: false, reason: `report #${id} did not come back from a search for ${p.token}: it may be closed, deleted or not indexed yet. Run triage again` };
    if (!hit.open) return { ok: false, reason: `report #${id} has been closed since the plan was made` };
    return { ok: true };
  }
  for (const item of items.filter((i) => i.open)) {
    const ticket = await run(adapter, 'fetch', { id: item.id });
    if (String(ticket.description || '').includes(p.token)) return { ok: false, reason: `report #${item.id} with this fingerprint is open now: comment on it instead of filing another` };
  }
  return { ok: true };
}

const markFile = (ledger, runId, n, patch) => {
  const doc = readProposal(ledger, runId, n);
  writeJson(fileFor(ledger, runId, n), { ...doc, ...patch });
};

// A person's yes (or no) for one proposal. Everything that could make it unsafe is checked before the first remote call. The decision record is the one point
// where two people (or a reject and an approve) are told apart: it is written under a lock on the proposal, after looking again, and before the write, so a write
// with no record cannot happen and a rejected proposal cannot be written. `confirm` is the start of the input hash that propose.js printed: what the person
// approves is what they were shown, even if the file was replaced in between.
// A person's yes is what a `propose` tier waits for; it is not a way past `off`, the kill switch or the inline boundary. `mayWrite(actions)` answers that
// (writeGuard's check with `approved`), and without one nothing is written. A rejection writes nothing remote, so it needs none.
async function approve({ ledger, runId, n, adapter, reject = false, confirm, mayWrite, recheck = defaultRecheck, now = Date.now, by, warn = () => {} }) {
  checkRunId(runId);
  n = checkN(n);
  const p = readProposal(ledger, runId, n);
  const mine = ledger.readAudit().events.filter((e) => e.runId === runId && e.n === n);
  const sameInput = (e) => (e.inputHash || null) === (p.inputHash || null);
  const recorded = mine.filter((e) => e.type === 'proposal' && e.op === p.op && e.key === p.key && sameInput(e) && e.planHash === p.planHash).pop(); // the latest
  if (!recorded) throw codedError('FORGED', `proposal ${n} of run ${runId} has no matching record in the audit log: it was not written by propose.js, or it was changed. Nothing was done`);
  if (inputHashOf(p.op, p.key, p.input === undefined ? null : p.input) !== (recorded.inputHash || null)) throw codedError('TAMPERED', `proposal ${n} of run ${runId}: its input is not what propose.js recorded. Nothing was done`);

  // decisions about THIS content: one made about another input does not carry over
  const decisionsNow = () => ledger.readAudit().events.filter((e) => e.type === 'approval' && e.runId === runId && e.n === n && sameInput(e));
  const refusedBy = (list) => list.find((d) => d.decision === 'rejected' || d.decision === 'expired');
  const refused = refusedBy(decisionsNow());
  if (refused) throw codedError('ALREADY_HANDLED', `proposal ${n} of run ${runId} was ${refused.decision} already`);
  const approvedBefore = decisionsNow().some((d) => d.decision === 'approved');
  if (reject && approvedBefore) throw codedError('ALREADY_HANDLED', `proposal ${n} of run ${runId} was approved already`);
  if (!reject && approvedBefore && p.status === 'approved' && p.result) return { runId, n, status: 'approved', alreadyDone: true, result: p.result };

  const stamp = new Date(now()).toISOString();
  const decide = (decision) => ledger.audit(runId, 'approval', { n, decision, key: p.key, ...(recorded.inputHash ? { inputHash: recorded.inputHash } : {}), ...(by ? { by: String(by).slice(0, 80) } : {}) });
  // Under the lock, look again: if anyone decided meanwhile, theirs stands. Returns true when this call recorded the decision (or, for an approval, found one).
  const decideOnce = (decision) => ledger.withLock(`proposal-${stemOf(runId)}-${n}`, { runId }, () => {
    const seen = decisionsNow();
    const other = refusedBy(seen);
    if (other) throw codedError('ALREADY_HANDLED', `proposal ${n} of run ${runId} was ${other.decision} while this was being checked. Nothing was done`);
    if (decision === 'rejected' && seen.some((d) => d.decision === 'approved')) throw codedError('ALREADY_HANDLED', `proposal ${n} of run ${runId} was approved while this was being checked`);
    if (decision === 'approved' && seen.some((d) => d.decision === 'approved')) return; // an approval is already on record: the idempotency key guards the write
    decide(decision);
  });

  if (!approvedBefore && now() > Date.parse(recorded.expiresAt)) {
    decideOnce('expired');
    markFile(ledger, runId, n, { status: 'expired', decidedAt: stamp });
    throw codedError('EXPIRED', `proposal ${n} of run ${runId} expired at ${recorded.expiresAt}. Run triage again for a fresh one`);
  }
  if (reject) {
    decideOnce('rejected');
    markFile(ledger, runId, n, { status: 'rejected', decidedAt: stamp });
    return { runId, n, status: 'rejected' };
  }
  if (p.input === null || p.input === undefined) throw codedError('NO_INPUT', `proposal ${n} of run ${runId} has no input to run${p.draftProblem ? ` (${p.draftProblem})` : ''}. Write the draft, then propose again`);
  const want = String(confirm === undefined ? '' : confirm).toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(want) || !String(recorded.inputHash).startsWith(want)) {
    throw codedError('CONFIRM', `approving needs --confirm with the start of the input hash (at least 8 characters) that propose.js printed for this proposal (it is ${String(recorded.inputHash).slice(0, 12)}): what you approve is what you were shown. Nothing was done`);
  }

  const gate = (stopped = 'Nothing was written') => {
    const actions = actionsFor(recorded.op, recorded.key);
    const may = actions && typeof mayWrite === 'function' ? mayWrite(actions) : { ok: false, code: 'NO_GATE', reason: 'the tiers and the kill switch cannot be checked for this write' };
    if (!may.ok) throw codedError(may.code, `${may.reason}. ${stopped}`);
  };
  gate();
  if (!approvedBefore) {
    // A retry of an approval already given skips this: the report it would find is the one it wrote, and the idempotency key is what guards it.
    const check = await recheck(adapter, p);
    if (!check.ok) throw codedError('STALE', `proposal ${n} of run ${runId} is out of date: ${check.reason}. Nothing was done`);
    gate(); // the recheck takes a while: a halt that arrived during it stops the approval from being recorded as well as the write
    decideOnce('approved'); // an approval that cannot be recorded is not given: this throws, and nothing is written
  }
  const result = await runOnce(adapter, p.op, p.input, { ledger, runId, warn });
  // a test case is linked to its ticket after it exists. A link that fails leaves the proposal pending, so approving again links it (the key stops a second case).
  if (p.op === 'create-test') {
    gate(`The test case was created (#${result.id}) and not linked; approving again links it`);
    await run(adapter, 'link', { childId: result.id, parentId: p.input.parentId });
  }
  markFile(ledger, runId, n, { status: 'approved', decidedAt: stamp, result: { ...(result.id !== undefined ? { id: String(result.id) } : {}), ...(result.url ? { url: result.url } : {}), ...(result.deduplicated ? { deduplicated: true } : {}) } });
  return { runId, n, status: 'approved', result: readProposal(ledger, runId, n).result };
}

module.exports = { propose, proposeCases, pendingCases, approve, readProposal, markFile, fileFor, canonical, sha, defaultRecheck, planHashOf, inputHashOf, proposalsDir, inputFor, checkRunId, REPORT_N, own, strictest, capTier, STEP_OP, STEP_ACTIONS, TTL_MS };
