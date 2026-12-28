#!/usr/bin/env node
'use strict';

// The code on both sides of the model session that drafts automated tests (docs/phase-7-design.md). The launcher runs it (lib/spec-stage.js). Nothing here writes to a
// tracker, pushes, or writes a drafted file into the working tree; at this stage a draft is saved as a proposal, and approve.js builds a local branch from it.
//
//   node scripts/autonomy/draft-specs.js prepare --ticket ID --cases FILE --prompt-out FILE [--cwd D] [--config P] [--ledger-dir D] [--source T] [--base-url U] [--timeout-ms N]
//   node scripts/autonomy/draft-specs.js render  --ticket ID --cases FILE --answer FILE --files-out FILE [--cwd D] [--config P]
//   node scripts/autonomy/draft-specs.js propose --ticket ID --files FILE --cases-state approved|waiting|not-posted --run-id R [--cwd D] [--config P] [--ledger-dir D]
//
// prepare: may this ticket be drafted? { status: "done" | "waiting" | "branch" | "unsupported" | "draft", reason? }. Only "draft" writes the prompt.
// render: the model's JSON answer -> the files that pass every check, each with the path code chose for it. Writes FILE only if one of them is a spec.
// propose: one proposal holding all of them, for a person to approve (approve.js <run> specs).
// Output: { ok, data }. Exit 0 = done, 1 = could not, 2 = usage.

const fs = require('fs');
const path = require('path');
const { usage, readJson, jsonPrinter, parseFlags } = require('../lib/cli');
const { connect, findConfig, CONNECT_FLAGS } = require('../tracker/lib/connect');
const { run } = require('../tracker/adapters');
const { parseTestCases } = require('../tracker/lib/test-cases');
const { scopesFor } = require('../ledger/lib/locks');
const { enabledLedger } = require('../ledger/lib/enable');
const { pickSources } = require('./lib/test-draft');
const { e2eFolder, prodPatterns, checkFiles, pickSupport, buildSpecPrompt } = require('./lib/spec-draft');
const { draftBranch, branchExists, freeInTree, gitRunner } = require('./lib/spec-branch');
const { proposeSpecs, pendingSpecs, draftedSpecs } = require('./lib/spec-proposals');

const FLAGS = {
  ...CONNECT_FLAGS,
  '--ticket': { key: 'ticket' },
  '--cases': { key: 'cases' },
  '--cases-state': { key: 'casesState' },
  '--prompt-out': { key: 'promptOut' },
  '--answer': { key: 'answer' },
  '--files-out': { key: 'filesOut' },
  '--files': { key: 'files' },
  '--run-id': { key: 'runId' },
  '--cwd': { key: 'cwd' },
  '--ledger-dir': { key: 'ledgerDir' },
};
const STATES = ['approved', 'waiting', 'not-posted'];

const need = (opts, flag, key) => { if (!opts[key]) throw usage(`${flag} is required`); return opts[key]; };
const writeNew = (file, content) => fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });

function project(opts, env) {
  const file = findConfig(opts.config, env);
  const config = file ? readJson(file, { fail: usage }) : {};
  return { config, configDir: file ? path.dirname(file) : process.cwd(), runCwd: path.resolve(opts.cwd || process.cwd()) };
}

// Why this ticket is not to be drafted again, or null.
function alreadyHandled(ledger, ticket, runCwd, now) {
  if (draftedSpecs(ledger, ticket)) return { status: 'done', reason: 'a branch of drafted specs was already built for this ticket' };
  if (pendingSpecs(ledger, ticket, now)) return { status: 'waiting', reason: 'drafted specs of this ticket are waiting for a person to approve or reject them' };
  const branch = draftBranch(ticket);
  if (branchExists(gitRunner(runCwd), branch)) return { status: 'branch', reason: `the branch ${branch} already exists` };
  return null;
}

const ledgerFor = (opts, env, now) => {
  const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
  if (!led) throw usage('drafting specs needs the run ledger: add a `ledger` block to qa-config.json');
  return led.ledger;
};

