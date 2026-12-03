'use strict';

// The resume guard (docs/resume-guard-design.md): a retry after an attempt whose outcome is UNKNOWN (a timeout, a dropped connection, a 5xx, a dead owner) must not
// trust a listing that lags a fresh write. It looks for the key's marker once; on a miss it waits out the rest of the lag window and lets the normal lookup run again.
// Time is injected (`now`, `sleep`), so none of these really waits.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runOnce, ledgerKey, WRITE_BOUND_MS, AMBIGUOUS } = require('../../scripts/tracker/lib/once');
const { connect } = require('../../scripts/tracker/lib/connect');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const { validate, DEFAULTS, LIMITS } = require('../../scripts/ledger/lib/config');
const { workspace: makeWorkspace } = require('./workspace');

const CASES_MD = path.join(__dirname, '..', '..', 'demo', 'expected', 'DEMO-101-test-cases.md');
const W = 30000;
const START = Date.parse('2026-12-03T10:00:00Z');
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const input = { title: 'Totals wrong with a coupon', body: 'steps...', idempotencyKey: 'rg-1' };

// One clock for the ledger and for runOnce; `sleep` advances it and records what it was asked to wait. `onSleep` is how the tracker's listing "catches up".
function clock(onSleep = () => {}) {
  const c = { t: START, slept: [], now: () => c.t, advance: (ms) => { c.t += ms; } };
  c.sleep = async (ms) => { c.slept.push(ms); c.t += ms; onSleep(); };
  return c;
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'resume-guard-'));
const issueLists = (w) => w.mock.calls.filter((x) => x.method === 'GET' && /\/issues$/.test(x.path));

function githubWorld(opts = {}) {
  const w = makeWorkspace('github', { casesFile: CASES_MD });
  const c = clock(() => w.mock.settle());
  const ledger = openLedger({ dir: path.join(w.dir, 'ledger'), now: c.now });
  const adapter = connect({ configPath: w.config, baseUrl: w.mock.baseUrl, env: { [w.mock.tokenEnv]: w.mock.token }, fetch: w.mock.fetch });
  if (opts.listLag !== false) w.mock.state.listLag = true;
  const go = (extra = {}) => runOnce(adapter, 'create-bug', input, { ledger, runId: 'r1', now: c.now, sleep: c.sleep, lagWindowMs: W, ...extra });
  const key = ledgerKey(adapter, 'create-bug', input.idempotencyKey);
  return { w, c, ledger, adapter, go, key };
}
const loseResponse = (w) => w.mock.inject({ method: 'POST', match: w.mock.paths.create, networkError: true, afterCommit: true });

// A tracker that is not a mock: only what runOnce and run() touch. `visible` is what the key lookup can see right now.
function stubAdapter(state = {}) {
  const s = { lookups: 0, created: 0, visible: false, ...state };
  return {
    s,
    source: 'stub',
    findByKey: async () => { s.lookups += 1; return s.visible ? { id: 'old', url: 'u' } : null; },
    findCommentByKey: async () => { s.lookups += 1; return s.visible ? { id: 'old-comment' } : null; },
    createBug: async () => { s.created += 1; return { id: 'new', url: 'u' }; },
    comment: async () => { s.created += 1; return { id: 'new-comment' }; },
  };
}
// An earlier attempt that ended in `code`, as the ledger records it.
function priorFailure(ledger, adapter, op, key, code) {
  const k = ledgerKey(adapter, op, key);
  ledger.claim(k, { runId: 'earlier' });
  ledger.fail(k, { code });
}

