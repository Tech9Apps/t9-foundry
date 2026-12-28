'use strict';

// Drafted specs as a proposal (docs/phase-7-design.md, "Tiers and cost"). Like the quarantine proposal (quarantine-proposals.js), it has its own kind with the same trust rules:
// the FILE (<ledger>/proposals/<run>/specs.json) is for the person reading it, and the AUDIT RECORD (`proposal`, op "draft-specs") is what approving believes. A file with no
// record is FORGED, one whose content no longer hashes to the record is TAMPERED, one past its expiry is EXPIRED, and the decision is written under a lock before anything is built.
// Approving builds a local branch and nothing more: no push, no pull request, no tracker.

const { codedError, writeJson } = require('../../lib/cli');
const { stemOf } = require('../../ledger/lib/ledger');
const { checkRunId, readProposal, markFile, fileFor, inputHashOf, planHashOf, TTL_MS } = require('./proposals');

const N = 800000; // its number in the audit log (a triage plan's are 1, 2, ...; cases 900001...); on the command line it is the word `specs`
const NAME = 'specs';
const OP = 'draft-specs';
const keyOf = (ticket) => `draft/${ticket}`;

// Is a draft of this ticket still waiting for a person? Read from the audit log: proposed, not rejected or expired, and no branch built from it yet.
function pendingSpecs(ledger, ticket, now = Date.now) {
  const events = ledger.readAudit().events;
  const closed = new Set(events.filter((e) => e.type === 'approval' && e.n === N && e.decision !== 'approved').map((e) => e.runId));
  return events.some((e) => e.type === 'proposal' && e.op === OP && e.key === keyOf(ticket) && !closed.has(e.runId) && now() <= Date.parse(e.expiresAt));
}

// Has a branch been built for this ticket? (ledger `draft.end`, written by approve.js)
function draftedSpecs(ledger, ticket) {
  return ledger.readAllRuns({ types: ['draft.end'] }).some((r) => r.events.some((e) => e.type === 'draft.end' && e.outcome === 'kept' && e.ticket === ticket));
}

function proposeSpecs({ ledger, runId, ticket, casesState, dir, files, now = Date.now, ttlMs = TTL_MS }) {
  checkRunId(runId);
  const input = { ticket, casesState, dir, files: files.map((f) => ({ kind: f.kind, name: f.name, path: f.path, content: f.content, cases: f.cases })) };
  const key = keyOf(ticket);
  const inputHash = inputHashOf(OP, key, input);
  const planHash = planHashOf(input);
  const expiresAt = new Date(now() + ttlMs).toISOString();
  // the record first: a file with no record is unusable, a record with no file is harmless
  ledger.audit(runId, 'proposal', { n: N, op: OP, key, planHash, inputHash, expiresAt });
  writeJson(fileFor(ledger, runId, NAME), { v: 1, runId, n: N, status: 'pending', createdAt: new Date(now()).toISOString(), expiresAt, op: OP, key, planHash, inputHash, input });
  return { runId, key, hash: inputHash.slice(0, 12), expiresAt, files: input.files.map((f) => f.path) };
}

// The proposal as the harness recorded it, or a refusal.
// Two records with different contents in one run mean the file a person was shown may not be the one on disk: only rejecting is allowed then.
function recordedSpecs(ledger, runId, { reject = false } = {}) {
  checkRunId(runId);
  const p = readProposal(ledger, runId, NAME);
  const sameInput = (e) => (e.inputHash || null) === (p.inputHash || null);
  const records = ledger.readAudit().events.filter((e) => e.type === 'proposal' && e.runId === runId && e.op === OP);
  if (!reject && new Set(records.map((e) => e.inputHash)).size > 1) throw codedError('AMBIGUOUS', `run ${runId} has more than one spec proposal on record, with different contents, so none can be shown or approved (it can be rejected). Nothing was done`);
  const recorded = records.filter((e) => e.n === N && e.key === p.key && sameInput(e) && e.planHash === p.planHash).pop();
  if (!recorded) throw codedError('FORGED', `the spec proposal of run ${runId} has no matching record in the audit log: it was not written by the harness, or it was changed. Nothing was done`);
  if (!p.input || p.key !== keyOf(p.input.ticket) || inputHashOf(OP, p.key, p.input) !== recorded.inputHash) throw codedError('TAMPERED', `the spec proposal of run ${runId}: its content is not what the harness recorded. Nothing was done`);
  return { p, recorded, sameInput };
}

