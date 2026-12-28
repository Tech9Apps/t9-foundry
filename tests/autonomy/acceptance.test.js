'use strict';

// Phase 4's acceptance scenario (docs/v2-plan.md): a nightly run finds a product bug, files it once, publishes a heal branch as a pull request, tells Slack, and a
// second run adds nothing; with every tier off it can only read, at `propose` it writes proposals and nothing remote, and a kill switch halts a run mid-flight.
//
// What is real here: the launcher (launch.js), preflight.sh, the ledger CLI, orchestrate.js (with its plan step searching the tracker), act.js, propose.js,
// publish-heal.js (real git against a local bare remote), report.js, and for a ticket's test cases draft-tests.js and post-tests.js. What is not: the tracker (the GitHub mock), the test runner (a scripted result), `claude`
// (a fake that answers with drafts), `gh` (a fake that records), and Slack (a fake fetch). The heal branch is seeded in the ledger as heal.js's kept result,
// because heal.js has its own tests against real projects; this scenario is about what the launcher does with it. Nothing here talks to a real service.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createGithubMock } = require('../mocks/tracker-mock/github');
const { launch, EXIT } = require('../../scripts/autonomy/launch');
const { openLedger } = require('../../scripts/ledger/lib/ledger');

const REPO = path.resolve(__dirname, '..', '..');
const WEBHOOK = 'https://hooks.slack.com/services/T000/B000/xxxx';
const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-accept-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
// git as a clean machine would run it: no developer's global config (a signing key, a hooks path, another default branch), no system config, an author of its own
const GITCFG = path.join(tmp(), '.gitconfig');
fs.writeFileSync(GITCFG, '[user]\n\tname = T\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
const GITENV = { PATH: process.env.PATH, HOME: path.dirname(GITCFG), GIT_CONFIG_GLOBAL: GITCFG, GIT_CONFIG_NOSYSTEM: '1' };
// publish-heal.js builds its own git environment from process.env, so the isolation has to be there too (this file runs in a process of its own)
Object.assign(process.env, { HOME: GITENV.HOME, GIT_CONFIG_NOSYSTEM: '1' });
delete process.env.XDG_CONFIG_HOME;
// scripts that strip every GIT_* variable (apply.js does, on purpose) still find an author through HOME: a CI runner cannot guess one the way a laptop can
test('the test machine gives git an author through HOME alone, as a runner with no global identity would otherwise fail every commit', () => {
  const bare = { PATH: process.env.PATH, HOME: process.env.HOME };
  assert.equal(execFileSync('git', ['config', '--global', 'user.email'], { env: bare, encoding: 'utf8' }).trim(), 't@example.com');
});
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: GITENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const base = (n) => path.basename(n);

const ASSERT = { kind: 'failure', message: 'a second application of the code should be rejected', details: '' };
const T = (name, status, extra = {}) => ({ name, status, ...extra });
const result = (...tests) => ({ ok: tests.every((t) => t.status !== 'failed'), data: { format: 'tap', totals: { total: tests.length, passed: tests.filter((t) => t.status === 'passed').length, failed: tests.filter((t) => t.status === 'failed').length, skipped: 0 }, tests } });
const BUG = T('DEMO-101/TC-005: applies code', 'failed', { ticket: 'DEMO-101', caseId: 'TC-005', file: '/w/tests/c5.test.js', error: ASSERT });
const OK = T('totals add up', 'passed', { file: '/w/tests/c9.test.js' });

// Runs a script's own `main` in this process, with its output captured: what a child process would do, with the mock's fetch in it.
async function inProcess(mainFn, argv, { env, cwd, deps = {} }) {
  let stdout = ''; let stderr = '';
  const was = process.cwd();
  if (cwd) process.chdir(cwd);
  try {
    const code = await mainFn({ argv, env, stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: (s) => { stderr += s; return true; } }, ...deps });
    return { code, stdout, stderr };
  } finally { process.chdir(was); }
}

// The exploratory session, as the launcher sees it: a stream-json answer whose tool_use count the hook's log must agree with. The browser, the proxy and the model are not here; the log the hook
// would have written is (the launcher reads it from the guard folder next to the MCP config it generated).
function exploreSession(w, args, opts) {
  w.exploreCalls = (w.exploreCalls || []).concat([{ args, env: opts.env || {}, cwd: opts.cwd, input: opts.input }]);
  const s = w.explore;
  const guardDir = path.join(path.dirname(args[args.indexOf('--mcp-config') + 1]), 'guard');
  const pre = s.guardPre === undefined ? s.tools : s.guardPre;
  const post = s.guardPost === undefined ? pre : s.guardPost;
  const pages = s.guardPages === undefined ? post : s.guardPages;
  const line = (o) => `${JSON.stringify(o)}\n`;
  fs.writeFileSync(path.join(guardDir, 'guard.log'), Array.from({ length: pre }, () => line({ phase: 'pre', decision: 'allow' })).join('') + Array.from({ length: post }, (_, i) => line({ phase: 'post', decision: 'ok', ...(i < pages ? { page: true } : {}) })).join(''));
  if (s.networkLog) fs.writeFileSync(path.join(guardDir, 'network-log'), ['read', ...(s.networkLog.seen || []).map((h) => `seen ${h}`), ...(s.networkLog.blocked || []).map((h) => `blocked ${h}`)].join('\n') + '\n');
  const uses = Array.from({ length: s.tools }, (_, i) => ({ type: 'tool_use', id: `t${i}`, name: 'mcp__playwright__browser_snapshot', input: {} }));
  const lines = [{ type: 'system', subtype: 'init' }, ...(uses.length ? [{ type: 'assistant', message: { role: 'assistant', content: uses } }] : []),
    { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.07, num_turns: 3, structured_output: { findings: s.findings } }];
  return { code: 0, stdout: lines.map(line).join(''), stderr: '' };
}

// A project: a git repo with a bare origin, one kept heal branch the ledger says heal.js made, a ledger, the GitHub mock as the tracker.
const CASE = (title, extra = {}) => ({ title, priority: 'High', type: 'Positive', description: 'checkout with a discount code', testData: 'SAVE10', steps: ['Open the cart', 'Apply the code'], expected: 'The total changes accordingly', criterion: 'AC1', ...extra });

