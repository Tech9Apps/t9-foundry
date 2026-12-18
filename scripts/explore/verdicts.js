'use strict';

// A finding as a plan step (design: docs/phase-5-design.md, "Findings and how they become proposals"). Built in CODE, never through classify.js: a finding has no run, no re-run and no result
// format, and `exploratory` is deliberately not in triage's FORMATS list (a config could put it in `trustedFormats`). Each step is a `file-bug` with `origin: "exploratory"`, which is what
// caps it: proposals.capTier treats it as `propose` whatever the configured tier, act.js refuses it, propose.js records it, and approve.js is the only way it reaches a tracker.
//
// The fingerprint is the KIND and the PAGE PATH (ids masked), not the page text: a model's wording changes from run to run, and a defect worded differently each time would be filed every week.
// The draft (title and body of the bug) is built here from the validated fields, so an exploratory run needs no second model session.
const crypto = require('crypto');
const { runPart } = require('../lib/ids');
const { unsafeDraft } = require('../lib/draft-text');

const CONFIDENCE_CAP = 0.6;
const MAX_OFF_ORIGIN = 10;

function fingerprintOf(kind, where) {
  const fingerprint = crypto.createHash('sha1').update(['explore', kind, where].join('|')).digest('hex').slice(0, 12);
  return { fingerprint, token: `qafp${fingerprint}` };
}

const bullets = (list) => (list.length ? list.map((l) => `- ${l}`).join('\n') : '');

function bodyOf(f) {
  return [
    'Found by an exploratory session: a model driving a browser against the test environment. Report only; a person approved filing it.',
    '',
    `Kind: ${f.kind}`,
    `Page: ${f.url}`,
    '',
    'Observed:', f.observed,
    ...(f.expected ? ['', 'Expected:', f.expected] : []),
    '',
    'Steps:', ...f.steps.map((s, i) => `${i + 1}. ${s}`),
    ...(f.evidence.consoleErrors.length ? ['', 'Console errors:', bullets(f.evidence.consoleErrors)] : []),
    ...(f.evidence.failedRequests.length ? ['', 'Failed requests:', bullets(f.evidence.failedRequests)] : []),
  ].join('\n');
}

function stepFor({ runId, kind, where, label, title, body, evidence }) {
  const { fingerprint, token } = fingerprintOf(kind, where);
  const run = runPart(runId);
  return {
    action: {
      key: `explore > ${kind} > ${where}`, test: `explore ${kind} ${label}`, class: 'product-bug', rule: 'exploratory', confidence: CONFIDENCE_CAP,
      fingerprint, token, step: 'file-bug', origin: 'exploratory', idempotencyKey: `fp-${fingerprint}-${run}`, marker: `qa-harness-fingerprint: ${token}`, evidence,
    },
    draft: { title: `[exploratory] ${title}`.slice(0, 200), body },
  };
}

// findings: what parseFindings kept. offOrigin: what the proxy refused ({ target, why }). -> { plan, drafts } with drafts keyed by fingerprint token.
function buildPlan({ runId, findings, offOrigin = [] }) {
  const actions = [];
  const drafts = {};
  const warnings = [];
  const add = (s) => {
    if (Object.hasOwn(drafts, s.action.token)) return;
    actions.push(s.action);
    drafts[s.action.token] = s.draft;
  };
  for (const f of findings) {
    add(stepFor({ runId, kind: f.kind, where: f.path, label: f.path, title: f.title, body: bodyOf(f), evidence: [f.observed, ...f.evidence.consoleErrors.slice(0, 3), ...f.evidence.failedRequests.slice(0, 3)] }));
  }
  const targets = [...new Set(offOrigin.map((d) => d && d.target).filter((t) => typeof t === 'string' && /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+):\d{1,5}$/.test(t) && !unsafeDraft(t, '')))]; // a host the page chose is words too
  if (targets.length > MAX_OFF_ORIGIN) warnings.push(`${targets.length} hosts were refused; the first ${MAX_OFF_ORIGIN} are reported`);
  for (const target of targets.slice(0, MAX_OFF_ORIGIN)) {
    const kind = 'off-origin-request';
    add(stepFor({
      runId, kind, where: target, label: target, title: `The app requested a host outside the test environment: ${target}`,
      body: [
        'Found by an exploratory session. The session\'s browser is allowed to reach the test environment only; a request to another host was blocked, by the browser\'s own origin setting or by the launcher\'s proxy.',
        '', `Kind: ${kind}`, `Host and port: ${target}`, '',
        'The test environment\'s pages asked for a host that is not the test environment (a production API, an analytics service, a CDN). If that is meant, nothing is wrong; if the test build points at a production host, it should not.',
      ].join('\n'),
      evidence: [`blocked: ${target}`],
    }));
  }
  return { plan: { runId, actions, flaky: [], warnings }, drafts };
}

module.exports = { buildPlan, fingerprintOf, bodyOf, CONFIDENCE_CAP, MAX_OFF_ORIGIN };