// A person's decision. `check(input)` -> the files to commit (it throws when they no longer pass), `build({ input, files })` -> { branch, commit, root } makes the local branch.
function approveSpecs({ ledger, runId, reject = false, confirm, gate = () => {}, check, build, drop, now = Date.now, by }) {
  const { p, recorded, sameInput } = recordedSpecs(ledger, runId, { reject });
  const decisionsNow = () => ledger.readAudit().events.filter((e) => e.type === 'approval' && e.runId === runId && e.n === N && sameInput(e));
  const refusedBy = (list) => list.find((d) => d.decision === 'rejected' || d.decision === 'expired');
  // what was built is read from the ledger's own record, never from the proposal file
  const builtHere = () => ledger.readRun(runId).events.filter((e) => e.type === 'draft.end' && e.outcome === 'kept' && e.ticket === p.input.ticket).pop();
  const resultOf = (e) => ({ branch: e.branch, commit: e.commit, base: e.base, baseSha: e.baseSha });
  const before = builtHere();
  if (before) {
    if (reject) throw codedError('ALREADY_HANDLED', `the spec proposal of run ${runId} was approved already`);
    return { runId, n: NAME, status: 'approved', alreadyDone: true, result: resultOf(before) };
  }
  const stamp = new Date(now()).toISOString();
  const decide = (decision) => ledger.audit(runId, 'approval', { n: N, decision, key: p.key, inputHash: recorded.inputHash, ...(by ? { by: String(by).slice(0, 80) } : {}) });
  // the whole of an approval is under one lock: the decision, the branch and its record cannot be interleaved with another person's
  return ledger.withLock(`proposal-${stemOf(runId)}-${NAME}`, { runId }, () => {
    const seen = decisionsNow();
    const other = refusedBy(seen);
    if (other) throw codedError('ALREADY_HANDLED', `the spec proposal of run ${runId} was ${other.decision} while this was being checked. Nothing was done`);
    const approvedBefore = seen.some((d) => d.decision === 'approved');
    // an approval whose branch was never built can still be taken back
    if (reject && builtHere()) throw codedError('ALREADY_HANDLED', `the spec proposal of run ${runId} was approved already`);
    if (!approvedBefore && now() > Date.parse(recorded.expiresAt)) {
      decide('expired');
      markFile(ledger, runId, NAME, { status: 'expired', decidedAt: stamp });
      throw codedError('EXPIRED', `the spec proposal of run ${runId} expired at ${recorded.expiresAt}`);
    }
    if (reject) {
      decide('rejected');
      markFile(ledger, runId, NAME, { status: 'rejected', decidedAt: stamp });
      return { runId, n: NAME, status: 'rejected' };
    }
    const want = String(confirm === undefined ? '' : confirm).toLowerCase();
    if (!/^[0-9a-f]{8,64}$/.test(want) || !String(recorded.inputHash).startsWith(want)) {
      throw codedError('CONFIRM', `approving needs --confirm with the start of the input hash (at least 8 characters) the harness printed for this proposal, or that --show prints above what it shows: what you approve is what you were shown. Nothing was done`);
    }
    gate();
    if (draftedSpecs(ledger, p.input.ticket)) throw codedError('ALREADY_HANDLED', `a branch of drafted specs was already built for ${p.input.ticket}`);
    const files = check(p.input); // before the approval is recorded: a set that no longer passes is not approved
    if (!approvedBefore) decide('approved');
    const kept = build({ input: p.input, files });
    // the record is what will hold publishing to this commit, and what stops a second draft: without it the branch goes
    try { ledger.record(runId, 'draft.end', { branch: kept.branch, outcome: 'kept', ticket: p.input.ticket, commit: kept.commit, root: kept.root, base: kept.base, baseSha: kept.baseSha }); } catch (e) {
      drop(kept);
      throw e;
    }
    const result = resultOf(kept);
    markFile(ledger, runId, NAME, { status: 'approved', decidedAt: stamp, result });
    return { runId, n: NAME, status: 'approved', result };
  });
}

module.exports = { proposeSpecs, approveSpecs, recordedSpecs, pendingSpecs, draftedSpecs, keyOf, N, NAME, OP };