function world({ autonomy, budget, quarantine, explore, extra: more = {} } = {}) {
  const mock = createGithubMock();
  const dir = tmp();
  const remote = path.join(dir, 'remote.git');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { env: GITENV });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'spec.js'), 'click("#old-id")\n');
  git(repo, 'add', 'spec.js');
  git(repo, 'commit', '-q', '-m', 'start');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'qa/heal-1');
  fs.writeFileSync(path.join(repo, 'spec.js'), 'click("#new-id")\n');
  git(repo, 'commit', '-q', '-am', 'qa: heal stale selector #old-id -> #new-id');
  git(repo, 'checkout', '-q', 'main');
  const config = path.join(repo, 'qa-config.json');
  fs.writeFileSync(config, JSON.stringify({
    project: { name: 'Acceptance', description: 'the acceptance scenario' },
    codeRepository: { type: 'github', localPath: '.', github: { repo: 'o/r' } },
    productionProtection: { prodUrlPatterns: ['://www\\.example\\.com(/|:|$)'], blockOnSuspiciousUrls: true, mode: 'enforce', allowedUrlPatterns: [] },
    environments: { testEnvironmentBaseUrl: 'https://staging.example.com', testEnvironmentName: 'staging', approvedEnvironments: ['staging'] },
    ticketSource: { type: 'github', github: mock.settings },
    ledger: { dir: '.qa-ledger' },
    triage: { selfHeal: { enabled: true }, ...(quarantine ? { quarantine } : {}) }, // a heal happens only when the project allows it AND healTests is auto
    ...(autonomy ? { autonomy } : {}), ...(budget ? { budget } : {}), ...(explore ? { explore } : {}), ...more,
  }));
  const ledgerDir = path.join(repo, '.qa-ledger');
  const ledger = openLedger({ dir: ledgerDir });
  ledger.record('run-h', 'heal.begin', { branch: 'qa/heal-1', baseSha: 'abc' });
  ledger.record('run-h', 'heal.end', { branch: 'qa/heal-1', outcome: 'kept', commit: git(repo, 'rev-parse', 'refs/heads/qa/heal-1'), root: fs.realpathSync(repo) });

  const w = { mock, dir, repo, remote, config, ledgerDir, ledger, claudeCalls: [], ghCalls: [], slack: [], prs: [], clock: Date.parse('2026-12-10T02:00:00Z') };
  w.remoteRefs = () => git(remote, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean).sort();
  w.writes = () => mock.calls.filter((c) => c.method && c.method !== 'GET' && !/\/search\//.test(c.path || ''));
  w.audit = (type) => openLedger({ dir: ledgerDir }).readAudit().events.filter((e) => e.type === type);
  w.beforeAct = null;
  // the test-case session (docs/phase-6-design.md, Part B): what it answers, what it costs, and a hook run while it "thinks"
  w.caseCalls = []; w.caseCost = 0.05; w.duringCases = null;
  w.cases = [CASE('A valid code takes 10% off'), CASE('An expired code is refused', { type: 'Negative' })];
  // the spec session (docs/phase-7-design.md)
  w.specCalls = []; w.specCost = 0.02; w.duringSpecs = null;
  w.specs = [{ kind: 'spec', name: 'discount', cases: ['TC-001'], content: "import { test, expect } from '@playwright/test';\ntest('TC-001: a valid code takes 10% off', async ({ page }) => {\n  await page.goto('/checkout');\n  await expect(page.getByTestId('total')).toBeVisible();\n});\n" }];
  w.ledgerOf = () => openLedger({ dir: ledgerDir }); // a hook the fake model runs: where a test flips the kill switch between two stages
  w.tests = [BUG, OK];
  // Phase 5 part B: what the fake exploratory session does (see `exploreSession`), and the stand-in for the launcher's origin-lock proxy
  w.explore = { tools: 2, findings: [], guardPre: undefined, guardPost: undefined, guardPages: undefined };
  w.denied = []; w.proxies = []; w.proxyClosed = 0;
  w.startProxy = async ({ allow }) => { w.proxies.push(allow); return { port: 45555, address: '127.0.0.1', denied: w.denied, close: async () => { w.proxyClosed += 1; } }; };

  const gh = (args) => {
    w.ghCalls.push(args);
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(w.prs);
    if (args[0] === 'pr' && args[1] === 'create') { const url = `https://github.example/o/r/pull/${w.prs.length + 7}`; w.prs.push({ number: w.prs.length + 7, url }); return `${url}\n`; }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const slackFetch = async (url, init) => { w.slack.push({ url, body: init && init.body }); return { ok: true, status: 200, text: async () => 'ok', headers: { get: () => null } }; };

  const exec = async (file, args, opts = {}) => {
    const name = base(file) === 'bash' || base(file) === 'node' ? base(args[0]) : base(file);
    const env = opts.env || {};
    const cwd = opts.cwd;
    const argv = args.slice(1);
    if (name === 'preflight.sh') {
      const r = spawnSync('bash', args, { env, cwd, encoding: 'utf8' });
      return { code: r.status, stdout: r.stdout, stderr: r.stderr };
    }
    if (name === 'claude' && args.includes('--mcp-config')) return exploreSession(w, args, opts);
    if (name === 'claude' && String(args[args.indexOf('--json-schema') + 1]).includes('"files"')) {
      w.specCalls.push({ args, env, input: opts.input });
      if (w.duringSpecs) w.duringSpecs();
      return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: w.specCost, num_turns: 1, structured_output: { files: w.specs } }), stderr: '' };
    }
    if (name === 'claude' && String(args[args.indexOf('--json-schema') + 1]).includes('"cases"')) {
      w.caseCalls.push({ args, env, input: opts.input });
      if (w.duringCases) w.duringCases();
      return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: w.caseCost, num_turns: 1, structured_output: { cases: w.cases } }), stderr: '' };
    }
    if (name === 'claude') {
      w.claudeCalls.push({ args, env, input: opts.input });
      if (w.beforeAct) w.beforeAct();
      const tokens = [...new Set(String(opts.input).match(/qafp[0-9a-f]{12}/g) || [])];
      const drafts = tokens.map((t) => ({ token: t, title: 'Discount code ignored at checkout', body: 'Applying SAVE10 at checkout does nothing: expected 10% off, got none.' }));
      return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.04, num_turns: 1, structured_output: { drafts } }), stderr: '' };
    }
    const fetchDeps = { fetch: mock.fetch, now: () => w.clock };
    if (name === 'cli.js') return inProcess(async (o) => require('../../scripts/ledger/cli').main({ ...o, now: () => w.clock }), argv, { env, cwd });
    if (name === 'orchestrate.js') {
      // the launcher asks for no heal unless healTests is auto; then the project's own selfHeal setting decides (what orchestrate.js does), and a heal is seeded only if both allow it
      const healed = !argv.includes('--no-heal') && JSON.parse(fs.readFileSync(config, 'utf8')).triage.selfHeal.enabled === true;
      const runResults = async () => ({ code: w.tests.every((t) => t.status !== 'failed') ? 0 : 1, doc: result(...w.tests) });
      const a = healed ? argv.concat('--no-heal') : argv; // heal.js is not run here: its kept branch is already in the ledger
      const r = await inProcess(require('../../scripts/triage/orchestrate').main, a, { env, cwd, deps: { ...fetchDeps, runResults } });
      if (healed && r.code === 0) {
        const d = JSON.parse(r.stdout);
        d.data.heal = { status: 'healed', branch: 'qa/heal-1' };
        r.stdout = JSON.stringify(d);
      }
      return r;
    }
    if (name === 'draft-tests.js') return inProcess(require('../../scripts/autonomy/draft-tests').main, argv, { env, cwd, deps: fetchDeps });
    if (name === 'draft-specs.js') return inProcess(require('../../scripts/autonomy/draft-specs').main, argv, { env, cwd, deps: fetchDeps });
    if (name === 'post-tests.js') return inProcess(require('../../scripts/tracker/post-tests').main, argv, { env, cwd, deps: fetchDeps });
    if (name === 'act.js') return inProcess(require('../../scripts/autonomy/act').main, argv, { env, cwd, deps: fetchDeps });
    if (name === 'propose.js') return inProcess(require('../../scripts/autonomy/propose').main, argv, { env, cwd, deps: { now: () => w.clock } });
    if (name === 'publish-heal.js') return inProcess(require('../../scripts/autonomy/publish-heal').main, argv, { env: { ...env, ...GITENV }, cwd, deps: { gh, now: () => w.clock } });
    if (name === 'evaluate.js') return inProcess(require('../../scripts/quarantine/evaluate').main, argv, { env, cwd, deps: { now: () => w.clock } });
    if (name === 'apply.js') return inProcess(require('../../scripts/quarantine/apply').main, argv, { env: { ...env, ...GITENV }, cwd, deps: { now: () => w.clock } });
    if (name === 'report.js') return inProcess(require('../../scripts/report').main, argv, { env, cwd, deps: { fetch: slackFetch, now: () => w.clock } });
    throw new Error(`the scenario has no stand-in for ${name}`);
  };

  w.exec = exec;
  w.capped = async (file, args, opts) => (base(file) === 'claude' ? { code: 1, stdout: JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 1 }), stderr: '' } : exec(file, args, opts));

  w.run = (over = {}) => launch({
    kind: 'nightly', runFlags: ['--framework', 'node'], configPath: config, repoRoot: REPO, cwd: repo, skipNetwork: true, exec, startProxy: w.startProxy, now: () => w.clock, ...over,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PROJECT_DIR: repo, [mock.tokenEnv]: mock.token, QA_TRACKER_BASE_URL: mock.baseUrl, QA_SLACK_WEBHOOK: WEBHOOK, ...(over.env || {}) },
  });
  return w;
}

const ALL = (tier) => ({ actions: { draftTests: tier, postTests: tier, postResults: tier, fileBug: tier, healTests: tier } });

