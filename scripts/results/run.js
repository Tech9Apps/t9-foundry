#!/usr/bin/env node
'use strict';

// Run the project's tests so they emit a structured report, then normalize it. This replaces scraping
// "5 passed, 1 failed" out of console output.
//
//   node scripts/results/run.js [--framework playwright|cypress|pytest|rspec|jest|vitest|webdriverio|node]
//                               [--test-dir D] [--config-file F] [--spec S]... [--headed]
//                               [--out qa-results] [--cwd D] [--config qa-config.json]
//                               [--timeout-ms N] [--quiet] [--allow-all-skipped] [--dry-run]
//                               [--run-kind pr|nightly|ticket] [--quarantine-base REF]
//
//   --framework / --test-dir / --config-file default to testFramework.* in qa-config.json
//   --out       the report goes to <out>/raw (cleared first, so a stale report can never pass for this run);
//               the normalized result to <out>/result.json
//   --quiet     discard the runner's own console output (it goes to stderr otherwise)
//   --allow-all-skipped   a run in which every test was skipped is exit 3 (nothing was verified); pass this if that is intended
//   --dry-run   print the command and the report location; run nothing
//   --run-kind / --quarantine-base   with a `triage.quarantine` block in qa-config.json: a pull request run (--run-kind pr) reads the quarantine list from the base ref
//               (--quarantine-base), never from its own working tree. Tests on the list are marked `quarantined: true`, and their failures are left out of the run's
//               failed count and exit code (docs/phase-5-design.md). A list that cannot be read quarantines nothing: the strict direction.
//
// The runner's own output goes to stderr; stdout is ONE JSON document:
//   { ok, exitCode, command, durationMs, resultPath, data?: <run result>, warnings?, error? }
// Exit: 0 every test passed · 1 tests failed · 2 bad invocation · 3 no trustworthy report (the runner
// could not start, timed out, wrote nothing, listed no tests, EVERY test was skipped, or its exit code contradicts its report).

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { plan, SUPPORTED } = require('./frameworks');
const { normalizePath } = require('./normalize');
const { keepSnapshots } = require('./lib/evidence');
const { findConfig } = require('../tracker/lib/connect');
const quarantineConfig = require('../quarantine/config');
const { runKindArg } = quarantineConfig;
const { loadList, validRef } = require('../quarantine/load');
const { markQuarantined, quarantinedSummary } = require('../quarantine/mark');
const { usage, readJson, parseFlags, jsonPrinter } = require('../lib/cli');

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MARKER = '.qa-results-raw';
const TAIL_CHARS = 4000; // how much of a --quiet runner's output is kept for a NO_REPORT error
const EXIT_GRACE_MS = 300; // after a --quiet runner exits, how long its output streams get to finish before the run ends anyway
// Only reports this tool (or the frameworks it drives) writes. Used to refuse clearing a directory that holds anything else.
const OURS = /^(results[-\w.]*\.(xml|json|tap)|\.qa-results-raw)$/;

// These values are handed to the test runner as arguments. A value that starts with "-" would be read by the runner as one of ITS options
// (a spec of "--import=./x.js" would make node load that file), so it is refused; write ./-name for a file that really starts with "-".
// That holds wherever the value comes from: a command-line flag, or testFramework.testDir / .configPath in qa-config.json.
function refuseLeadingDash(name, v) {
  if (typeof v === 'string' && v.startsWith('-')) throw usage(`${name} "${v.slice(0, 40)}" starts with "-", so the test runner would read it as an option; write it as ./${v} if it really is a path`);
  return v;
}
const runnerArg = (v, flag) => refuseLeadingDash(flag, v);

// a git ref the quarantine list is read from: a plain name, so it can never be read by git as an option
function refArg(v, flag) {
  if (!validRef(v)) throw usage(`${flag} "${String(v).slice(0, 40)}" is not a plain git ref name`);
  return v;
}

const FLAGS = {
  '--framework': { key: 'framework' },
  '--test-dir': { key: 'testDir', parse: runnerArg },
  '--config-file': { key: 'configFile', parse: runnerArg },
  '--spec': { key: 'specs', list: true, parse: runnerArg },
  '--headed': { key: 'headed', set: true },
  '--out': { key: 'out' },
  '--cwd': { key: 'cwd' },
  '--config': { key: 'config' },
  '--timeout-ms': { key: 'timeoutMs', parse: Number },
  '--quiet': { key: 'quiet', set: true },
  '--allow-all-skipped': { key: 'allowAllSkipped', set: true },
  '--dry-run': { key: 'dryRun', set: true },
  '--run-kind': { key: 'runKind', parse: runKindArg },
  '--quarantine-base': { key: 'quarantineBase', parse: refArg },
};