async function prepare({ opts, env, fetch, now }) {
  const ticket = need(opts, '--ticket', 'ticket');
  const casesText = fs.readFileSync(need(opts, '--cases', 'cases'), 'utf8');
  const promptOut = need(opts, '--prompt-out', 'promptOut');
  const { config, configDir, runCwd } = project(opts, env);
  const ledger = ledgerFor(opts, env, now);
  const where = e2eFolder({ config, configDir, runCwd });
  if (where.reason) return { status: 'unsupported', reason: where.reason };
  if (!prodPatterns(config)) return { status: 'unsupported', reason: 'a pattern in productionProtection.prodUrlPatterns cannot be read, so a draft cannot be checked' };
  const handled = alreadyHandled(ledger, ticket, runCwd, now);
  if (handled) return handled;
  const adapter = connect({ configPath: opts.config, source: opts.source, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs, env, fetch });
  const t = await run(adapter, 'fetch', { id: ticket });
  const support = pickSupport({ top: where.top, dir: where.dir, config, configDir });
  const sources = pickSources({ config, configDir, ticketText: [t.title, t.description, t.acceptanceCriteria].join('\n') });
  const sent = new Set(support.files.map((f) => f.path));
  const rest = sources.files.filter((f) => !sent.has(f.path));
  writeNew(promptOut, buildSpecPrompt({ ticket: t, casesText, support: support.files, sources: rest, dir: where.dir, testsDir: support.testsDir }));
  return { status: 'draft', sources: [...sent, ...rest.map((f) => f.path)], notes: [...support.notes, ...sources.notes] };
}

function render({ opts, env }) {
  const ticket = need(opts, '--ticket', 'ticket');
  const caseIds = parseTestCases(fs.readFileSync(need(opts, '--cases', 'cases'), 'utf8')).map((c) => c.tcId);
  const answer = readJson(need(opts, '--answer', 'answer'));
  const filesOut = need(opts, '--files-out', 'filesOut');
  const { config, configDir, runCwd } = project(opts, env);
  const where = e2eFolder({ config, configDir, runCwd });
  if (where.reason) throw usage(where.reason);
  const prod = prodPatterns(config);
  if (!prod) throw usage('a pattern in productionProtection.prodUrlPatterns cannot be read');
  const git = gitRunner(where.top);
  const refs = ['HEAD', 'refs/remotes/origin/HEAD'].filter((r) => { try { git(['rev-parse', '--verify', '--quiet', `${r}^{commit}`]); return true; } catch { return false; } });
  const onDisk = (p) => { try { fs.lstatSync(path.join(where.top, p)); return true; } catch (e) { return e.code !== 'ENOENT'; } };
  const exists = (file) => onDisk(file) || onDisk(file.replace(/\.draft$/, '')) || !refs.every((r) => freeInTree(git, r, file));
  const { testsDir } = pickSupport({ top: where.top, dir: where.dir, config, configDir });
  const r = checkFiles(answer, { dir: where.dir, testsDir, caseIds, prod, exists });
  const specs = r.files.filter((f) => f.kind === 'spec').length;
  if (specs) writeNew(filesOut, JSON.stringify({ ticket, dir: where.dir, files: r.files }));
  return { count: r.files.length, specs, dropped: r.dropped };
}

function proposeFiles({ opts, env, now }) {
  const ticket = need(opts, '--ticket', 'ticket');
  const runId = need(opts, '--run-id', 'runId');
  const casesState = need(opts, '--cases-state', 'casesState');
  if (!STATES.includes(casesState)) throw usage(`--cases-state is one of ${STATES.join(', ')}`);
  const doc = readJson(need(opts, '--files', 'files'));
  if (!doc || doc.ticket !== ticket || !Array.isArray(doc.files) || !doc.files.length) throw usage('the drafted files are not the ones this ticket\'s render wrote');
  const { runCwd } = project(opts, env);
  const ledger = ledgerFor(opts, env, now);
  // looked at again under the ticket's lock: two runs may both have drafted, and only one of them may leave a proposal
  return ledger.withLock(scopesFor({ ticket })[0], { runId }, () => {
    const handled = alreadyHandled(ledger, ticket, runCwd, now);
    if (handled) return { runId, skipped: handled.reason };
    return proposeSpecs({ ledger, runId, ticket, casesState, dir: doc.dir, files: doc.files, now });
  });
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, fetch = globalThis.fetch, now = Date.now } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: draft-specs.js <prepare|render|propose> --ticket ID [--cases F --prompt-out F | --cases F --answer F --files-out F | --files F --cases-state S --run-id R] [--cwd D] [--config P] [--ledger-dir D]\n');
      return argv.length ? 0 : 2;
    }
    const [command, ...rest] = argv;
    const opts = parseFlags(rest, FLAGS, { strictValues: true });
    let data;
    if (command === 'prepare') data = await prepare({ opts, env, fetch, now });
    else if (command === 'render') data = render({ opts, env });
    else if (command === 'propose') data = proposeFiles({ opts, env, now });
    else throw usage('the first argument is prepare, render or propose');
    out({ ok: true, data });
    return 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`draft-specs.js: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: String(err.message).split('\n')[0] } });
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { main, FLAGS };
