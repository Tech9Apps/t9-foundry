'use strict';

// Reads the page snapshot a test framework wrote when a test failed (Playwright's `error-context.md`: the error, the call log, and an ARIA snapshot of
// the page in a ```yaml block) and says one narrow thing about it: the element the test waited for is not on a page that did render, and this is the
// closest text that is. See docs/evidence-capture-design.md.
//
// What it does NOT do is say who is wrong. "The app did not log the outfit" and "the test expects the wrong text" look identical here, so the result is
// evidence for a person or an agent, never a verdict. It also says nothing at all (returns null) whenever the claim could be wrong: a regular-expression
// or css-only locator, a test id (locators.js owns those), a failure that was about visibility or timing rather than a missing element, a page that
// did not render, or an error page.

const { redactSecrets } = require('./text');

const EXCERPT_MAX = 2048; // how much of the page is kept for a person to read
const WINDOW = 6; // lines of the snapshot kept either side of the closest text
const MIN_NODES = 3; // a snapshot with fewer elements than this did not render a page
const MAX_TIED = 3; // how many equally close texts are named
const NEAR_MIN = 0.3; // how alike two texts must be for one to be called the closest

// Only a miss in the DOM says the element is absent. "Expected: visible / Received: hidden" and a click that timed out can be an element that IS there.
const NOT_FOUND = /element\(s\) not found|resolved to 0 elements/i;
const ERROR_PAGE = /\b(?:404|500|not found|internal server error|something went wrong|application error|service unavailable)\b/i;

const norm = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').trim();
const unescape = (s) => s.replace(/\\(['"`\\])/g, '$1');
const QUOTED = "(?:'((?:[^'\\\\]|\\\\.)*)'|\"((?:[^\"\\\\]|\\\\.)*)\"|`((?:[^`\\\\]|\\\\.)*)`)";
const pick = (m, i) => unescape(m[i] !== undefined ? m[i] : m[i + 1] !== undefined ? m[i + 1] : m[i + 2]);

// What the failing locator was looking for: { kind: 'text' | 'role', value, role? }, or null when it is not something a snapshot can answer.
function locatorTargets(errorText) {
  const text = String(errorText == null ? '' : errorText);
  if (!NOT_FOUND.test(text)) return null;
  const line = (text.match(/^\s*Locator: (.+)$/m) || text.match(/waiting for (.+)$/m) || [])[1];
  if (!line || /getByTestId\(/.test(line)) return null;
  // the LAST getBy… call is what was waited for: locator('.sheet').getByText('x') waits for the text, inside the sheet
  let last = null;
  for (const m of line.matchAll(/getBy(\w+)\(/g)) last = m;
  if (!last) return null;
  const rest = line.slice(last.index + last[0].length);
  const kind = last[1];
  if (/^(?:Text|Label|Placeholder|Title|AltText)$/.test(kind)) {
    const m = rest.match(new RegExp(`^\\s*${QUOTED}`));
    return m ? { kind: 'text', value: pick(m, 1) } : null; // a regular expression is not a claim we can check
  }
  if (kind === 'Role') {
    const role = rest.match(/^\s*['"]([\w-]+)['"]/);
    const name = rest.match(new RegExp(`name:\\s*${QUOTED}`));
    return role && name ? { kind: 'role', value: pick(name, 1), role: role[1] } : null;
  }
  return null;
}

const words = (s) => new Set(norm(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2));
function similarity(a, b) {
  const wa = words(a); const wb = words(b);
  if (!wa.size || !wb.size) return 0;
  let hit = 0;
  for (const w of wa) if (wb.has(w)) hit += 1;
  return hit ? Math.round(((2 * hit) / (wa.size + wb.size)) * 100) / 100 : 0; // Dice coefficient over words
}

// `- button "Save"`, `- paragraph: Not worn yet`, `- textbox "Name": White Tee`, `- heading "Closet" [level=1]`  ->  { role, name, text }
const NODE = /^\s*-\s+([A-Za-z][\w-]*)(?:\s+"((?:[^"\\]|\\.)*)")?[^:\n]*?(?::\s*(.*))?$/;
function parseNodes(lines) {
  return lines.map((l, i) => {
    const m = l.match(NODE);
    return m ? { line: i, role: m[1], name: m[2] === undefined ? '' : unescape(m[2]), text: (m[3] || '').trim() } : { line: i, role: '', name: '', text: '' };
  });
}

function yamlOf(markdown) {
  const m = String(markdown).match(/```yaml\n([\s\S]*?)\n```/);
  return m ? m[1] : null;
}

// -> null (no claim) or { source, target, kind, present: false, nearest?: { text, similarity }, summary, excerpt }
function analyzeSnapshot(markdown, errorText) {
  if (typeof markdown !== 'string') return null;
  const target = locatorTargets(errorText);
  if (!target) return null;
  const yaml = yamlOf(markdown);
  if (!yaml) return null;
  const lines = yaml.split('\n').filter((l) => l.trim());
  const nodes = parseNodes(lines);
  if (lines.filter((l) => /^\s*-\s/.test(l)).length < MIN_NODES) return null; // nothing rendered
  if (ERROR_PAGE.test(yaml)) return null; // an error page is a different story; "absent" would mislead

  const want = norm(target.value);
  const present = target.kind === 'role'
    ? nodes.some((n) => n.role === target.role && norm(n.name).includes(want))
    : norm(yaml).includes(want);
  if (present) return null;

  let nearest;
  let at = -1;
  let tied = []; // texts as close as the closest: one shared word is often all there is, and picking the first by accident can point at the wrong element
  for (const n of nodes) {
    for (const label of [n.name, n.text]) {
      if (!label) continue;
      const s = similarity(target.value, label);
      if (s < NEAR_MIN) continue;
      if (!nearest || s > nearest.similarity) { nearest = { text: label, similarity: s }; at = n.line; tied = [label]; }
      else if (s === nearest.similarity && !tied.includes(label) && tied.length < MAX_TIED) tied.push(label);
    }
  }
  const start = at >= 0 ? Math.max(0, at - WINDOW) : 0;
  const chosen = lines.slice(start, at >= 0 ? at + WINDOW + 1 : lines.length);
  const excerpt = redactSecrets(chosen.join('\n')).slice(0, EXCERPT_MAX);
  if (nearest) nearest = { text: redactSecrets(nearest.text).slice(0, 200), similarity: nearest.similarity };
  const closest = tied.length > 1 ? `; the closest texts on it are ${tied.map((t) => `"${redactSecrets(t).slice(0, 200)}"`).join(', ')}` : nearest ? `; the closest text on it is "${nearest.text}"` : '';
  const summary = redactSecrets(`the page was rendered; "${target.value}" is not in the page's accessibility snapshot${closest}`);
  return { source: 'error-context', target: target.value, kind: target.kind, present: false, ...(nearest ? { nearest } : {}), summary, excerpt };
}

module.exports = { locatorTargets, analyzeSnapshot, EXCERPT_MAX };
