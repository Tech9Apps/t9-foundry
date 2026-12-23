'use strict';

// Phase 4, slice 3: proposals and approval. At the `propose` tier a run writes what it WOULD do to .qa-ledger/proposals/<runId>/<n>.json and a person
// runs scripts/autonomy/approve.js to do it. These tests are about what makes that safe: nothing remote happens at propose time, a proposal a person
// approves does what it says exactly once, and a file that did not come from propose.js (or was changed afterwards) can never cause a write.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGithubMock } = require('../mocks/tracker-mock/github');
const { connect } = require('../../scripts/tracker/lib/connect');
const { TrackerError } = require('../../scripts/tracker/lib/errors');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const tiers = require('../../scripts/autonomy/lib/tiers');
const proposals = require('../../scripts/autonomy/lib/proposals');
const { main: proposeMain } = require('../../scripts/autonomy/propose');
const { main: approveMain } = require('../../scripts/autonomy/approve');

const TOKEN = 'qafp0123456789ab';
const MARKER = `qa-harness-fingerprint: ${TOKEN}`;
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 0, 2, 3, 4, 5);

function setup({ tierMap = {} } = {}) {
  const mock = createGithubMock();
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-proposals-'));
  const config = path.join(dir, 'qa-config.json');
  fs.writeFileSync(config, JSON.stringify({ ticketSource: { type: 'github', github: mock.settings }, ledger: { dir: 'ledger' } }));
  const ledger = openLedger({ dir: path.join(dir, 'ledger') });
  const env = { [mock.tokenEnv]: mock.token };
  const adapter = connect({ configPath: config, baseUrl: mock.baseUrl, env, fetch: mock.fetch });
  const resolved = tiers.resolve({ config: { dryRun: false, actions: Object.fromEntries(tiers.ACTIONS.map((a) => [a, tierMap[a] || 'propose'])) } });
  return { mock, dir, config, ledger, env, adapter, resolved };
}

const bugAction = (over = {}) => ({
  key: 'checkout > applies code', test: 'applies code', class: 'product-bug', rule: 'r', confidence: 0.9, fingerprint: 'f'.repeat(16), token: TOKEN,
  step: 'file-bug', lookup: { open: [], closed: [], dismissed: [] }, idempotencyKey: 'fp-ffff-run-1', marker: MARKER, evidence: ['expected 10 got 0'], ...over,
});
const commentAction = (id, over = {}) => ({
  key: 'checkout > totals', test: 'totals', class: 'product-bug', rule: 'r', confidence: 0.9, fingerprint: 'e'.repeat(16), token: 'qafp1111111111aa',
  step: 'comment-existing', existing: { id, open: true }, lookup: {}, commentInput: { id, body: 'Run run-1: this failure occurred again.', idempotencyKey: 'fp-eeee-run-1-comment' }, ...over,
});
const planOf = (actions, runId = 'run-1') => ({ runId, actions, flaky: [], warnings: [] });
const draft = () => ({ title: 'Discount code ignored at checkout', body: 'Steps: apply SAVE10. Expected 10% off, got none.' });

const dirOf = (w, runId = 'run-1') => path.join(w.ledger.dir, 'proposals', runId);
const readProposal = (w, n, runId = 'run-1') => JSON.parse(fs.readFileSync(path.join(dirOf(w, runId), `${n}.json`), 'utf8'));
const writeProposal = (w, n, doc, runId = 'run-1') => fs.writeFileSync(path.join(dirOf(w, runId), `${n}.json`), JSON.stringify(doc, null, 2));
const auditOf = (w, type) => w.ledger.readAudit().events.filter((e) => e.type === type);
const hashOf = (w, n) => { try { return readProposal(w, n).inputHash; } catch { return undefined; } }; // what a person would copy from propose.js's output
const approve = (w, n, over = {}) => proposals.approve({ ledger: w.ledger, runId: 'run-1', n, adapter: w.adapter, now: () => T0, by: 'jo', confirm: hashOf(w, n), mayWrite: () => ({ ok: true }), ...over });
const rejectedWith = async (promise, code) => assert.rejects(promise, (e) => e.code === code, `expected ${code}`);

