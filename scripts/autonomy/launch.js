#!/usr/bin/env node
'use strict';

// The entry point of an unattended run: scripts/run-autonomous.sh <ticket|nightly|pr|explore> [id] runs this. The design is docs/phase-4-design.md, "The launcher".
//
//   node scripts/autonomy/launch.js <ticket ID | pr N | nightly | explore> [--config P] [--tier action=tier ...] [--dry-run] [--skip-network] [--quarantine-base REF] [-- <flags for orchestrate.js>]
//
// In order, and each step only if the one before allowed it:
//   1. the kill switch, then the project's config and ledger (an unattended run that cannot remember what it wrote cannot tell a repeat from a new write)
//   2. scripts/preflight.sh                                                            (a failure is exit 2)
//   3. ledger budget-check: may a run start, and with what limits                      (a lock or a cooldown is exit 4)
//   3b. ticket runs only, at draftTests=auto: draft the ticket's manual test cases in one model session with no tools, then post them (postTests=auto) or
//       propose them (lib/case-stage.js; docs/phase-6-design.md). A failure there is a warning and the tests still run; a halt or the session's cost cap stops the run
//   3c. ticket runs only, with a `specDrafting` block and draftTests=auto: draft automated tests from those cases in a second such session, given at most half of what is left of the cost
//       cap, and save what passes the checks as a proposal (lib/spec-stage.js; docs/phase-7-design.md). Nothing is written into the working tree and nothing is pushed
//   4. orchestrate.js: run, re-run, classify, plan; self-heal only at healTests=auto   (CODE: a green run, or one with nothing to say, starts no model)
//   5. ONE model session, only if a step needs words (a bug's title and body); no tools; its answer is parsed and checked (lib/headless.js)
//   6. act.js for the steps whose tier is auto, propose.js for the ones at propose     (act before propose)
//   7. publish-heal.js for a heal that was kept, at healTests=auto
//   6b. the quarantine policy (nightly runs, with a `triage.quarantine` block, tier not off): scripts/quarantine/evaluate.js records what it would change and, at `propose`, writes the one proposal a
//       person approves; at `auto` apply.js builds the qa/quarantine-<run> branch and publish-heal.js opens the pull request. The list file is hashed before the run and again before this stage and at the end: a run that changed it is a harness error
//   8. report.js (the summary; Slack only at postResults=auto and only if a webhook is in the environment), then ledger budget-record
// One cost cap covers every model session of a run: the second is given what the first did not spend.
// Every child gets QA_AUTONOMOUS=1 and QA_CONTEXT_MODE=config whatever the caller's environment said, QA_RUN_ID, and the tiers this run was asked for (QA_TIERS, QA_DRY_RUN). The kill
// switch is looked at again before every stage that can write. The launcher never passes a flag that skips hooks or permission checks, or an allow-list, to anything (lib/headless.js refuses them, and a test greps for them).
// A fourth kind, `explore`, has no test run: it runs the exploratory stage (scripts/explore/run.js: a model with a browser, behind a proxy that lets it reach the test environment only) in place of step 4 and
// goes on to 6 and 8. Its findings are plan steps marked `origin: "exploratory"`, which can only ever be PROPOSED (lib/proposals.js capTier), whatever the tier. Exit 0 = nothing found, 1 = findings (proposed), 2 = the
// proof that the guard ran did not hold (the findings are thrown away), 3 = halted, 5 = the session hit its cost cap. With no `explore` block in qa-config.json it does nothing and exits 0.
// Output: { ok, data: { runId, kind, complete, stages[], warnings[], error? } }. Exit codes: 0 passed (or nothing to do) · 1 tests failed (triaged, acted on or proposed per tier) ·
// 2 harness error · 3 halted by the kill switch · 4 refused to start (a lock or a cooldown) · 5 stopped by a budget (wall clock, cost, turns): complete is false.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { usage, readJson, jsonPrinter, parseFlags } = require('../lib/cli');
const { isValidRunId } = require('../lib/ids');
const { enabledLedger } = require('../ledger/lib/enable');
const { ticketProblem } = require('../ledger/lib/locks');
const { parseTierFlags } = require('./lib/tiers');
const { writeGuard, strictest } = require('./lib/may-write');
const { STEP_OP, STEP_ACTIONS, own, capTier } = require('./lib/proposals');
const { buildClaudeArgs, assertSafeArgs, draftPrompt, parseSession, parseDrafts, MAX_REQUESTS } = require('./lib/headless');
const { caseStage } = require('./lib/case-stage');
const { specStage } = require('./lib/spec-stage');
const { haltSource } = require('../../hooks/lib/tier-guard');
const { exploreStage, inspect: inspectExplore } = require('../explore/run');
const { startProxy: realStartProxy } = require('../explore/proxy');
const { quarantineSettings } = require('../quarantine/settings');
const { validRef } = require('../quarantine/load');
const crypto = require('crypto');

