'use strict';

// Phase 5, slice 3: a person approves the quarantine proposal of a run (approve.js <run> quarantine --confirm <hash>). Approving builds the qa/quarantine-<run> branch (apply.js) and
// publishes it as a pull request (publish-heal.js --approved). Real git against a local bare remote; `gh` is a recording fake.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { world, git, FLAKY, DAY } = require('./world');
const file = require('../../scripts/quarantine/file');
const evaluate = require('../../scripts/quarantine/evaluate');
const approve = require('../../scripts/autonomy/approve');

const RUN = 'tonight';
const capture = () => { const o = { text: '', err: '' }; o.stdout = { write: (s) => { o.text += s; return true; } }; o.stderr = { write: (s) => { o.err += s; return true; } }; return o; };

// a world with a proposal for RUN written by the real evaluate.js, and the doubles for gh
async function proposed({ list, autonomy } = {}) {
  const w = world({ list, ...(autonomy ? { autonomy } : {}) });
  w.history({ flaky: FLAKY });
  const o = capture();
  const was = process.cwd();
  process.chdir(w.repo);
  try { await evaluate.main({ argv: ['--run-id', RUN, '--config', w.config, '--cwd', w.repo], env: { CLAUDE_PROJECT_DIR: w.repo }, stdout: o.stdout, stderr: o.stderr, now: w.now }); } finally { process.chdir(was); }
  w.proposalFile = path.join(w.repo, '.qa-ledger', 'proposals', RUN, 'quarantine.json');
  w.proposal = () => JSON.parse(fs.readFileSync(w.proposalFile, 'utf8'));
  w.hash = w.proposal().inputHash;
  w.prs = [];
  w.failCreate = false;
  w.gh = (args) => {
    if (args[1] === 'list') return JSON.stringify(w.prs);
    if (args[1] === 'create') { if (w.failCreate) throw new Error('gh: could not create'); const url = `https://github.example/o/r/pull/${w.prs.length + 3}`; w.prs.push({ number: w.prs.length + 3, url, title: args[args.indexOf('--title') + 1] }); return `${url}\n`; }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  w.approve = async (extra = [], over = {}) => {
    const out = capture();
    const was2 = process.cwd();
    process.chdir(w.repo);
    try {
      const code = await approve.main({ argv: [RUN, 'quarantine', '--config', w.config, '--cwd', w.repo, ...extra], env: { CLAUDE_PROJECT_DIR: w.repo, USER: 'dana', ...(over.env || {}) }, stdin: over.stdin || { isTTY: true }, stdout: out.stdout, stderr: out.stderr, now: over.now || w.now, gh: w.gh });
      return { code, doc: out.text ? JSON.parse(out.text) : null, err: out.err };
    } finally { process.chdir(was2); }
  };
  return w;
}
const approvals = (w) => w.audit('approval').map((e) => e.decision);

describe('approving a quarantine proposal', () => {
  test('builds the branch, pushes it, opens the pull request, and records who approved what', async () => {
    const w = await proposed();
    const r = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.doc.data.status, 'approved');
    assert.equal(r.doc.data.result.branch, 'qa/quarantine-tonight');
    assert.match(r.doc.data.result.url, /\/pull\/3$/);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main', 'refs/heads/qa/quarantine-tonight']);
    assert.deepEqual(w.prs.map((p) => p.title), ['QA quarantine: qa/quarantine-tonight']);
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');
    assert.deepEqual(file.parse(git(w.repo, 'show', 'qa/quarantine-tonight:qa-quarantine.json')).map((e) => e.name), ['logs in']);
    const [approval] = w.audit('approval');
    assert.deepEqual([approval.n, approval.decision, approval.key, approval.by, approval.inputHash], [0, 'approved', 'quarantine/tonight', 'dana', w.hash]);
    assert.ok(w.audit('gate.allow').some((e) => e.action === 'quarantine' && e.op === 'push+pr:approved'));
    assert.deepEqual([w.proposal().status, w.proposal().result.branch], ['approved', 'qa/quarantine-tonight']);
  });

  test('approving again changes nothing: no second branch, no second pull request', async () => {
    const w = await proposed();
    await w.approve(['--confirm', w.hash.slice(0, 12)]);
    const again = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(again.code, 0);
    assert.equal(again.doc.data.alreadyDone, true);
    assert.equal(w.prs.length, 1);
    assert.deepEqual(approvals(w), ['approved']);
  });

  test('a tier of off refuses before anything is decided or built: an approval is not a way past it', async () => {
    const w = await proposed();
    fs.writeFileSync(w.config, JSON.stringify({ ledger: { dir: '.qa-ledger' }, triage: { quarantine: {} }, autonomy: { actions: { quarantine: 'off' } } }));
    const r = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(r.code, 1);
    assert.equal(r.doc.error.code, 'TIER_OFF');
    assert.deepEqual(approvals(w), []);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('the kill switch refuses it: nothing decided, built or pushed', async () => {
    const w = await proposed();
    fs.writeFileSync(path.join(w.repo, '.qa-halt'), '');
    const r = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(r.doc.error.code, 'HALTED');
    assert.deepEqual(approvals(w), []);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
  });

  test('--confirm has to be the start of the hash that was shown, so what is approved is what was read', async () => {
    const w = await proposed();
    for (const bad of [[], ['--confirm', 'deadbeef'], ['--confirm', w.hash.slice(0, 6)]]) {
      const r = await w.approve(bad);
      assert.equal(r.doc.error.code, 'CONFIRM');
    }
    assert.deepEqual(approvals(w), []);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('a person who rejects it: no branch ever, and it cannot be approved afterwards', async () => {
    const w = await proposed();
    const r = await w.approve(['--reject']);
    assert.equal(r.doc.data.status, 'rejected');
    const late = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(late.doc.error.code, 'ALREADY_HANDLED');
    assert.deepEqual(w.branches(), ['main']);
    assert.deepEqual(approvals(w), ['rejected']);
  });

  test('a proposal file the harness did not write has no audit record: FORGED', async () => {
    const w = await proposed();
    const p = w.proposal();
    fs.rmSync(path.join(w.repo, '.qa-ledger', 'audit.jsonl'));
    fs.writeFileSync(w.proposalFile, JSON.stringify(p));
    const r = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(r.doc.error.code, 'FORGED');
    assert.deepEqual(w.branches(), ['main']);
  });

  test('a proposal whose changes were edited after it was recorded is TAMPERED, not approved', async () => {
    const w = await proposed();
    const p = w.proposal();
    p.input.changes.push({ change: 'add', spec: 'e2e/other.spec.ts', name: 'slipped in', evidence: { runs: 20, flips: 20, rate: 1, window: 20 } });
    fs.writeFileSync(w.proposalFile, JSON.stringify(p));
    const r = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.ok(['TAMPERED', 'FORGED'].includes(r.doc.error.code), r.doc.error.code);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('a proposal past its expiry is EXPIRED: it is not built, and the expiry is recorded', async () => {
    const w = await proposed();
    const r = await w.approve(['--confirm', w.hash.slice(0, 12)], { now: () => w.now() + 8 * DAY });
    assert.equal(r.doc.error.code, 'EXPIRED');
    assert.deepEqual(approvals(w), ['expired']);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('a list that changed on the default branch since the policy read it is STALE: nothing is approved', async () => {
    const w = await proposed();
    fs.writeFileSync(path.join(w.repo, 'qa-quarantine.json'), file.serialize([{ spec: 'e2e/x.spec.ts', name: 'someone added', since: '2026-12-01T00:00:00Z', reason: 'by hand', evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 }, by: 'dana' }]));
    git(w.repo, 'add', 'qa-quarantine.json'); git(w.repo, 'commit', '-qm', 'list'); git(w.repo, 'push', '-q', 'origin', 'main');
    const r = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(r.doc.error.code, 'STALE');
    assert.deepEqual(approvals(w), []);
    assert.deepEqual(w.branches(), ['main']);
    assert.equal(w.prs.length, 0);
  });

  test('a pull request that could not be opened is retried by approving again: the built branch is reused', async () => {
    const w = await proposed();
    w.failCreate = true;
    const first = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(first.doc.error.code, 'PR_FAILED');
    w.failCreate = false;
    const second = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(second.code, 0, second.err);
    assert.equal(w.prs.length, 1);
    assert.deepEqual(approvals(w), ['approved']);
    assert.equal(w.branches().filter((b) => b.startsWith('qa/quarantine')).length, 1);
  });

  test('a branch that was recorded as kept but is gone is built again, not published from a record', async () => {
    const w = await proposed();
    const { approveQuarantine } = require('../../scripts/autonomy/lib/quarantine-proposals');
    w.ledger.record(RUN, 'quarantine.end', { branch: 'qa/quarantine-tonight', outcome: 'kept', commit: 'abc', root: '/r' });
    const calls = [];
    const r = await approveQuarantine({ ledger: w.ledger, runId: RUN, confirm: w.hash.slice(0, 12), now: w.now, branchExists: () => false, apply: async () => { calls.push('apply'); return { status: 'kept', branch: 'qa/quarantine-tonight' }; }, publish: async () => { calls.push('publish'); return { url: 'u' }; } });
    assert.deepEqual(calls, ['apply', 'publish']);
    assert.equal(r.status, 'approved');
  });

  test('it is a person\'s act: refused in an autonomous run, and without a terminal', async () => {
    const w = await proposed();
    const auto = await w.approve(['--confirm', w.hash.slice(0, 12)], { env: { QA_AUTONOMOUS: '1' } });
    assert.equal(auto.code, 2);
    const noTty = await w.approve(['--confirm', w.hash.slice(0, 12)], { stdin: { isTTY: false } });
    assert.equal(noTty.code, 2);
    assert.deepEqual(approvals(w), []);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('a policy that is not on has nothing to approve', async () => {
    const w = await proposed();
    fs.writeFileSync(w.config, JSON.stringify({ ledger: { dir: '.qa-ledger' } }));
    const r = await w.approve(['--confirm', w.hash.slice(0, 12)]);
    assert.equal(r.code, 2);
  });
});