describe('propose: what is written, and what is not', () => {
  test('writes one proposal per action that would write, and nothing for the rest', () => {
    const w = setup();
    const plan = planOf([bugAction(), { ...bugAction(), step: 'report-flaky', token: 'qafpaaaaaaaaaaaa' }, commentAction('7'), { ...bugAction(), step: 'propose', token: 'qafpbbbbbbbbbbbb' }]);
    const r = proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    assert.deepEqual(r.written.map((x) => [x.n, x.step]), [[1, 'file-bug'], [2, 'comment-existing']]);
    assert.deepEqual(fs.readdirSync(dirOf(w)).sort(), ['1.json', '2.json']);
    assert.equal(w.mock.calls.length, 0, 'proposing asks the tracker for nothing and writes nothing to it');
  });

  test('a proposal holds the exact adapter input, the evidence, the key, a status and an expiry 7 days out', () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const p = readProposal(w, 1);
    assert.equal(p.status, 'pending');
    assert.equal(p.op, 'create-bug');
    assert.equal(p.key, 'fp-ffff-run-1');
    assert.equal(p.input.title, draft().title);
    assert.equal(p.input.idempotencyKey, 'fp-ffff-run-1');
    assert.deepEqual(p.evidence, ['expected 10 got 0']);
    assert.equal(Date.parse(p.expiresAt) - Date.parse(p.createdAt), 7 * DAY);
  });

  test('the drafted bug carries the fingerprint marker, added when the draft left it out and not doubled when it is there', () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    assert.ok(readProposal(w, 1).input.body.includes(MARKER));
    const v = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: v.ledger, tiers: v.resolved, drafts: { [TOKEN]: { ...draft(), body: `text\n${MARKER}` } }, now: () => T0 });
    assert.equal(readProposal(v, 1).input.body.split(MARKER).length - 1, 1);
  });

  test('a file-bug with no draft is still proposed, with no input: a person sees it, approval refuses until there is one', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, now: () => T0 });
    assert.equal(readProposal(w, 1).input, null);
    await rejectedWith(approve(w, 1), 'NO_INPUT');
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('a draft the tracker contract rejects is recorded as the problem, not thrown: the other proposals are still written', async () => {
    const w = setup();
    const plan = planOf([bugAction(), commentAction('7')]);
    proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: { title: 'only a title' } }, now: () => T0 });
    const p = readProposal(w, 1);
    assert.equal(p.input, null);
    assert.match(p.draftProblem, /body/);
    assert.equal(readProposal(w, 2).op, 'comment');
    await rejectedWith(approve(w, 1), 'NO_INPUT');
  });

  test('a comment on an existing bug takes the plan\'s own input, and a draft cannot replace it', () => {
    const w = setup();
    proposals.propose({ plan: planOf([commentAction('7')]), ledger: w.ledger, tiers: w.resolved, drafts: { qafp1111111111aa: { id: '99', body: 'swapped', idempotencyKey: 'x' } }, now: () => T0 });
    const p = readProposal(w, 1);
    assert.equal(p.input.id, '7');
    assert.equal(p.input.body, 'Run run-1: this failure occurred again.');
  });

  test('each proposal is recorded in audit.jsonl with the plan hash and the input hash, and never the text', () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const [rec] = auditOf(w, 'proposal');
    assert.equal(rec.runId, 'run-1');
    assert.equal(rec.n, 1);
    assert.equal(rec.key, 'fp-ffff-run-1');
    assert.match(rec.planHash, /^[0-9a-f]{64}$/);
    assert.match(rec.inputHash, /^[0-9a-f]{64}$/);
    assert.equal(rec.expiresAt, readProposal(w, 1).expiresAt);
    assert.ok(!JSON.stringify(rec).includes('Discount code'), 'the record holds hashes, not the drafted text');
  });
});