const EXIT = { PASS: 0, FAILED: 1, HARNESS: 2, HALTED: 3, REFUSED: 4, BUDGET: 5 };
const KINDS = ['ticket', 'nightly', 'pr', 'explore'];
const FLAGS = {
  '--config': { key: 'config' },
  '--tier': { key: 'tiers', list: true },
  '--dry-run': { key: 'dryRun', set: true },
  '--skip-network': { key: 'skipNetwork', set: true },
  '--quarantine-base': { key: 'quarantineBase' },
};
const OWNED_FLAGS = ['--run-kind', '--quarantine-base', '--heal', '--no-heal', '--run-id', '--ticket', '--config', '--ledger-dir', '--no-plan', '--out'];
const DEFAULT_SESSION_USD = 1;
const MIN_SESSION_USD = 0.01; // less than this is nothing left to start a session with
const HEAL_BRANCH = /^qa(\/[A-Za-z0-9._-]+)+$/;
const TOKEN = /^qafp[0-9a-f]{12}$/;
// What the model session gets of the environment: where to find itself, how to reach and log in to its API, and the run's own settings. No tracker tokens, no cloud keys
// (unless the session is told to use that cloud), no webhook. It has no tools, so nothing in it can read these; the point is that nothing has to be trusted to be unable to.
const MODEL_ENV = /^(PATH|HOME|USER|LOGNAME|LANG|LC_[A-Z_]+|TERM|TMPDIR|TZ|SHELL|ANTHROPIC_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|QA_(AUTONOMOUS|CONTEXT_MODE|RUN_ID|TIERS|DRY_RUN))$/;
const CLOUD_ENV = /^(AWS_[A-Z0-9_]+|GOOGLE_[A-Z0-9_]+|GCLOUD_[A-Z0-9_]+|CLOUD_ML_REGION|VERTEX_[A-Z0-9_]+)$/;
function modelEnv(env) {
  const cloud = env.CLAUDE_CODE_USE_BEDROCK === '1' || env.CLAUDE_CODE_USE_VERTEX === '1';
  return Object.fromEntries(Object.entries(env).filter(([k]) => MODEL_ENV.test(k) || (cloud && CLOUD_ENV.test(k))));
}
// --cwd given to orchestrate.js names the project it runs in; the push must be made there, not wherever the launcher was started.
function cwdFrom(runFlags, fallback) {
  for (let i = 0; i < runFlags.length; i += 1) {
    if (runFlags[i] === '--cwd' && typeof runFlags[i + 1] === 'string') return path.resolve(runFlags[i + 1]);
    if (String(runFlags[i]).startsWith('--cwd=')) return path.resolve(String(runFlags[i]).slice(6));
  }
  return fallback;
}

function validate(kind, id, runFlags = []) {
  if (!KINDS.includes(kind)) throw usage(`the first argument is ${KINDS.join(', ')}`);
  if (kind === 'nightly' && id !== undefined) throw usage('nightly takes no id');
  if (kind === 'explore' && (id !== undefined || runFlags.length)) throw usage('explore takes no id and no flags for orchestrate.js: there is no test run');
  if (kind === 'ticket' && (id === undefined || ticketProblem(id))) throw usage(`a ticket run needs the ticket id${id === undefined ? '' : `: ${ticketProblem(id)}`}`);
  if (kind === 'pr' && !/^[1-9]\d{0,9}$/.test(String(id))) throw usage('a pr run needs the pull request number');
  for (const f of runFlags) {
    const name = String(f).split('=')[0];
    if (OWNED_FLAGS.includes(name)) throw usage(`${name} is set by the launcher and cannot be passed through`);
  }
}

function parseArgs(argv) {
  const at = argv.indexOf('--');
  const head = at < 0 ? argv : argv.slice(0, at);
  const runFlags = at < 0 ? [] : argv.slice(at + 1);
  if (head.length > 2) throw usage('expected <ticket ID | pr N | nightly | explore>, then optionally -- and flags for orchestrate.js');
  const [kind, id] = head;
  validate(kind, id, runFlags);
  return { kind, id, runFlags };
}

const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const runIdFor = (kind, id, ms) => `auto-${kind}${id === undefined ? '' : `-${String(id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60)}`}-${stamp(ms)}`;
const sum = (a, b) => (a === null ? b : b === null ? a : Math.round((a + b) * 1e6) / 1e6);
const parseDoc = (text) => { try { const d = JSON.parse(String(text)); return d && typeof d === 'object' ? d : null; } catch { return null; } };

