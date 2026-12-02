'use strict';
const { createCore } = require('./core');

// In-process mock of the slice of the GitHub REST API the adapter uses.
function createGithubMock({ token = 'test-token', repo = 'acme/shop' } = {}) {
  const core = createCore({ checkAuth: (h) => h.authorization === `Bearer ${token}` });
  // searchLag: GitHub's search index is eventually consistent — newly created issues are absent from
  // search results until settle() is called. A direct fetch of an issue by number is always consistent.
  // listLag: the list endpoint lags too, filtered or not. Measured against the real API (Closet pilot, 2026-12-02): a new issue took about 8 s to appear
  // in the list (and in the label-filtered list), while fetching it by number worked at once. Issues created while listLag is on are missing from every
  // list call until settle() is called.
  const state = { issues: new Map(), comments: new Map(), created: [], nextNumber: 1, nextCommentId: 9000, rateLimited: false, searchLag: false, unindexed: new Set(), listLag: false, listUnindexed: new Set() };
  const [owner, name] = repo.split('/');
  const html = (n) => `https://github.test/${repo}/issues/${n}`;

  const stamp = (n) => new Date(Date.UTC(2026, 0, 2, 3, 4, 5) + (Number(n) - 1) * 1000).toISOString().replace('.000Z', 'Z'); // item n is created n-1 seconds after item 1
  function seedIssue({ title, body = '', labels = [], user = 'qa-lead', state: st = 'open' }) {
    const number = state.nextNumber++;
    state.issues.set(number, {
      number, title, body, state: st, user: { login: user }, html_url: html(number),
      labels: labels.map((l) => ({ name: l })), created_at: stamp(number),
    });
    state.comments.set(number, []);
    return number;
  }

  const inRepo = (p) => {
    if (p.owner !== owner || p.repo !== name) throw core.httpError(404, 'Not Found');
  };
  const getIssue = (p) => {
    inRepo(p);
    const issue = state.issues.get(Number(p.number));
    if (!issue) throw core.httpError(404, 'Not Found');
    return issue;
  };

  core.route('GET', '/repos/:owner/:repo/issues', ({ params, query }) => {
    inRepo(params);
    const labels = (query.labels || '').split(',').filter(Boolean).map((l) => l.toLowerCase());
    const wantState = query.state || 'open';
    const per = Math.min(Number(query.per_page) || 30, 100);
    const page = Number(query.page) || 1;
    const all = [...state.issues.values()]
      .filter((i) => !state.listUnindexed.has(i.number))
      .filter((i) => (wantState === 'all' || i.state === wantState) && labels.every((l) => i.labels.some((x) => x.name.toLowerCase() === l)))
      .sort((a, b) => (query.direction === 'asc' ? a.number - b.number : b.number - a.number));
    return [200, all.slice((page - 1) * per, page * per)];
  });
  core.route('GET', '/repos/:owner/:repo/issues/:number', ({ params }) => [200, getIssue(params)]);
  // Like the real API: 30 per page unless per_page says otherwise (at most 100), `page` from 1. A client that reads one page misses the rest.
  core.route('GET', '/repos/:owner/:repo/issues/:number/comments', ({ params, query }) => {
    getIssue(params);
    const per = Math.min(Number(query.per_page) || 30, 100);
    const page = Number(query.page) || 1;
    return [200, state.comments.get(Number(params.number)).slice((page - 1) * per, page * per)];
  });
  core.route('POST', '/repos/:owner/:repo/issues', ({ params, body }) => {
    inRepo(params);
    if (!body || !body.title) throw core.httpError(422, 'Validation Failed', { message: 'Validation Failed', errors: [{ field: 'title', code: 'missing_field' }] });
    const number = seedIssue({ title: body.title, body: body.body || '', labels: body.labels || [], user: 'qa-bot' });
    state.created.push(number);
    if (state.searchLag) state.unindexed.add(number);
    if (state.listLag) state.listUnindexed.add(number);
    return [201, state.issues.get(number)];
  });
  core.route('POST', '/repos/:owner/:repo/issues/:number/comments', ({ params, body }) => {
    getIssue(params);
    if (!body || !body.body) throw core.httpError(422, 'Validation Failed');
    const comment = { id: state.nextCommentId++, user: { login: 'qa-bot' }, body: body.body, created_at: '2026-01-02T03:04:06Z', html_url: `${html(params.number)}#issuecomment-${state.nextCommentId}` };
    state.comments.get(Number(params.number)).push(comment);
    return [201, comment];
  });
  core.route('GET', '/search/issues', ({ query }) => {
    if (state.rateLimited) throw core.httpError(403, 'API rate limit exceeded', { message: 'API rate limit exceeded for user' });
    const q = query.q || '';
    const wantRepo = (q.match(/repo:(\S+)/) || [])[1];
    if (wantRepo && wantRepo !== repo) return [200, { total_count: 0, items: [] }];
    const labels = [...q.matchAll(/label:"?([^"\s]+)"?/g)].map((m) => m[1].toLowerCase());
    const text = q.replace(/\b(repo|label|is|in):("[^"]*"|\S+)/g, '').replace(/"/g, '').trim().toLowerCase();
    const items = [...state.issues.values()].filter((i) => !state.unindexed.has(i.number)).filter((i) => {
      const haystack = `${i.title}\n${i.body}`.toLowerCase();
      const have = i.labels.map((l) => l.name.toLowerCase());
      return (!text || haystack.includes(text)) && labels.every((l) => have.includes(l));
    });
    return [200, { total_count: items.length, items: items.slice(0, Number(query.per_page) || 30) }];
  });

  // ── The interface the shared contract suite (tests/tracker/contract-suite.js) relies on ──
  function seedTicket({ title, description = '', acceptance = '', labels = [], comments = [] }) {
    const body = acceptance ? `${description}\n\n## Acceptance Criteria\n${acceptance}\n` : description;
    const number = seedIssue({ title, body, labels });
    for (const c of comments) {
      state.comments.get(number).push({ id: state.nextCommentId++, user: { login: c.author }, body: c.body, created_at: '2026-01-02T03:04:07Z' });
    }
    return String(number);
  }

  return {
    source: 'github', fetch: core.fetch, inject: core.inject, calls: core.calls, state, seedIssue, repo, token, baseUrl: 'https://api.github.test',
    settings: { repo },
    seedTicket,
    settle: () => { state.unindexed.clear(); state.listUnindexed.clear(); }, // the search index and the list catch up
    tokenEnv: 'GITHUB_TOKEN',
    createdItems: () => state.created.map((n) => ({ id: String(n), title: state.issues.get(n).title, text: state.issues.get(n).body })),
    closeAs: (id, reason) => { const i = state.issues.get(Number(id)); i.state = 'closed'; i.state_reason = reason; }, // completed | not_planned | duplicate
    closeItem: (id) => { const i = state.issues.get(Number(id)); i.state = 'closed'; i.state_reason = 'completed'; },
    dismissItem: (id) => { const i = state.issues.get(Number(id)); i.state = 'closed'; i.state_reason = 'not_planned'; }, // "Close as not planned"
    commentsOn: (id) => state.comments.get(Number(id)).map((c) => c.body),
    // regex sources for fault injection
    paths: { create: '/issues$', search: '/search/issues', ticket: '/issues/\\d+$' },
    missingId: '99999',
  };
}

module.exports = { createGithubMock };
