'use strict';

// Phase 4, slice 4: act.js executes the plan steps whose tier is `auto`, by code, through the adapters with ledger keys. These tests are about what keeps that
// narrow: a step runs only at `auto` (after flags and dry-run), never when the kill switch is on or the context was resolved inline, never for a plan that
// contradicts itself, and once per key however often it is run. The gate cannot see inside a script, so the script checks all of this itself.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGithubMock } = require('../mocks/tracker-mock/github');
const { connect } = require('../../scripts/tracker/lib/connect');
const { TrackerError } = require('../../scripts/tracker/lib/errors');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const { main: actMain, act } = require('../../scripts/autonomy/act');
const { writeGuard } = require('../../scripts/autonomy/lib/may-write');

const TOKEN = 'qafp0123456789ab';
const FP = 'f'.repeat(16);
const MARKER = `qa-harness-fingerprint: ${TOKEN}`;

function setup({ autonomy, ledger = true } = {}) {
  const mock = createGithubMock();
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-act-'));
  const config = path.join(dir, 'qa-config.json');
  fs.writeFileSync(config, JSON.stringify({ ticketSource: { type: 'github', github: mock.settings }, ...(ledger ? { ledger: { dir: 'ledger' } } : {}), ...(autonomy ? { autonomy } : {}) }));
  const env = { [mock.tokenEnv]: mock.token, CLAUDE_PROJECT_DIR: dir };
  const adapter = connect({ configPath: config, baseUrl: mock.baseUrl, env, fetch: mock.fetch });
  return { mock, dir, config, env, adapter, ledger: openLedger({ dir: path.join(dir, 'ledger') }) };
}
const AUTO = { actions: { fileBug: 'auto', postResults: 'auto' } };

const bugAction = (over = {}) => ({
  key: 'checkout > applies code', test: 'applies code', class: 'product-bug', fingerprint: FP, token: TOKEN, step: 'file-bug', idempotencyKey: `fp-${FP}-run-1`, marker: MARKER, evidence: ['x'], ...over,
});
const commentAction = (id, over = {}) => ({
  key: 'checkout > totals', test: 'totals', class: 'product-bug', fingerprint: 'e'.repeat(16), token: 'qafp1111111111aa', step: 'comment-existing', existing: { id, open: true },
  commentInput: { id, body: 'Run run-1: this failure occurred again.', idempotencyKey: `fp-${'e'.repeat(16)}-run-1-comment` }, ...over,
});
const planOf = (actions, runId = 'run-1') => ({ runId, actions, flaky: [], warnings: [] });
const draft = () => ({ title: 'Discount code ignored at checkout', body: 'Steps: apply SAVE10. Expected 10% off, got none.' });
const auditOf = (w, type) => w.ledger.readAudit().events.filter((e) => e.type === type);

async function run(w, plan, { drafts = { [TOKEN]: draft() }, flags = {}, env = {}, adapter = w.adapter, dryRun = false } = {}) {
  const guard = writeGuard({ env: { ...w.env, ...env }, configPath: w.config, tierFlags: flags, dryRun });
  return act({ plan, ledger: w.ledger, adapter, guard, drafts, warn: () => {} });
}

