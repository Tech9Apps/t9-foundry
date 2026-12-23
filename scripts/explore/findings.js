'use strict';

// What the exploratory session may hand back (design: docs/phase-5-design.md, "Findings and how they become proposals"). The model's answer is untrusted text and code decides what survives:
// a finding is kept only if its kind is on a closed list, its url is on the test environment's own origin, and its words could be pasted into a tracker (no token of another bug, no harness
// marker, no markup, no mention, no link). Nothing here throws on a bad answer: a bad finding is dropped and counted, and the reasons are fixed sentences that carry none of the model's text.
const { unsafeDraft, hasLink, maskEmails } = require('../lib/draft-text');
const { redactSecrets } = require('../triage/lib/text');
const { originOf, sameOrigin } = require('./mcp');

// The model may report these. `off-origin-request` is the launcher's own: a request the proxy refused, which only code can know about, so the model may not claim one.
const KINDS = ['console-error', 'failed-request', 'dead-link', 'error-state', 'broken-render'];
const LAUNCHER_KINDS = [...KINDS, 'off-origin-request'];
const MAX_FINDINGS = 20;
const LIMITS = { title: 120, observed: 1500, expected: 800, steps: 15, step: 300, evidenceLines: 10, evidenceLine: 300 };

const LIST = { type: 'array', items: { type: 'string' } };
const FINDINGS_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      maxItems: MAX_FINDINGS,
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: KINDS },
          title: { type: 'string', maxLength: LIMITS.title },
          url: { type: 'string' },
          steps: { type: 'array', items: { type: 'string', maxLength: LIMITS.step }, maxItems: LIMITS.steps },
          observed: { type: 'string', maxLength: LIMITS.observed },
          expected: { type: 'string', maxLength: LIMITS.expected },
          evidence: { type: 'object', properties: { consoleErrors: LIST, failedRequests: LIST } },
        },
        required: ['kind', 'title', 'url', 'steps', 'observed'],
      },
    },
  },
  required: ['findings'],
};

const URL_IN_TEXT = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"')\]]*/g;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const oneLine = (s) => String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
const manyLines = (s) => String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim();
const noQuery = (u) => u.replace(/[?#].*$/s, '');

// The text of a finding with its urls dealt with: one on the origin loses its query and fragment; any other is reported in `off` (the caller drops the finding, or masks it in evidence).
// What is left is checked for the links unsafeDraft does not see (www, a markdown target, mailto).
function links(text, origin, replaceOff) {
  let off = false;
  const out = text.replace(URL_IN_TEXT, (m) => {
    if (sameOrigin(m, origin)) return noQuery(m);
    off = true;
    return replaceOff === undefined ? m : replaceOff;
  });
  const bare = out.replace(URL_IN_TEXT, '<url>');
  return { text: out, off, otherLink: hasLink(maskEmails(bare)) };
}

// Secrets are redacted, THEN addresses a page shows are masked (a mask put inside a password would end its redaction early): an address does not cost the finding.
// The mask changes the text, so what it changed is checked again as it will be filed. -> the text, or null.
function masked(text, origin) {
  const redacted = redactSecrets(text);
  const out = maskEmails(redacted);
  if (out === redacted) return out;
  const again = links(out, origin);
  return again.off || again.otherLink || unsafeDraft(out, '') ? null : out;
}

function prose(value, max, origin, { line = false, required = true } = {}) {
  if (value === undefined && !required) return { ok: true, text: undefined };
  if (typeof value !== 'string' || value.length > max) return { ok: false };
  const cleaned = line ? oneLine(value) : manyLines(value);
  if (!cleaned) return required ? { ok: false } : { ok: true, text: undefined };
  const l = links(cleaned, origin);
  if (l.off || l.otherLink || unsafeDraft(l.text, '')) return { ok: false };
  const text = masked(l.text, origin);
  return text === null ? { ok: false } : { ok: true, text };
}

function evidenceList(value, origin) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (out.length >= LIMITS.evidenceLines) break;
    if (typeof entry !== 'string') continue;
    const l = links(oneLine(entry.slice(0, LIMITS.evidenceLine * 4)), origin, '<off-origin url>');
    if (l.otherLink || unsafeDraft(l.text, '')) continue;
    const text = (masked(l.text, origin) || '').slice(0, LIMITS.evidenceLine).trim();
    if (text) out.push(text);
  }
  return out;
}