async function launch({ kind, id, runFlags = [], env = process.env, repoRoot, cwd = process.cwd(), configPath, tierFlags = {}, dryRun = false, skipNetwork = false, quarantineBase, exec, now = Date.now, chooseModel = () => undefined, claudeBin = 'claude', startProxy = realStartProxy }) {
  const startedAt = now();
  const data = { runId: null, kind, complete: true, stages: [], warnings: [] };
  const done = (code, extra = {}) => ({ code, data: { ...data, ...extra } });
  try { validate(kind, id, runFlags); } catch (e) { return done(EXIT.HARNESS, { error: e.message }); }
  if (quarantineBase !== undefined && !validRef(quarantineBase)) return done(EXIT.HARNESS, { error: `--quarantine-base ${JSON.stringify(String(quarantineBase).slice(0, 40))} is not a plain ref name` });
  const runId = runIdFor(kind, id, startedAt);
  if (!isValidRunId(runId)) return done(EXIT.HARNESS, { error: 'the run id could not be made' });
  data.runId = runId;

  let guard;
  try { guard = writeGuard({ env, configPath, tierFlags, dryRun, cwd }); } catch (e) {
    // a halt is a halt even when the config cannot be read: CI treats exit 3 as a green notice and 2 as a failure, and a stopped project should not turn red because of its config
    let h = null;
    try { h = haltSource({ env, configFile: configPath ? path.resolve(cwd, configPath) : undefined, projectDir: env.CLAUDE_PROJECT_DIR || '', cwd }); } catch { /* the config is what is wrong */ }
    if (h) return done(EXIT.HALTED, { halted: 'start', error: e.message });
    return done(EXIT.HARNESS, { error: e.message });
  }
  const projectDir = env.CLAUDE_PROJECT_DIR || '';
  const led = (() => { try { return enabledLedger({ configPath: guard.file, env, now }); } catch { return null; } })();
  const stage = (name, code) => data.stages.push({ stage: name, code });
  const warn = (m) => data.warnings.push(m);

  let haltRecorded = false;
  const halted = (where) => {
    const h = haltSource({ env, configFile: guard.file, projectDir, cwd });
    if (!h) return false;
    if (!haltRecorded && led) { haltRecorded = true; try { led.ledger.audit(runId, 'halt', { source: h.source, program: 'launch.js' }); } catch (e) { warn(`ledger: ${e.message}`); } }
    data.halted = where;
    return true;
  };

  // 1. the kill switch comes before everything, the ledger second
  if (halted('start')) return done(EXIT.HALTED);
  if (!led) return done(EXIT.HARNESS, { error: 'the launcher needs the run ledger: add a `ledger` block to qa-config.json' });

  // an exploratory run is off unless the project wrote an `explore` block: nothing starts without one (no preflight, no proxy, no model), and a bad block is a harness error before anything does
  if (kind === 'explore') {
    const probe = inspectExplore({ configFile: guard.file, runCwd: cwdFrom(runFlags, cwd) });
    if (probe.off) { warn('the exploratory stage is not turned on: qa-config.json has no "explore" block, so nothing was run'); return done(EXIT.PASS, { skipped: 'explore' }); }
    if (probe.error) return done(EXIT.HARNESS, { error: probe.error });
  }

  const tierOf = (actions) => strictest(actions.map((a) => guard.tiers.actions[a].effective));
  const childEnv = (extra = {}) => {
    const e = { ...env, QA_AUTONOMOUS: '1', QA_CONTEXT_MODE: 'config', QA_RUN_ID: runId, ...(projectDir ? { CLAUDE_PROJECT_DIR: projectDir } : {}) };
    delete e.QA_SLACK_WEBHOOK; // only report.js is given it, and only when it is to post
    delete e.QA_TIERS; delete e.QA_DRY_RUN;
    const flags = Object.entries(guard.flags).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join(',');
    if (flags) e.QA_TIERS = flags;
    if (guard.dryRun) e.QA_DRY_RUN = '1';
    return { ...e, ...extra };
  };
  const script = (...p) => path.join(repoRoot, 'scripts', ...p);
  const node = (name, file, args, opts = {}) => exec('node', [file, ...args], { env: childEnv(opts.env), cwd, timeoutMs: opts.timeoutMs }).then((r) => { stage(name, r.code); return r; });
  const cfg = ['--config', guard.file];
  const ticket = kind === 'ticket' ? id : kind === 'pr' ? `pr-${id}` : undefined;
  const runCwd = cwdFrom(runFlags, cwd);
  // the same tier flags and dry-run the launcher resolved: each script resolves its own tiers, so the strictest of the two governs and a dry run is a dry run in all of them
  const tierArgs = [...cfg, ...(dryRun ? ['--dry-run'] : []), ...Object.entries(tierFlags).flatMap(([action, tier]) => ['--tier', `${action}=${tier}`])];
  // The quarantine list: a model's write to it would silence its own failure, and the gate is name-based (a limit of Phase 4). So the file is hashed before the run, before the policy stage
  // and at the end, and a run that changed it is a harness error: the change is not acted on, and the run is not green.
  let qSettings = null;
  try { qSettings = quarantineSettings({ configPath: guard.file, env }).config; } catch (e) { warn(`the quarantine settings are not valid (${e.message}): the policy does not run`); }
  const listFile = qSettings ? path.resolve(runCwd, qSettings.file) : null;
  const digest = () => {
    if (!listFile) return null;
    try { const st = fs.lstatSync(listFile); return st.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(listFile)).digest('hex') : `not-a-file:${st.isSymbolicLink() ? 'link' : 'other'}`; } catch { return 'absent'; }
  };
  const listBefore = digest();
  const listChanged = (where) => {
    if (digest() === listBefore) return false;
    warn(`the quarantine list (${qSettings.file}) changed ${where}: nothing was done with it, and the run is a harness error`);
    return true;
  };

  // 2. preflight
  const pre = await exec('bash', [script('preflight.sh'), ...cfg, ...(skipNetwork ? ['--skip-network'] : [])], { env: childEnv(), cwd, timeoutMs: 120000 });
  stage('preflight', pre.code);
  if (pre.code !== 0) return done(EXIT.HARNESS, { error: `preflight failed: ${String(pre.stdout || pre.stderr).trim().split('\n').slice(-3).join(' | ').slice(0, 300)}` });

  // 3. may a run start, and with what limits
  const chk = await node('budget-check', script('ledger', 'cli.js'), ['budget-check', ...cfg, ...(ticket ? ['--ticket', ticket] : [])]);
  if (chk.code === 4) return done(EXIT.REFUSED, { error: 'the run was refused', reasons: (parseDoc(chk.stdout) || {}).data ? parseDoc(chk.stdout).data.reasons : undefined });
  if (chk.code !== 0) return done(EXIT.HARNESS, { error: 'the budget check failed' });
  const limits = (((parseDoc(chk.stdout) || {}).data || {}).limits) || {};
  // (a session takes at most $1000, whatever larger budget the project allows)
  const sessionCap = Math.min(1000, Number.isFinite(limits.maxCostUsd) && limits.maxCostUsd > 0 ? limits.maxCostUsd : DEFAULT_SESSION_USD);

  const spent = { ran: false, costUsd: null, turns: null };
  let stop = null; // 'halted' | 'harness' | 'budget'
  let remaining = sessionCap;
  const caseNotes = [];
  // what the stage did goes into the run's record, so the summary says it. Written once the run is in the ledger: the summary reads from its run.start on.
  const recordNotes = () => { for (const m of caseNotes.splice(0)) { try { led.ledger.record(runId, 'warning', { message: m }); } catch (e) { warn(`ledger: ${e.message}`); } } };
  // a run that ends here without its own record still spent what the drafting session spent
  const inLedger = (type, fields) => { try { led.ledger.record(runId, type, fields); } catch (e) { warn(`ledger: ${e.message}`); } };
  const recordSpend = async () => {
    if (!spent.ran) return; // a session that timed out has no cost to read, and still ran
    if (!led.ledger.readRun(runId).events.some((e) => e.type === 'run.start')) { // without the ticket: nothing was tested, so this record must not start its cooldown
      inLedger('run.start', { framework: 'cases', pid: process.pid, host: os.hostname() }); inLedger('run.end', { exit: EXIT.HARNESS, complete: false }); }
    recordNotes();
    await node('budget-record', script('ledger', 'cli.js'), ['budget-record', '--run-id', runId, ...cfg, '--wall-clock-ms', String(Math.max(0, now() - startedAt)), ...(spent.costUsd !== null ? ['--cost-usd', String(spent.costUsd)] : []), ...(spent.turns !== null ? ['--turns', String(spent.turns)] : [])]);
  };
  const giveUp = async (exit, extra) => { await recordSpend(); return done(exit, extra); };
  const wallMs = Number.isFinite(limits.maxWallClockMs) && limits.maxWallClockMs > 0 ? limits.maxWallClockMs : null;

  // 3b. the ticket's test cases, before the project's own tests run
  if (kind === 'ticket') {
    const cases = await caseStage({
      ticket: id, runId, runCwd, cfg, config: guard.file, halted, stage,
      tiers: { draft: tierOf(['draftTests']), post: tierOf(['postTests']) },
      node: (name, file, args) => node(name, script(file === 'post-tests.js' ? 'tracker' : 'autonomy', file), args),
      session: { capUsd: sessionCap, model: chooseModel('cases'), exec: (args, input) => exec(claudeBin, args, { env: modelEnv(childEnv()), cwd: repoRoot, input, timeoutMs: Math.min(600000, wallMs || 600000) }) },
    });
    caseNotes.push(...cases.notes);
    for (const m of cases.notes) warn(m);
    if (cases.ran) {
      Object.assign(spent, { ran: true, costUsd: cases.costUsd, turns: cases.turns });
      remaining = cases.costUsd === null ? 0 : Math.max(0, sessionCap - cases.costUsd); // a session whose cost cannot be read is taken to have spent it all
    }
    if (cases.status === 'halted') { await recordSpend(); return done(EXIT.HALTED, { complete: false }); }
    if (cases.status === 'budget') { await recordSpend(); return done(EXIT.BUDGET, { complete: false }); }

    // 3c. specs from those cases
    const specs = await specStage({
      ticket: id, runId, runCwd, cfg, config: guard.file, halted, stage, draftTier: tierOf(['draftTests']), casesFile: cases.casesFile, casesState: cases.casesState, availableUsd: remaining,
      node: (name, file, args) => node(name, script('autonomy', file), args),
      session: { model: chooseModel('specs'), exec: (args, input) => exec(claudeBin, args, { env: modelEnv(childEnv()), cwd: repoRoot, input, timeoutMs: Math.min(600000, wallMs || 600000) }) },
    });
    caseNotes.push(...specs.notes);
    for (const m of specs.notes) warn(m);
    if (specs.ran) {
      Object.assign(spent, { ran: true, costUsd: sum(spent.costUsd, specs.costUsd), turns: sum(spent.turns, specs.turns) });
      remaining = specs.costUsd === null ? 0 : Math.max(0, Math.round((remaining - specs.costUsd) * 1e6) / 1e6);
    }
    if (specs.status === 'halted') { await recordSpend(); return done(EXIT.HALTED, { complete: false }); }
    if (specs.status === 'budget') { await recordSpend(); return done(EXIT.BUDGET, { complete: false }); }
  }

  // 4. the code stages. A green run ends here, with no model. An exploratory run has no test run: its stage is the model with a browser (scripts/explore/run.js).
  if (halted('before-orchestrate')) return giveUp(EXIT.HALTED);
  const healAuto = tierOf(['healTests']) === 'auto';
  let orch; let result; let code;
  let exploreDrafts = {}; // an exploratory finding's draft is written by code (scripts/explore/verdicts.js), so a run of that kind has no draft session
  if (kind === 'explore') {
    // orchestrate.js puts a run in the ledger; an exploratory run has no orchestrate stage, so the launcher does. Without a run.start, budget-record has no run to write the spend to (it refuses) and report.js cannot find the run.
    // Flake history is built from test.result records only, so this adds nothing to it.
    inLedger('run.start', { framework: 'explore', pid: process.pid, host: os.hostname() }); // report.js reads `framework` to say what kind of run this was
    const ex = await exploreStage({
      runId, runCwd, configFile: guard.file, repoRoot, env: modelEnv(childEnv()), exec, claudeBin, model: chooseModel('explore'), sessionCap,
      wallMs: Number.isFinite(limits.maxWallClockMs) && limits.maxWallClockMs > 0 ? limits.maxWallClockMs : 900000, startProxy, halted,
    });
    stage('explore', ex.status === 'ok' ? 0 : ex.status === 'halted' ? 3 : ex.status === 'budget' ? 5 : 2);
    if (ex.status === 'halted') { inLedger('run.end', { exit: EXIT.HALTED, complete: false }); return done(EXIT.HALTED); }
    for (const w of ex.warnings) warn(w);
    spent.costUsd = ex.spent.costUsd; spent.turns = ex.spent.turns;
    if (ex.toolCalls !== undefined) data.explore = { toolCalls: ex.toolCalls, findings: ex.findings };
    orch = { code: 0 };
    result = { status: 'explore-failed' };
    code = EXIT.PASS;
    if (ex.status === 'budget') { stop = 'budget'; data.complete = false; data.error = ex.error; code = EXIT.BUDGET; }
    else if (ex.status !== 'ok') { stop = 'harness'; data.complete = false; data.error = ex.error; code = EXIT.HARNESS; }
    else { result = { status: ex.findings ? 'explored' : 'green', files: { plan: ex.planFile } }; exploreDrafts = ex.drafts; code = ex.findings ? EXIT.FAILED : EXIT.PASS; }
    // as orchestrate.js does: the exit is the stage's own (0 when it worked, findings or not: they are proposals), not the launcher's exit code for CI, which is 1 when something was found
    inLedger('run.end', { exit: ex.status === 'ok' ? 0 : code, complete: ex.status === 'ok' });
  } else {
    orch = await node('orchestrate', script('triage', 'orchestrate.js'), [...cfg, '--run-id', runId, ...(ticket ? ['--ticket', ticket] : []), ...(healAuto ? [] : ['--no-heal']), '--run-kind', kind, ...(quarantineBase ? ['--quarantine-base', quarantineBase] : []), ...runFlags]);
    const odoc = parseDoc(orch.stdout);
    if (orch.code === 4) return giveUp(EXIT.REFUSED, { error: 'the run was refused: a lock or a cooldown' });
    if (orch.code !== 0 && orch.code !== 5) return giveUp(EXIT.HARNESS, { error: `the run could not be completed (orchestrate.js exit ${orch.code})` });
    if (!odoc || !odoc.data) return giveUp(EXIT.HARNESS, { error: 'orchestrate.js printed no result' });
    recordNotes();
    result = odoc.data;
    code = orch.code === 5 ? EXIT.BUDGET : result.status === 'green' ? EXIT.PASS : EXIT.FAILED;
    if (orch.code === 5) data.complete = false;
  }

  // orchestrate was run in `cwd`, so a relative path it reports is relative to that, not to wherever this process was started
  const planFile = result.files && typeof result.files.plan === 'string' ? path.resolve(cwd, result.files.plan) : null;
  if (orch.code === 0 && result.status !== 'green' && planFile) {
    let plan = null;
    try { plan = readJson(planFile, { unwrap: true }); } catch (e) { warn(`the plan could not be read: ${e.message}`); }
    if (plan && plan.runId !== runId) { warn(`the plan is for run ${JSON.stringify(String(plan.runId).slice(0, 60))}, not this run: it is not acted on`); plan = null; stop = 'harness'; }
    const steps = plan && Array.isArray(plan.actions) ? plan.actions.filter((a) => a && typeof a === 'object' && own(STEP_OP, a.step)) : [];
    // an exploratory step is capped at propose whatever the tier says (capTier); act.js would refuse it too
    const tiered = steps.map((a) => ({ action: a, tier: capTier(a, tierOf(own(STEP_ACTIONS, a.step))) }));
    const draftable = tiered.filter((t) => own(STEP_OP, t.action.step) === 'create-bug' && t.tier !== 'off' && t.action.origin !== 'exploratory' && TOKEN.test(String(t.action.token)));
    const draftsDir = path.join(path.dirname(planFile), 'drafts');
    // a fresh folder every run: a draft left by an earlier run (or a link put where the folder goes) is never read as this run's
    fs.rmSync(draftsDir, { recursive: true, force: true });
    fs.mkdirSync(draftsDir, { recursive: true, mode: 0o700 });
    for (const [token, draft] of Object.entries(exploreDrafts)) if (TOKEN.test(token) && tiered.some((x) => x.action.token === token)) fs.writeFileSync(path.join(draftsDir, `${token}.json`), JSON.stringify(draft), { mode: 0o600 });

    // 5. words, if a step needs them
    if (draftable.length && remaining < MIN_SESSION_USD) warn('the run\'s cost cap is used up, so no bug text was drafted');
    else if (draftable.length) {
      if (halted('before-draft')) stop = 'halted';
      else {
        const requests = draftable.slice(0, MAX_REQUESTS).map((t) => ({ token: t.action.token, test: t.action.test, class: t.action.class, evidence: t.action.evidence }));
        const args = buildClaudeArgs({ maxBudgetUsd: remaining, model: chooseModel('draft') });
        assertSafeArgs(args);
        let r;
        try { r = await exec(claudeBin, args, { env: modelEnv(childEnv()), cwd: repoRoot, input: draftPrompt(requests), timeoutMs: 600000 }); } catch (e) { r = { code: 1, stdout: '', stderr: e.message }; }
        stage('draft', r.code);
        const s = parseSession(r.stdout);
        // added to what the drafting sessions spent
        spent.costUsd = sum(spent.costUsd, s.costUsd); spent.turns = sum(spent.turns, s.turns);
        if (s.stop) { stop = 'budget'; data.complete = false; warn(`the model session stopped at its ${s.stop} cap`); }
        else if (!s.ok) warn(`the model session gave no drafts: ${s.error || String(r.stderr).split('\n')[0] || `exit ${r.code}`}`.slice(0, 300));
        else {
          const parsed = parseDrafts(s.drafts, new Set(requests.map((q) => q.token)));
          if (parsed.dropped) warn(`${parsed.dropped} draft(s) were dropped (not asked for, or the wrong shape)`);
          for (const [token, draft] of Object.entries(parsed.drafts)) fs.writeFileSync(path.join(draftsDir, `${token}.json`), JSON.stringify(draft), { mode: 0o600 });
        }
      }
    }

    // 6. act, then propose
    // the same tier flags and dry-run the launcher resolved: each script resolves its own tiers (it is also a command a person can run), so the strictest of the two governs and a dry run is a dry run in all of them
    const planArgs = ['--plan', planFile, '--drafts-dir', draftsDir, ...tierArgs];
    if (!stop && tiered.some((t) => t.tier === 'auto')) {
      if (halted('before-act')) stop = 'halted';
      else {
        const a = await node('act', script('autonomy', 'act.js'), planArgs);
        if (a.code === 3) stop = 'halted'; else if (a.code === 2) stop = 'harness'; else if (a.code !== 0 && a.code !== 1) { stop = 'harness'; warn(`act.js exit ${a.code}`); } else if (a.code === 1) warn('act.js: a step failed (see its output in the audit log)');
      }
    }
    if (!stop && tiered.some((t) => t.tier === 'propose')) {
      if (halted('before-propose')) stop = 'halted';
      else {
        const p = await node('propose', script('autonomy', 'propose.js'), planArgs);
        if (p.code === 3) stop = 'halted'; else if (p.code !== 0) { stop = 'harness'; warn(`propose.js exit ${p.code}`); }
      }
    }
  }

  // 6b. the quarantine policy. It runs after a completed nightly run (red or green: a flake shows in either), and only when the project turned it on and the tier is not off.
  // The tracker steps above wrote nothing about it, and nothing here changes the run's exit code: a proposal or a branch is something for a person to look at.
  if (!stop && orch.code === 0 && kind === 'nightly' && qSettings && tierOf(['quarantine']) !== 'off') {
    if (halted('before-quarantine')) stop = 'halted';
    else if (listChanged('during the run')) stop = 'harness';
    else {
      const q = await node('quarantine-evaluate', script('quarantine', 'evaluate.js'), ['--run-id', runId, '--kind', kind, '--cwd', runCwd, ...(quarantineBase ? ['--quarantine-base', quarantineBase] : []), ...tierArgs]);
      const qdoc = parseDoc(q.stdout);
      if (q.code !== 0 || !qdoc || !qdoc.data) warn(`the quarantine policy could not be run (evaluate.js exit ${q.code}): nothing was proposed`);
      else if (qdoc.data.status === 'evaluated' && qdoc.data.tier === 'auto' && Array.isArray(qdoc.data.changes) && qdoc.data.changes.length) {
        if (halted('before-quarantine-apply')) stop = 'halted';
        else {
          // built from the list the policy READ: a list that is not the one on the branch it builds on (a checkout that is not at origin's default, a base that is not the default) is refused, not guessed at
          const a = await node('quarantine-apply', script('quarantine', 'apply.js'), ['--run-id', runId, '--cwd', runCwd, ...(/^[0-9a-f]{64}$/.test(String(qdoc.data.listHash)) ? ['--expect-list-hash', qdoc.data.listHash] : []), ...tierArgs]);
          const adoc = parseDoc(a.stdout);
          if (a.code === 3) stop = 'halted';
          else if (a.code !== 0 || !adoc || !adoc.data) warn(`apply.js refused or failed (exit ${a.code}): the quarantine list is unchanged`);
          else if (adoc.data.status === 'kept' && typeof adoc.data.branch === 'string' && adoc.data.branch.length <= 100 && HEAL_BRANCH.test(adoc.data.branch) && !adoc.data.branch.includes('..')) {
            if (halted('before-quarantine-publish')) stop = 'halted';
            else {
              const p = await node('publish-quarantine', script('autonomy', 'publish-heal.js'), ['--branch', adoc.data.branch, '--cwd', runCwd, '--run-id', runId, ...cfg]);
              if (p.code === 3) stop = 'halted'; else if (p.code === 2) stop = 'harness'; else if (p.code !== 0) warn(`publish-heal.js refused or failed (exit ${p.code}): the quarantine change stays a local branch`);
            }
          }
        }
      }
    }
  }

  // 7. a kept heal, at healTests=auto
  const heal = result.heal;
  if (!stop && orch.code === 0 && healAuto && heal && heal.status === 'healed' && typeof heal.branch === 'string' && heal.branch.length <= 100 && HEAL_BRANCH.test(heal.branch) && !heal.branch.includes('..')) {
    if (halted('before-publish')) stop = 'halted';
    else {
      const p = await node('publish-heal', script('autonomy', 'publish-heal.js'), ['--branch', heal.branch, '--cwd', cwdFrom(runFlags, cwd), '--run-id', runId, ...cfg]);
      if (p.code === 3) stop = 'halted'; else if (p.code === 2) stop = 'harness'; else if (p.code !== 0) warn(`publish-heal.js refused or failed (exit ${p.code}): the heal stays a local branch`);
    }
  }

  if (!stop && listChanged('during the run')) stop = 'harness';

  // A post that fails is a warning: the exit code describes the tests. A halt still stops the run.
  async function postSummary() {
    let comment = null;
    try { comment = readJson(commentFile); } catch { warn('report.js wrote no comment for the ticket, so none was posted'); return; }
    if (halted('before-comment')) { stop = 'halted'; return; }
    const planPath = path.join(commentDir, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify({ runId, ticket, actions: [{ step: 'post-report', commentInput: comment }] }), { mode: 0o600 });
    const auto = tierOf(['postResults']) === 'auto';
    const r = await node(auto ? 'comment' : 'propose-comment', script('autonomy', auto ? 'act.js' : 'propose.js'), ['--plan', planPath, '--report', ...cfg, ...(dryRun ? ['--dry-run'] : []),
      ...Object.entries(auto ? tierFlags : { ...tierFlags, postResults: 'propose' }).flatMap(([action, tier]) => ['--tier', `${action}=${tier}`])]);
    if (r.code === 3) stop = 'halted';
    else {
      const doc = parseDoc(r.stdout) || {};
      const data = doc.data || {};
      const did = auto ? data.done : data.written;
      const why = [...(data.failed || []), ...(data.refused || []), ...(data.skipped || [])][0] || doc.error;
      if (r.code !== 0 || !Array.isArray(did) || !did.length) warn(`the summary was not ${auto ? 'posted on the ticket' : 'proposed'} (exit ${r.code}${why ? `: ${String(why.reason || why.message).split('\n')[0].slice(0, 200)}` : ''})`);
    }
  }

  // 8. the summary and what the run spent. Neither writes to a tracker; Slack is a post, so it follows the tier and the halt
  if (!stop && halted('before-report')) stop = 'halted';
  const slack = !stop && !guard.dryRun && tierOf(['postResults']) === 'auto' && typeof env.QA_SLACK_WEBHOOK === 'string' && env.QA_SLACK_WEBHOOK;
  // the summary on the ticket follows the same tier. Only a ticket run has a ticket: `pr-N` is this harness's own name, not a tracker's. The folder is new and unguessable,
  // because the project's tests have just run with this user's rights.
  let commentDir = null;
  if (!stop && orch.code === 0 && kind === 'ticket' && tierOf(['postResults']) !== 'off') {
    try { commentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-comment-')); } catch (e) { warn(`the summary was not posted on the ticket: ${e.message}`); }
  }
  const commentFile = commentDir && path.join(commentDir, 'comment.json');
  const rep = await node('report', script('report.js'), ['--run-id', runId, ...cfg, ...(slack ? ['--slack-only-failures'] : []), ...(commentFile ? ['--ticket', ticket, '--comment-out', commentFile] : [])], { env: slack ? { QA_SLACK_WEBHOOK: env.QA_SLACK_WEBHOOK } : {} });
  if (rep.code !== 0) warn(`report.js exit ${rep.code}`);
  if (commentDir) {
    try { if (rep.code === 0) await postSummary(); } catch (e) { warn(`the summary was not posted on the ticket: ${String(e.message).split('\n')[0]}`); }
    try { fs.rmSync(commentDir, { recursive: true, force: true }); } catch (e) { warn(`${commentDir} could not be removed (${e.message})`); }
  }
  const spend = ['budget-record', '--run-id', runId, ...cfg, '--wall-clock-ms', String(Math.max(0, now() - startedAt)), ...(spent.costUsd !== null ? ['--cost-usd', String(spent.costUsd)] : []), ...(spent.turns !== null ? ['--turns', String(spent.turns)] : [])];
  const rec = await node('budget-record', script('ledger', 'cli.js'), spend);
  if (rec.code !== 0) warn(`budget-record exit ${rec.code}`);

  if (stop === 'halted') return done(EXIT.HALTED, { complete: false });
  if (stop === 'harness') return done(EXIT.HARNESS, { complete: false });
  if (stop === 'budget') return done(EXIT.BUDGET, { complete: false });
  return done(code);
}