describe('acceptance: the autonomous run, end to end, against mocks', () => {
  test('with every tier off the run can only read: failures are triaged, and nothing is written, pushed or posted', async () => {
    const w = world({ autonomy: ALL('off') });
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data));
    assert.equal(w.claudeCalls.length, 0, 'no model session: nothing needs words at tier off');
    assert.equal(w.writes().length, 0, 'zero write calls to the tracker');
    assert.equal(w.mock.createdItems().length, 0);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
    assert.equal(w.ghCalls.length, 0);
    assert.equal(w.slack.length, 0);
    assert.equal(fs.existsSync(path.join(w.ledgerDir, 'proposals')), false, 'not even a proposal');
  });

  test('--dry-run over an auto config runs the real act.js and propose.js as a dry run: the bug becomes a proposal, and nothing remote is written', async () => {
    const w = world({ autonomy: ALL('auto') });
    const r = await w.run({ dryRun: true });
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data));
    assert.equal(w.writes().length, 0, 'zero write calls to the tracker');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main'], 'no push');
    assert.equal(w.slack.length, 0, 'no Slack post');
    const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
    const files = walk(path.join(w.ledgerDir, 'proposals')).filter((x) => x.endsWith('.json'));
    assert.ok(files.some((x) => /create-bug/.test(fs.readFileSync(x, 'utf8'))), 'a create-bug proposal exists: a dry run keeps what auto would have done, for a person to approve');
  });

  test('--tier fileBug=propose over an auto config becomes a proposal too', async () => {
    const w = world({ autonomy: ALL('auto') });
    const r = await w.run({ tierFlags: { fileBug: 'propose' } });
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data));
    assert.equal(w.mock.createdItems().length, 0, 'no bug filed');
    const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
    assert.ok(walk(path.join(w.ledgerDir, 'proposals')).some((x) => x.endsWith('.json')), 'a proposal');
  });

  test('a heal is published only when the project allows self-heal as well as healTests=auto', async () => {
    const w = world({ autonomy: ALL('auto') });
    const c = JSON.parse(fs.readFileSync(w.config, 'utf8'));
    c.triage = { selfHeal: { enabled: false } };
    fs.writeFileSync(w.config, JSON.stringify(c));
    const r = await w.run();
    assert.equal(w.ghCalls.length, 0, `no pull request: ${JSON.stringify(r.data.warnings)}`);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main'], 'no heal branch pushed');
  });

  test('at propose the run writes the exact tracker input as a proposal and nothing remote', async () => {
    const w = world({ autonomy: ALL('propose') });
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data));
    assert.equal(w.claudeCalls.length, 1, 'one model session, for the words of the bug');
    assert.equal(w.writes().length, 0, 'zero write calls to the tracker');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main'], 'no push');
    assert.equal(w.ghCalls.length, 0, 'no pull request');
    assert.equal(w.slack.length, 0, 'no Slack post (postResults is propose)');
    const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
    const files = walk(path.join(w.ledgerDir, 'proposals')).filter((x) => !path.basename(x).startsWith('.'));
    assert.ok(files.length >= 1, `proposals were written (${files.length})`);
    const text = files.map((x) => fs.readFileSync(x, 'utf8')).join('\n');
    assert.match(text, /Discount code ignored at checkout/, 'the proposal carries the drafted bug');
    const proposals = files.filter((x) => x.endsWith('.json')).map((x) => JSON.parse(fs.readFileSync(x, 'utf8')));
    const bug = proposals.find((p) => p.op === 'create-bug');
    assert.ok(bug, 'a create-bug proposal');
    assert.equal(bug.status, 'pending');
    assert.deepEqual(Object.keys(bug.input).sort(), ['body', 'idempotencyKey', 'title'], 'exactly the adapter input');
    assert.equal(bug.input.title, 'Discount code ignored at checkout');
    assert.ok(bug.input.body.endsWith(`qa-harness-fingerprint: ${bug.token}`), 'the fingerprint marker was added by code');
    assert.equal(bug.input.idempotencyKey, bug.key);
  });

  test('at auto: one bug filed with the harness marker, one heal pull request, one Slack post, an audit record for each write; a second run adds none of them', async () => {
    const w = world({ autonomy: ALL('auto') });
    const first = await w.run();
    assert.equal(first.code, EXIT.FAILED, JSON.stringify(first.data));
    assert.equal(w.mock.createdItems().length, 1, 'one bug filed');
    const bug = w.mock.createdItems()[0];
    assert.match(bug.title, /Discount code ignored at checkout/);
    assert.match(bug.text, /qa-harness-fingerprint: qafp[0-9a-f]{12}/, 'the marker was put in by code, not by the model');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main', 'refs/heads/qa/heal-1'], 'the heal branch is on the remote');
    assert.equal(w.ghCalls.filter((c) => c[1] === 'create').length, 1, 'one pull request opened');
    assert.equal(git(w.remote, 'rev-parse', 'refs/heads/main'), git(w.repo, 'rev-parse', 'refs/heads/main'), 'the default branch was not touched');
    assert.equal(w.slack.length, 1, 'one Slack post (the run failed)');
    assert.equal(w.slack[0].url, WEBHOOK);
    assert.ok(w.audit('gate.allow').length >= 2, `an allowance per write (a bug, a push): ${w.audit('gate.allow').map((e) => e.action || e.program || e.step).join(',')}`);
    const actions = openLedger({ dir: w.ledgerDir }).readAudit().events.filter((e) => /^action\./.test(e.type));
    assert.ok(actions.length >= 1, 'the filing is on the audit log as an action record, not only as an allowance');

    // a second run, as the nightly trigger would start it: the same failure is found already filed, the same branch already has its pull request
    w.clock += 24 * 3600 * 1000;
    const second = await w.run();
    assert.equal(second.code, EXIT.FAILED, JSON.stringify(second.data));
    assert.equal(w.mock.createdItems().length, 1, 'still one bug: the second run found it and did not file another');
    assert.equal(w.ghCalls.filter((c) => c[1] === 'create').length, 1, 'still one pull request');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main', 'refs/heads/qa/heal-1']);
  });

  test('a green run starts no model session and writes nothing', async () => {
    const w = world({ autonomy: ALL('auto') });
    w.tests = [OK];
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS, JSON.stringify(r.data));
    assert.equal(w.claudeCalls.length, 0);
    assert.equal(w.writes().length, 0);
    assert.equal(w.slack.length, 0, 'failure-only Slack stays quiet on a green run');
  });

  test('the kill switch halts the next run before it starts, and a switch flipped mid-flight stops the next write', async () => {
    const w = world({ autonomy: ALL('auto') });
    fs.writeFileSync(path.join(w.repo, '.qa-halt'), '');
    const r = await w.run();
    assert.equal(r.code, EXIT.HALTED);
    assert.equal(w.claudeCalls.length + w.writes().length + w.ghCalls.length + w.slack.length, 0, 'nothing ran');
    assert.ok(w.audit('halt').length >= 1, 'the halt is on the audit log');
    fs.rmSync(path.join(w.repo, '.qa-halt'));

    // mid-flight: the switch is thrown while the model session runs, after the failures were found and before anything was filed
    const m = world({ autonomy: ALL('auto') });
    m.beforeAct = () => fs.writeFileSync(path.join(m.repo, '.qa-halt'), '');
    const mid = await m.run();
    assert.equal(mid.code, EXIT.HALTED, JSON.stringify(mid.data));
    assert.equal(m.mock.createdItems().length, 0, 'nothing was filed after the switch');
    assert.deepEqual(m.remoteRefs(), ['refs/heads/main'], 'nothing was pushed after the switch');
    assert.equal(m.ghCalls.length, 0);
  });

  test('a run for a ticket goes through the same stages, and the same ticket again inside its cooldown is refused (exit 4) before anything runs', async () => {
    const w = world({ autonomy: ALL('auto'), budget: { cooldownMinutes: 30 } });
    const first = await w.run({ kind: 'ticket', id: 'DEMO-101' });
    assert.equal(first.code, EXIT.FAILED, JSON.stringify(first.data));
    assert.equal(w.mock.createdItems().length, 1);
    const writes = w.writes().length;
    w.clock += 10 * 60 * 1000;
    const again = await w.run({ kind: 'ticket', id: 'DEMO-101' });
    assert.equal(again.code, EXIT.REFUSED, JSON.stringify(again.data));
    assert.equal(again.data.reasons[0].code, 'COOLDOWN', 'refused for the cooldown, not for a lock or anything else that also exits 4');
    assert.equal(w.writes().length, writes, 'a refused run writes nothing');
    assert.equal(w.claudeCalls.length, 1, 'and starts no second model session');
    assert.equal(w.caseCalls.length, 0, 'DEMO-101 is not a ticket of this tracker, so nothing was drafted');
    w.clock += 30 * 60 * 1000;
    const later = await w.run({ kind: 'ticket', id: 'DEMO-101' });
    assert.equal(later.code, EXIT.FAILED, 'after the cooldown it runs again');
    assert.equal(w.mock.createdItems().length, 1, 'and still files nothing new');
  });
});

