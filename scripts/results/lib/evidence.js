'use strict';

// A framework's own evidence for a failure (Playwright's `error-context.md`, a snapshot of the page when the test failed) is in a folder the framework
// REWRITES on its next run: the re-runs of a failing spec land in the same test-results/, and a passing re-run deletes the failure's folder. So the snapshot
// is copied into this run's own folder the moment the run ends, and the result points at the copy. See docs/evidence-capture-design.md.
//
// The path comes from a report, which is data: only a small markdown file is read, and what is written is under a name made here, never one the report gave.

const fs = require('fs');
const path = require('path');

const MAX_SNAPSHOT_BYTES = 512 * 1024;

// data.tests[].attachments: every `error-context` entry is replaced by the copy, or dropped when it cannot be kept. Returns how many were dropped.
function keepSnapshots(data, dir) {
  let dropped = 0;
  data.tests.forEach((t, i) => {
    if (!t.attachments) return;
    const kept = [];
    for (const a of t.attachments) {
      if (a.kind !== 'error-context') { kept.push(a); continue; }
      const copy = copyOne(a.path, dir, i, t.name);
      if (copy) kept.push({ kind: a.kind, path: copy }); else dropped += 1;
    }
    if (kept.length) t.attachments = kept; else delete t.attachments;
  });
  return dropped;
}

function copyOne(from, dir, index, name) {
  try {
    if (path.extname(from).toLowerCase() !== '.md') return null;
    const stat = fs.statSync(from);
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) return null;
    fs.mkdirSync(dir, { recursive: true });
    // the index makes it unique; the slug only makes it recognisable. Built here, from the test's name, never from the path the report gave.
    const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    const to = path.join(dir, `${index}${slug ? `-${slug}` : ''}.md`);
    fs.copyFileSync(from, to);
    return to;
  } catch {
    return null; // missing, unreadable or not copyable: the failure is still reported, without its snapshot
  }
}

module.exports = { keepSnapshots, MAX_SNAPSHOT_BYTES };
