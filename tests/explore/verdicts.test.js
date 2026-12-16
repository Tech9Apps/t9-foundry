'use strict';

// Phase 5, slice 6: a finding becomes a plan step in code, never through classify.js, and an exploratory step can only ever be PROPOSED. The cap is a property of where the step came
// from (`origin: "exploratory"`), enforced where steps are executed: the tier resolver's result is capped at propose, act.js refuses the step even when run directly, and propose.js records it,
// so approve.js is the only way it reaches a tracker.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGithubMock } = require('../mocks/tracker-mock/github');
const { connect } = require('../../scripts/tracker/lib/connect');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const tiers = require('../../scripts/autonomy/lib/tiers');
const proposals = require('../../scripts/autonomy/lib/proposals');
const { act, contradiction } = require('../../scripts/autonomy/act');
const { writeGuard } = require('../../scripts/autonomy/lib/may-write');
const { FORMATS } = require('../../scripts/triage/lib/config');
const { parseFindings } = require('../../scripts/explore/findings');
const { buildPlan, fingerprintOf, CONFIDENCE_CAP } = require('../../scripts/explore/verdicts');

const ORIGIN = 'http://localhost:4173';
const RUN = 'auto-explore-20261214T060000Z';
const finding = (over = {}) => ({
  kind: 'console-error', title: 'Cart page throws on load', url: `${ORIGIN}/Closet/cart`, steps: [`navigate to ${ORIGIN}/Closet/cart`],
  observed: 'The console shows a TypeError when the page loads.', expected: 'No errors.', evidence: { consoleErrors: ['TypeError: x is undefined'], failedRequests: [] }, ...over,
});
const parsed = (list) => parseFindings({ findings: list }, { origin: ORIGIN }).findings;
const plan = (findings = [finding()], offOrigin = []) => buildPlan({ runId: RUN, findings: parsed(findings), offOrigin, origin: ORIGIN });

describe('verdicts: a finding as a plan step', () => {
  test('it is a file-bug step marked as exploratory, with a class fixed in code and a confidence no higher than 0.6', () => {
    const { plan: p } = plan();
    assert.equal(p.runId, RUN);
    assert.equal(p.actions.length, 1);
    const a = p.actions[0];
    assert.equal(a.step, 'file-bug');
    assert.equal(a.origin, 'exploratory');
    assert.equal(a.class, 'product-bug');
    assert.ok(a.confidence <= 0.6 && CONFIDENCE_CAP === 0.6);
    assert.match(a.token, /^qafp[0-9a-f]{12}$/);
    assert.equal(a.marker, `qa-harness-fingerprint: ${a.token}`);
    assert.equal(a.idempotencyKey, `fp-${a.fingerprint}-${RUN}`);
    assert.equal(contradiction(a, RUN), null, 'the step is one act.js and propose.js accept as well-formed');
  });

  test('exploratory is not a result format, so a config cannot put it in trustedFormats', () => {
    assert.ok(!FORMATS.includes('exploratory'));
  });

  test('the fingerprint is the kind and the page path, not the model\'s wording, and not a page id', () => {
    const a = plan([finding({ title: 'one way', observed: 'a' })]).plan.actions[0];
    const b = plan([finding({ title: 'another way', observed: 'b', url: `${ORIGIN}/Closet/cart?x=1` })]).plan.actions[0];
    assert.equal(a.fingerprint, b.fingerprint, 'same defect, different words');
    assert.notEqual(a.fingerprint, plan([finding({ kind: 'dead-link' })]).plan.actions[0].fingerprint, 'another kind');
    assert.notEqual(a.fingerprint, plan([finding({ url: `${ORIGIN}/Closet/checkout` })]).plan.actions[0].fingerprint, 'another page');
    assert.equal(plan([finding({ url: `${ORIGIN}/Closet/items/1` })]).plan.actions[0].fingerprint, plan([finding({ url: `${ORIGIN}/Closet/items/2` })]).plan.actions[0].fingerprint, 'ids are masked');
    assert.deepEqual(fingerprintOf('console-error', '/Closet/cart').token, a.token);
  });

  test('the draft is built by code from the validated fields, and the tracker contract accepts it', () => {
    const { plan: p, drafts } = plan();
    const a = p.actions[0];
    const d = drafts[a.token];
    assert.match(d.title, /^\[exploratory\] Cart page throws on load$/);
    for (const needle of ['console-error', `${ORIGIN}/Closet/cart`, 'TypeError', 'navigate to']) assert.ok(d.body.includes(needle), needle);
    const { input, draftProblem } = proposals.inputFor(a, drafts);
    assert.equal(draftProblem, undefined);
    assert.ok(input.body.includes(a.marker), 'code adds the marker');
  });

  test('a request the lock refused is a finding of the launcher\'s own kind, once per target, at most ten', () => {
    const denied = [
      ...Array.from({ length: 14 }, (_, i) => ({ target: `api${i}.prod.example.com:443`, why: 'off-origin request' })),
      { target: 'api0.prod.example.com:443', why: 'off-origin request' },
      { target: '(not absolute)', why: 'not an absolute http request' },
    ];
    const { plan: p } = plan([], denied);
    assert.equal(p.actions.length, 10);
    assert.ok(p.actions.every((a) => a.step === 'file-bug' && a.origin === 'exploratory' && contradiction(a, RUN) === null));
    assert.ok(p.actions[0].test.includes('api0.prod.example.com:443'));
    assert.equal(p.actions[0].fingerprint, fingerprintOf('off-origin-request', 'api0.prod.example.com:443').fingerprint);
  });

  test('a host the page chose is words too: one that carries a token, a harness marker or markup is not reported (it would reach a tracker as text)', () => {
    const { plan: p } = plan([], [{ target: 'qafp0123456789ab.evil.com:80' }, { target: 'qa-harness-key.evil.com:80' }, { target: 'ok.example.com:443' }]);
    assert.deepEqual(p.actions.map((a) => a.test.split(' ').pop()), ['ok.example.com:443']);
  });

  test('no findings is a plan with no steps', () => {
    assert.deepEqual(plan([]).plan.actions, []);
  });
});