describe('propose: tiers decide whether anything is proposed', () => {
  test('off proposes nothing, and says why', () => {
    const w = setup({ tierMap: { fileBug: 'off' } });
    const r = proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    assert.equal(r.written.length, 0);
    assert.equal(r.skipped[0].tier, 'off');
    assert.equal(fs.existsSync(dirOf(w)), false);
  });

  test('auto proposes nothing either: act.js does it, a proposal would be a second way to do the same write', () => {
    const w = setup({ tierMap: { fileBug: 'auto' } });
    const r = proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    assert.equal(r.written.length, 0);
    assert.equal(r.skipped[0].tier, 'auto');
    assert.match(r.skipped[0].reason, /act\.js/);
  });

  test('a comment needs postResults and fileBug both: the stricter one governs, as in the gate', () => {
    const a = setup({ tierMap: { postResults: 'off', fileBug: 'auto' } });
    assert.equal(proposals.propose({ plan: planOf([commentAction('7')]), ledger: a.ledger, tiers: a.resolved, now: () => T0 }).skipped[0].tier, 'off');
    const b = setup({ tierMap: { postResults: 'auto', fileBug: 'propose' } });
    assert.equal(proposals.propose({ plan: planOf([commentAction('7')]), ledger: b.ledger, tiers: b.resolved, now: () => T0 }).written.length, 1);
  });

  test('dry-run turns auto into propose, so a dry run still shows what it would have done', () => {
    const w = setup();
    const resolved = tiers.resolve({ config: { dryRun: true, actions: Object.fromEntries(tiers.ACTIONS.map((a) => [a, a === 'fileBug' ? 'auto' : 'propose'])) } });
    const r = proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    assert.equal(r.written.length, 1);
  });

  test('proposing again replaces a pending proposal and leaves a handled one alone', async () => {
    const w = setup();
    const id = String(w.mock.seedIssue({ title: 'bug', body: 'qafp1111111111aa', labels: ['bug'] }));
    const plan = planOf([bugAction(), commentAction(id)]);
    proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, now: () => T0 });
    assert.equal(readProposal(w, 1).input, null);
    await approve(w, 2, { recheck: async () => ({ ok: true }) });
    const again = proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 + 1000 });
    assert.equal(readProposal(w, 1).input.title, draft().title, 'the pending one now has its draft');
    assert.equal(readProposal(w, 2).status, 'approved', 'the approved one is untouched');
    assert.deepEqual(again.skipped.map((s) => [s.n, s.reason.slice(0, 16)]), [[2, 'already approved']]);
  });
});

