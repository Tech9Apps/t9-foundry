#!/usr/bin/env node
'use strict';

// A summary of one run, rendered from the run ledger (docs/phase-3-design.md, "Reporting"): what ran, what failed and why, what was done about it, and what was
// NOT done and why. Deterministic text from events, never model-written, so it reads the same for a pass, a failure and a run that was killed.
//
//   node scripts/report.js --run-id ID [--dir D] [--config P] [--window N] [--ticket T] [--comment-out FILE] [--slack | --slack-only-failures] [--no-step-summary]
//
// Output: the summary, as Markdown, on stdout. Besides:
//   $GITHUB_STEP_SUMMARY   appended to, but only inside GitHub Actions (GITHUB_ACTIONS=true) and only if it names an existing regular file with one name, owned by this user, that is
//                          not a link: it is opened without creating anything and without following a link, and checked through the open file
//   --comment-out FILE     a ticket-comment INPUT file in the shape plan.js writes ({ id, body, idempotencyKey }); posting it stays behind the existing gate
//                          (`node scripts/tracker/cli.js comment --input-file FILE`, on a person's yes). Needs a ticket: the run's own (--ticket on the orchestrator) or --ticket here.
//                          Refused for an Azure tracker (it posts comment text as HTML), and over a path that exists and is not a regular file
//   --slack                one POST of a short version to the webhook in QA_SLACK_WEBHOOK (https, hooks.slack.com or a host in report.slackHosts, no redirects, size-capped).
//                          Posting is OPT-IN per command: a webhook that happens to be in the environment is not enough, so an approved `report.js` never posts by surprise.
//                          --slack-only-failures does the same but stays quiet when the run is green
// A problem with any of those is a line on stderr ("report: ..."), never a failed report. Exit: 0 = done · 1 = that run is not in the ledger (JSON { ok: false, error } on stdout) ·
// 2 = bad invocation · 3 = the ledger could not be read (same JSON).
const fs = require('fs');
const { openLedger } = require('./ledger/lib/ledger');
const { ledgerConfig } = require('./ledger/lib/config');
const { flakeRates } = require('./ledger/lib/views');
const { summarize, renderMarkdown, renderSlack, plain } = require('./ledger/lib/summary');
const { slackTarget, postSlack } = require('./ledger/lib/slack');
const { reportConfig } = require('./ledger/lib/report-config');
const { ticketProblem } = require('./ledger/lib/locks');
const { findConfig } = require('./tracker/lib/connect');
const { usage, parseFlags, jsonPrinter, writeJson, readJson } = require('./lib/cli');
const { appendStepSummary } = require('./lib/step-summary');
const { isValidRunId, reportKey } = require('./lib/ids');

const FLAGS = {
  '--run-id': { key: 'runId' },
  '--dir': { key: 'dir' },
  '--config': { key: 'config' },
  '--ticket': { key: 'ticket' },
  '--comment-out': { key: 'commentOut' },
  '--window': { key: 'window', parse: (v, flag) => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 1000) throw usage(`${flag} must be a whole number from 1 to 1000`); return n; } },
  '--slack': { key: 'slack', set: true },
  '--slack-only-failures': { key: 'slackOnlyFailures', set: true },
  '--no-step-summary': { key: 'noStepSummary', set: true },
};

// The comment input file: written over a regular file or a new path, never over a link or a folder, a pipe or a device at that path.
function writeCommentFile(file, doc) {
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (st && !st.isFile()) throw new Error('that path exists and is not a regular file (a link, a folder, a pipe...)');
  writeJson(file, doc);
}

// The kind of tracker the project uses (config ticketSource.type), or null.
function trackerKind(configPath, env) {
  try { const f = findConfig(configPath, env); const d = f ? readJson(f) : null; return d && d.ticketSource && typeof d.ticketSource.type === 'string' ? d.ticketSource.type : null; } catch { return null; }
}

