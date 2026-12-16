'use strict';

// What the quarantine branch of a run is called, and what a run's proposed changes are (design: docs/phase-5-design.md, "How a change is applied"). One place says it, because
// three programs must agree: apply.js makes the branch, approve.js asks for it to be published, and publish-heal.js holds a person's approval to this branch and no other.
const { sanitize } = require('../lib/ids');

const PREFIX = 'qa/quarantine-';
const quarantineBranch = (runId) => `${PREFIX}${sanitize(runId) || 'run'}`;

// The changes the policy proposed in a run: its `quarantine.proposed` records, the latest for each test and kind of change, oldest first. The ledger's own folder is one the
// gate keeps a model's tools away from, which is why apply.js believes this and not a file somebody handed it.
function proposedChanges(ledger, runId) {
  const seen = new Map();
  for (const e of ledger.readRun(runId).events) {
    if (e.type !== 'quarantine.proposed') continue;
    seen.set(`${e.change}\u0000${e.spec}\u0000${e.name}`, { change: e.change, spec: e.spec, name: e.name, evidence: { runs: e.runs, flips: e.flips, rate: e.rate, window: e.window } });
  }
  return [...seen.values()];
}

module.exports = { quarantineBranch, proposedChanges, PREFIX };
