'use strict';

// A quarantine change as a proposal (design: docs/phase-5-design.md, "How a change is applied"). The tracker proposals of Phase 4 (proposals.js) replay one stored input through an
// adapter; a quarantine change is a different kind: what is approved is a SET of changes to a committed file, and what approving does is build a branch and publish it. So it has its
// own kind, with the same trust rules:
//   * the proposal FILE (<ledger>/proposals/<run>/quarantine.json) is for the person reading it; the AUDIT RECORD (`proposal`, op "quarantine", n 0) is what approving believes;
//   * a file with no matching record is FORGED, one whose input no longer hashes to the recorded one is TAMPERED, one past its expiry is EXPIRED;
//   * the decision is an `approval` record written under a lock BEFORE anything is built, so a rejected proposal cannot be built and two people cannot both decide;
//   * the input includes the hash of the list the policy read, and what approving builds is refused if the list on the base has changed since (STALE).
// It never talks to a tracker. Building the branch (apply) and publishing it (publish) are given in, so a test can stand in for git and gh.

const { codedError, writeJson } = require('../../lib/cli');
const { stemOf } = require('../../ledger/lib/ledger');
const { quarantineBranch } = require('../../quarantine/branch');
const { checkRunId, readProposal, markFile, fileFor, inputHashOf, planHashOf, TTL_MS } = require('./proposals');

const N = 0; // a quarantine proposal's number in the audit log (the tracker proposals are 1, 2, ...); on the command line it is the word `quarantine`
const NAME = 'quarantine';
const keyOf = (runId) => `quarantine/${runId}`;

// A change as it is stored and hashed: only what a person is asked to approve.
const slim = (c) => ({ change: c.change, spec: c.spec, name: c.name, evidence: { runs: c.evidence.runs, flips: c.evidence.flips, rate: c.evidence.rate, window: c.evidence.window } });

// Writes the proposal for `changes` (the policy's) computed against the list whose hash is `listHash`. Returns { status: 'written' | 'skipped', ... }.
function proposeQuarantine({ ledger, runId, changes, held = [], listHash, now = Date.now, ttlMs = TTL_MS }) {
  checkRunId(runId);
  if (!changes.length) return { status: 'skipped', reason: 'the policy proposed no change' };
  const decided = ledger.readAudit().events.filter((e) => e.type === 'approval' && e.runId === runId && e.n === N).pop();
  if (decided) return { status: 'skipped', reason: `already ${decided.decision}: left as it is` };
  let prior = null;
  try { prior = readProposal(ledger, runId, NAME); } catch { /* none yet */ }
  if (prior && prior.status && prior.status !== 'pending') return { status: 'skipped', reason: `already ${prior.status}: left as it is` };
  const input = { changes: changes.map(slim), listHash };
  const key = keyOf(runId);
  const inputHash = inputHashOf('quarantine', key, input);
  const planHash = planHashOf(input);
  const expiresAt = new Date(now() + ttlMs).toISOString();
  // the record first: a file with no record is unusable, a record with no file is harmless
  ledger.audit(runId, 'proposal', { n: N, op: 'quarantine', key, planHash, inputHash, expiresAt });
  writeJson(fileFor(ledger, runId, NAME), { v: 1, runId, n: N, status: 'pending', createdAt: new Date(now()).toISOString(), expiresAt, op: 'quarantine', key, planHash, inputHash, input, held: held.slice(0, 50).map((h) => ({ spec: h.spec, name: h.name, reason: h.reason })) });
  return { status: 'written', key, hash: inputHash.slice(0, 12), expiresAt, changes: input.changes.length };
}