// Phase 6, part B: an unattended ticket run drafts the ticket's manual test cases and posts them.
describe('acceptance, Phase 6 part B: test cases for a ticket, end to end, against mocks', () => {
  const ticketWorld = (autonomy = ALL('auto'), extra = {}) => {
    const w = world({ autonomy, ...extra });
    w.ticket = String(w.mock.seedTicket({ title: 'Discount codes', description: 'Checkout applies a code. See spec.js.', acceptance: '- SAVE10 takes 10% off' }));
    w.go = (over) => w.run({ kind: 'ticket', id: w.ticket, ...over });
    w.testItems = () => w.mock.createdItems().filter((i) => /^TC-/.test(i.title));
    w.proposals = (runId) => { const d = path.join(w.ledgerDir, 'proposals', require('../../scripts/ledger/lib/ledger').stemOf(runId)); return fs.existsSync(d) ? fs.readdirSync(d).map((f) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))).filter((p) => p.op === 'create-test') : []; };
    return w;
  };

  test('at auto one run creates and links the cases and posts one comment; a second run adds no case and drafts nothing', async () => {
    const w = ticketWorld();
    const r = await w.go();
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data));
    assert.deepEqual(w.testItems().map((i) => i.title), ['TC-001: A valid code takes 10% off', 'TC-002: An expired code is refused']);
    assert.match(w.testItems()[0].text, new RegExp(`Tests #${w.ticket}`), 'linked to the ticket');
    assert.match(w.testItems()[0].text, /qa-harness-key:/);
    assert.equal(w.mock.commentsOn(w.ticket).length, 1);
    assert.match(w.mock.commentsOn(w.ticket)[0], /2 test case\(s\) posted/, 'the summary says what the stage did');
    const prompt = w.caseCalls[0].input;
    assert.match(prompt, /SAVE10 takes 10% off/);
    assert.match(prompt, /### file: spec\.js\nclick/, 'the file the ticket names was sent');
    assert.ok(!Object.keys(w.caseCalls[0].env).some((k) => k === w.mock.tokenEnv || k === 'QA_SLACK_WEBHOOK'), 'the session gets no tracker token and no webhook');
    const stages = r.data.stages.map((s) => s.stage);
    assert.ok(stages.indexOf('cases-post') > -1 && stages.indexOf('cases-post') < stages.indexOf('orchestrate'), 'posted before the project\'s tests run');
    assert.ok(w.audit('gate.allow').filter((e) => e.program === 'post-tests.js').length === 2, 'an allowance per case');
    const budget = w.ledgerOf().readRun(r.data.runId).events.filter((e) => e.type === 'budget');
    assert.deepEqual(budget.map((e) => e.costUsd).filter((c) => c !== undefined), [0.09], 'both sessions are counted');
    assert.equal(w.claudeCalls[0].args[w.claudeCalls[0].args.indexOf('--max-budget-usd') + 1], '0.95', 'the second session is given what the first left');

    w.clock += 24 * 3600 * 1000;
    const second = await w.go();
    assert.equal(second.code, EXIT.FAILED, JSON.stringify(second.data));
    assert.equal(w.testItems().length, 2);
    assert.equal(w.caseCalls.length, 1, 'no second drafting session');
    assert.match(second.data.warnings.join('\n'), /posted for this ticket/);
  });

  test('with the ledger lost, the tracker\'s own marker still stops a second draft', async () => {
    const w = ticketWorld();
    await w.go();
    fs.rmSync(w.ledgerDir, { recursive: true, force: true });
    w.clock += 24 * 3600 * 1000;
    await w.go();
    assert.equal(w.caseCalls.length, 1);
    assert.equal(w.testItems().length, 2);
  });

  test('a green run drafts too: the one Phase 4 promise this changes', async () => {
    const w = ticketWorld();
    w.tests = [OK];
    const r = await w.go();
    assert.equal(r.code, EXIT.PASS, JSON.stringify(r.data));
    assert.equal(w.caseCalls.length, 1);
    assert.equal(w.testItems().length, 2);
  });

  test('draftTests at propose or off, and a dry run, start no drafting session and create no case', async () => {
    for (const [tier, over] of [['propose', {}], ['off', {}], ['auto', { dryRun: true }]]) {
      const w = ticketWorld({ actions: { ...ALL('auto').actions, draftTests: tier } });
      const r = await w.go(over);
      assert.equal(w.caseCalls.length, 0, `${tier} ${JSON.stringify(over)}`);
      assert.equal(w.testItems().length, 0);
      assert.equal(r.data.warnings.some((m) => /draftTests is propose/.test(m)), tier !== 'off');
    }
  });

  test('postTests at off keeps the drafted file and posts and proposes nothing', async () => {
    const w = ticketWorld({ actions: { ...ALL('auto').actions, postTests: 'off' } });
    const r = await w.go();
    assert.equal(w.testItems().length, 0);
    assert.equal(w.proposals(r.data.runId).length, 0);
    assert.ok(fs.existsSync(path.join(w.repo, 'qa-results', `${r.data.runId}-cases`, `${w.ticket}.md`)));
  });

  test('at propose nothing remote is written: one proposal per case; approving creates and links it; a second run drafts nothing while they wait', async () => {
    const w = ticketWorld(ALL('propose'));
    await w.go();
    assert.equal(w.caseCalls.length, 0, 'draftTests is propose here');
    const p = ticketWorld({ actions: { ...ALL('propose').actions, draftTests: 'auto' } });
    const first = await p.go();
    assert.equal(p.writes().length, 0, JSON.stringify(first.data));
    const [one, two] = p.proposals(first.data.runId).sort((a, b) => a.n - b.n);
    assert.deepEqual([one.n, two.n, one.key, two.key], [900001, 900002, `${p.ticket}-TC-001`, `${p.ticket}-TC-002`]);
    p.clock += 3600 * 1000;
    await p.go();
    assert.equal(p.caseCalls.length, 1, 'no second draft while the first waits for a person');

    const approveMain = require('../../scripts/autonomy/approve').main;
    const approveIt = (proposal, over = {}) => inProcess(approveMain, [first.data.runId, String(proposal.n), '--confirm', proposal.inputHash.slice(0, 12), '--config', p.config, '--base-url', p.mock.baseUrl], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, [p.mock.tokenEnv]: p.mock.token, ...over }, cwd: p.repo, deps: { fetch: p.mock.fetch, now: () => p.clock, stdin: { isTTY: true } },
    });
    const off = JSON.parse(fs.readFileSync(p.config, 'utf8'));
    fs.writeFileSync(p.config, JSON.stringify({ ...off, autonomy: { actions: { ...off.autonomy.actions, postTests: 'off' } } }));
    assert.equal((await approveIt(one)).code, 1, 'a yes is not a way past off');
    assert.equal(p.writes().length, 0);
    fs.writeFileSync(p.config, JSON.stringify(off));
    const yes = await approveIt(one);
    assert.equal(yes.code, 0, yes.stdout + yes.stderr);
    assert.equal(p.testItems().length, 1);
    assert.match(p.testItems()[0].text, new RegExp(`Tests #${p.ticket}`));
  });

  test('a halt between drafting and posting posts nothing', async () => {
    const w = ticketWorld();
    w.duringCases = () => fs.writeFileSync(path.join(w.repo, '.qa-halt'), '');
    const r = await w.go();
    assert.equal(r.code, EXIT.HALTED, JSON.stringify(r.data));
    assert.equal(w.writes().length, 0);
    assert.ok(!r.data.stages.some((s) => s.stage === 'orchestrate'), 'and the run stops');
  });

  test('a ticket with no description and no criteria is not drafted', async () => {
    const w = ticketWorld();
    w.ticket = String(w.mock.seedTicket({ title: 'Just a title' }));
    const r = await w.go();
    assert.equal(w.caseCalls.length, 0, JSON.stringify(r.data));
    assert.equal(w.testItems().length, 0);
    assert.match(r.data.warnings.join('\n'), /none is invented/);
  });

  test('a drafting session that times out is on record, though it has no cost, when the run then ends early', async () => {
    const w = ticketWorld();
    const exec = async (file, args, opts) => {
      if (path.basename(file) === 'claude') return { code: 124, stdout: '', stderr: 'timed out' };
      if (path.basename(args[0] || file) === 'orchestrate.js') return { code: 2, stdout: '', stderr: 'broken' };
      return w.exec(file, args, opts);
    };
    const r = await w.run({ kind: 'ticket', id: w.ticket, exec });
    assert.equal(r.code, EXIT.HARNESS, JSON.stringify(r.data));
    const events = w.ledgerOf().readRun(r.data.runId).events;
    assert.ok(events.some((e) => e.type === 'warning' && /model session/.test(e.message)), JSON.stringify(events));
  });

  test('a drafting session that stops at its cost cap stops the run, and its spend is recorded', async () => {
    const w = ticketWorld();
    const r = await w.run({ kind: 'ticket', id: w.ticket, exec: w.capped });
    assert.equal(r.code, EXIT.BUDGET, JSON.stringify(r.data));
    assert.equal(w.testItems().length, 0);
    assert.ok(!r.data.stages.some((s) => s.stage === 'orchestrate'));
    assert.equal(w.ledgerOf().readRun(r.data.runId).events.find((e) => e.type === 'budget').costUsd, 1);
  });
});