describe('the reproduction: a lost response, a lagging list, an immediate retry', () => {
  test('is the duplicate the guard exists to stop: with the guard off (window 0) the retry makes a second item', async () => {
    const { w, c, go } = githubWorld();
    loseResponse(w);
    await assert.rejects(() => go(), (e) => e.code === 'NETWORK');
    c.advance(1000);
    const r = await go({ lagWindowMs: 0 });
    assert.equal(w.mock.createdItems().length, 2, 'today\'s behaviour: the retry could not see the first item');
    assert.deepEqual(c.slept, []);
    assert.equal(r.deduplicated, false);
  });

  test('with the guard on, the retry waits out the rest of the window, finds the first item and creates nothing', async () => {
    const { w, c, go } = githubWorld();
    loseResponse(w);
    await assert.rejects(() => go(), (e) => e.code === 'NETWORK');
    const firstId = w.mock.createdItems()[0].id;
    c.advance(1000);
    const r = await go();
    assert.equal(w.mock.createdItems().length, 1, 'no second item');
    assert.equal(r.deduplicated, true);
    assert.equal(String(r.id), String(firstId));
    assert.deepEqual(c.slept, [W - 1000], 'the earlier attempt ended 1 s ago, so the window has 29 s left');
    assert.equal(r.lagWaitMs, W - 1000);
    assert.equal(r.lagUnconfirmed, undefined);
  });

  test('when the item is visible at once there is no wait', async () => {
    const { w, c, go } = githubWorld({ listLag: false });
    loseResponse(w);
    await assert.rejects(() => go(), (e) => e.code === 'NETWORK');
    c.advance(1000);
    const r = await go();
    assert.equal(r.deduplicated, true);
    assert.deepEqual(c.slept, []);
    assert.equal(r.lagWaitMs, undefined);
    assert.equal(w.mock.createdItems().length, 1);
  });

  test('the wait elapses and the list still shows nothing: it creates, says so, and the marker dedupes a later retry', async () => {
    const { w, c, go } = githubWorld();
    c.sleep = async (ms) => { c.slept.push(ms); c.t += ms; }; // the list does NOT catch up
    loseResponse(w);
    await assert.rejects(() => go(), (e) => e.code === 'NETWORK');
    c.advance(1000);
    const warnings = [];
    const r = await go({ sleep: c.sleep, warn: (m) => warnings.push(m) });
    assert.equal(r.lagUnconfirmed, true);
    assert.equal(r.lagWaitMs, W - 1000);
    assert.ok(warnings.some((m) => /no item with this key was visible after waiting 29s; created under the same key/.test(m)), JSON.stringify(warnings));
    assert.equal(w.mock.createdItems().length, 2, 'the limit that is left: a list that never catches up inside the window');
  });
});