// A person's decision. `recheck(p)` -> { ok, reason } looks at the world again before anything is decided (is the list on the base still the one this was computed against);
// `apply({ changes, expectListHash })` builds the local branch and returns { status: 'kept', branch } or { status: 'nothing' }; `publish({ branch })` pushes it and opens the pull
// request with this approval as its authority. Both are only called after the approval is on record.
async function approveQuarantine({ ledger, runId, reject = false, confirm, recheck = () => ({ ok: true }), branchExists = () => true, apply, publish, now = Date.now, by }) {
  checkRunId(runId);
  const p = readProposal(ledger, runId, NAME);
  const events = ledger.readAudit().events;
  const sameInput = (e) => (e.inputHash || null) === (p.inputHash || null);
  const recorded = events.filter((e) => e.type === 'proposal' && e.runId === runId && e.n === N && e.op === 'quarantine' && e.key === p.key && sameInput(e) && e.planHash === p.planHash).pop();
  if (!recorded) throw codedError('FORGED', `the quarantine proposal of run ${runId} has no matching record in the audit log: it was not written by the harness, or it was changed. Nothing was done`);
  if (p.key !== keyOf(runId) || inputHashOf('quarantine', p.key, p.input === undefined ? null : p.input) !== recorded.inputHash) throw codedError('TAMPERED', `the quarantine proposal of run ${runId}: its input is not what the harness recorded. Nothing was done`);

  const decisionsNow = () => ledger.readAudit().events.filter((e) => e.type === 'approval' && e.runId === runId && e.n === N && sameInput(e));
  const refusedBy = (list) => list.find((d) => d.decision === 'rejected' || d.decision === 'expired');
  const refused = refusedBy(decisionsNow());
  if (refused) throw codedError('ALREADY_HANDLED', `the quarantine proposal of run ${runId} was ${refused.decision} already`);
  const approvedBefore = decisionsNow().some((d) => d.decision === 'approved');
  if (reject && approvedBefore) throw codedError('ALREADY_HANDLED', `the quarantine proposal of run ${runId} was approved already`);
  if (!reject && approvedBefore && p.status === 'approved' && p.result) return { runId, n: NAME, status: 'approved', alreadyDone: true, result: p.result };

  const stamp = new Date(now()).toISOString();
  const decide = (decision) => ledger.audit(runId, 'approval', { n: N, decision, key: p.key, inputHash: recorded.inputHash, ...(by ? { by: String(by).slice(0, 80) } : {}) });
  const decideOnce = (decision) => ledger.withLock(`proposal-${stemOf(runId)}-${NAME}`, { runId }, () => {
    const seen = decisionsNow();
    const other = refusedBy(seen);
    if (other) throw codedError('ALREADY_HANDLED', `the quarantine proposal of run ${runId} was ${other.decision} while this was being checked. Nothing was done`);
    if (decision === 'rejected' && seen.some((d) => d.decision === 'approved')) throw codedError('ALREADY_HANDLED', `the quarantine proposal of run ${runId} was approved while this was being checked`);
    if (decision === 'approved' && seen.some((d) => d.decision === 'approved')) return;
    decide(decision);
  });

  if (!approvedBefore && now() > Date.parse(recorded.expiresAt)) {
    decideOnce('expired');
    markFile(ledger, runId, NAME, { status: 'expired', decidedAt: stamp });
    throw codedError('EXPIRED', `the quarantine proposal of run ${runId} expired at ${recorded.expiresAt}. Let the policy run again for a fresh one`);
  }
  if (reject) {
    decideOnce('rejected');
    markFile(ledger, runId, NAME, { status: 'rejected', decidedAt: stamp });
    return { runId, n: NAME, status: 'rejected' };
  }
  const want = String(confirm === undefined ? '' : confirm).toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(want) || !String(recorded.inputHash).startsWith(want)) {
    throw codedError('CONFIRM', `approving needs --confirm with the start of the input hash (at least 8 characters) the harness printed for this proposal (it is ${String(recorded.inputHash).slice(0, 12)}): what you approve is what you were shown. Nothing was done`);
  }
  if (!approvedBefore) {
    const check = await recheck(p);
    if (!check.ok) throw codedError('STALE', `the quarantine proposal of run ${runId} is out of date: ${check.reason}. Nothing was done`);
    decideOnce('approved'); // an approval that cannot be recorded is not given: this throws, and nothing is built
  }

  // A retry after a branch was built (but not published) publishes that branch instead of building a second one.
  const branch = quarantineBranch(runId);
  const built = ledger.readRun(runId).events.some((e) => e.type === 'quarantine.end' && e.outcome === 'kept' && e.branch === branch) && branchExists(branch);
  const kept = built ? { status: 'kept', branch } : await apply({ changes: p.input.changes, expectListHash: p.input.listHash });
  if (kept.status !== 'kept') {
    markFile(ledger, runId, NAME, { status: 'approved', decidedAt: stamp, result: { nothing: true } });
    return { runId, n: NAME, status: 'approved', result: { nothing: true } };
  }
  const published = await publish({ branch: kept.branch });
  const result = { branch: kept.branch, ...(published.url ? { url: published.url } : {}), ...(published.deduplicated ? { deduplicated: true } : {}) };
  markFile(ledger, runId, NAME, { status: 'approved', decidedAt: stamp, result });
  return { runId, n: NAME, status: 'approved', result };
}

module.exports = { proposeQuarantine, approveQuarantine, N, NAME, keyOf };
