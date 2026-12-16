'use strict';

// Marking a run's tests against the quarantine list (design: docs/phase-5-design.md, "How the run honours the list"). A quarantined test still runs and is still recorded;
// it is only MARKED `quarantined: true`, so the orchestrator can leave its failure out of the verdict, the bug plan, the heal and the run's pass or fail, and the report can
// list it under its own heading. A test is its spec plus its name (one title in another file is another test, and a regression there must not be swallowed), compared
// repository-relative the way the policy and the file compare them.
const { normalizeSpec, keyOf } = require('./file');

const MAX_LISTED = 100;

// The same tests, a copy each, with `quarantined: true` on the ones on the list. A test the runner gave no file for can never match (a list entry needs a spec).
function markQuarantined(tests, entries, { root } = {}) {
  if (!entries.length) return tests;
  const listed = new Set(entries.map((e) => keyOf({ spec: normalizeSpec(e.spec, root), name: e.name })));
  return tests.map((t) => {
    const spec = normalizeSpec(t.file, root);
    return spec !== '' && listed.has(keyOf({ spec, name: t.name })) ? { ...t, quarantined: true } : t;
  });
}

// What a run says about its quarantined tests: how many failed, passed and were skipped, and (capped) which. The counts cover every test even when the list is cut.
function quarantinedSummary(tests) {
  const out = { failed: 0, passed: 0, skipped: 0, tests: [] };
  for (const t of tests) {
    if (!t.quarantined) continue;
    if (t.status === 'failed') out.failed += 1; else if (t.status === 'passed') out.passed += 1; else out.skipped += 1;
    if (out.tests.length < MAX_LISTED) out.tests.push({ spec: t.file || '', name: t.name, status: t.status });
  }
  return out;
}

module.exports = { markQuarantined, quarantinedSummary, MAX_LISTED };