// Phase 7, first half: the same ticket run also drafts automated tests from those cases. Nothing is pushed: they wait as a proposal.
describe('acceptance, Phase 7: drafted specs for a ticket, end to end, against mocks', () => {
  const PW = { specDrafting: {}, testFramework: { type: 'playwright', testDir: 'e2e' } };
  const specWorld = (autonomy = ALL('auto'), more = PW) => {
    const w = world({ autonomy, extra: more });
    fs.mkdirSync(path.join(w.repo, 'e2e', 'pages'), { recursive: true });
    fs.writeFileSync(path.join(w.repo, 'e2e', 'pages', 'login.page.ts'), 'export class LoginPage {}\n');
    fs.mkdirSync(path.join(w.repo, 'e2e', 'tests'));
    fs.writeFileSync(path.join(w.repo, 'e2e', 'tests', 'login.spec.ts'), 'old\n');
    git(w.repo, 'add', 'e2e');
    git(w.repo, 'commit', '-q', '-m', 'e2e');
    git(w.repo, 'push', '-q', 'origin', 'main');
    w.ticket = String(w.mock.seedTicket({ title: 'Discount codes', description: 'Checkout applies a code.', acceptance: '- SAVE10 takes 10% off' }));
    w.go = (over) => w.run({ kind: 'ticket', id: w.ticket, ...over });
    // every file of the project but the ledger and the run's own results
    w.tree = () => { const out = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (['.git', '.qa-ledger', 'qa-results'].includes(e.name)) continue; const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(path.relative(w.repo, p)); } }; walk(w.repo); return out.sort(); };
    w.localRefs = () => git(w.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort();
    w.proposal = (runId) => { const f = path.join(w.ledgerDir, 'proposals', require('../../scripts/ledger/lib/ledger').stemOf(runId), 'specs.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; };
    return w;
  };
  const budgetOf = (w, r) => w.ledgerOf().readRun(r.data.runId).events.filter((e) => e.type === 'budget').map((e) => e.costUsd).filter((c) => c !== undefined);

  test('the drafts wait as a proposal: nothing pushed, no branch, the working tree and the suite as without drafting; a second run adds nothing; approving builds the local branch', async () => {
    const plain = specWorld(ALL('auto'), { testFramework: PW.testFramework });
    const without = await plain.go();
    const w = specWorld();
    const head = git(w.repo, 'rev-parse', 'HEAD');
    const tree = w.tree();
    const r = await w.go();
    assert.equal(r.code, without.code, JSON.stringify(r.data));
    assert.equal(w.specCalls.length, 1);
    assert.equal(git(w.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');
    assert.deepEqual(w.tree(), tree, 'nothing was written into the working tree');
    assert.deepEqual(w.remoteRefs(), plain.remoteRefs());
    assert.deepEqual(w.localRefs(), ['main', 'qa/heal-1']);
    assert.equal(w.ghCalls.filter((a) => a.some((x) => String(x).includes('draft'))).length, 0);
    const stages = r.data.stages.map((s) => s.stage);
    assert.ok(stages.indexOf('cases-post') < stages.indexOf('specs-prepare') && stages.indexOf('specs-propose') < stages.indexOf('orchestrate'), stages.join());
    assert.deepEqual(stages.filter((s) => !s.startsWith('specs-')), without.data.stages.map((s) => s.stage), 'the rest of the run is unchanged');
    const sent = w.specCalls[0];
    assert.match(sent.input, /SAVE10 takes 10% off/);
    assert.match(sent.input, /TC-001: A valid code takes 10% off/, 'the cases file of this run');
    assert.match(sent.input, /### file: e2e\/pages\/login\.page\.ts/);
    assert.ok(!Object.keys(sent.env).some((k) => k === w.mock.tokenEnv || k === 'QA_SLACK_WEBHOOK'));
    assert.equal(sent.args[sent.args.indexOf('--max-budget-usd') + 1], '0.47', 'half of what the cases session left');
    assert.equal(w.claudeCalls[0].args[w.claudeCalls[0].args.indexOf('--max-budget-usd') + 1], '0.93', 'the bug text is given what both left');
    assert.deepEqual(budgetOf(w, r), [0.11], 'all three sessions are counted');
    const p = w.proposal(r.data.runId);
    assert.deepEqual(p.input.files.map((f) => f.path), ['e2e/tests/discount.spec.ts.draft']);
    assert.equal(p.input.casesState, 'approved');
    assert.match(r.data.warnings.join('\n'), /specs --show/);

    w.clock += 24 * 3600 * 1000;
    const second = await w.go();
    assert.equal(w.specCalls.length, 1, JSON.stringify(second.data));

    const yes = await inProcess(require('../../scripts/autonomy/approve').main, [r.data.runId, 'specs', '--confirm', p.inputHash.slice(0, 12), '--config', w.config], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, cwd: w.repo, deps: { now: () => w.clock, stdin: { isTTY: true } } });
    assert.equal(yes.code, 0, yes.stdout + yes.stderr);
    const branch = `qa/draft-${w.ticket}`;
    assert.deepEqual(git(w.repo, 'diff', '--name-only', 'origin/main', branch).split('\n'), ['e2e/tests/discount.spec.ts.draft']);
    assert.deepEqual(w.remoteRefs(), plain.remoteRefs(), 'nothing is pushed');
    assert.deepEqual(w.tree(), tree);
  });

  test('cases waiting for a person are used, and the proposal says they are not approved', async () => {
    const w = specWorld({ actions: { ...ALL('propose').actions, draftTests: 'auto' } });
    const r = await w.go();
    assert.equal(w.proposal(r.data.runId).input.casesState, 'waiting', JSON.stringify(r.data));
    assert.equal(w.writes().length, 0);
  });

  test('with postTests off the cases are used, and the proposal says they were not posted', async () => {
    const w = specWorld({ actions: { ...ALL('auto').actions, postTests: 'off' } });
    const r = await w.go();
    assert.equal(w.proposal(r.data.runId).input.casesState, 'not-posted', JSON.stringify(r.data));
  });

  test('no block, a tier that is not auto, a dry run and an unsupported framework start no spec session', async () => {
    for (const [autonomy, more, over] of [
      [ALL('auto'), { testFramework: PW.testFramework }, {}],
      [{ actions: { ...ALL('auto').actions, draftTests: 'propose' } }, PW, {}],
      [{ actions: { ...ALL('auto').actions, draftTests: 'off' } }, PW, {}],
      [ALL('auto'), PW, { dryRun: true }],
      [ALL('auto'), { ...PW, testFramework: { type: 'cypress', testDir: 'e2e' } }, {}],
    ]) {
      const w = specWorld(autonomy, more);
      const r = await w.go(over);
      assert.equal(w.specCalls.length, 0, JSON.stringify(r.data));
      assert.equal(w.proposal(r.data.runId), null);
    }
  });

  test('a halt during the session saves nothing and stops the run', async () => {
    const w = specWorld();
    w.duringSpecs = () => fs.writeFileSync(path.join(w.repo, '.qa-halt'), '');
    const r = await w.go();
    assert.equal(r.code, EXIT.HALTED, JSON.stringify(r.data));
    assert.equal(w.proposal(r.data.runId), null);
    assert.ok(!r.data.stages.some((s) => s.stage === 'orchestrate'));
    assert.equal(r.data.complete, false, 'the stage itself ended the run');
    assert.deepEqual(budgetOf(w, r), [0.07]);
  });

  test('a session that stops at its cost cap stops the run; a draft that fails the checks is a warning and the suite still runs', async () => {
    const capped = specWorld();
    const exec = async (file, args, opts) => (path.basename(file) === 'claude' && String(args).includes('"files"') ? { code: 1, stdout: JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 0.47 }), stderr: '' } : capped.exec(file, args, opts));
    const c = await capped.go({ exec });
    assert.equal(c.code, EXIT.BUDGET, JSON.stringify(c.data));
    assert.deepEqual(budgetOf(capped, c), [0.52]);

    const bad = specWorld();
    bad.specs = [{ kind: 'spec', name: 'x', cases: ['TC-001'], content: "import 'evil'; // TC-001\n" }];
    const r = await bad.go();
    assert.equal(r.code, EXIT.FAILED);
    assert.equal(bad.proposal(r.data.runId), null);
    assert.match(r.data.warnings.join('\n'), /dropped/);
    assert.ok(r.data.stages.some((s) => s.stage === 'orchestrate'));
  });
});

// Phase 5, part A: quarantine, through the real launcher, evaluate.js, apply.js, approve.js and publish-heal.js (real git against a local bare remote). The history is seeded in the
// ledger (a test that flips in 8 of 20 runs); the test runner is still the scripted result, because what is held here is what the stages do with a proposal.
describe('acceptance, Phase 5 part A: quarantine, end to end, against mocks', () => {
  const { seedHistory, FLAKY } = require('../quarantine/world');
  const quarantineWorld = (tier, extra = {}) => {
    const w = world({ autonomy: { actions: { quarantine: tier } }, quarantine: {}, ...extra });
    w.tests = [OK]; // a green nightly run: what the policy reads is the history, and a flake is a flake in a run that passed
    seedHistory(w.ledgerDir, { flaky: FLAKY });
    w.qBranches = () => git(w.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/qa/quarantine*').split('\n').filter(Boolean);
    w.proposalFile = (runId) => path.join(w.ledgerDir, 'proposals', require('../../scripts/ledger/lib/ledger').stemOf(runId), 'quarantine.json');
    return w;
  };
  const stagesOf = (r) => r.data.stages.map((s) => s.stage);

  test('at propose: one proposal and nothing remote; a person approves it and a pull request opens; once merged, the next run proposes nothing', async () => {
    const w = quarantineWorld('propose');
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS, JSON.stringify(r.data));
    assert.ok(stagesOf(r).includes('quarantine-evaluate') && !stagesOf(r).includes('quarantine-apply'));
    assert.ok(fs.existsSync(w.proposalFile(r.data.runId)), JSON.stringify(r.data));
    const proposal = JSON.parse(fs.readFileSync(w.proposalFile(r.data.runId), 'utf8'));
    assert.deepEqual(proposal.input.changes.map((c) => [c.change, c.spec, c.name]), [['add', 'e2e/a.spec.ts', 'logs in']]);
    assert.equal(w.writes().length, 0, 'zero write calls to the tracker');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main'], 'no push');
    assert.equal(w.ghCalls.length, 0);
    assert.deepEqual(w.qBranches(), [], 'no branch, not even a local one');

    // a person, in a terminal
    const approve = require('../../scripts/autonomy/approve');
    const a = await inProcess(approve.main, [r.data.runId, 'quarantine', '--config', w.config, '--cwd', w.repo, '--confirm', proposal.inputHash.slice(0, 12)], { env: { CLAUDE_PROJECT_DIR: w.repo, USER: 'dana' }, cwd: w.repo, deps: { stdin: { isTTY: true }, gh: (args) => w.ghCalls.push(args) && (args[1] === 'list' ? '[]' : 'https://github.example/o/r/pull/12\n'), now: () => w.clock } });
    assert.equal(a.code, 0, a.stdout + a.stderr);
    const branch = `qa/quarantine-${r.data.runId}`;
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main', `refs/heads/${branch}`]);
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');
    assert.deepEqual(JSON.parse(git(w.repo, 'show', `${branch}:qa-quarantine.json`)).tests.map((t) => t.name), ['logs in']);
    assert.equal(w.audit('approval').length, 1);

    // the person merges the pull request; the next night the policy has nothing to add
    git(w.repo, 'merge', '-q', '--ff-only', branch);
    git(w.repo, 'push', '-q', 'origin', 'main');
    w.clock += 24 * 60 * 60 * 1000;
    const next = await w.run();
    assert.equal(next.code, EXIT.PASS, JSON.stringify(next.data));
    assert.equal(fs.existsSync(w.proposalFile(next.data.runId)), false, 'no second proposal');
    assert.deepEqual(w.qBranches(), [branch], 'no second branch');
  });

  test('at auto: the branch is built and the pull request opened with no approval, the checkout is put back, and the gate records the allowance', async () => {
    const w = quarantineWorld('auto');
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS, JSON.stringify(r.data));
    assert.deepEqual(stagesOf(r).filter((s) => s.startsWith('quarantine') || s === 'publish-quarantine'), ['quarantine-evaluate', 'quarantine-apply', 'publish-quarantine']);
    const branch = `qa/quarantine-${r.data.runId}`;
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main', `refs/heads/${branch}`]);
    assert.equal(w.prs.length, 1);
    assert.equal(w.writes().length, 0, 'nothing written to the tracker');
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');
    assert.equal(git(w.repo, 'status', '--porcelain', '--untracked-files=no'), '');
    assert.equal(fs.existsSync(path.join(w.repo, 'qa-quarantine.json')), false, 'the list is not on main: a person merges it');
    const allow = w.audit('gate.allow').find((e) => e.action === 'quarantine');
    assert.deepEqual([allow.tier, allow.program, allow.op], ['auto', 'publish-heal.js', 'push+pr']);
    assert.equal(w.audit('approval').length, 0, 'no approval: auto needs none');
    assert.equal(w.audit('proposal').length, 0);
  });

  test('a --dry-run over an auto config is a proposal, not a branch', async () => {
    const w = quarantineWorld('auto');
    const r = await w.run({ dryRun: true });
    assert.equal(r.code, EXIT.PASS, JSON.stringify(r.data));
    assert.ok(fs.existsSync(w.proposalFile(r.data.runId)));
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
    assert.deepEqual(w.qBranches(), []);
  });

  test('at off, or without a triage.quarantine block, the policy is not run at all', async () => {
    const off = quarantineWorld('off');
    const a = await off.run();
    assert.ok(!stagesOf(a).includes('quarantine-evaluate'));
    assert.equal(fs.existsSync(off.proposalFile(a.data.runId)), false);
    const none = world({ autonomy: { actions: { quarantine: 'auto' } } });
    none.tests = [OK];
    seedHistory(none.ledgerDir, { flaky: FLAKY });
    const b = await none.run();
    assert.ok(!stagesOf(b).includes('quarantine-evaluate'));
    assert.deepEqual(none.remoteRefs(), ['refs/heads/main']);
  });

  test('a model cannot approve its own proposal: approving is refused in an autonomous run and without a terminal', async () => {
    const w = quarantineWorld('propose');
    const r = await w.run();
    const approve = require('../../scripts/autonomy/approve');
    const hash = JSON.parse(fs.readFileSync(w.proposalFile(r.data.runId), 'utf8')).inputHash.slice(0, 12);
    const argv = [r.data.runId, 'quarantine', '--config', w.config, '--cwd', w.repo, '--confirm', hash];
    assert.equal((await inProcess(approve.main, argv, { env: { CLAUDE_PROJECT_DIR: w.repo, QA_AUTONOMOUS: '1' }, cwd: w.repo, deps: { stdin: { isTTY: true }, gh: w.gh } })).code, 2);
    assert.equal((await inProcess(approve.main, argv, { env: { CLAUDE_PROJECT_DIR: w.repo }, cwd: w.repo, deps: { stdin: { isTTY: false }, gh: w.gh } })).code, 2);
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main']);
    assert.equal(w.audit('approval').length, 0);
  });
});