describe('what counts as an unknown outcome (decision 1)', () => {
  for (const code of ['TIMEOUT', 'NETWORK', 'UPSTREAM_ERROR', 'UNEXPECTED']) {
    test(`a failed attempt with ${code} waits: the tracker may have committed it`, async () => {
      const a = stubAdapter();
      const c = clock(() => { a.s.visible = true; });
      const l = openLedger({ dir: tmp(), now: c.now });
      priorFailure(l, a, 'create-bug', input.idempotencyKey, code);
      c.advance(2000);
      const r = await runOnce(a, 'create-bug', input, { ledger: l, runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
      assert.deepEqual(c.slept, [W - 2000]);
      assert.equal(r.deduplicated, true);
      assert.equal(a.s.created, 0);
    });
  }

  for (const code of ['VALIDATION', 'FORBIDDEN', 'UNAUTHENTICATED', 'NOT_FOUND', 'CONFIG', 'RATE_LIMITED']) {
    test(`a failed attempt with ${code} does not wait: the tracker answered no, so nothing was created`, async () => {
      const a = stubAdapter();
      const c = clock();
      const l = openLedger({ dir: tmp(), now: c.now });
      priorFailure(l, a, 'create-bug', input.idempotencyKey, code);
      c.advance(2000);
      const r = await runOnce(a, 'create-bug', input, { ledger: l, runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
      assert.deepEqual(c.slept, []);
      assert.equal(r.deduplicated, false);
      assert.equal(a.s.lookups, 1, 'only the adapter\'s own lookup: no extra read');
      assert.equal(a.s.created, 1);
    });
  }

  test('the set that waits is exported and is exactly the unknown outcomes', () => {
    assert.deepEqual([...AMBIGUOUS].sort(), ['NETWORK', 'OWNER_GONE', 'TIMEOUT', 'UNEXPECTED', 'UPSTREAM_ERROR']);
  });

  test('a first attempt never waits and makes no extra read', async () => {
    const a = stubAdapter();
    const c = clock();
    const l = openLedger({ dir: tmp(), now: c.now });
    const r = await runOnce(a, 'create-bug', input, { ledger: l, runId: 'r1', now: c.now, sleep: c.sleep, lagWindowMs: W });
    assert.deepEqual(c.slept, []);
    assert.equal(a.s.lookups, 1);
    assert.equal(r.deduplicated, false);
  });

  test('a key the ledger knows is done never waits and never asks the tracker', async () => {
    const a = stubAdapter();
    const c = clock();
    const l = openLedger({ dir: tmp(), now: c.now });
    await runOnce(a, 'create-bug', input, { ledger: l, runId: 'r1', now: c.now, sleep: c.sleep, lagWindowMs: W });
    const again = await runOnce(a, 'create-bug', input, { ledger: l, runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
    assert.equal(again.fromLedger, true);
    assert.deepEqual(c.slept, []);
    assert.equal(a.s.lookups, 1);
  });
});

describe('how long it waits: latestCreate + window - now (decision 2, design section 2)', () => {
  const deadOwner = (a, c, dir) => {
    const dead = openLedger({ dir, pid: deadPid(), now: c.now });
    dead.claim(ledgerKey(a, 'create-bug', input.idempotencyKey), { runId: 'dead' });
  };

  test('a dead owner whose claim is young: the item may have been created up to now, so the whole window', async () => {
    const a = stubAdapter();
    const c = clock(() => { a.s.visible = true; });
    const dir = tmp();
    deadOwner(a, c, dir);
    c.advance(2000);
    const r = await runOnce(a, 'create-bug', input, { ledger: openLedger({ dir, now: c.now }), runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
    assert.deepEqual(c.slept, [W]);
    assert.equal(r.resumed, true);
    assert.equal(r.deduplicated, true);
  });

  test('a dead owner 70 s on: no write outlives 60 s, so the item is at least 10 s old and 20 s remain', async () => {
    const a = stubAdapter();
    const c = clock(() => { a.s.visible = true; });
    const dir = tmp();
    deadOwner(a, c, dir);
    c.advance(70000);
    await runOnce(a, 'create-bug', input, { ledger: openLedger({ dir, now: c.now }), runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
    assert.deepEqual(c.slept, [WRITE_BOUND_MS + W - 70000]);
  });

  test('a dead owner more than 90 s on: the window has passed, no wait and no extra read', async () => {
    const a = stubAdapter({ visible: true });
    const c = clock();
    const dir = tmp();
    deadOwner(a, c, dir);
    c.advance(200000);
    const r = await runOnce(a, 'create-bug', input, { ledger: openLedger({ dir, now: c.now }), runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
    assert.deepEqual(c.slept, []);
    assert.equal(a.s.lookups, 1);
    assert.equal(r.deduplicated, true);
  });

  test('a dead owner that never got to write: it waits, then creates once, and says it could not confirm', async () => {
    const a = stubAdapter();
    const c = clock();
    const dir = tmp();
    deadOwner(a, c, dir);
    c.advance(2000);
    const warnings = [];
    const r = await runOnce(a, 'create-bug', input, { ledger: openLedger({ dir, now: c.now }), runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W, warn: (m) => warnings.push(m) });
    assert.deepEqual(c.slept, [W]);
    assert.equal(a.s.created, 1);
    assert.equal(r.lagUnconfirmed, true);
    assert.equal(r.resumed, true);
    assert.ok(warnings.some((m) => /no item with this key was visible after waiting 30s/.test(m)));
  });

  test('a failed attempt anchors on when it ended, not when it started', async () => {
    const a = stubAdapter();
    const c = clock(() => { a.s.visible = true; });
    const l = openLedger({ dir: tmp(), now: c.now });
    const k = ledgerKey(a, 'create-bug', input.idempotencyKey);
    l.claim(k, { runId: 'earlier' });
    c.advance(15000); // a request that timed out after 15 s
    l.fail(k, { code: 'TIMEOUT' });
    c.advance(1000);
    await runOnce(a, 'create-bug', input, { ledger: l, runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
    assert.deepEqual(c.slept, [W - 1000]);
  });

  test('a claim with no usable timestamps (written before this change) counts as just now: the whole window', async () => {
    const a = stubAdapter();
    const c = clock(() => { a.s.visible = true; });
    const fake = {
      host: 'h',
      claim: () => ({ won: true, tookOverFailed: true, claim: { claimId: 'x', claimedAt: new Date(c.t).toISOString(), previousFailure: { code: 'NETWORK' } } }),
      complete: () => ({ changed: true }), fail: () => ({ changed: true }), audit: () => {},
    };
    await runOnce(a, 'create-bug', input, { ledger: fake, runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
    assert.deepEqual(c.slept, [W]);
  });

  test('the wait is never longer than the window, whatever the timestamps say', async () => {
    const a = stubAdapter();
    const c = clock(() => { a.s.visible = true; });
    const later = new Date(c.t + 3600 * 1000).toISOString(); // a claim "from the future" (a clock that moved)
    const fake = {
      host: 'h',
      claim: () => ({ won: true, tookOverFailed: true, claim: { claimId: 'x', claimedAt: later, previousFailure: { code: 'NETWORK', at: later, claimedAt: later } } }),
      complete: () => ({ changed: true }), fail: () => ({ changed: true }), audit: () => {},
    };
    await runOnce(a, 'create-bug', input, { ledger: fake, runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
    assert.deepEqual(c.slept, [W]);
  });
});

describe('the window setting (decision 3)', () => {
  test('0 is exactly today: no guard, no extra read, no wait, no new fields', async () => {
    const a = stubAdapter();
    const c = clock();
    const l = openLedger({ dir: tmp(), now: c.now });
    priorFailure(l, a, 'create-bug', input.idempotencyKey, 'NETWORK');
    const r = await runOnce(a, 'create-bug', input, { ledger: l, runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: 0 });
    assert.deepEqual(c.slept, []);
    assert.equal(a.s.lookups, 1);
    assert.equal('lagWaitMs' in r, false);
    assert.equal('lagUnconfirmed' in r, false);
  });

  test('left out, the default is 30 s', async () => {
    const a = stubAdapter();
    const c = clock(() => { a.s.visible = true; });
    const l = openLedger({ dir: tmp(), now: c.now });
    priorFailure(l, a, 'create-bug', input.idempotencyKey, 'NETWORK');
    await runOnce(a, 'create-bug', input, { ledger: l, runId: 'r2', now: c.now, sleep: c.sleep });
    assert.deepEqual(c.slept, [W]);
  });

  test('ledger.listLagWindowMs is validated: 0 to 300000, a whole number', () => {
    assert.equal(DEFAULTS.listLagWindowMs, 30000);
    assert.deepEqual(LIMITS.listLagWindowMs, [0, 300000]);
    assert.doesNotThrow(() => validate({ listLagWindowMs: 0 }, 'x'));
    assert.doesNotThrow(() => validate({ listLagWindowMs: 300000 }, 'x'));
    for (const bad of [-1, 300001, 1.5, '30', null]) assert.throws(() => validate({ listLagWindowMs: bad }, 'x'), /"ledger.listLagWindowMs"/, String(bad));
  });

  test('the schema names it with the same default and bounds', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'qa-config.schema.json'), 'utf8'));
    const p = schema.properties.ledger.properties.listLagWindowMs;
    assert.equal(p.type, 'integer');
    assert.equal(p.default, DEFAULTS.listLagWindowMs);
    assert.deepEqual([p.minimum, p.maximum], LIMITS.listLagWindowMs);
  });
});

describe('a comment is a keyed write too', () => {
  test('a comment retried after a timeout looks through findCommentByKey, waits on a miss, and finds it', async () => {
    const a = stubAdapter();
    a.findByKey = async () => { throw new Error('a comment is looked up in its ticket\'s comments, not among the items'); };
    const c = clock(() => { a.s.visible = true; });
    const l = openLedger({ dir: tmp(), now: c.now });
    const commentInput = { id: '5', body: 'seen again', idempotencyKey: 'c-1' };
    const k = ledgerKey(a, 'comment', commentInput.idempotencyKey);
    l.claim(k, { runId: 'earlier' });
    l.fail(k, { code: 'TIMEOUT' });
    c.advance(3000);
    const r = await runOnce(a, 'comment', commentInput, { ledger: l, runId: 'r2', now: c.now, sleep: c.sleep, lagWindowMs: W });
    assert.deepEqual(c.slept, [W - 3000]);
    assert.equal(r.deduplicated, true);
    assert.equal(a.s.created, 0);
  });
});

describe('the ledger records when the earlier attempt ended', () => {
  test('a failed claim that is taken over keeps its error and carries when it started and ended', () => {
    const c = clock();
    const l = openLedger({ dir: tmp(), now: c.now });
    l.claim('stub/create-bug/k1', { runId: 'a' });
    c.advance(5000);
    l.fail('stub/create-bug/k1', { code: 'NETWORK' });
    c.advance(1000);
    const again = l.claim('stub/create-bug/k1', { runId: 'b' });
    assert.equal(again.won, true);
    assert.equal(again.tookOverFailed, true);
    assert.deepEqual(again.claim.previousFailure, { code: 'NETWORK', claimedAt: new Date(START).toISOString(), at: new Date(START + 5000).toISOString() });
  });
});

describe('through the commands', () => {
  test('post-tests: the window comes from the ledger block, and the report says what the guard did', async () => {
    const w = makeWorkspace('github', { casesFile: CASES_MD });
    const cfg = JSON.parse(fs.readFileSync(w.config, 'utf8'));
    fs.writeFileSync(w.config, JSON.stringify({ ...cfg, ledger: { listLagWindowMs: 40 } }));
    w.mock.state.listLag = true;
    loseResponse(w);
    const first = await w.post(['--run-id', 'run-a']);
    assert.equal(first.code, 1);
    const retry = await w.post(['--run-id', 'run-a']);
    assert.equal(retry.code, 0, retry.out);
    const waited = retry.json.tests.filter((t) => t.lagWaitMs !== undefined);
    assert.equal(waited.length, 1, 'only the case whose answer was lost waited');
    assert.ok(waited[0].lagWaitMs > 0 && waited[0].lagWaitMs <= 40, String(waited[0].lagWaitMs));
    assert.equal(waited[0].lagUnconfirmed, true, 'this mock\'s list does not catch up in 40 ms, so it could not confirm');
    assert.ok(retry.json.warnings.some((m) => /no item with this key was visible after waiting/.test(m)), JSON.stringify(retry.json.warnings));
  });
});