describe('act: what runs, and what does not', () => {
  test('at auto, a file-bug step files the drafted bug and a comment-existing step posts the plan\'s comment, each once', async () => {
    const w = setup({ autonomy: AUTO });
    const id = String(w.mock.seedIssue({ title: 'old bug', body: 'qafp1111111111aa', labels: ['bug'] }));
    const r = await run(w, planOf([bugAction(), commentAction(id)]));
    assert.deepEqual(r.done.map((d) => d.step), ['file-bug', 'comment-existing']);
    assert.equal(r.failed.length, 0);
    assert.equal(w.mock.createdItems().length, 1);
    assert.ok(w.mock.createdItems()[0].title.includes(draft().title));
    assert.ok(w.mock.createdItems()[0].text.includes(MARKER), 'the fingerprint marker is there, put in by code');
    assert.equal(w.mock.commentsOn(id).length, 1);
  });

  test('a second run writes nothing more: the ledger already holds each key', async () => {
    const w = setup({ autonomy: AUTO });
    const id = String(w.mock.seedIssue({ title: 'old bug', body: 'qafp1111111111aa', labels: ['bug'] }));
    const plan = planOf([bugAction(), commentAction(id)]);
    await run(w, plan);
    const again = await run(w, plan);
    assert.equal(w.mock.createdItems().length, 1);
    assert.equal(w.mock.commentsOn(id).length, 1);
    assert.ok(again.done.every((d) => d.deduplicated === true));
  });

  test('every write is on the audit log as an allowed write by act.js, before the adapter record', async () => {
    const w = setup({ autonomy: AUTO });
    await run(w, planOf([bugAction()]));
    const events = w.ledger.readAudit().events.filter((e) => e.type === 'gate.allow' || e.type === 'action.claimed' || e.type === 'action.done').map((e) => e.type);
    assert.deepEqual(events, ['gate.allow', 'action.claimed', 'action.done']);
    const [allow] = auditOf(w, 'gate.allow');
    assert.deepEqual([allow.action, allow.tier, allow.program, allow.op], ['fileBug', 'auto', 'act.js', 'create-bug']);
    assert.match(allow.commandHash, /^[0-9a-f]{16}$/);
  });

  test('a write whose allow record cannot be written does not happen', async () => {
    const w = setup({ autonomy: AUTO });
    const broken = { ...w.ledger, audit: () => { throw new Error('disk full'); } };
    const guard = writeGuard({ env: w.env, configPath: w.config });
    const r = await act({ plan: planOf([bugAction()]), ledger: broken, adapter: w.adapter, guard, drafts: { [TOKEN]: draft() }, warn: () => {} });
    assert.equal(r.failed[0].code, 'AUDIT');
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('propose and off write nothing and say which tier held them back', async () => {
    for (const tier of ['propose', 'off']) {
      const w = setup({ autonomy: { actions: { fileBug: tier, postResults: 'auto' } } });
      const id = String(w.mock.seedIssue({ title: 'old bug', body: 'qafp1111111111aa', labels: ['bug'] }));
      const seen = w.mock.calls.length;
      const r = await run(w, planOf([bugAction(), commentAction(id)]));
      assert.equal(r.done.length, 0, tier);
      assert.deepEqual(r.skipped.map((s) => s.tier), [tier, tier], 'a comment needs both tiers: the stricter holds it');
      assert.equal(w.mock.calls.length, seen, tier);
    }
  });

  test('an absent autonomy block is propose: nothing is written', async () => {
    const w = setup();
    const r = await run(w, planOf([bugAction()]));
    assert.equal(r.done.length, 0);
    assert.equal(r.skipped[0].tier, 'propose');
  });

  test('--tier can tighten a tier and the dry-run flag or QA_DRY_RUN turns auto into propose', async () => {
    for (const how of [{ flags: { fileBug: 'propose' } }, { dryRun: true }, { env: { QA_DRY_RUN: '1' } }, { env: { QA_TIERS: 'fileBug=off' } }]) {
      const w = setup({ autonomy: AUTO });
      const r = await run(w, planOf([bugAction()]), how);
      assert.equal(r.done.length, 0, JSON.stringify(how));
      assert.equal(w.mock.createdItems().length, 0);
    }
  });

  test('steps that do not write to the tracker are ignored, and so are property-named ones', async () => {
    const w = setup({ autonomy: AUTO });
    const r = await run(w, planOf([{ ...bugAction(), step: 'report-flaky' }, { ...bugAction(), step: 'constructor' }, { ...bugAction(), step: 'propose' }]));
    assert.deepEqual([r.done.length, r.skipped.length, r.failed.length], [0, 0, 0]);
  });

  test('a bug with no draft, or a refused one, is skipped with the reason and does not stop the others', async () => {
    const w = setup({ autonomy: AUTO });
    const id = String(w.mock.seedIssue({ title: 'old bug', body: 'qafp1111111111aa', labels: ['bug'] }));
    const r = await run(w, planOf([bugAction(), commentAction(id)]), { drafts: {} });
    assert.match(r.skipped[0].reason, /draft/);
    assert.equal(r.done.length, 1);
    const v = setup({ autonomy: AUTO });
    const bad = await run(v, planOf([bugAction()]), { drafts: { [TOKEN]: { title: 'a title and no body' } } });
    assert.match(bad.skipped[0].reason, /body/);
  });

  test('a tracker failure on one step is recorded and the next step still runs', async () => {
    const w = setup({ autonomy: AUTO });
    const id = String(w.mock.seedIssue({ title: 'old bug', body: 'qafp1111111111aa', labels: ['bug'] }));
    const flaky = { ...w.adapter, createBug: async () => { throw new TrackerError('FORBIDDEN', 'no'); } };
    const r = await run(w, planOf([bugAction(), commentAction(id)]), { adapter: flaky });
    assert.deepEqual(r.failed.map((f) => f.code), ['FORBIDDEN']);
    assert.equal(r.done.length, 1);
  });
});

describe('act: a plan that contradicts itself is not acted on', () => {
  test('a comment whose target is not the report the plan found, or whose key is not this fingerprint\'s, is refused', async () => {
    const w = setup({ autonomy: AUTO });
    const a = commentAction('7');
    const r = await run(w, planOf([
      { ...a, commentInput: { ...a.commentInput, id: '8' } },
      { ...a, commentInput: { ...a.commentInput, idempotencyKey: 'fp-aaaa-run-1-comment' } },
      { ...a, commentInput: { ...a.commentInput, idempotencyKey: `fp-${'e'.repeat(16)}-run-2-comment` } },
    ]));
    assert.equal(r.done.length, 0);
    assert.equal(r.refused.length, 3);
    assert.match(r.refused[0].reason, /plan/);
    assert.equal(w.mock.calls.length, 0);
  });

  test('a bug whose key is not this fingerprint\'s for this run, or whose marker is for another token, is refused', async () => {
    const w = setup({ autonomy: AUTO });
    const r = await run(w, planOf([bugAction({ idempotencyKey: 'fp-aaaa-run-1' }), bugAction({ idempotencyKey: `fp-${FP}-run-2` }), bugAction({ marker: 'qa-harness-fingerprint: qafp999999999999' })]));
    assert.equal(r.refused.length, 3);
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('a plan with a bad run id or a step that is not an object is a usage error, before anything is written', async () => {
    const w = setup({ autonomy: AUTO });
    await assert.rejects(run(w, planOf([bugAction(), { token: 'x' }])), (e) => e.isUsage);
    await assert.rejects(run(w, planOf([bugAction()], '../x')), (e) => e.isUsage);
    assert.equal(w.mock.createdItems().length, 0);
  });
});

describe('act: the kill switch and the inline boundary', () => {
  test('QA_KILL=1 or a .qa-halt file stops every write, is recorded, and is reported as halted', async () => {
    for (const how of ['env', 'file']) {
      const w = setup({ autonomy: AUTO });
      if (how === 'file') fs.writeFileSync(path.join(w.dir, '.qa-halt'), '');
      const r = await run(w, planOf([bugAction()]), { env: how === 'env' ? { QA_KILL: '1' } : {} });
      assert.equal(r.halted, true, how);
      assert.equal(r.done.length, 0);
      assert.equal(w.mock.createdItems().length, 0);
      assert.equal(auditOf(w, 'halt')[0].source, how);
    }
  });

  test('a halt that appears between two steps stops the second', async () => {
    const w = setup({ autonomy: AUTO });
    const id = String(w.mock.seedIssue({ title: 'old bug', body: 'qafp1111111111aa', labels: ['bug'] }));
    const halting = { ...w.adapter, createBug: async (input) => { const r = await w.adapter.createBug(input); fs.writeFileSync(path.join(w.dir, '.qa-halt'), ''); return r; } };
    const r = await run(w, planOf([bugAction(), commentAction(id)]), { adapter: halting });
    assert.equal(r.done.length, 1);
    assert.equal(r.halted, true);
    assert.equal(w.mock.commentsOn(id).length, 0);
  });

  test('a run whose context was resolved inline writes nothing, whatever the tiers say', async () => {
    for (const mode of ['inline', 'weird']) {
      const w = setup({ autonomy: AUTO });
      const r = await run(w, planOf([bugAction()]), { env: { QA_CONTEXT_MODE: mode } });
      assert.equal(r.done.length, 0);
      assert.equal(r.refused[0].code, mode === 'inline' ? 'INLINE_CONTEXT' : 'BAD_CONTEXT_MODE');
      assert.equal(w.mock.createdItems().length, 0);
    }
  });

  test('QA_TIERS can tighten and never loosen: a loosening is an error, not a write', () => {
    const w = setup({ autonomy: { actions: { fileBug: 'propose' } } });
    assert.throws(() => writeGuard({ env: { ...w.env, QA_TIERS: 'fileBug=auto' }, configPath: w.config }), (e) => e.isUsage);
  });

  test('no config means no tiers: the guard refuses to be made', () => {
    assert.throws(() => writeGuard({ env: { CLAUDE_PROJECT_DIR: os.tmpdir() }, configPath: path.join(os.tmpdir(), 'nope-qa-config.json') }), (e) => e.code === 'NO_CONFIG');
  });
});

describe('act: the command', () => {
  const cli = async (w, argv, { env } = {}) => {
    let out = ''; let err = '';
    const code = await actMain({ argv, env: env || w.env, fetch: w.mock.fetch, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err, json: out ? JSON.parse(out) : null };
  };
  const files = (w, plan, drafts = { [TOKEN]: draft() }) => {
    const p = path.join(w.dir, 'plan.json'); fs.writeFileSync(p, JSON.stringify({ ok: true, data: plan }));
    const d = path.join(w.dir, 'drafts'); fs.mkdirSync(d, { recursive: true });
    for (const [t, v] of Object.entries(drafts)) fs.writeFileSync(path.join(d, `${t}.json`), JSON.stringify(v));
    return { p, d };
  };

  test('act.js --plan reads the plan and the drafts, writes at auto, and prints what was done', async () => {
    const w = setup({ autonomy: AUTO });
    const { p, d } = files(w, planOf([bugAction()]));
    const r = await cli(w, ['--plan', p, '--drafts-dir', d, '--config', w.config, '--base-url', w.mock.baseUrl]);
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(r.json.data.done.length, 1);
    assert.equal(w.mock.createdItems().length, 1);
  });

  test('exit codes: 3 when halted, 2 for a usage error', async () => {
    const w = setup({ autonomy: AUTO });
    const { p, d } = files(w, planOf([bugAction()]));
    fs.writeFileSync(path.join(w.dir, '.qa-halt'), '');
    assert.equal((await cli(w, ['--plan', p, '--drafts-dir', d, '--config', w.config, '--base-url', w.mock.baseUrl])).code, 3);
    assert.equal((await cli(w, ['--plan', p, '--config', w.config, '--tier', 'fileBug=auto=x'])).code, 2);
  });

  test('act.js needs a ledger: a write that is not in one could not be told from a repeat', async () => {
    const w = setup({ autonomy: AUTO, ledger: false });
    const { p } = files(w, planOf([bugAction()]));
    const r = await cli(w, ['--plan', p, '--config', w.config]);
    assert.equal(r.code, 2);
    assert.match(r.err, /ledger/);
  });

  test('act.js refuses a --tier that loosens the project\'s tier', async () => {
    const w = setup({ autonomy: { actions: { fileBug: 'off' } } });
    const { p } = files(w, planOf([bugAction()]));
    const r = await cli(w, ['--plan', p, '--config', w.config, '--tier', 'fileBug=auto']);
    assert.equal(r.code, 2);
  });
});

describe('post-report: the run summary on its ticket', () => {
  const { contradiction } = require('../../scripts/autonomy/act');
  const { reportKey } = require('../../scripts/lib/ids');
  const step = (over = {}) => ({ step: 'post-report', commentInput: { id: '12', body: 'summary', idempotencyKey: reportKey('run-1', '12'), ...over } });

  test('a summary is for the plan\'s own ticket, under this run\'s own key, or it is refused', () => {
    assert.equal(contradiction(step(), 'run-1', '12'), null);
    assert.match(contradiction(step({ id: '13' }), 'run-1', '12'), /not for the ticket/);
    assert.match(contradiction(step(), 'run-1', undefined), /not for the ticket/);
    assert.match(contradiction(step({ idempotencyKey: reportKey('run-2', '12') }), 'run-1', '12'), /key/);
    assert.match(contradiction({ step: 'post-report' }, 'run-1', '12'), /no comment input/);
  });
});

describe('post-report: only from the launcher\'s own plan', () => {
  const { act } = require('../../scripts/autonomy/act');
  const { propose } = require('../../scripts/autonomy/lib/proposals');
  const plan = { runId: 'run-1', ticket: '12', actions: [{ step: 'post-report', commentInput: { id: '12', body: 'planted', idempotencyKey: require('../../scripts/lib/ids').reportKey('run-1', '12') } }] };
  const tier = (t) => ({ actions: { postResults: { effective: t } } });

  test('without --report a summary step in a plan is neither posted nor proposed', async () => {
    const out = await act({ plan, ledger: null, adapter: null, guard: { tiers: tier('auto') } });
    assert.match(out.refused[0].reason, /only from the launcher/); // otherwise a good step: nothing else would refuse it
    assert.equal(out.done.length, 0);
    const p = propose({ plan, ledger: { dir: '/nonexistent', readAudit: () => ({ events: [] }) }, tiers: tier('propose') });
    assert.equal(p.written.length, 0);
    assert.equal(p.skipped.length, 1);
  });
});

describe('post-report: its keys are its own', () => {
  const { propose } = require('../../scripts/autonomy/lib/proposals');
  test('a comment step carrying a summary key is not proposed', () => {
    const plan = { runId: 'run-1', actions: [{ step: 'comment-existing', token: 'qafp000000000000', commentInput: { id: '7', body: 'x', idempotencyKey: 'report-abc' } }] };
    const out = propose({ plan, ledger: { dir: '/nonexistent', readAudit: () => ({ events: [] }) }, tiers: { actions: { postResults: { effective: 'propose' }, fileBug: { effective: 'propose' } } } });
    assert.equal(out.written.length, 0);
    assert.match(out.skipped[0].reason, /only a run summary/);
  });
});