function setup(autonomy) {
  const mock = createGithubMock();
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-xverdict-'));
  const config = path.join(dir, 'qa-config.json');
  fs.writeFileSync(config, JSON.stringify({ ticketSource: { type: 'github', github: mock.settings }, ledger: { dir: 'ledger' }, ...(autonomy ? { autonomy } : {}) }));
  const env = { [mock.tokenEnv]: mock.token, CLAUDE_PROJECT_DIR: dir };
  return { mock, dir, config, env, adapter: connect({ configPath: config, baseUrl: mock.baseUrl, env, fetch: mock.fetch }), ledger: openLedger({ dir: path.join(dir, 'ledger') }) };
}
const resolved = (map) => tiers.resolve({ config: { dryRun: false, actions: Object.fromEntries(tiers.ACTIONS.map((a) => [a, map[a] || 'propose'])), explicit: {} } });

describe('the cap: an exploratory step is only ever proposed', () => {
  test('capTier turns auto into propose for an exploratory step, leaves off alone, and changes nothing for any other step', () => {
    assert.equal(proposals.capTier({ origin: 'exploratory' }, 'auto'), 'propose');
    assert.equal(proposals.capTier({ origin: 'exploratory' }, 'propose'), 'propose');
    assert.equal(proposals.capTier({ origin: 'exploratory' }, 'off'), 'off');
    assert.equal(proposals.capTier({}, 'auto'), 'auto');
    assert.equal(proposals.capTier({ origin: 'something-else' }, 'auto'), 'auto');
    assert.equal(proposals.capTier(null, 'auto'), 'auto');
  });

  test('propose.js records an exploratory step when fileBug is auto (where an ordinary step is skipped as act.js\'s), and writes nothing to the tracker', () => {
    const w = setup();
    const { plan: p, drafts } = plan();
    const ordinary = { ...p.actions[0], origin: undefined, token: 'qafp0000000000aa', fingerprint: '0'.repeat(12), idempotencyKey: `fp-${'0'.repeat(12)}-${RUN}`, marker: 'qa-harness-fingerprint: qafp0000000000aa' };
    const r = proposals.propose({ plan: { ...p, actions: [p.actions[0], ordinary] }, ledger: w.ledger, tiers: resolved({ fileBug: 'auto' }), drafts: { ...drafts, [ordinary.token]: drafts[p.actions[0].token] } });
    assert.equal(r.written.length, 1);
    assert.equal(r.written[0].token, p.actions[0].token);
    assert.equal(r.skipped.length, 1);
    assert.equal(r.skipped[0].token, ordinary.token);
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('propose.js leaves an exploratory step alone when fileBug is off', () => {
    const w = setup();
    const { plan: p, drafts } = plan();
    const r = proposals.propose({ plan: p, ledger: w.ledger, tiers: resolved({ fileBug: 'off' }), drafts });
    assert.equal(r.written.length, 0);
    assert.equal(r.skipped[0].tier, 'off');
  });

  test('act.js refuses an exploratory step even when run directly at fileBug=auto, and an ordinary step at the same tier still runs', async () => {
    const w = setup({ actions: { fileBug: 'auto' } });
    const { plan: p, drafts } = plan();
    const guard = writeGuard({ env: w.env, configPath: w.config });
    const r = await act({ plan: p, ledger: w.ledger, adapter: w.adapter, guard, drafts, warn: () => {} });
    assert.equal(r.done.length, 0);
    assert.equal(r.refused.length, 1);
    assert.equal(r.refused[0].code, 'EXPLORATORY');
    assert.equal(w.mock.createdItems().length, 0);
    // the same step without the mark is the existing behaviour: it is filed (the point is that the refusal is about the origin, not the content)
    const plain = { ...p, actions: [{ ...p.actions[0], origin: undefined }] };
    const ok = await act({ plan: plain, ledger: w.ledger, adapter: w.adapter, guard, drafts, warn: () => {} });
    assert.equal(ok.done.length, 1);
    assert.equal(w.mock.createdItems().length, 1);
  });

  test('act.js does not call an exploratory step refused when its tier is off: it is skipped, as any step is', async () => {
    const w = setup({ actions: { fileBug: 'off' } });
    const { plan: p, drafts } = plan();
    const guard = writeGuard({ env: w.env, configPath: w.config });
    const r = await act({ plan: p, ledger: w.ledger, adapter: w.adapter, guard, drafts, warn: () => {} });
    assert.equal(r.skipped.length, 1);
    assert.equal(r.refused.length, 0);
  });
});