function parseArgs(argv) {
  const opts = parseFlags(argv, FLAGS, { init: { specs: [] } });
  if (opts.timeoutMs !== undefined && !(opts.timeoutMs > 0)) throw usage('--timeout-ms must be a positive number');
  return opts;
}

function configDoc(opts, env) {
  const file = findConfig(opts.config, env);
  if (!file) return {};
  return readJson(file, { fail: usage }) || {}; // a config that is literally `null` has no testFramework: "no framework" follows
}
const fromConfig = (doc) => doc.testFramework || {};

// The runs in flight. A caller that is itself interrupted (self-heal reverting on SIGTERM) must stop them: a runner left going keeps writing into the
// project after the caller has put everything back.
const ACTIVE = new Set();
// Signal the child's whole process group (it was spawned detached, as its own group leader): signalling only the leader leaves its workers and browsers running.
function killGroup(child, signal) {
  try {
    if (child.pid && process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { try { child.kill(signal); } catch { /* already gone */ } }
}
function killActive(signal = 'SIGTERM') {
  for (const child of ACTIVE) killGroup(child, signal);
}

function runChild({ spawn, command, args, env, cwd, timeoutMs, quiet }) {
  return new Promise((resolve) => {
    let child;
    try {
      // Its own process group: `npx playwright test` is a launcher, and killing only it leaves the workers and browsers running (writing into a
      // folder the next run clears). The whole group is killed instead, on a timeout and when this process is told to stop.
      // --quiet keeps the runner off the caller's stderr, but not out of reach: its output is piped and only the last TAIL_CHARS are kept, because when no
      // report appears (no test files found, a port already in use) that tail is the only place the runner says why. Discarding it left a NO_REPORT with no reason.
      child = spawn(command, args, { cwd, env, stdio: quiet ? ['ignore', 'pipe', 'pipe'] : ['ignore', 2, 2], detached: process.platform !== 'win32' });
    } catch (err) {
      resolve({ spawnError: err });
      return;
    }
    let tail = '';
    if (quiet) {
      // a pipe nobody reads fills up and stalls the runner, so both streams are always drained
      for (const stream of [child.stdout, child.stderr]) {
        if (stream) stream.on('data', (chunk) => { tail = (tail + chunk.toString('utf8')).slice(-TAIL_CHARS); });
      }
    }
    ACTIVE.add(child);
    const stop = () => killGroup(child, 'SIGKILL');
    // being detached, the child no longer receives the terminal's Ctrl-C or a SIGTERM sent to this process, so those are forwarded
    const handlers = Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }).map(([sig, exitCode]) => {
      const handler = () => { stop(); process.exit(exitCode); };
      process.on(sig, handler);
      return [sig, handler];
    });
    const done = () => { clearTimeout(timer); ACTIVE.delete(child); for (const [sig, handler] of handlers) process.removeListener(sig, handler); };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    child.on('error', (err) => { done(); resolve({ spawnError: err }); });
    let settled = false;
    let grace;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(grace);
      done();
      for (const stream of [child.stdout, child.stderr]) if (stream && stream.destroy) stream.destroy(); // let go of a pipe a leftover process still holds
      resolve({ code, signal, timedOut, tail });
    };
    child.on('close', finish);
    // 'close' waits for every stdio stream to end, and a process the runner left running keeps a pipe open: with `stdio: 'ignore'` that could not happen,
    // with a pipe it would make this wait out the whole timeout. So the run ends when the runner does, after a moment for the last of its output to arrive.
    if (quiet) child.on('exit', (code, signal) => { grace = setTimeout(() => finish(code, signal), EXIT_GRACE_MS); });
  });
}