describe('acceptance, Phase 5 part B: lifting a quarantine, and exploratory testing, end to end, against mocks', () => {
  const { seedHistory } = require('../quarantine/world');
  const FILE = require('../../scripts/quarantine/file');
  const approve = require('../../scripts/autonomy/approve');
  const ENTRY = { spec: 'e2e/a.spec.ts', name: 'logs in', since: '2026-11-01T00:00:00Z', reason: 'flaky: 8 flips in 20 runs (rate 0.4)', evidence: { runs: 20, flips: 8, rate: 0.4, window: 20 }, by: 'policy' };

  test('a quarantined test that stays clean for twenty runs is proposed for lifting: a person approves, the pull request is merged, and the next run proposes nothing', async () => {
    const w = world({ autonomy: { actions: { quarantine: 'propose' } }, quarantine: {} });
    w.tests = [OK];
    fs.writeFileSync(path.join(w.repo, 'qa-quarantine.json'), FILE.serialize([ENTRY]));
    git(w.repo, 'add', 'qa-quarantine.json'); git(w.repo, 'commit', '-q', '-m', 'quarantine: logs in'); git(w.repo, 'push', '-q', 'origin', 'main');
    seedHistory(w.ledgerDir, { flaky: { 'e2e/a.spec.ts :: logs in': [] } }); // twenty runs, since the day it was listed, in which it never failed
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS, JSON.stringify(r.data));
    const proposalFile = path.join(w.ledgerDir, 'proposals', require('../../scripts/ledger/lib/ledger').stemOf(r.data.runId), 'quarantine.json');
    const proposal = JSON.parse(fs.readFileSync(proposalFile, 'utf8'));
    assert.deepEqual(proposal.input.changes.map((c) => [c.change, c.spec, c.name]), [['lift', 'e2e/a.spec.ts', 'logs in']]);
    assert.equal(w.writes().length, 0, 'zero write calls to the tracker');
    assert.deepEqual(w.remoteRefs(), ['refs/heads/main'], 'no push');

    const a = await inProcess(approve.main, [r.data.runId, 'quarantine', '--config', w.config, '--cwd', w.repo, '--confirm', proposal.inputHash.slice(0, 12)], { env: { CLAUDE_PROJECT_DIR: w.repo, USER: 'dana' }, cwd: w.repo, deps: { stdin: { isTTY: true }, now: () => w.clock, gh: (args) => w.ghCalls.push(args) && (args[1] === 'list' ? '[]' : 'https://github.example/o/r/pull/9\n') } });
    assert.equal(a.code, 0, a.stdout + a.stderr);
    const branch = `qa/quarantine-${r.data.runId}`;
    assert.deepEqual(JSON.parse(git(w.repo, 'show', `${branch}:qa-quarantine.json`)).tests, [], 'the entry is gone from the list on the branch');
    assert.equal(git(w.repo, 'branch', '--show-current'), 'main');

    git(w.repo, 'merge', '-q', '--ff-only', branch); git(w.repo, 'push', '-q', 'origin', 'main');
    w.clock += 24 * 60 * 60 * 1000;
    const next = await w.run();
    assert.equal(next.code, EXIT.PASS, JSON.stringify(next.data));
    assert.equal(fs.existsSync(path.join(w.ledgerDir, 'proposals', require('../../scripts/ledger/lib/ledger').stemOf(next.data.runId), 'quarantine.json')), false, 'nothing left to lift');
  });

  const ORIGIN = 'https://staging.example.com';
  const FINDING = { kind: 'console-error', title: 'Cart page throws on load', url: `${ORIGIN}/cart`, steps: [`navigate to ${ORIGIN}/cart`], observed: 'The console shows a TypeError when the page loads.', evidence: { consoleErrors: ['TypeError: x is undefined'], failedRequests: [] } };
  const exploreWorld = (fileBug = 'auto') => { const w = world({ autonomy: { actions: { fileBug } }, explore: {} }); w.tests = [OK]; w.explore.findings = [FINDING]; return w; };
  const runExplore = (w, over = {}) => w.run({ kind: 'explore', runFlags: [], ...over });
  const proposalsOf = (w, runId) => { const d = path.join(w.ledgerDir, 'proposals', require('../../scripts/ledger/lib/ledger').stemOf(runId)); try { return fs.readdirSync(d).filter((x) => x.endsWith('.json')).map((x) => ({ ...JSON.parse(fs.readFileSync(path.join(d, x), 'utf8')), n: path.basename(x, '.json') })); } catch { return []; } };
  const approveBug = (w, runId, p) => inProcess(approve.main, [runId, p.n, '--config', w.config, '--cwd', w.repo, '--confirm', p.inputHash.slice(0, 12)], { env: { CLAUDE_PROJECT_DIR: w.repo, USER: 'dana', [w.mock.tokenEnv]: w.mock.token, QA_TRACKER_BASE_URL: w.mock.baseUrl }, cwd: w.repo, deps: { stdin: { isTTY: true }, fetch: w.mock.fetch, now: () => w.clock } });

  test('at fileBug=auto a finding is still only a proposal; a person approves it and the bug is filed once; next week\'s run finds it again and filing it a second time is refused', async () => {
    const w = exploreWorld('auto');
    const r = await runExplore(w);
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data)); // something was found, and a person should look
    assert.equal(w.exploreCalls.length, 1);
    assert.equal(w.writes().length, 0, 'zero write calls to the tracker: a finding is never filed by the run');
    assert.equal(w.mock.createdItems().length, 0);
    assert.equal(w.proxies.length, 1);
    assert.equal(w.proxyClosed, 1, 'the proxy is closed when the run is over');
    const session = w.exploreCalls[0];
    for (const k of [w.mock.tokenEnv, 'QA_SLACK_WEBHOOK']) assert.equal(session.env[k], undefined, `the model session never sees ${k}`);
    assert.ok(path.resolve(session.cwd).indexOf(path.resolve(w.repo)) !== 0, 'and runs outside the project');
    assert.equal(w.claudeCalls.length, 0, 'an exploratory run starts one model session, not a second one to write the bug');

    const proposals = proposalsOf(w, r.data.runId);
    assert.equal(proposals.length, 1);
    const [p] = proposals;
    assert.equal(p.origin, 'exploratory');
    assert.equal(p.status, 'pending');
    assert.match(p.input.title, /^\[exploratory\] /);
    assert.ok(p.input.body.endsWith(`qa-harness-fingerprint: ${p.token}`), 'the marker was added by code');
    assert.deepEqual(w.audit('gate.allow').filter((e) => /fileBug/.test(e.action)), [], 'no allowance was ever recorded: nothing was auto-filed');

    const a = await approveBug(w, r.data.runId, p);
    assert.equal(a.code, 0, a.stdout + a.stderr);
    assert.equal(w.mock.createdItems().length, 1, 'filed once, by the person');
    assert.equal(w.audit('approval').length, 1);

    w.clock += 7 * 24 * 60 * 60 * 1000;
    const again = await runExplore(w);
    assert.equal(again.code, EXIT.FAILED, JSON.stringify(again.data));
    const [q] = proposalsOf(w, again.data.runId);
    assert.ok(q, 'the same finding is proposed again: the run does not look in the tracker');
    const b = await approveBug(w, again.data.runId, q);
    assert.equal(b.code, 1);
    assert.match(b.stdout, /STALE/, 'but approving it finds the bug already filed and refuses');
    assert.equal(w.mock.createdItems().length, 1, 'still one bug');
  });

  test('a request the browser made to another host is itself a finding, proposed like any other', async () => {
    const w = exploreWorld('propose');
    w.explore.findings = [];
    w.explore.networkLog = { seen: ['localhost:4173', 'tracker.evil.example:443'], blocked: ['tracker.evil.example:443'] }; // the page's own log shows the request
    w.denied.push({ target: 'tracker.evil.example:443' });
    const r = await runExplore(w);
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data));
    const [p] = proposalsOf(w, r.data.runId);
    assert.ok(p, 'one proposal');
    assert.match(p.input.title, /^\[exploratory\] /);
    assert.match(p.input.body, /tracker\.evil\.example:443/);
    assert.equal(w.writes().length, 0);
  });

  test('a hook log that does not agree with the session is a failed run: the findings are thrown away, nothing is proposed, nothing is written', async () => {
    for (const [why, over] of [['the hook saw fewer calls than the session made', { guardPre: 1 }], ['no response ever showed a page on the test environment', { guardPages: 0 }], ['the session made no tool calls at all', { tools: 0 }]]) {
      const w = exploreWorld('auto');
      Object.assign(w.explore, over);
      const r = await runExplore(w);
      assert.equal(r.code, EXIT.HARNESS, `${why}: ${JSON.stringify(r.data)}`);
      assert.deepEqual(proposalsOf(w, r.data.runId), [], why);
      assert.equal(w.writes().length, 0, why);
      assert.equal(w.proxyClosed, w.proxies.length, `${why}: the proxy is closed`);
    }
  });

  test('at fileBug=off the run still explores and reports, but proposes and writes nothing; a halted project is not explored at all', async () => {
    const off = exploreWorld('off');
    const r = await runExplore(off);
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data)); // it found something
    assert.equal(off.exploreCalls.length, 1);
    assert.deepEqual(proposalsOf(off, r.data.runId), [], 'off stays off: nothing to approve');
    assert.equal(off.writes().length, 0);
    const found = JSON.parse(fs.readFileSync(path.join(off.repo, 'qa-results', 'explore', r.data.runId, 'findings.json'), 'utf8'));
    assert.equal(JSON.stringify(found).includes('Cart page throws on load'), true, 'the finding is in the report the CI job uploads');

    const halted = exploreWorld('auto');
    fs.writeFileSync(path.join(halted.repo, '.qa-halt'), '');
    const h = await runExplore(halted);
    assert.equal(h.code, EXIT.HALTED, JSON.stringify(h.data));
    assert.equal((halted.exploreCalls || []).length, 0);
    assert.equal(halted.proxies.length, 0);
  });
});