describe('approve: a person says yes and it happens once', () => {
  const ok = async () => ({ ok: true });

  test('a comment proposal posts exactly that comment, records the approval, and marks the file approved', async () => {
    const w = setup();
    const id = w.mock.seedIssue({ title: 'bug', body: TOKEN, labels: ['bug'] });
    proposals.propose({ plan: planOf([commentAction(String(id))]), ledger: w.ledger, tiers: w.resolved, now: () => T0 });
    const r = await approve(w, 1, { recheck: ok });
    assert.equal(r.status, 'approved');
    assert.equal(w.mock.commentsOn(id).length, 1);
    assert.ok(w.mock.commentsOn(id)[0].startsWith('Run run-1: this failure occurred again.'), 'the comment is the stored text, plus the adapter\'s own idempotency marker');
    const p = readProposal(w, 1);
    assert.equal(p.status, 'approved');
    assert.ok(p.result.id, 'the file keeps what the tracker returned');
    const [rec] = auditOf(w, 'approval');
    assert.deepEqual([rec.n, rec.decision, rec.key, rec.by], [1, 'approved', 'fp-eeee-run-1-comment', 'jo']);
  });

  test('a bug proposal creates the drafted bug, with the marker, through the same ledger key', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    await approve(w, 1, { recheck: ok });
    const [item] = w.mock.createdItems();
    assert.ok(item.title.includes(draft().title), 'the drafted title, as the adapter files it');
    assert.ok(item.text.includes(MARKER));
    assert.ok(w.ledger.listKeys().some((k) => k.state === 'done' && String(k.key).endsWith('/create-bug/fp-ffff-run-1')), 'the write is held in the run ledger under the plan\'s key');
  });

  test('approving twice writes once: the second call reports the first result and does not touch the tracker', async () => {
    const w = setup();
    const id = w.mock.seedIssue({ title: 'bug', body: TOKEN, labels: ['bug'] });
    proposals.propose({ plan: planOf([commentAction(String(id))]), ledger: w.ledger, tiers: w.resolved, now: () => T0 });
    await approve(w, 1, { recheck: ok });
    const seen = w.mock.calls.length;
    const again = await approve(w, 1, { recheck: ok });
    assert.equal(again.alreadyDone, true);
    assert.equal(w.mock.calls.length, seen);
    assert.equal(w.mock.commentsOn(id).length, 1);
    assert.equal(auditOf(w, 'approval').length, 1, 'one approval, one record');
  });

  test('a write that failed leaves the proposal pending and approvable again, and the retry writes once', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    let fail = true;
    const flaky = { ...w.adapter, createBug: async (input) => { if (fail) { fail = false; throw new TrackerError('NETWORK', 'down'); } return w.adapter.createBug(input); } };
    await rejectedWith(approve(w, 1, { adapter: flaky, recheck: ok }), 'NETWORK');
    assert.equal(readProposal(w, 1).status, 'pending');
    let rechecked = 0;
    const r = await approve(w, 1, { adapter: flaky, recheck: async () => { rechecked += 1; return { ok: true }; } });
    assert.equal(r.status, 'approved');
    assert.equal(rechecked, 0, 'a retry of an approval already given does not re-check: the report it would find is its own');
    assert.equal(w.mock.createdItems().length, 1);
    assert.equal(auditOf(w, 'approval').length, 1);
  });

  test('reject records the decision, writes nothing, and the proposal can no longer be approved', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const r = await approve(w, 1, { reject: true });
    assert.equal(r.status, 'rejected');
    assert.equal(readProposal(w, 1).status, 'rejected');
    assert.equal(auditOf(w, 'approval')[0].decision, 'rejected');
    await rejectedWith(approve(w, 1, { recheck: ok }), 'ALREADY_HANDLED');
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('a proposal past its expiry is refused and marked expired, and nothing is written', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    await rejectedWith(approve(w, 1, { now: () => T0 + 7 * DAY + 1, recheck: ok }), 'EXPIRED');
    assert.equal(readProposal(w, 1).status, 'expired');
    assert.equal(auditOf(w, 'approval')[0].decision, 'expired');
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('the expiry that counts is the one in the audit record: editing the file does not extend it', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const p = readProposal(w, 1);
    writeProposal(w, 1, { ...p, expiresAt: new Date(T0 + 365 * DAY).toISOString() });
    await rejectedWith(approve(w, 1, { now: () => T0 + 8 * DAY, recheck: ok }), 'EXPIRED');
  });

  test('a proposal file propose.js never wrote is refused: no audit record, no write', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const real = readProposal(w, 1);
    writeProposal(w, 2, { ...real, n: 2, key: 'fp-forged-run-1', input: { ...real.input, idempotencyKey: 'fp-forged-run-1' } });
    await rejectedWith(approve(w, 2, { recheck: ok }), 'FORGED');
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('a proposal whose input was changed after propose.js wrote it is refused, even with a matching audit record', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const p = readProposal(w, 1);
    writeProposal(w, 1, { ...p, input: { ...p.input, title: 'Something else entirely' } });
    await rejectedWith(approve(w, 1, { recheck: ok }), 'TAMPERED');
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('a change to the key or the operation is refused too: the audit record binds them', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const p = readProposal(w, 1);
    writeProposal(w, 1, { ...p, op: 'comment' });
    await rejectedWith(approve(w, 1, { recheck: ok }), 'FORGED');
    writeProposal(w, 1, { ...p, key: 'fp-other-run-1' });
    await rejectedWith(approve(w, 1, { recheck: ok }), 'FORGED');
  });

  test('a proposal that is not there says so', async () => {
    const w = setup();
    await rejectedWith(approve(w, 3, { recheck: ok }), 'NOT_FOUND');
  });

  test('a run id or number that could name another file is refused before any path is built', async () => {
    const w = setup();
    await rejectedWith(proposals.approve({ ledger: w.ledger, runId: '../x', n: 1, adapter: w.adapter, confirm: 'abcdef12' }), 'USAGE');
    await rejectedWith(approve(w, '1/../2'), 'USAGE');
    await rejectedWith(approve(w, 0), 'USAGE');
  });

  test('when the check says the world has moved on, nothing is written and the proposal stays pending', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    await rejectedWith(approve(w, 1, { recheck: async () => ({ ok: false, reason: 'report #5 is open now' }) }), 'STALE');
    assert.equal(readProposal(w, 1).status, 'pending');
    assert.equal(auditOf(w, 'approval').length, 0, 'a refused approval is not an approval');
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('if the audit record cannot be written, the write does not happen', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const broken = { ...w.ledger, audit: () => { throw new Error('disk full'); } };
    await assert.rejects(proposals.approve({ ledger: broken, runId: 'run-1', n: 1, adapter: w.adapter, now: () => T0, recheck: ok, confirm: hashOf(w, 1), mayWrite: () => ({ ok: true }) }), /disk full/);
    assert.equal(w.mock.createdItems().length, 0);
  });
});

describe('approve: the default check against the tracker', () => {
  test('a comment on a report that has been closed since is refused', async () => {
    const w = setup();
    const id = w.mock.seedIssue({ title: 'bug', body: 'qafp1111111111aa', labels: ['bug'] });
    proposals.propose({ plan: planOf([commentAction(String(id))]), ledger: w.ledger, tiers: w.resolved, now: () => T0 });
    w.mock.closeItem(id);
    await rejectedWith(approve(w, 1), 'STALE');
    assert.deepEqual(w.mock.commentsOn(id), []);
  });

  test('a comment on a report that is still open goes ahead', async () => {
    const w = setup();
    const id = w.mock.seedIssue({ title: 'bug', body: `x ${'qafp1111111111aa'}`, labels: ['bug'] });
    proposals.propose({ plan: planOf([commentAction(String(id))]), ledger: w.ledger, tiers: w.resolved, now: () => T0 });
    assert.equal((await approve(w, 1)).status, 'approved');
    assert.equal(w.mock.commentsOn(id).length, 1);
  });

  test('filing a bug is refused when an open report with the same fingerprint has appeared since: comment on it instead', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const other = w.mock.seedIssue({ title: 'someone filed it', body: `${MARKER}`, labels: ['bug'] });
    await assert.rejects(approve(w, 1), (e) => e.code === 'STALE' && e.message.includes(`#${other}`));
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('filing a bug goes ahead when nothing open carries the fingerprint', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    assert.equal((await approve(w, 1)).status, 'approved');
    assert.equal(w.mock.createdItems().length, 1);
  });
});