// Mark the tests on the quarantine list and take their failures out of the totals (docs/phase-5-design.md, "How the run honours the list"). Changes `data` in place:
// tests[].quarantined, totals.failed (only the failures that count), totals.quarantined (the failures set aside) and data.quarantine (the summary). Returns warnings:
// a list that cannot be read honours nothing, and says so.
function applyQuarantine({ data, doc, opts, cwd }) {
  let config;
  try { config = quarantineConfig.validate((doc.triage || {}).quarantine, 'qa-config.json triage.quarantine'); } catch (e) { return [`the quarantine settings are not valid (${e.message}); nothing was quarantined`]; }
  if (!config) return [];
  let list;
  try {
    list = loadList({ config, kind: opts.runKind, root: path.resolve(cwd), base: opts.quarantineBase });
  } catch (e) {
    return [`the quarantine list could not be read (${e.message}); nothing was quarantined, so every failure counts`];
  }
  if (!list.entries.length) return [];
  data.tests = markQuarantined(data.tests, list.entries, { root: path.resolve(cwd) });
  const q = quarantinedSummary(data.tests);
  data.totals = { ...data.totals, failed: data.totals.failed - q.failed, ...(q.failed ? { quarantined: q.failed } : {}) };
  data.quarantine = { source: list.source, ...q };
  return [];
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, spawn = childProcess.spawn, now = Date.now } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: run.js [--framework F] [--test-dir D] [--config-file F] [--spec S]... [--headed] [--out DIR] [--cwd D] [--config P] [--timeout-ms N] [--quiet] [--allow-all-skipped] [--dry-run]\n');
      return argv.length ? 0 : 2;
    }
    const opts = parseArgs(argv);
    const doc0 = configDoc(opts, env);
    const cfg = fromConfig(doc0);
    refuseLeadingDash('testFramework.testDir', cfg.testDir);
    refuseLeadingDash('testFramework.configPath', cfg.configPath);
    const framework = opts.framework || cfg.type;
    if (!framework) throw usage('no framework: pass --framework or set testFramework.type in qa-config.json');
    const outDir = opts.out || 'qa-results';
    const rawDir = path.join(outDir, 'raw');
    const p = plan({ framework, outDir: rawDir, testDir: opts.testDir || cfg.testDir, configPath: opts.configFile || cfg.configPath, specs: opts.specs, headed: opts.headed });
    if (!p) {
      throw usage(`no built-in structured-results recipe for "${framework}" (supported: ${SUPPORTED.join(', ')}). Run your suite however you normally do and point scripts/results/normalize.js at its JUnit/TAP/JSON report`);
    }
    const command = [p.command, ...p.args].join(' ');
    const resultPath = path.join(outDir, 'result.json');

    if (opts.dryRun) {
      out({ ok: true, dryRun: true, framework, command, cwd: path.resolve(opts.cwd || '.'), env: Object.keys(p.env), report: p.results, format: p.format, resultPath, notes: p.notes });
      return 0;
    }

    // The previous run's result.json must not stand in for this one either: the commands tell a model to read it, and every path below that
    // reports "no usable report" would otherwise leave the last run's file sitting there.
    fs.rmSync(resultPath, { force: true });

    // never let a previous run's report stand in for this one — but --out is caller-controlled, so only clear a directory that holds nothing
    // except reports (ours or the frameworks'). Anything else in there is somebody's, and is not ours to delete.
    if (fs.existsSync(rawDir)) {
      const entries = fs.readdirSync(rawDir);
      // the marker means this tool made the directory (whatever a framework chose to name its report files); without it, only reports qualify
      const foreign = entries.includes(MARKER) ? [] : entries.filter((name) => !OURS.test(name));
      if (foreign.length) throw usage(`refusing to clear ${rawDir}: it holds files that are not test reports (${foreign.slice(0, 3).join(', ')}). Choose another --out, or remove it yourself.`);
    }
    fs.rmSync(rawDir, { recursive: true, force: true });
    fs.mkdirSync(rawDir, { recursive: true });
    fs.writeFileSync(path.join(rawDir, MARKER), 'created by scripts/results/run.js; it is cleared before every run\n');

    const started = now();
    const run = await runChild({ spawn, command: p.command, args: p.args, env: { ...env, ...p.env }, cwd: opts.cwd, timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS, quiet: opts.quiet });
    const durationMs = now() - started;
    const base = { command, durationMs, resultPath };
    const noReport = (message, extra = {}) => {
      // what the runner said at the end, when --quiet kept it (a run that wrote a report never gets here, so a green or failing run is not weighed down by it)
      const runnerOutput = run.tail && run.tail.trim() ? { runnerOutput: run.tail } : {};
      out({ ok: false, ...base, ...extra, error: { code: 'NO_REPORT', message, ...runnerOutput } });
      return 3;
    };

    if (run.spawnError) {
      return noReport(`could not start "${p.command}": ${run.spawnError.code === 'ENOENT' ? `${p.command} is not installed or not on PATH` : run.spawnError.message}`);
    }
    if (run.timedOut) {
      return noReport(`killed after ${opts.timeoutMs || DEFAULT_TIMEOUT_MS}ms — the run did not finish, so there is no complete report`, { exitCode: null });
    }

    let data;
    const warnings = [];
    try {
      data = normalizePath(p.results, { format: p.format, framework, warnings });
    } catch (err) {
      return noReport(`${framework} exited ${run.code === null ? `on ${run.signal}` : run.code} but wrote no usable report at ${p.results} (${err.message}). ${p.notes.join(' ')}`.trim(), { exitCode: run.code });
    }
    // before anything else can run: the next run of the suite rewrites the folder these snapshots are in
    const droppedSnapshots = keepSnapshots(data, path.join(rawDir, 'evidence'));
    if (droppedSnapshots) warnings.push(`${droppedSnapshots} page snapshot(s) named by the report could not be kept (missing, unreadable, not markdown, or over the size cap); those failures are reported without one`);
    if (data.totals.total === 0) {
      return noReport(`${framework} exited ${run.code} and its report lists zero tests — the run executed nothing`, { exitCode: run.code });
    }

    if (data.totals.passed === 0 && data.totals.failed === 0 && !opts.allowAllSkipped) {
      return noReport(`every one of the ${data.totals.total} test(s) was skipped, so nothing was verified — that is not a pass (pass --allow-all-skipped if it is intended)`, { exitCode: run.code });
    }

    // what the RUNNER reported, before the quarantine list is applied: its exit code is judged against this (a runner that fails because quarantined tests failed is not contradicting its report)
    const reportedFailures = data.totals.failed > 0;
    const quarantineNotes = applyQuarantine({ data, doc: doc0, opts, cwd: opts.cwd || process.cwd() });
    const failed = data.totals.failed > 0;
    // the list is applied, so "nothing was verified" is judged again: a suite whose every test that ran is a quarantined failure has verified nothing
    const verifiedPasses = data.totals.passed - (data.quarantine ? data.quarantine.passed : 0);
    if (verifiedPasses === 0 && !failed && reportedFailures && !opts.allowAllSkipped) {
      return noReport(`every test that ran and was not quarantined is missing: the ${data.totals.quarantined} that failed are all quarantined, so nothing was verified — that is not a pass`, { exitCode: run.code });
    }
    // a runner that fails BECAUSE tests failed exits 1: only that excuses a non-zero exit when every reported failure is quarantined. A kill (137), a signal or any other code
    // is a runner that did not finish, whatever its partial report says.
    const onlyQuarantined = reportedFailures && !failed;
    if (onlyQuarantined && run.code !== 0 && run.code !== 1) warnings.push(`the runner exited ${run.code === null ? `on ${run.signal}` : run.code}, not the 1 that failing tests give, and every failure in its report is quarantined — it may have crashed after writing a partial report`);
    if (run.code !== 0 && !reportedFailures) warnings.push(`the runner exited ${run.code} but its report shows no failures — it may have crashed after writing a partial report`);
    if (run.code === 0 && reportedFailures) warnings.push('the runner exited 0 but its report shows failures');
    const ok = !failed && (run.code === 0 || (onlyQuarantined && run.code === 1));
    // a list that could not be read is said, but it never turns a passing run into an untrustworthy one (the warning rule below is for a runner whose output contradicts itself)
    const doc = { ok, exitCode: run.code, ...base, data, ...(warnings.length || quarantineNotes.length ? { warnings: [...warnings, ...quarantineNotes] } : {}) };
    fs.writeFileSync(resultPath, `${JSON.stringify(doc, null, 2)}\n`);
    out(doc);
    if (warnings.length && !failed) return 3;
    return failed ? 1 : 0;
  } catch (err) {
    if (err && err.isUsage) {
      stderr.write(`run.js: ${err.message}\n`);
      return 2;
    }
    out({ ok: false, error: { code: 'UNEXPECTED', message: `unexpected error: ${err && err.message}` } });
    return 3;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { main, killActive, FLAGS };
