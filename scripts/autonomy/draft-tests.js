#!/usr/bin/env node
'use strict';

// The code on both sides of the model session that drafts a ticket's manual test cases (docs/phase-6-design.md, "Part B"). The launcher runs it; nothing here
// writes to a tracker (posting is scripts/tracker/post-tests.js, and at `propose` a person approves with approve.js).
//
//   node scripts/autonomy/draft-tests.js prepare --ticket ID --prompt-out FILE [--config P] [--ledger-dir D] [--source T] [--base-url U] [--timeout-ms N]
//   node scripts/autonomy/draft-tests.js render  --ticket ID --answer FILE --cases-out FILE
//   node scripts/autonomy/draft-tests.js propose --ticket ID --cases FILE --run-id R [--config P] [--ledger-dir D]
//
// prepare: may drafting happen at all? { status: "posted" | "proposed" | "no-content" | "draft" }. Only "draft" writes the prompt. Case keys are positional
//   (<ticket>-TC-001), so a second draft would be silently matched to the first one's items: a ticket with posted cases, or with proposals still waiting for a
//   person, is not drafted again.
// render: the model's JSON answer -> the markdown format post-tests.js reads, keeping only the cases that pass every check.
// propose: one proposal per case, for a person to approve.
// Output: { ok, data }. Exit 0 = done, 1 = could not, 2 = usage.

const fs = require('fs');
const path = require('path');
const { usage, readJson, jsonPrinter, parseFlags } = require('../lib/cli');
const { connect, findConfig, CONNECT_FLAGS } = require('../tracker/lib/connect');
const { run } = require('../tracker/adapters');
const { ledgerKey } = require('../tracker/lib/once');
const { slug } = require('../tracker/post-tests');
const { parseTestCases, lintTestCases } = require('../tracker/lib/test-cases');
const { scopesFor } = require('../ledger/lib/locks');
const { enabledLedger } = require('../ledger/lib/enable');
const { proposeCases, pendingCases } = require('./lib/proposals');
const { hasContent, buildPrompt, pickSources, renderCases, MAX_CASES } = require('./lib/test-draft');

const FLAGS = {
  ...CONNECT_FLAGS,
  '--ticket': { key: 'ticket' },
  '--prompt-out': { key: 'promptOut' },
  '--answer': { key: 'answer' },
  '--cases-out': { key: 'casesOut' },
  '--cases': { key: 'cases' },
  '--run-id': { key: 'runId' },
  '--ledger-dir': { key: 'ledgerDir' },
};

const need = (opts, flag, key) => { if (!opts[key]) throw usage(`${flag} is required`); return opts[key]; };
// The reason this ticket is not to be drafted (or proposed) again, as far as the ledger knows, or null.
function alreadyHandled(ledger, adapter, prefix, now) {
  if (ledger.doneClaims((k) => k.startsWith(ledgerKey(adapter, 'create-test', prefix))).length) return { status: 'posted', reason: 'the ledger has test cases posted for this ticket' };
  if (pendingCases(ledger, prefix, now)) return { status: 'proposed', reason: 'test cases of this ticket are waiting for a person to approve or reject them' };
  return null;
}

// a new file only: the path is in a folder the project's own tests can write to
const writeNew = (file, content) => fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });

async function prepare({ opts, env, fetch, now }) {
  const ticket = need(opts, '--ticket', 'ticket');
  const promptOut = need(opts, '--prompt-out', 'promptOut');
  const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
  if (!led) throw usage('drafting test cases needs the run ledger: add a `ledger` block to qa-config.json');
  const adapter = connect({ configPath: opts.config, source: opts.source, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs, env, fetch });
  const prefix = `${slug(ticket)}-TC-`;
  // the ledger first; then the tracker's own marker, because a CI cache that held the ledger can be lost
  const handled = alreadyHandled(led.ledger, adapter, prefix, now);
  if (handled) return handled;
  // every number a draft can use: a person may have rejected the first case and approved a later one
  for (let n = 1; n <= MAX_CASES; n += 1) {
    if (await adapter.findByKey(`${prefix}${String(n).padStart(3, '0')}`, { op: 'create-test', input: { parentId: ticket } })) return { status: 'posted', reason: 'the tracker has test cases posted for this ticket' };
  }
  const t = await run(adapter, 'fetch', { id: ticket });
  if (!hasContent(t)) return { status: 'no-content', reason: 'the ticket has no description and no acceptance criteria, and none is invented' };
  const file = findConfig(opts.config, env);
  const config = file ? readJson(file, { fail: usage }) : {};
  const sources = pickSources({ config, configDir: file ? path.dirname(file) : process.cwd(), ticketText: [t.title, t.description, t.acceptanceCriteria].join('\n') });
  writeNew(promptOut, buildPrompt(t, sources.files));
  return { status: 'draft', sources: sources.files.map((f) => f.path), notes: sources.notes };
}

function render({ opts }) {
  const ticket = need(opts, '--ticket', 'ticket');
  const answer = readJson(need(opts, '--answer', 'answer'));
  const r = renderCases(answer, ticket);
  if (r.count) writeNew(need(opts, '--cases-out', 'casesOut'), r.markdown);
  return { count: r.count, dropped: r.dropped };
}

function proposeFile({ opts, env, fetch, now }) {
  const ticket = need(opts, '--ticket', 'ticket');
  const runId = need(opts, '--run-id', 'runId');
  const md = fs.readFileSync(need(opts, '--cases', 'cases'), 'utf8');
  if (lintTestCases(md).length) throw usage('the cases file cannot be read as it stands');
  const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
  if (!led) throw usage('proposals live in the run ledger: add a `ledger` block to qa-config.json');
  const adapter = connect({ configPath: opts.config, source: opts.source, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs, env, fetch });
  // looked at again under the ticket's lock: two runs may both have drafted, and only one of them may leave proposals (their numbering is the same)
  return led.ledger.withLock(scopesFor({ ticket })[0], { runId }, () => {
    const handled = alreadyHandled(led.ledger, adapter, `${slug(ticket)}-TC-`, now);
    if (handled) return { runId, written: [], skipped: handled.reason };
    return proposeCases({ ledger: led.ledger, runId, ticket, keyPrefix: `${slug(ticket)}-`, cases: parseTestCases(md), now });
  });
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, fetch = globalThis.fetch, now = Date.now } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: draft-tests.js <prepare|render|propose> --ticket ID [--prompt-out F | --answer F --cases-out F | --cases F --run-id R] [--config P] [--ledger-dir D]\n');
      return argv.length ? 0 : 2;
    }
    const [command, ...rest] = argv;
    const opts = parseFlags(rest, FLAGS, { strictValues: true });
    let data;
    if (command === 'prepare') data = await prepare({ opts, env, fetch, now });
    else if (command === 'render') data = render({ opts });
    else if (command === 'propose') data = proposeFile({ opts, env, fetch, now });
    else throw usage('the first argument is prepare, render or propose');
    out({ ok: true, data });
    return 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`draft-tests.js: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: String(err.message).split('\n')[0] } });
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { main, FLAGS };