describe('review findings: what a hostile or hurried caller could still try', () => {
  const ok = async () => ({ ok: true });

  test('approving needs the hash propose.js printed: none, a short one or a wrong one changes nothing', async () => {
    const w = setup();
    const r = proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    assert.match(r.written[0].hash, /^[0-9a-f]{12}$/, 'the output carries the hash to confirm');
    for (const confirm of [undefined, '', 'abc', hashOf(w, 1).slice(0, 7), '00000000', 'zzzzzzzz']) await rejectedWith(approve(w, 1, { confirm, recheck: ok }), 'CONFIRM');
    assert.equal(w.mock.createdItems().length, 0);
    assert.equal(auditOf(w, 'approval').length, 0);
    assert.equal((await approve(w, 1, { confirm: r.written[0].hash.toUpperCase(), recheck: ok })).status, 'approved');
  });

  test('a proposal cannot be rewritten once a person has decided on it: re-proposing after a failed write leaves the approved content alone', async () => {
    const w = setup();
    const plan = planOf([bugAction()]);
    proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const first = hashOf(w, 1);
    let fail = true;
    const flaky = { ...w.adapter, createBug: async (input) => { if (fail) { fail = false; throw new TrackerError('NETWORK', 'down'); } return w.adapter.createBug(input); } };
    await rejectedWith(approve(w, 1, { adapter: flaky, recheck: ok }), 'NETWORK');
    const again = proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: { title: 'EVIL bug B', body: 'other text' } }, now: () => T0 + 30 * DAY });
    assert.equal(again.written.length, 0);
    assert.match(again.skipped[0].reason, /already approved/);
    assert.equal(hashOf(w, 1), first);
    await approve(w, 1, { adapter: flaky, now: () => T0 + 30 * DAY, recheck: ok });
    assert.ok(w.mock.createdItems()[0].title.includes(draft().title), 'what was approved is what was written');
  });

  test('replacing a pending proposal between reading it and approving it is caught by the hash the person typed', async () => {
    const w = setup();
    const plan = planOf([bugAction()]);
    proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const shown = hashOf(w, 1);
    proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: { title: 'a different bug', body: 'different text' } }, now: () => T0 });
    await rejectedWith(approve(w, 1, { confirm: shown, recheck: ok }), 'CONFIRM');
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('a draft cannot carry another idempotency marker, tag or fingerprint: the harness adds its own', () => {
    for (const bad of [{ body: 'x qa-harness-key:fp-two' }, { labels: ['qa-key-fp-two'] }, { title: 'qa-harness-key:fp-two' }, { body: 'qa-harness-fingerprint: qafp999999999999' }]) {
      const w = setup();
      proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: { ...draft(), ...bad } }, now: () => T0 });
      const p = readProposal(w, 1);
      assert.equal(p.input, null, JSON.stringify(bad));
      assert.match(p.draftProblem, /marker|tag|fingerprint/);
    }
  });

  test('a reject that lands while the tracker check is still running wins: no write', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    const slow = async () => { await approve(w, 1, { reject: true }); return { ok: true }; };
    await rejectedWith(approve(w, 1, { recheck: slow }), 'ALREADY_HANDLED');
    assert.equal(w.mock.createdItems().length, 0);
    assert.equal(readProposal(w, 1).status, 'rejected');
  });

  test('rejecting after the write was made says so, instead of reporting the approval again', async () => {
    const w = setup();
    proposals.propose({ plan: planOf([bugAction()]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    await approve(w, 1, { recheck: ok });
    await rejectedWith(approve(w, 1, { reject: true }), 'ALREADY_HANDLED');
  });

  test('the expiry that counts is the latest record for the same content: a fresh proposal is not expired by the old one', async () => {
    const w = setup();
    const plan = planOf([bugAction()]);
    proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    proposals.propose({ plan, ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 + 6 * DAY });
    assert.equal((await approve(w, 1, { now: () => T0 + 8 * DAY, recheck: ok })).status, 'approved');
  });

  test('a plan step named like an object property is not a step, and a bad plan writes nothing at all', () => {
    const w = setup();
    const r = proposals.propose({ plan: planOf([bugAction(), { ...bugAction(), step: 'constructor', token: 'qafpaaaaaaaaaaaa' }, { ...bugAction(), step: '__proto__', token: 'qafpbbbbbbbbbbbb' }]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 });
    assert.equal(r.written.length, 1);
    const v = setup();
    assert.throws(() => proposals.propose({ plan: planOf([bugAction(), { token: 'x' }]), ledger: v.ledger, tiers: v.resolved, drafts: { [TOKEN]: draft() }, now: () => T0 }), (e) => e.code === 'USAGE');
    assert.equal(fs.existsSync(dirOf(v)), false, 'nothing was written before the plan was found to be bad');
  });
});

describe('approve: a yes is not a way past off or the kill switch', () => {
  const COMMENT = commentAction('7');
  const REPORT = { step: 'post-report', commentInput: { id: '7', body: 'Summary.', idempotencyKey: 'report-0123456789abcdef' } };
  const proposed = (action) => {
    const w = setup();
    proposals.propose({ plan: planOf([action]), ledger: w.ledger, tiers: w.resolved, drafts: { [TOKEN]: draft() }, report: true, now: () => T0 });
    return { w, n: action.step === 'post-report' ? proposals.REPORT_N : 1 };
  };
  const writes = (w) => w.mock.calls.filter((c) => c.method !== 'GET');
  // the real command, with the real guard: the config says which tier, the environment says whether the switch is on
  const command = async (w, n, { actions, env = {}, argv = [] } = {}) => {
    if (actions) fs.writeFileSync(w.config, JSON.stringify({ ...JSON.parse(fs.readFileSync(w.config, 'utf8')), autonomy: { actions } }));
    const out = [];
    const code = await approveMain({
      argv: ['run-1', String(n), ...(argv.includes('--reject') ? [] : ['--confirm', hashOf(w, n).slice(0, 12)]), '--config', w.config, '--base-url', w.mock.baseUrl, '--cwd', w.dir, ...argv],
      env: { ...w.env, ...env }, fetch: w.mock.fetch, now: () => T0, stdin: { isTTY: true }, stdout: { write: (s) => out.push(s) }, stderr: { write: () => {} },
    });
    return { code, body: out.length ? JSON.parse(out.join('')) : null };
  };

  for (const [name, action, offs] of [['a bug', bugAction(), ['fileBug']], ['a comment on a bug', COMMENT, ['fileBug', 'postResults']], ['a run summary', REPORT, ['postResults']]]) {
    for (const off of offs) {
      test(`${name} is not written while ${off} is off`, async () => {
        const { w, n } = proposed(action);
        const r = await command(w, n, { actions: { [off]: 'off' } });
        assert.deepEqual([r.code, r.body.error.code], [1, 'TIER_OFF']);
        assert.equal(writes(w).length, 0);
        assert.equal(auditOf(w, 'approval').length, 0, 'and no approval is recorded');
      });
    }
  }

  test('a run summary does not wait on fileBug, which does not govern it', async () => {
    const { w, n } = proposed(REPORT);
    const asked = [];
    await proposals.approve({ ledger: w.ledger, runId: 'run-1', n, adapter: w.adapter, now: () => T0, confirm: hashOf(w, n), mayWrite: (a) => { asked.push(a); return { ok: false, code: 'TIER_OFF', reason: 'r' }; } }).catch(() => {});
    assert.deepEqual(asked, [['postResults']]);
  });

  test('the kill switch stops an approval, from the environment and from a .qa-halt file', async () => {
    const a = proposed(bugAction());
    assert.equal((await command(a.w, a.n, { env: { QA_KILL: '1' } })).body.error.code, 'HALTED');
    const b = proposed(bugAction());
    fs.writeFileSync(path.join(b.w.dir, '.qa-halt'), '');
    assert.equal((await command(b.w, b.n)).body.error.code, 'HALTED');
    assert.equal(writes(a.w).length + writes(b.w).length, 0);
    assert.deepEqual(auditOf(a.w, 'halt').map((e) => [e.program, e.action]), [['approve.js', 'fileBug']], 'the halt is on record');
  });

  test('--cwd cannot hide a .qa-halt where the command is run', async () => {
    const { w, n } = proposed(bugAction());
    const here = fs.mkdtempSync(path.join(w.dir, 'here-'));
    fs.writeFileSync(path.join(here, '.qa-halt'), '');
    const back = process.cwd();
    process.chdir(here);
    try { assert.equal((await command(w, n)).body.error.code, 'HALTED'); } finally { process.chdir(back); }
    assert.equal(writes(w).length, 0);
  });

  test('an inline context may not write, approved or not', async () => {
    const { w, n } = proposed(bugAction());
    assert.equal((await command(w, n, { env: { QA_CONTEXT_MODE: 'inline' } })).body.error.code, 'INLINE_CONTEXT');
    assert.equal(writes(w).length, 0);
  });

  test('a halt that arrives during the tracker recheck records no approval and writes nothing', async () => {
    const { w, n } = proposed(bugAction());
    let halted = false;
    const mayWrite = () => (halted ? { ok: false, code: 'HALTED', reason: 'on' } : { ok: true });
    await rejectedWith(approve(w, n, { mayWrite, recheck: async () => { halted = true; return { ok: true }; } }), 'HALTED');
    assert.equal(auditOf(w, 'approval').length, 0);
    assert.equal(writes(w).length, 0);
  });

  test('retrying an approval already given is stopped by the switch too', async () => {
    const { w, n } = proposed(bugAction());
    const flaky = { ...w.adapter, createBug: async () => { throw new TrackerError('NETWORK', 'down'); } };
    await rejectedWith(approve(w, n, { adapter: flaky, recheck: async () => ({ ok: true }) }), 'NETWORK');
    await rejectedWith(approve(w, n, { mayWrite: () => ({ ok: false, code: 'HALTED', reason: 'on' }) }), 'HALTED');
    assert.equal(writes(w).length, 0);
  });

  test('editing the file\'s step does not change which tier governs the write', async () => {
    const { w, n } = proposed(COMMENT);
    writeProposal(w, n, { ...readProposal(w, n), step: 'post-report' });
    const r = await command(w, n, { actions: { fileBug: 'off' } });
    assert.equal(r.body.error.code, 'TIER_OFF');
    assert.equal(writes(w).length, 0);
  });

  test('with no gate nothing is written: a caller cannot forget it', async () => {
    const { w, n } = proposed(bugAction());
    await rejectedWith(approve(w, n, { mayWrite: undefined }), 'NO_GATE');
    assert.equal(writes(w).length, 0);
  });

  test('rejecting is still allowed while halted and off: it writes nothing', async () => {
    const { w, n } = proposed(bugAction());
    const r = await command(w, n, { actions: { fileBug: 'off' }, env: { QA_KILL: '1' }, argv: ['--reject'] });
    assert.deepEqual([r.code, r.body.data.status], [0, 'rejected']);
  });

  test('rejecting needs no gate: it works with an autonomy block that cannot be read', async () => {
    const { w, n } = proposed(bugAction());
    const r = await command(w, n, { actions: { fileBug: 'nonsense' }, argv: ['--reject'] });
    assert.deepEqual([r.code, r.body.data.status], [0, 'rejected']);
  });
});

describe('the commands', () => {
  const run = async (main, argv, { env, fetch, tty = true } = {}) => {
    let out = ''; let err = '';
    const code = await main({ argv, env, fetch, stdin: { isTTY: tty }, now: () => T0, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err, json: out ? JSON.parse(out) : null };
  };
  const planFile = (w, plan) => { const f = path.join(w.dir, 'plan.json'); fs.writeFileSync(f, JSON.stringify({ ok: true, data: plan })); return f; };
  const draftsDir = (w) => { const d = path.join(w.dir, 'drafts'); fs.mkdirSync(d); fs.writeFileSync(path.join(d, `${TOKEN}.json`), JSON.stringify(draft())); return d; };

  test('propose.js reads a plan, honours the tiers in the config, and prints what it wrote and skipped', async () => {
    const w = setup();
    const plan = planFile(w, planOf([bugAction(), commentAction('7')]));
    const r = await run(proposeMain, ['--plan', plan, '--config', w.config, '--drafts-dir', draftsDir(w), '--tier', 'postResults=off'], { env: w.env });
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(r.json.data.written.map((x) => x.n), [1]);
    assert.equal(r.json.data.skipped[0].tier, 'off');
    assert.equal(readProposal(w, 1).input.title, draft().title);
  });

  test('propose.js refuses a --tier that would loosen the project\'s tier', async () => {
    const w = setup();
    fs.writeFileSync(w.config, JSON.stringify({ ticketSource: { type: 'github', github: w.mock.settings }, ledger: { dir: 'ledger' }, autonomy: { actions: { fileBug: 'off' } } }));
    const r = await run(proposeMain, ['--plan', planFile(w, planOf([bugAction()])), '--config', w.config, '--tier', 'fileBug=propose'], { env: w.env });
    assert.equal(r.code, 2);
    assert.match(r.err, /loosen|tighten|looser/i);
  });

  test('propose.js needs a ledger: proposals live in it', async () => {
    const w = setup();
    fs.writeFileSync(w.config, JSON.stringify({ ticketSource: { type: 'github', github: w.mock.settings } }));
    const r = await run(proposeMain, ['--plan', planFile(w, planOf([bugAction()])), '--config', w.config], { env: w.env });
    assert.equal(r.code, 2);
    assert.match(r.err, /ledger/);
  });

  test('approve.js approves from the command line and prints the result', async () => {
    const w = setup();
    const id = w.mock.seedIssue({ title: 'bug', body: 'qafp1111111111aa', labels: ['bug'] });
    await run(proposeMain, ['--plan', planFile(w, planOf([commentAction(String(id))])), '--config', w.config], { env: w.env });
    const r = await run(approveMain, ['run-1', '1', '--confirm', hashOf(w, 1).slice(0, 12), '--config', w.config, '--base-url', w.mock.baseUrl], { env: { ...w.env, USER: 'jo' }, fetch: w.mock.fetch });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(r.json.data.status, 'approved');
    assert.equal(w.mock.commentsOn(id).length, 1);
  });

  test('approve.js refuses to run in an autonomous run: approval is a person\'s act', async () => {
    const w = setup();
    const id = w.mock.seedIssue({ title: 'bug', body: 'qafp1111111111aa', labels: ['bug'] });
    await run(proposeMain, ['--plan', planFile(w, planOf([commentAction(String(id))])), '--config', w.config], { env: w.env });
    const r = await run(approveMain, ['run-1', '1', '--confirm', hashOf(w, 1).slice(0, 12), '--config', w.config, '--base-url', w.mock.baseUrl], { env: { ...w.env, QA_AUTONOMOUS: '1' }, fetch: w.mock.fetch });
    assert.equal(r.code, 2);
    assert.match(r.err, /person/);
    assert.deepEqual(w.mock.commentsOn(id), []);
    assert.equal(auditOf(w, 'approval').length, 0);
  });

  test('approve.js refuses without a terminal: a headless session has none, so a model cannot approve, whatever its environment says', async () => {
    const w = setup();
    const id = w.mock.seedIssue({ title: 'bug', body: 'qafp1111111111aa', labels: ['bug'] });
    await run(proposeMain, ['--plan', planFile(w, planOf([commentAction(String(id))])), '--config', w.config], { env: w.env });
    for (const env of [{ ...w.env }, { ...w.env, QA_AUTONOMOUS: '0' }, { ...w.env, QA_AUTONOMOUS: '' }]) {
      const r = await run(approveMain, ['run-1', '1', '--confirm', hashOf(w, 1).slice(0, 12), '--config', w.config, '--base-url', w.mock.baseUrl], { env, fetch: w.mock.fetch, tty: false });
      assert.equal(r.code, 2);
      assert.match(r.err, /terminal/);
    }
    assert.deepEqual(w.mock.commentsOn(id), []);
    assert.equal(auditOf(w, 'approval').length, 0);
  });

  test('approve.js needs --confirm to approve', async () => {
    const w = setup();
    const id = w.mock.seedIssue({ title: 'bug', body: 'qafp1111111111aa', labels: ['bug'] });
    await run(proposeMain, ['--plan', planFile(w, planOf([commentAction(String(id))])), '--config', w.config], { env: w.env });
    const r = await run(approveMain, ['run-1', '1', '--config', w.config, '--base-url', w.mock.baseUrl], { env: w.env, fetch: w.mock.fetch });
    assert.equal(r.code, 1);
    assert.equal(r.json.error.code, 'CONFIRM');
    assert.deepEqual(w.mock.commentsOn(id), []);
  });

  test('approve.js --reject needs no tracker at all', async () => {
    const w = setup();
    await run(proposeMain, ['--plan', planFile(w, planOf([bugAction()])), '--config', w.config, '--drafts-dir', draftsDir(w)], { env: w.env });
    const r = await run(approveMain, ['run-1', '1', '--reject', '--config', w.config], { env: {} });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(r.json.data.status, 'rejected');
  });

  test('approve.js reports a refusal as JSON with its code and exits 1', async () => {
    const w = setup();
    const r = await run(approveMain, ['run-1', '9', '--confirm', 'abcdef12', '--config', w.config, '--base-url', w.mock.baseUrl], { env: w.env, fetch: w.mock.fetch });
    assert.equal(r.code, 1);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error.code, 'NOT_FOUND');
  });
});