// Trackers refuse a long comment (GitHub at 65,536 characters), so a long summary is cut at a line, where no table cell or escape is left half written.
const COMMENT_MAX = 30000;
function fit(text) {
  if (text.length <= COMMENT_MAX) return text;
  const cut = text.lastIndexOf('\n', COMMENT_MAX);
  return `${text.slice(0, cut > 0 ? cut : COMMENT_MAX)}\n\n(The summary is cut short here; the run's artifacts hold the rest.)`;
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, fetch = globalThis.fetch, now = Date.now } = {}) {
  const out = jsonPrinter(stdout);
  const warn = (m) => stderr.write(`report: ${m}\n`);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: report.js --run-id ID [--dir D] [--config P] [--window N] [--ticket T] [--comment-out FILE] [--slack | --slack-only-failures] [--no-step-summary]\n');
      return argv.length ? 0 : 2;
    }
    const opts = parseFlags(argv, FLAGS);
    if (opts.runId === undefined) throw usage('report needs --run-id');
    if (!isValidRunId(opts.runId)) throw usage('--run-id must be 1-128 characters with no control characters');
    if (opts.ticket !== undefined && ticketProblem(opts.ticket)) throw usage(`--ticket ${ticketProblem(opts.ticket)}`);
    const rc = reportConfig({ configPath: opts.config, env }); // a malformed block is refused before anything is read or sent
    const cfg = ledgerConfig({ configPath: opts.config, env });

    let ledger; let run; let auditEvents = []; let auditDamaged = false;
    const problems = [];
    try {
      ledger = openLedger({ dir: opts.dir || cfg.dir, now });
      run = ledger.readRun(opts.runId);
      if (run.events.length) {
        const a = ledger.readAudit();
        auditEvents = a.events.filter((e) => /^action\./.test(e.type));
        problems.push(...a.warnings);
        auditDamaged = a.warnings.length > 0; // an audit log that was not read in full cannot say that a write did NOT happen
      }
    } catch (err) {
      out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message } });
      return 3;
    }
    problems.push(...run.warnings);
    if (!run.events.length && run.warnings.length) {
      // the ledger could not be read (a damaged VERSION, a file that cannot be opened): that is not "this run was never recorded", and the agent is told the difference
      out({ ok: false, error: { code: 'LEDGER_UNREADABLE', message: `run ${plain(opts.runId, 80)} could not be read from the ledger: ${run.warnings.map((w) => plain(w, 300)).join('; ')}` } });
      return 3;
    }
    if (!run.events.length) {
      out({ ok: false, error: { code: 'RUN_NOT_FOUND', message: `there is no record of run ${plain(opts.runId, 80)} in the ledger: a run is only recorded when the project has a \`ledger\` block in qa-config.json (or --ledger-dir was given), and a run that was refused leaves nothing` } });
      return 1;
    }

    let flake = [];
    try { flake = flakeRates(ledger, { window: opts.window }).tests; } catch (e) { problems.push(`the cross-run flake rates could not be read (${e.message})`); }
    const model = summarize({ runId: opts.runId, events: run.events, audit: auditEvents, flake, problems, auditDamaged });
    const markdown = renderMarkdown(model);
    stdout.write(`${markdown}\n`);
    for (const p of problems.slice(0, 10)) warn(`ledger: ${p}`);

    if (env.GITHUB_STEP_SUMMARY && !opts.noStepSummary) {
      if (env.GITHUB_ACTIONS !== 'true') warn('the step summary was not written (GITHUB_STEP_SUMMARY is only used inside GitHub Actions, where GITHUB_ACTIONS is "true")');
      else { try { appendStepSummary(env.GITHUB_STEP_SUMMARY, markdown); } catch (e) { warn(`the step summary was not written (${e.message})`); } }
    }

    if (opts.commentOut) {
      const ticket = opts.ticket !== undefined ? opts.ticket : model.ticket;
      if (!ticket) warn('no comment file was written: this run has no ticket (pass --ticket, or give --ticket to the orchestrator)');
      else if (trackerKind(opts.config, env) === 'azure') warn('no comment file was written: the Azure adapter posts comment text as HTML, and this summary is Markdown that is only safe where Markdown is shown');
      else {
        try {
          const key = reportKey(opts.runId, ticket); // one comment per run and ticket however often this is run
          writeCommentFile(opts.commentOut, { id: ticket, body: `${fit(markdown)}\n\nqa-harness-run-report: ${plain(opts.runId, 128)}`, idempotencyKey: key });
        } catch (e) { warn(`the comment file was not written (${e.message})`); }
      }
    }

    if (opts.slack || opts.slackOnlyFailures) {
      const t = slackTarget(env.QA_SLACK_WEBHOOK, { hosts: rc.slackHosts });
      if (!t.configured) warn('not posted to Slack: QA_SLACK_WEBHOOK is not set');
      else if (!t.ok) warn(`not posted to Slack: ${t.reason}`);
      else if (!(opts.slackOnlyFailures && model.green)) {
        const r = await postSlack({ url: t.url, text: renderSlack(model), fetch });
        if (!r.ok) warn(`not posted to Slack: ${r.reason}`);
      }
    }
    return 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`report: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message } });
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { fit, main, FLAGS };
