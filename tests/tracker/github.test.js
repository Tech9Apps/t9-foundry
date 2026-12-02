'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { createGithubMock } = require('../mocks/tracker-mock/github');
const { createAdapter, run } = require('../../scripts/tracker/adapters');
const { runContractSuite } = require('./contract-suite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runOnce } = require('../../scripts/tracker/lib/once');
const { openLedger } = require('../../scripts/ledger/lib/ledger');

runContractSuite('github', () => createGithubMock());

describe('github: specifics', () => {
  const make = (mock) => createAdapter('github', { settings: mock.settings, env: { GITHUB_TOKEN: mock.token }, fetch: mock.fetch, baseUrl: mock.baseUrl, timeoutMs: 500, retryDelayMs: 0 });

  test('test issues are labelled with the test label and the parent id, and reference the parent', async () => {
    const mock = createGithubMock();
    const parent = mock.seedTicket({ title: 'Parent story' });
    await run(make(mock), 'create-test', { parentId: parent, tcId: 'TC-003', title: 'Edge', priority: 'Low' });
    const issue = mock.state.issues.get(Number(mock.createdItems()[0].id));
    assert.deepEqual(issue.labels.map((l) => l.name).sort(), ['1', 'test-case']);
    assert.match(issue.body, new RegExp(`Tests #${parent}`));
    assert.equal(issue.title, 'TC-003: Edge');
  });

  test('link is by reference in the body (GitHub has no link API) and makes no request', async () => {
    const mock = createGithubMock();
    const before = mock.calls.length;
    const result = await run(make(mock), 'link', { childId: '2', parentId: '1' });
    assert.deepEqual(result, { linked: true, method: 'reference-in-body' });
    assert.equal(mock.calls.length, before);
  });

  test('bugs get the bug label plus any extra labels, and a [BUG] title prefix', async () => {
    const mock = createGithubMock();
    await run(make(mock), 'create-bug', { title: 'Totals wrong', body: 'details', labels: ['checkout'] });
    const issue = mock.state.issues.get(Number(mock.createdItems()[0].id));
    assert.equal(issue.title, '[BUG] Totals wrong');
    assert.deepEqual(issue.labels.map((l) => l.name), ['bug', 'checkout']);
  });

  test('priority:* labels become the ticket priority; a bug label makes it a Bug', async () => {
    const mock = createGithubMock();
    const id = mock.seedTicket({ title: 'Crash', labels: ['bug', 'priority: High'] });
    const ticket = await run(make(mock), 'fetch', { id });
    assert.equal(ticket.type, 'Bug');
    assert.equal(ticket.priority, 'High');
  });

  test('a non-numeric issue id is rejected without a request', async () => {
    const mock = createGithubMock();
    await assert.rejects(run(make(mock), 'fetch', { id: 'ABC-1' }), (e) => e.code === 'VALIDATION');
    assert.equal(mock.calls.length, 0);
  });

  test('a malformed repo setting is a CONFIG error', () => {
    const mock = createGithubMock();
    assert.throws(() => createAdapter('github', { settings: { repo: 'not-a-repo' }, env: { GITHUB_TOKEN: 'x' }, fetch: mock.fetch }), (e) => e.code === 'CONFIG');
  });

  test('GH_TOKEN is accepted as a fallback for GITHUB_TOKEN', async () => {
    const mock = createGithubMock();
    const adapter = createAdapter('github', { settings: mock.settings, env: { GH_TOKEN: mock.token }, fetch: mock.fetch, baseUrl: mock.baseUrl, retryDelayMs: 0 });
    const id = mock.seedTicket({ title: 'x' });
    assert.equal((await run(adapter, 'fetch', { id })).id, id);
  });

  test('the token is sent as a Bearer header and never appears in a URL', async () => {
    const mock = createGithubMock();
    const id = mock.seedTicket({ title: 'x' });
    await run(make(mock), 'fetch', { id });
    for (const c of mock.calls) {
      assert.equal(c.headers.authorization, `Bearer ${mock.token}`);
      assert.ok(!c.path.includes(mock.token) && !c.search.includes(mock.token));
    }
  });

  // Measured on the real API (Closet pilot, 2026-12-02): a new issue takes ~8 s to show up in the list (filtered or not), though a fetch by number sees it
  // at once. So the marker lookup is a safety net for a LATER retry (crash, resume), and the run ledger is what covers a retry within seconds.
  describe('the list lags too: the marker lookup alone cannot dedupe a retry made seconds after the create', () => {
    const input = (parent) => ({ parentId: parent, tcId: 'TC-001', title: 't', idempotencyKey: 'P-TC-001' });

    test('KNOWN LIMIT: an immediate retry through the adapter alone makes a second item; once the list catches up, a retry is deduplicated', async () => {
      const mock = createGithubMock();
      mock.state.listLag = true;
      const adapter = make(mock);
      const parent = mock.seedTicket({ title: 'Parent' });
      const first = await run(adapter, 'create-test', input(parent));
      const tooSoon = await run(adapter, 'create-test', input(parent));
      assert.equal(tooSoon.deduplicated, false, 'the lookup cannot see an issue the list has not shown yet');
      assert.equal(mock.createdItems().length, 2);

      mock.settle();
      const later = await run(adapter, 'create-test', input(parent));
      assert.equal(later.deduplicated, true, 'after the lag the marker is found');
      assert.ok([first.id, tooSoon.id].includes(later.id));
      assert.equal(mock.createdItems().length, 2, 'and nothing more is created');
    });

    test('the run ledger covers that window: an immediate retry is skipped without asking GitHub to list or create anything', async () => {
      const mock = createGithubMock();
      mock.state.listLag = true;
      const adapter = make(mock);
      const parent = mock.seedTicket({ title: 'Parent' });
      const ledger = openLedger({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'gh-lag-ledger-')) });
      const first = await runOnce(adapter, 'create-test', input(parent), { ledger, runId: 'run-1' });
      const seen = mock.calls.length;
      const again = await runOnce(adapter, 'create-test', input(parent), { ledger, runId: 'run-1' });
      assert.equal(again.deduplicated, true);
      assert.equal(again.fromLedger, true);
      assert.equal(again.id, first.id);
      assert.equal(mock.createdItems().length, 1, 'no duplicate');
      assert.equal(mock.calls.length, seen, 'the tracker was not touched at all');
    });
  });

  describe('idempotency lookup does not depend on the search index (search lag does not matter to it)', () => {
    test('a lost response followed by an immediate retry does NOT create a duplicate, even though search cannot see the new issue yet', async () => {
      const mock = createGithubMock();
      mock.state.searchLag = true; // new issues are absent from search results until settle()
      const adapter = make(mock);
      mock.inject({ method: 'POST', match: mock.paths.create, networkError: true, afterCommit: true });
      await assert.rejects(run(adapter, 'create-bug', { title: 'Coupon stacks', body: 'details', idempotencyKey: 'run-9-bug-1' }), (e) => e.code === 'NETWORK');
      assert.equal(mock.createdItems().length, 1, 'the write happened');

      // sanity: search really cannot see it yet — this is the trap
      assert.deepEqual((await run(adapter, 'search', { query: 'Coupon stacks', kind: 'bug' })).items, []);

      const retry = await run(adapter, 'create-bug', { title: 'Coupon stacks', body: 'details', idempotencyKey: 'run-9-bug-1' });
      assert.equal(retry.deduplicated, true);
      assert.equal(mock.createdItems().length, 1, 'no duplicate');
    });

    test('the same holds for test cases', async () => {
      const mock = createGithubMock();
      mock.state.searchLag = true;
      const adapter = make(mock);
      const parent = mock.seedTicket({ title: 'Parent' });
      const input = { parentId: parent, tcId: 'TC-001', title: 't', idempotencyKey: 'P-TC-001' };
      await run(adapter, 'create-test', input);
      const again = await run(adapter, 'create-test', input);
      assert.equal(again.deduplicated, true);
      assert.equal(mock.createdItems().length, 1);
    });

    test('the lookup lists by label (test label + parent id for tests, "bug" for bugs) and never calls search', async () => {
      const mock = createGithubMock();
      const adapter = make(mock);
      const parent = mock.seedTicket({ title: 'Parent' });
      await run(adapter, 'create-test', { parentId: parent, tcId: 'TC-001', title: 't', idempotencyKey: 'k1' });
      await run(adapter, 'create-bug', { title: 'b', body: 'x', idempotencyKey: 'k2' });
      const lists = mock.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/issues'));
      assert.equal(lists[0].query.labels, `test-case,${parent}`);
      assert.equal(lists[1].query.labels, 'bug');
      assert.ok(lists.every((c) => c.query.state === 'all'), 'closed issues count too');
      assert.ok(!mock.calls.some((c) => c.path.includes('/search/')), 'idempotency never depends on the search index');
    });

    test('finds an item that is more than one page old', async () => {
      const mock = createGithubMock();
      const adapter = make(mock);
      const first = await run(adapter, 'create-bug', { title: 'the original', body: 'x', idempotencyKey: 'old-key' });
      for (let n = 0; n < 130; n += 1) mock.seedIssue({ title: `filler ${n}`, labels: ['bug'] });
      const again = await run(adapter, 'create-bug', { title: 'the original', body: 'x', idempotencyKey: 'old-key' });
      assert.equal(again.deduplicated, true);
      assert.equal(again.id, first.id);
      assert.ok(mock.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/issues')).some((c) => c.query.page === '2'), 'it paged');
    });

    test('pull requests are never mistaken for the item', async () => {
      const mock = createGithubMock();
      const adapter = make(mock);
      const n = mock.seedIssue({ title: 'a PR', body: 'qa-harness-key:pr-key', labels: ['bug'] });
      mock.state.issues.get(n).pull_request = { url: 'https://api.github.test/pulls/1' };
      const created = await run(adapter, 'create-bug', { title: 'real', body: 'x', idempotencyKey: 'pr-key' });
      assert.equal(created.deduplicated, false);
    });
  });
});