// The page path a finding is fingerprinted on: no query, no trailing slash, and a segment that is a number or looks like a generated id is `:id` (so /items/1 and /items/2 are one defect).
function pathOf(url) {
  const segs = new URL(url).pathname.split('/').map((s) => (/^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) || /^[0-9a-f]{12,}$/i.test(s) ? ':id' : s));
  const p = segs.join('/').replace(/\/+$/, '');
  return p === '' ? '/' : p;
}

function parseOne(f, origin) {
  if (!isObject(f)) return { reason: 'a finding was not an object' };
  if (!KINDS.includes(f.kind)) return { reason: 'a finding had a kind that is not on the list' };
  if (typeof f.url !== 'string' || f.url.length > 2000 || /[\u0000-\u001f\u007f\s]/.test(f.url) || !originOf(f.url) || !sameOrigin(f.url, origin)) return { reason: 'a finding was not about a page on the test environment' };
  // the address is words too: the path may hold only characters that cannot make link syntax or markup, and no token or marker
  if (!/^https?:\/\/[^/?#]*(\/[A-Za-z0-9\-._~%/:@+,;=]*)?([?#].*)?$/.test(f.url) || unsafeDraft(f.url.replace(/[?#].*$/s, ''), '')) return { reason: 'a finding\'s page address held characters or words that are not safe to file' };
  const u = new URL(f.url);
  const title = prose(f.title, LIMITS.title, origin, { line: true });
  const observed = prose(f.observed, LIMITS.observed, origin);
  const expected = prose(f.expected, LIMITS.expected, origin, { required: false });
  if (!title.ok || !observed.ok || !expected.ok) return { reason: 'a finding\'s words were not safe to file (a token, a marker, markup, a mention, a link or another origin)' };
  if (!Array.isArray(f.steps) || f.steps.length < 1 || f.steps.length > LIMITS.steps) return { reason: 'a finding had no steps, or too many' };
  const steps = [];
  for (const s of f.steps) {
    const p = prose(s, LIMITS.step, origin, { line: true });
    if (!p.ok) return { reason: 'a finding\'s steps were not safe to file (a token, a marker, markup, a mention, a link or another origin)' };
    steps.push(p.text);
  }
  const ev = isObject(f.evidence) ? f.evidence : {};
  const url = `${u.origin}${u.pathname}`;
  return { finding: {
    kind: f.kind, title: title.text, url, path: pathOf(url), steps, observed: observed.text, ...(expected.text !== undefined ? { expected: expected.text } : {}),
    evidence: { consoleErrors: evidenceList(ev.consoleErrors, origin), failedRequests: evidenceList(ev.failedRequests, origin) },
  } };
}

// -> { findings, dropped, reasons }. `origin` is scheme://host[:port] of the test environment. Never throws.
function parseFindings(value, { origin, max = MAX_FINDINGS } = {}) {
  const out = { findings: [], dropped: 0, reasons: [] };
  if (!isObject(value) || !Array.isArray(value.findings)) return out;
  const reasons = new Set();
  const seen = new Set();
  for (const f of value.findings) {
    const r = parseOne(f, origin);
    if (!r.finding) { out.dropped += 1; reasons.add(r.reason); continue; }
    const key = `${r.finding.kind}|${r.finding.path}`;
    if (seen.has(key)) { out.dropped += 1; reasons.add('a finding repeated another (the same kind on the same page)'); continue; }
    if (out.findings.length >= max) { out.dropped += 1; reasons.add(`more than ${max} findings: the rest were dropped`); continue; }
    seen.add(key);
    out.findings.push(r.finding);
  }
  out.reasons = [...reasons];
  return out;
}

module.exports = { parseFindings, pathOf, KINDS, LAUNCHER_KINDS, FINDINGS_SCHEMA, MAX_FINDINGS, LIMITS };