// A child process, with its output buffered (capped) and a timeout that kills it; the model session gets its prompt on stdin.
// `group: true` starts the child in its own process group and a timeout kills the whole group: the exploratory session starts a browser server and a browser, which would otherwise outlive it.
function realExec(file, args, { env, cwd, input, timeoutMs = 300000, group = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: group === true });
    const kill = (sig) => { try { if (group === true && child.pid) process.kill(-child.pid, sig); else child.kill(sig); } catch { try { child.kill(sig); } catch { /* already gone */ } } };
    const MAX = 20 * 1024 * 1024;
    let out = ''; let err = ''; let over = false;
    const timer = setTimeout(() => { over = true; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 5000).unref(); }, timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < MAX) out += d; });
    child.stderr.on('data', (d) => { if (err.length < MAX) err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 127, stdout: out, stderr: `${err}${e.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: over ? 124 : code === null ? 1 : code, stdout: out, stderr: err }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, exec = realExec, now = Date.now } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: launch.js <ticket ID | pr N | nightly | explore> [--config P] [--tier action=tier ...] [--dry-run] [--skip-network] [--quarantine-base REF] [-- <flags for orchestrate.js>]\n');
      return argv.length ? 0 : EXIT.HARNESS;
    }
    const at = argv.indexOf('--');
    const head = at < 0 ? argv : argv.slice(0, at);
    const rest = at < 0 ? [] : argv.slice(at);
    // the table is the one place that says which options exist (and what the drift checks read); a value that looks like a flag is refused, so `--config --dry-run` cannot swallow it
    const o = parseFlags(head, FLAGS, { positionals: true, strictValues: true });
    const positional = o._; const tiers = o.tiers || []; const config = o.config; const dryRun = o.dryRun === true; const skipNetwork = o.skipNetwork === true;
    const { kind, id, runFlags } = parseArgs([...positional, ...rest]);
    const repoRoot = path.resolve(__dirname, '..', '..');
    const r = await launch({ kind, id, runFlags, env, repoRoot, configPath: config, tierFlags: parseTierFlags(tiers), dryRun, skipNetwork, quarantineBase: o.quarantineBase, exec, now });
    out({ ok: r.code === EXIT.PASS || r.code === EXIT.FAILED, data: r.data });
    return r.code;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`launch.js: ${err.message}\n`); return EXIT.HARNESS; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message } });
    return EXIT.HARNESS;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { main, launch, parseArgs, validate, modelEnv, cwdFrom, EXIT, FLAGS, realExec };