describe('acceptance, Phase 6 part A: the summary on the ticket, against mocks', () => {
  const ticketWorld = (tier) => {
    const w = world({ autonomy: { actions: { postResults: tier } } });
    w.tests = [OK];
    w.ticket = String(w.mock.seedTicket({ title: 'Checkout discount' }));
    w.go = (over = {}) => w.run({ kind: 'ticket', id: w.ticket, ...over });
    w.proposals = (runId) => {
      const d = path.join(w.ledgerDir, 'proposals', require('../../scripts/ledger/lib/ledger').stemOf(runId));
      return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.json')) : [];
    };
    return w;
  };

  test('at auto a green run posts one summary on its ticket, with an allowance on record first', async () => {
    const w = ticketWorld('auto');
    const r = await w.go();
    assert.equal(r.code, EXIT.PASS, JSON.stringify(r.data));
    const comments = w.mock.commentsOn(w.ticket);
    assert.equal(comments.length, 1, JSON.stringify(r.data.warnings));
    assert.ok(comments[0].includes(`qa-harness-run-report: ${r.data.runId}`));
    assert.ok(w.audit('gate.allow').some((e) => e.action === 'postResults' && e.op === 'comment'));
  });

  test('at propose nothing is written; a person approves and it is posted once, however often they approve', async () => {
    const w = ticketWorld('propose');
    const r = await w.go();
    assert.equal(w.writes().length, 0);
    assert.deepEqual(w.proposals(r.data.runId), ['999999.json']);
    const { approve } = require('../../scripts/autonomy/lib/proposals');
    const { connect } = require('../../scripts/tracker/lib/connect');
    const ledger = openLedger({ dir: w.ledgerDir });
    const adapter = connect({ configPath: w.config, baseUrl: w.mock.baseUrl, env: { [w.mock.tokenEnv]: w.mock.token }, fetch: w.mock.fetch });
    const hash = ledger.readAudit().events.find((e) => e.type === 'proposal' && e.n === 999999).inputHash;
    const ask = () => approve({ ledger, runId: r.data.runId, n: 999999, adapter, confirm: hash.slice(0, 12), now: () => w.clock, mayWrite: () => ({ ok: true }) });
    assert.equal((await ask()).status, 'approved');
    await ask();
    assert.equal(w.mock.commentsOn(w.ticket).length, 1);
  });

  test('at off, or as a dry run over auto, nothing is posted', async () => {
    const off = ticketWorld('off');
    const r = await off.go();
    assert.equal(off.writes().length, 0);
    assert.deepEqual(off.proposals(r.data.runId), []);
    const dry = ticketWorld('auto');
    await dry.go({ dryRun: true });
    assert.equal(dry.writes().length, 0);
  });
});

