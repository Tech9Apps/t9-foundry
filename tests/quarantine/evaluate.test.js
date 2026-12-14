'use strict';

// Phase 5, slice 3: evaluate.js runs the quarantine policy against the ledger and records what it would change; at `propose` it also writes the one proposal a person approves.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { world, FLAKY } = require('./world');
const file = require('../../scripts/quarantine/file');
const { main } = require('../../scripts/quarantine/evaluate');
const { proposedChanges } = require('../../scripts/quarantine/branch');

const run = async (w, extra = [], env = {}) => {
  let text = ''; let err = '';
  const was = process.cwd();
  process.chdir(w.repo);
  try {
    const code = await main({ argv: ['--run-id', 'tonight', '--config', w.config, '--cwd', w.repo, ...extra], env: { CLAUDE_PROJECT_DIR: w.repo, ...env }, stdout: { write: (s) => { text += s; return true; } }, stderr: { write: (s) => { err += s; return true; } }, now: w.now });
    return { code, doc: text ? JSON.parse(text) : null, err };
  } finally { process.chdir(was); }
};
const proposalFile = (w) => path.join(w.repo, '.qa-ledger', 'proposals', 'tonight', 'quarantine.json');

describe('evaluate.js', () => {
  test('records the policy\'s change with its evidence, and at propose writes ONE proposal and an audit record', async () => {
    const w = world();
    w.history({ flaky: FLAKY });
    const r = await run(w);
    assert.equal(r.code, 0);
    assert.equal(r.doc.data.status, 'evaluated');
    assert.deepEqual(r.doc.data.changes.map((c) => [c.change, c.spec, c.name, c.evidence.flips, c.evidence.runs]), [['add', 'e2e/a.spec.ts', 'logs in', 8, 20]]);
    assert.deepEqual(proposedChanges(w.ledger, 'tonight'), [{ change: 'add', spec: 'e2e/a.spec.ts', name: 'logs in', evidence: { runs: 20, flips: 8, rate: 0.4, window: 20 } }]);
    const p = JSON.parse(fs.readFileSync(proposalFile(w), 'utf8'));
    assert.equal(p.status, 'pending');
    assert.equal(p.op, 'quarantine');
    assert.equal(p.input.listHash, file.listHash([]));
    const rec = w.audit('proposal');
    assert.equal(rec.length, 1);
    assert.deepEqual([rec[0].n, rec[0].op, rec[0].key, rec[0].inputHash], [0, 'quarantine', 'quarantine/tonight', p.inputHash]);
    assert.equal(r.doc.data.proposal.hash, p.inputHash.slice(0, 12));
  });

  test('at auto the records are all there is: no proposal file, no audit record, nothing in git', async () => {
    const w = world({ autonomy: { actions: { quarantine: 'auto' } } });
    w.history({ flaky: FLAKY });
    const r = await run(w);
    assert.equal(r.doc.data.tier, 'auto');
    assert.equal(proposedChanges(w.ledger, 'tonight').length, 1);
    assert.equal(fs.existsSync(proposalFile(w)), false);
    assert.equal(w.audit('proposal').length, 0);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('at off the policy is not run: nothing is recorded', async () => {
    const w = world({ autonomy: { actions: { quarantine: 'off' } } });
    w.history({ flaky: FLAKY });
    const r = await run(w);
    assert.equal(r.doc.data.status, 'off');
    assert.equal(proposedChanges(w.ledger, 'tonight').length, 0);
  });

  test('without a triage.quarantine block it is not on: disabled, nothing recorded, whatever the tier', async () => {
    const w = world({ autonomy: { actions: { quarantine: 'auto' } } });
    fs.writeFileSync(w.config, JSON.stringify({ ledger: { dir: '.qa-ledger' }, autonomy: { actions: { quarantine: 'auto' } } }));
    w.history({ flaky: FLAKY });
    const r = await run(w);
    assert.equal(r.doc.data.status, 'disabled');
    assert.equal(proposedChanges(w.ledger, 'tonight').length, 0);
  });

  test('a ledger with too little history, or a test that is simply broken, proposes nothing and writes no proposal', async () => {
    const few = world();
    few.history({ runs: 5, flaky: FLAKY });
    assert.deepEqual((await run(few)).doc.data.changes, []);
    assert.equal(fs.existsSync(proposalFile(few)), false);
    const broken = world();
    broken.history({ failing: { 'e2e/a.spec.ts :: logs in': Array.from({ length: 20 }, (_, i) => i) } });
    const r = await run(broken);
    assert.deepEqual(r.doc.data.changes, []);
    assert.equal(fs.existsSync(proposalFile(broken)), false);
  });

  test('the proposal records the hash of the list the policy READ, so approving can tell if it changed', async () => {
    const list = [{ spec: 'e2e/old.spec.ts', name: 'old', since: '2026-10-01T00:00:00Z', reason: 'r', evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 }, by: 'policy' }];
    const w = world({ list });
    w.history({ flaky: FLAKY });
    const r = await run(w);
    assert.equal(r.doc.data.listHash, file.listHash(list));
    assert.equal(JSON.parse(fs.readFileSync(proposalFile(w), 'utf8')).input.listHash, file.listHash(list));
  });

  test('a decided proposal is left as it is when the policy runs again for that run', async () => {
    const w = world();
    w.history({ flaky: FLAKY });
    await run(w);
    const p = JSON.parse(fs.readFileSync(proposalFile(w), 'utf8'));
    fs.writeFileSync(proposalFile(w), JSON.stringify({ ...p, status: 'rejected' }));
    const again = await run(w);
    assert.equal(again.doc.data.proposal.status, 'skipped');
    assert.equal(JSON.parse(fs.readFileSync(proposalFile(w), 'utf8')).status, 'rejected');
  });

  test('a list that cannot be read is an error, not an empty list: nothing is recorded', async () => {
    const w = world();
    fs.writeFileSync(path.join(w.repo, 'qa-quarantine.json'), '{ nope');
    w.history({ flaky: FLAKY });
    const r = await run(w);
    assert.equal(r.code, 2); // a usage error: the file is the project's to fix
    assert.match(r.err, /not valid JSON/);
    assert.equal(proposedChanges(w.ledger, 'tonight').length, 0);
  });

  test('a pull request run reads the list from the base ref, and says so when none was given', async () => {
    const w = world();
    w.history({ flaky: FLAKY });
    const r = await run(w, ['--kind', 'pr']);
    assert.equal(r.code, 2);
    assert.match(r.err, /--quarantine-base/);
    const ok = await run(w, ['--kind', 'pr', '--quarantine-base', 'origin/main']);
    assert.equal(ok.doc.data.source, 'base');
  });

  test('an unknown kind is refused', async () => {
    const w = world();
    assert.equal((await run(w, ['--kind', 'PR'])).code, 2);
  });
});
