'use strict';

// Phase 4's acceptance scenario (docs/v2-plan.md): a nightly run finds a product bug, files it once, publishes a heal branch as a pull request, tells Slack, and a
// second run adds nothing; with every tier off it can only read, at `propose` it writes proposals and nothing remote, and a kill switch halts a run mid-flight.
//
// What is real here: the launcher (launch.js), preflight.sh, the ledger CLI, orchestrate.js (with its plan step searching the tracker), act.js, propose.js,
// publish-heal.js (real git against a local bare remote) and report.js. What is not: the tracker (the GitHub mock), the test runner (a scripted result), `claude`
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
const GITCFG = path.join(tmp(), 'gitconfig');
fs.writeFileSync(GITCFG, '[user]\n\tname = T\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
const GITENV = { PATH: process.env.PATH, HOME: path.dirname(GITCFG), GIT_CONFIG_GLOBAL: GITCFG, GIT_CONFIG_NOSYSTEM: '1' };
// publish-heal.js builds its own git environment from process.env, so the isolation has to be there too (this file runs in a process of its own)
Object.assign(process.env, { HOME: GITENV.HOME, GIT_CONFIG_NOSYSTEM: '1' });
delete process.env.XDG_CONFIG_HOME;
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

// A project: a git repo with a bare origin, one kept heal branch the ledger says heal.js made, a ledger, the GitHub mock as the tracker.
function world({ autonomy, budget, quarantine } = {}) {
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
    ...(autonomy ? { autonomy } : {}), ...(budget ? { budget } : {}),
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
  w.ledgerOf = () => openLedger({ dir: ledgerDir }); // a hook the fake model runs: where a test flips the kill switch between two stages
  w.tests = [BUG, OK];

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
    if (name === 'act.js') return inProcess(require('../../scripts/autonomy/act').main, argv, { env, cwd, deps: fetchDeps });
    if (name === 'propose.js') return inProcess(require('../../scripts/autonomy/propose').main, argv, { env, cwd, deps: { now: () => w.clock } });
    if (name === 'publish-heal.js') return inProcess(require('../../scripts/autonomy/publish-heal').main, argv, { env: { ...env, ...GITENV }, cwd, deps: { gh, now: () => w.clock } });
    if (name === 'evaluate.js') return inProcess(require('../../scripts/quarantine/evaluate').main, argv, { env, cwd, deps: { now: () => w.clock } });
    if (name === 'apply.js') return inProcess(require('../../scripts/quarantine/apply').main, argv, { env: { ...env, ...GITENV }, cwd, deps: { now: () => w.clock } });
    if (name === 'report.js') return inProcess(require('../../scripts/report').main, argv, { env, cwd, deps: { fetch: slackFetch, now: () => w.clock } });
    throw new Error(`the scenario has no stand-in for ${name}`);
  };

  w.run = (over = {}) => launch({
    kind: 'nightly', runFlags: ['--framework', 'node'], configPath: config, repoRoot: REPO, cwd: repo, skipNetwork: true, exec, now: () => w.clock, ...over,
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
    w.clock += 30 * 60 * 1000;
    const later = await w.run({ kind: 'ticket', id: 'DEMO-101' });
    assert.equal(later.code, EXIT.FAILED, 'after the cooldown it runs again');
    assert.equal(w.mock.createdItems().length, 1, 'and still files nothing new');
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