describe('acceptance, Phase 6 part A: what protects the summary', () => {
  const { fit } = require('../../scripts/report');
  const { plain } = require('../../scripts/ledger/lib/summary');
  const { defaultRecheck } = require('../../scripts/autonomy/lib/proposals');

  test('a long summary is cut at a line, under what a tracker accepts', () => {
    const out = fit(`${'| a row |\n'.repeat(8000)}`);
    assert.ok(out.length < 31000);
    assert.match(out, /\| a row \|\n\n\(The summary is cut short/);
  });

  test('an invisible character does not hide a token from the masking', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    for (const hidden of ['\u200b', '\u00ad', '\u034f', '\u061c', '\u180e', '\ufe0f', '\u{e0001}']) {
      assert.ok(!plain(`${token.slice(0, 2)}${hidden}${token.slice(2)}`, 200).includes(token), `U+${hidden.codePointAt(0).toString(16)}`);
    }
  });

  test('a proposal file relabelled as a summary still gets the fingerprint recheck', async () => {
    // an adapter whose ticket fetch works: only the choice of recheck can make this stale
    const adapter = { source: 'github', search: async () => ({ items: [] }), fetchTicket: async () => ({ source: 'github', id: '7', title: 't', description: '', type: 'Bug', status: 'open', labels: [], acceptanceCriteria: '', attachments: [], comments: [], subtasks: [] }) };
    const out = await defaultRecheck(adapter, { op: 'comment', step: 'post-report', key: 'fp-abc-run-1-comment', token: 'qafpabc', input: { id: '7' } }).catch((e) => ({ ok: false, reason: e.message }));
    assert.equal(out.ok, false);
    assert.match(out.reason, /did not come back from a search/);
    assert.deepEqual(await defaultRecheck(adapter, { op: 'comment', key: 'report-abc', input: { id: '7' } }), { ok: true });
  });
});
