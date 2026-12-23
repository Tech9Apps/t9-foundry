'use strict';

// Phase 4, slice 5: the launcher. It is the entry point of an unattended run, so what these tests hold is the ORDER and the ENVIRONMENT of the run: the kill switch
// before anything starts, preflight and the budget check before any model, the code stages before any model session, a model session only when a step needs words, act
// before propose, a push only for a kept heal at healTests=auto, and an exit code that says what happened. Every child process is a stub that records how it was run.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch, parseArgs, EXIT } = require('../../scripts/autonomy/launch');
const { assertSafeArgs } = require('../../scripts/autonomy/lib/headless');
const { openLedger } = require('../../scripts/ledger/lib/ledger');

const REPO = path.resolve(__dirname, '..', '..');
const TOKEN = 'qafp0123456789ab';
const T2 = 'qafp1111111111aa';
const base = (n) => path.basename(n);

function setup({ autonomy, budget, ledger = true } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-launch-'));
  const config = path.join(dir, 'qa-config.json');
  fs.writeFileSync(config, JSON.stringify({ ...(ledger ? { ledger: { dir: 'ledger' } } : {}), ...(autonomy ? { autonomy } : {}), ...(budget ? { budget } : {}) }));
  const out = path.join(dir, 'qa-results');
  fs.mkdirSync(out);
  const calls = [];
  const handlers = {};
  const json = (data, ok = true) => JSON.stringify({ ok, data });
  const exec = async (file, args, opts = {}) => {
    const script = base(file) === 'bash' || base(file) === 'node' ? base(args[0]) : base(file);
    const sub = script === 'cli.js' ? args[1] : null;
    const call = { file, script, sub, args, env: opts.env || {}, cwd: opts.cwd, input: opts.input };
    calls.push(call);
    const h = handlers[sub ? `${script}:${sub}` : script];
    if (h) return h(call);
    if (script === 'preflight.sh') return { code: 0, stdout: 'ok', stderr: '' };
    if (script === 'cli.js' && sub === 'budget-check') return { code: 0, stdout: json({ ok: true, reasons: [], limits: { maxWallClockMs: 0, maxTurns: 0, maxCostUsd: 0 } }), stderr: '' };
    if (script === 'orchestrate.js') return { code: 0, stdout: json({ status: 'green', totals: { passed: 3, failed: 0 } }), stderr: '' };
    return { code: 0, stdout: json({}), stderr: '' };
  };
  const names = () => calls.map((c) => (c.sub ? `${c.script}:${c.sub}` : c.script));
  const planWith = (actions, extra = {}, opts = {}) => {
    const planFile = path.join(out, 'plan.json');
    handlers['orchestrate.js'] = (call) => { fs.writeFileSync(planFile, JSON.stringify({ ok: true, data: { runId: opts.planRunId || call.env.QA_RUN_ID, actions, flaky: [], warnings: [] } })); return { code: opts.exit || 0, stdout: json({ status: 'triaged', totals: { passed: 2, failed: actions.length || 1 }, files: { plan: planFile }, ...extra }), stderr: '' }; };
    return planFile;
  };
  const run = (over = {}) => launch({ kind: 'nightly', env: { PATH: process.env.PATH, ...(over.env || {}) }, repoRoot: REPO, configPath: config, exec, now: () => Date.parse('2026-12-10T12:00:00Z'), ...over, env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: dir, ...(over.env || {}) } });
  return { dir, config, out, calls, handlers, exec, names, planWith, run, json, ledger: () => openLedger({ dir: path.join(dir, 'ledger') }) };
}
const bugStep = (token = TOKEN, fp = 'f'.repeat(16)) => ({ key: `checkout > ${token}`, test: 'applies code', class: 'product-bug', fingerprint: fp, token, step: 'file-bug', idempotencyKey: `fp-${fp}-run-1`, marker: `qa-harness-fingerprint: ${token}`, evidence: ['expected 90, got 100'] });
const commentStep = (id = '7') => ({ key: 'checkout > totals', test: 'totals', class: 'product-bug', fingerprint: 'e'.repeat(16), token: T2, step: 'comment-existing', existing: { id, open: true }, commentInput: { id, body: 'again', idempotencyKey: `fp-${'e'.repeat(16)}-run-1-comment` } });
const session = (over = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.05, num_turns: 1, structured_output: { drafts: [{ token: TOKEN, title: 'Discount ignored', body: 'Steps and evidence.' }] }, ...over });
const MIXED = { actions: { fileBug: 'auto', postResults: 'propose', healTests: 'auto' } };
const AUTO = { actions: { fileBug: 'auto', postResults: 'auto', healTests: 'auto' } };

describe('launch: arguments', () => {
  test('a kind is ticket, nightly or pr; ticket and pr need an id of the right kind and nightly takes none', () => {
    assert.deepEqual(parseArgs(['ticket', 'ABC-12']), { kind: 'ticket', id: 'ABC-12', runFlags: [] });
    assert.deepEqual(parseArgs(['pr', '42', '--', '--framework', 'node']), { kind: 'pr', id: '42', runFlags: ['--framework', 'node'] });
    assert.deepEqual(parseArgs(['nightly']), { kind: 'nightly', id: undefined, runFlags: [] });
    for (const bad of [[], ['weekly'], ['ticket'], ['pr'], ['pr', 'abc'], ['pr', '0'], ['pr', '-1'], ['pr', '1; id'], ['nightly', '5'], ['ticket', 'a\nb'], ['ticket', ''], ['ticket', 'x'.repeat(200)]]) {
      assert.throws(() => parseArgs(bad), (e) => e.isUsage, JSON.stringify(bad));
    }
  });

  test('a flag the launcher owns cannot be smuggled in with the run flags', () => {
    for (const f of ['--heal', '--no-heal', '--run-id', '--ticket', '--config', '--ledger-dir', '--no-plan', '--out']) {
      assert.throws(() => parseArgs(['nightly', '--', f, 'x']), (e) => e.isUsage && e.message.includes(f), f);
    }
    assert.throws(() => parseArgs(['nightly', '--', '--run-id=x']), (e) => e.isUsage);
  });

  test('a bad invocation is exit 2 and starts nothing', async () => {
    const w = setup();
    const r = await w.run({ kind: 'weekly' });
    assert.equal(r.code, EXIT.HARNESS);
    assert.equal(w.calls.length, 0);
  });
});

describe('launch: before anything starts', () => {
  test('every child is run with QA_AUTONOMOUS=1 and a config-resolved context, whatever the caller\'s environment said', async () => {
    const w = setup();
    await w.run({ env: { QA_CONTEXT_MODE: 'inline', QA_AUTONOMOUS: '0' } });
    assert.ok(w.calls.length >= 3);
    for (const c of w.calls) {
      assert.equal(c.env.QA_AUTONOMOUS, '1', c.script);
      assert.equal(c.env.QA_CONTEXT_MODE, 'config', c.script);
      assert.match(c.env.QA_RUN_ID, /^auto-nightly-\d{8}T\d{6}Z$/, c.script);
    }
  });

  test('the kill switch, as an env var or a file, ends the run before preflight: exit 3, nothing started, a halt on the audit log', async () => {
    for (const how of ['env', 'file']) {
      const w = setup();
      if (how === 'file') fs.writeFileSync(path.join(w.dir, '.qa-halt'), '');
      const r = await w.run({ env: how === 'env' ? { QA_KILL: '1' } : {} });
      assert.equal(r.code, EXIT.HALTED, how);
      assert.equal(w.calls.length, 0, how);
      assert.equal(w.ledger().readAudit().events.find((e) => e.type === 'halt').source, how);
    }
  });

  test('preflight runs first, with the config; a failed preflight is exit 2 and nothing after it runs', async () => {
    const w = setup();
    w.handlers['preflight.sh'] = () => ({ code: 1, stdout: 'x', stderr: '' });
    const r = await w.run({ skipNetwork: true });
    assert.equal(r.code, EXIT.HARNESS);
    assert.deepEqual(w.names(), ['preflight.sh']);
    assert.ok(w.calls[0].args.includes('--skip-network'));
    assert.deepEqual(w.calls[0].args.slice(w.calls[0].args.indexOf('--config'), w.calls[0].args.indexOf('--config') + 2), ['--config', w.config]);
  });

  test('the budget check comes next and a refusal (a lock or a cooldown) is exit 4, with no orchestrate and no model', async () => {
    const w = setup();
    w.handlers['cli.js:budget-check'] = () => ({ code: 4, stdout: w.json({ ok: false, reasons: [{ code: 'LOCKED', message: 'held' }] }, true), stderr: '' });
    const r = await w.run({ kind: 'ticket', id: 'ABC-1' });
    assert.equal(r.code, EXIT.REFUSED);
    assert.deepEqual(w.names(), ['preflight.sh', 'cli.js:budget-check']);
    assert.ok(w.calls[1].args.includes('ABC-1'));
  });

  test('no ledger is exit 2: an unattended run that cannot remember what it wrote cannot tell a repeat from a new write', async () => {
    const w = setup({ ledger: false });
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
    assert.match(r.data.error, /ledger/);
    assert.equal(w.calls.length, 0);
  });
});

describe('launch: the code stages and the exit code', () => {
  test('a green run starts no model and no act or propose, reports, records the wall clock, and exits 0', async () => {
    const w = setup({ autonomy: AUTO });
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.deepEqual(w.names(), ['preflight.sh', 'cli.js:budget-check', 'orchestrate.js', 'report.js', 'cli.js:budget-record']);
    const rec = w.calls.at(-1).args;
    assert.ok(rec.includes('--wall-clock-ms') && !rec.includes('--cost-usd'));
  });

  test('orchestrate gets the run id, the ticket, the config and the caller\'s run flags; a pr is a ticket named pr-N', async () => {
    const w = setup();
    await w.run({ kind: 'pr', id: '42', runFlags: ['--framework', 'node', '--spec', 'a.spec.js'] });
    const a = w.calls.find((c) => c.script === 'orchestrate.js').args;
    assert.deepEqual(a.slice(a.indexOf('--ticket'), a.indexOf('--ticket') + 2), ['--ticket', 'pr-42']);
    assert.ok(a.includes('--framework') && a.includes('a.spec.js'));
    assert.match(a[a.indexOf('--run-id') + 1], /^auto-pr-42-\d{8}T\d{6}Z$/);
    assert.deepEqual(a.slice(a.indexOf('--config'), a.indexOf('--config') + 2), ['--config', w.config]);
  });

  test('orchestrate\'s exit codes map: 3 and 2 are harness errors, 4 is refused, 5 is a budget stop; the failures themselves are exit 1', async () => {
    for (const [code, want] of [[2, EXIT.HARNESS], [3, EXIT.HARNESS], [4, EXIT.REFUSED], [5, EXIT.BUDGET]]) {
      const w = setup();
      w.handlers['orchestrate.js'] = () => ({ code, stdout: w.json({ status: 'x' }, code === 0), stderr: '' });
      assert.equal((await w.run()).code, want, `orchestrate ${code}`);
    }
    const w = setup();
    w.planWith([], {});
    assert.equal((await w.run()).code, EXIT.FAILED);
  });

  test('a run stopped by its wall clock is still reported, and says it did not complete', async () => {
    const w = setup();
    w.handlers['orchestrate.js'] = () => ({ code: 5, stdout: w.json({ status: 'triaged', budget: { stopped: true } }), stderr: '' });
    const r = await w.run();
    assert.equal(r.code, EXIT.BUDGET);
    assert.equal(r.data.complete, false);
    assert.ok(w.names().includes('report.js'));
  });

  test('the dry run and the tier flags reach act.js and propose.js, which each resolve their own tiers', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]);
    await w.run({ dryRun: true, tierFlags: { postResults: 'off' } });
    for (const script of ['act.js', 'propose.js']) {
      const c = w.calls.find((x) => x.script === script);
      if (!c) continue;
      assert.ok(c.args.includes('--dry-run'), script);
      assert.ok(c.args.join(' ').includes('--tier postResults=off'), script);
    }
    assert.ok(w.calls.some((x) => x.script === 'propose.js' || x.script === 'act.js'), 'at least one of them ran');
  });

  test('a halt wins over a config that cannot be read: exit 3, not 2', async () => {
    const w = setup({ autonomy: { actions: { fileBug: 'sometimes' } } });
    fs.writeFileSync(path.join(path.dirname(w.config), '.qa-halt'), '');
    const r = await w.run({ cwd: path.dirname(w.config) });
    assert.equal(r.code, EXIT.HALTED, JSON.stringify(r.data));
    const bad = setup({ autonomy: { actions: { fileBug: 'sometimes' } } });
    assert.equal((await bad.run()).code, EXIT.HARNESS, 'without a halt the bad config is still a harness error');
  });

  test('self-heal is never forced: at healTests=auto the project\'s own setting decides, below auto it is switched off', async () => {
    const auto = setup({ autonomy: AUTO });
    await auto.run();
    const aa = auto.calls.find((c) => c.script === 'orchestrate.js').args;
    assert.ok(!aa.includes('--heal') && !aa.includes('--no-heal'), 'at auto neither flag: triage.selfHeal.enabled decides');
    for (const tier of ['propose', 'off']) {
      const w = setup({ autonomy: { actions: { healTests: tier } } });
      await w.run();
      const a = w.calls.find((c) => c.script === 'orchestrate.js').args;
      assert.ok(a.includes('--no-heal') && !a.includes('--heal'), tier);
    }
    const dry = setup({ autonomy: AUTO });
    await dry.run({ dryRun: true });
    assert.ok(dry.calls.find((c) => c.script === 'orchestrate.js').args.includes('--no-heal'), 'dry-run turns auto into propose');
  });
});

describe('launch: the model session', () => {
  test('a failing step that needs words starts ONE session, after orchestrate and before act, with no tools and the project\'s cost cap', async () => {
    const w = setup({ autonomy: AUTO, budget: { maxCostUsd: 0.5 } });
    w.handlers['cli.js:budget-check'] = () => ({ code: 0, stdout: w.json({ ok: true, reasons: [], limits: { maxCostUsd: 0.5 } }), stderr: '' });
    w.planWith([bugStep(), commentStep()]);
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    const r = await w.run({ kind: 'ticket', id: 'ABC-1' });
    assert.equal(r.code, EXIT.FAILED);
    assert.deepEqual(w.names(), ['preflight.sh', 'cli.js:budget-check', 'orchestrate.js', 'claude', 'act.js', 'report.js', 'cli.js:budget-record'], 'everything is auto, so there is nothing to propose');
    const c = w.calls.find((x) => x.script === 'claude');
    assert.doesNotThrow(() => assertSafeArgs(c.args));
    assert.deepEqual(c.args.slice(c.args.indexOf('--max-budget-usd'), c.args.indexOf('--max-budget-usd') + 2), ['--max-budget-usd', '0.5']);
    assert.equal(c.cwd, REPO, 'run from the harness root, so the project settings are the harness\'s');
    assert.ok(c.input.includes(TOKEN) && !c.input.includes(T2), 'only the step that needs words is asked about');
    assert.ok(!c.args.some((a) => /--bare|dangerously|--allowedTools|--max-turns/.test(a)));
  });

  test('its drafts are written by code, one file per token, before act.js and propose.js read them', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]);
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    let seen;
    w.handlers['act.js'] = (c) => { const d = c.args[c.args.indexOf('--drafts-dir') + 1]; seen = JSON.parse(fs.readFileSync(path.join(d, `${TOKEN}.json`), 'utf8')); return { code: 0, stdout: w.json({ done: [] }), stderr: '' }; };
    await w.run();
    assert.deepEqual(seen, { title: 'Discount ignored', body: 'Steps and evidence.' });
  });

  test('a comment-only plan needs no words: no session', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([commentStep()]);
    await w.run();
    assert.ok(!w.names().includes('claude'));
    assert.ok(w.names().includes('act.js'));
  });

  test('a file-bug at propose still gets its words (for a person to approve); at off it gets none, and neither act nor propose runs', async () => {
    const p = setup({ autonomy: { actions: { fileBug: 'propose' } } });
    p.planWith([bugStep()]);
    p.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    await p.run();
    assert.deepEqual(p.names().filter((n) => ['claude', 'act.js', 'propose.js'].includes(n)), ['claude', 'propose.js'], 'act has nothing at auto to do');
    const o = setup({ autonomy: { actions: { fileBug: 'off', postResults: 'off' } } });
    o.planWith([bugStep(), commentStep()]);
    await o.run();
    assert.deepEqual(o.names().filter((n) => ['claude', 'act.js', 'propose.js'].includes(n)), []);
  });

  test('dry-run turns auto into propose: the session still drafts, act.js is not run, propose.js is', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]);
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    await w.run({ dryRun: true });
    assert.deepEqual(w.names().filter((n) => ['claude', 'act.js', 'propose.js'].includes(n)), ['claude', 'propose.js']);
    assert.equal(w.calls.find((c) => c.script === 'propose.js').env.QA_DRY_RUN, '1');
  });

  test('a session that fails, or answers with nonsense, is a warning: act and propose still run (they skip a step with no draft) and nothing throws', async () => {
    for (const out of ['', 'not json', session({ structured_output: { drafts: [{ token: 'qafp9999999999zz', title: 't', body: 'b' }] } })]) {
      const w = setup({ autonomy: AUTO });
      w.planWith([bugStep()]);
      w.handlers.claude = () => ({ code: out ? 0 : 1, stdout: out, stderr: 'login expired' });
      const r = await w.run();
      assert.equal(r.code, EXIT.FAILED, out);
      assert.ok(w.names().includes('act.js'), out);
      const d = w.calls.find((c) => c.script === 'act.js').args[w.calls.find((c) => c.script === 'act.js').args.indexOf('--drafts-dir') + 1];
      assert.ok(!fs.existsSync(path.join(d, `${TOKEN}.json`)), out);
    }
  });

  test('a session that hit its cost cap ends the run as a budget stop: nothing is acted on, the spend is recorded', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]);
    w.handlers.claude = () => ({ code: 1, stdout: session({ subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 0.5, structured_output: undefined }), stderr: '' });
    const r = await w.run();
    assert.equal(r.code, EXIT.BUDGET);
    assert.equal(r.data.complete, false);
    assert.ok(!w.names().includes('act.js') && !w.names().includes('propose.js'));
    const rec = w.calls.at(-1).args;
    assert.equal(rec[rec.indexOf('--cost-usd') + 1], '0.5');
  });

  test('the spend a session reported is what is recorded against the run', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]);
    w.handlers.claude = () => ({ code: 0, stdout: session({ total_cost_usd: 0.07, num_turns: 3 }), stderr: '' });
    await w.run();
    const rec = w.calls.at(-1).args;
    assert.equal(rec[rec.indexOf('--cost-usd') + 1], '0.07');
    assert.equal(rec[rec.indexOf('--turns') + 1], '3');
  });

  test('the cost cap is the project\'s when it set one, and a small default when it did not: there is no uncapped session', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]);
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    await w.run();
    const a = w.calls.find((c) => c.script === 'claude').args;
    const cap = Number(a[a.indexOf('--max-budget-usd') + 1]);
    assert.ok(cap > 0 && cap <= 2);
  });
});

describe('launch: act, propose, publish, report', () => {
  const childFlags = (w, script) => w.calls.find((c) => c.script === script);

  test('act.js and propose.js are given the plan, the drafts, the config; and the tiers the run was asked for, in their environment', async () => {
    const w = setup({ autonomy: AUTO });
    const planFile = w.planWith([bugStep()]);
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    await w.run({ tierFlags: { fileBug: 'propose' }, env: { QA_TIERS: 'postResults=off' } });
    // fileBug=propose by flag, so nothing is auto: act is not run; propose is
    const p = childFlags(w, 'propose.js');
    assert.equal(p.args[p.args.indexOf('--plan') + 1], planFile);
    assert.deepEqual(p.args.slice(p.args.indexOf('--config'), p.args.indexOf('--config') + 2), ['--config', w.config]);
    assert.equal(p.env.QA_TIERS, 'postResults=off,fileBug=propose'.split(',').sort().join(','));
    assert.ok(!w.names().includes('act.js'));
  });

  test('act.js exit 3 (halted) ends the run as halted and nothing after it writes', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()], { heal: { status: 'healed', branch: 'qa/heal-x' } });
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    w.handlers['act.js'] = () => ({ code: 3, stdout: w.json({ halted: true }, false), stderr: '' });
    const r = await w.run();
    assert.equal(r.code, EXIT.HALTED);
    assert.ok(!w.names().includes('propose.js') && !w.names().includes('publish-heal.js'));
    assert.equal(w.names().at(-1), 'cli.js:budget-record');
  });

  test('a halt that appears between stages stops the next write: exit 3', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]);
    w.handlers.claude = () => { fs.writeFileSync(path.join(w.dir, '.qa-halt'), ''); return { code: 0, stdout: session(), stderr: '' }; };
    const r = await w.run();
    assert.equal(r.code, EXIT.HALTED);
    assert.ok(!w.names().includes('act.js') && !w.names().includes('propose.js'));
  });

  test('act.js exit 1 (a step failed) is recorded and the run goes on to propose and report, ending as a failed run; exit 2 is a harness error', async () => {
    const w = setup({ autonomy: { actions: { fileBug: 'auto', postResults: 'propose' } } }); // the bug is auto, the comment (both tiers: the stricter) is propose
    w.planWith([bugStep(), commentStep()]);
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    w.handlers['act.js'] = () => ({ code: 1, stdout: w.json({ failed: [{ code: 'FORBIDDEN' }] }, false), stderr: '' });
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED);
    assert.ok(w.names().includes('propose.js') && w.names().includes('report.js'));
    const v = setup({ autonomy: AUTO });
    v.planWith([commentStep()]);
    v.handlers['act.js'] = () => ({ code: 2, stdout: '', stderr: 'usage' });
    assert.equal((await v.run()).code, EXIT.HARNESS);
  });

  test('a kept heal is published at healTests=auto, with the branch it names; at propose, or when it did not heal, nothing is pushed', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([], { heal: { status: 'healed', branch: 'qa/heal-r1', commit: 'abc' } });
    await w.run();
    const p = childFlags(w, 'publish-heal.js');
    assert.deepEqual(p.args.slice(p.args.indexOf('--branch'), p.args.indexOf('--branch') + 2), ['--branch', 'qa/heal-r1']);
    assert.ok(w.names().indexOf('publish-heal.js') < w.names().indexOf('report.js'));
    for (const heal of [{ status: 'refused' }, { status: 'reverted', branch: 'qa/heal-r1' }, { status: 'nothing-to-heal' }]) {
      const v = setup({ autonomy: AUTO });
      v.planWith([], { heal });
      await v.run();
      assert.ok(!v.names().includes('publish-heal.js'), heal.status);
    }
    const q = setup({ autonomy: { actions: { healTests: 'propose' } } });
    q.planWith([], { heal: { status: 'healed', branch: 'qa/heal-r1' } });
    await q.run();
    assert.ok(!q.names().includes('publish-heal.js'));
  });

  test('a branch name from orchestrate that is not a heal branch is not passed to publish-heal.js at all', async () => {
    for (const branch of ['main', 'qa/x y', '--force', '$(id)', undefined, 42]) {
      const w = setup({ autonomy: AUTO });
      w.planWith([], { heal: { status: 'healed', branch } });
      await w.run();
      assert.ok(!w.names().includes('publish-heal.js'), String(branch));
    }
  });

  test('publish-heal.js refusing (exit 1) is recorded and the run goes on; exit 3 is halted', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([], { heal: { status: 'healed', branch: 'qa/heal-r1' } });
    w.handlers['publish-heal.js'] = () => ({ code: 1, stdout: w.json({ error: { code: 'NOT_A_HEAL' } }, false), stderr: '' });
    const r = await w.run();
    assert.ok(w.names().includes('report.js'));
    assert.ok(r.data.warnings.some((x) => /publish/i.test(x)));
    const v = setup({ autonomy: AUTO });
    v.planWith([], { heal: { status: 'healed', branch: 'qa/heal-r1' } });
    v.handlers['publish-heal.js'] = () => ({ code: 3, stdout: '', stderr: '' });
    assert.equal((await v.run()).code, EXIT.HALTED);
  });

  test('the summary goes to Slack only at postResults=auto with a webhook in the environment, and never in a halted or dry run', async () => {
    const hook = { QA_SLACK_WEBHOOK: 'https://hooks.slack.com/services/T/B/x' };
    const yes = setup({ autonomy: AUTO });
    await yes.run({ env: hook });
    assert.ok(childFlags(yes, 'report.js').args.includes('--slack-only-failures'));
    const no = setup({ autonomy: AUTO });
    await no.run();
    assert.ok(!childFlags(no, 'report.js').args.some((a) => /slack/.test(a)));
    const off = setup({ autonomy: { actions: { postResults: 'propose' } } });
    await off.run({ env: hook });
    assert.ok(!childFlags(off, 'report.js').args.some((a) => /slack/.test(a)));
    const dry = setup({ autonomy: AUTO });
    await dry.run({ env: hook, dryRun: true });
    assert.ok(!childFlags(dry, 'report.js').args.some((a) => /slack/.test(a)));
  });

  test('the webhook is not given to any child but report.js', async () => {
    const w = setup({ autonomy: AUTO });
    await w.run({ env: { QA_SLACK_WEBHOOK: 'https://hooks.slack.com/services/T/B/x' } });
    for (const c of w.calls) if (c.script !== 'report.js') assert.equal(c.env.QA_SLACK_WEBHOOK, undefined, c.script);
  });

  test('a launch never passes a bypass flag, --bare, or an allow-list to any child', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()], { heal: { status: 'healed', branch: 'qa/heal-r1' } });
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    await w.run();
    for (const c of w.calls) assert.ok(!c.args.some((a) => /^--(bare|dangerously-skip-permissions|allow-dangerously-skip-permissions|allowedTools|allowed-tools|max-turns)/.test(a)), c.script);
  });
});

describe('launch: what the review of this slice reproduced', () => {
  const halt = (w) => () => { fs.writeFileSync(path.join(w.dir, '.qa-halt'), ''); };
  const writes = ['claude', 'act.js', 'propose.js', 'publish-heal.js'];

  test('a halt that appears after any stage stops the next write, and the run ends as halted (exit 3)', async () => {
    // after orchestrate: no model session, no act
    let w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]); const o = w.handlers['orchestrate.js']; w.handlers['orchestrate.js'] = (c) => { const r = o(c); halt(w)(); return r; };
    assert.equal((await w.run()).code, EXIT.HALTED);
    assert.deepEqual(w.names().filter((n) => writes.includes(n)), []);
    // after act: no propose, no push
    w = setup({ autonomy: MIXED });
    w.planWith([bugStep(), commentStep()], { heal: { status: 'healed', branch: 'qa/heal-r1' } });
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    w.handlers['act.js'] = () => { halt(w)(); return { code: 0, stdout: w.json({}), stderr: '' }; };
    assert.equal((await w.run()).code, EXIT.HALTED);
    assert.deepEqual(w.names().filter((n) => ['propose.js', 'publish-heal.js'].includes(n)), []);
    // after propose: no push
    w = setup({ autonomy: MIXED });
    w.planWith([commentStep()], { heal: { status: 'healed', branch: 'qa/heal-r1' } });
    w.handlers['propose.js'] = () => { halt(w)(); return { code: 0, stdout: w.json({}), stderr: '' }; };
    assert.equal((await w.run()).code, EXIT.HALTED);
    assert.ok(!w.names().includes('publish-heal.js'));
    // after publish, before the report: no Slack, and the run is halted, not a pass
    w = setup({ autonomy: AUTO });
    w.planWith([], { heal: { status: 'healed', branch: 'qa/heal-r1' } });
    w.handlers['publish-heal.js'] = () => { halt(w)(); return { code: 0, stdout: w.json({}), stderr: '' }; };
    const r = await w.run({ env: { QA_SLACK_WEBHOOK: 'https://hooks.slack.com/services/T/B/x' } });
    assert.equal(r.code, EXIT.HALTED);
    assert.ok(!w.calls.find((c) => c.script === 'report.js').args.some((a) => /slack/.test(a)));
  });

  test('the run\'s own plan only: a plan for another run is not acted on', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()], {}, { planRunId: 'some-OTHER-run' });
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
    assert.ok(!w.names().includes('act.js') && !w.names().includes('claude'));
    assert.ok(r.data.warnings.some((x) => /not this run/.test(x)));
  });

  test('a draft left by an earlier run is not read as this run\'s, and a link where the drafts folder goes is not followed', async () => {
    const w = setup({ autonomy: AUTO });
    const plan = w.planWith([bugStep()]);
    const dir = path.join(path.dirname(plan), 'drafts');
    fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, TOKEN + '.json'), JSON.stringify({ title: 'stale', body: 'stale' }));
    w.handlers.claude = () => ({ code: 1, stdout: '', stderr: 'login expired' });
    let seen;
    w.handlers['act.js'] = (c) => { seen = fs.readdirSync(c.args[c.args.indexOf('--drafts-dir') + 1]); return { code: 0, stdout: w.json({}), stderr: '' }; };
    await w.run();
    assert.deepEqual(seen, []);
    // a symlink in its place: the folder is replaced, the target is untouched
    const v = setup({ autonomy: AUTO });
    const vplan = v.planWith([bugStep()]);
    const target = path.join(v.dir, 'elsewhere'); fs.mkdirSync(target); fs.writeFileSync(path.join(target, TOKEN + '.json'), 'keep');
    fs.symlinkSync(target, path.join(path.dirname(vplan), 'drafts'));
    v.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    await v.run();
    assert.equal(fs.readFileSync(path.join(target, TOKEN + '.json'), 'utf8'), 'keep');
    assert.ok(!fs.lstatSync(path.join(path.dirname(vplan), 'drafts')).isSymbolicLink());
  });

  test('a heal is published from the project orchestrate ran in (--cwd), and not after a budget stop', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([], { heal: { status: 'healed', branch: 'qa/heal-r1' } });
    await w.run({ runFlags: ['--cwd', '/the/real/project'] });
    const a = w.calls.find((c) => c.script === 'publish-heal.js').args;
    assert.equal(a[a.indexOf('--cwd') + 1], '/the/real/project');
    const e = setup({ autonomy: AUTO });
    e.planWith([], { heal: { status: 'healed', branch: 'qa/heal-r1' } }, { exit: 5 });
    assert.equal((await e.run()).code, EXIT.BUDGET);
    assert.ok(!e.names().includes('publish-heal.js'));
    const d = setup({ autonomy: AUTO });
    d.planWith([], { heal: { status: 'healed', branch: 'qa/..' } });
    await d.run();
    assert.ok(!d.names().includes('publish-heal.js'));
  });

  test('the model session gets a short environment: no tracker tokens, cloud keys or webhook; its login and the run\'s own settings stay', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]);
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    await w.run({ env: { GITHUB_TOKEN: 'g', JIRA_API_TOKEN: 'j', AWS_SECRET_ACCESS_KEY: 'a', QA_SLACK_WEBHOOK: 'https://hooks.slack.com/x', ANTHROPIC_API_KEY: 'k', HTTPS_PROXY: 'p' } });
    const e = w.calls.find((c) => c.script === 'claude').env;
    for (const k of ['GITHUB_TOKEN', 'JIRA_API_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'QA_SLACK_WEBHOOK']) assert.equal(e[k], undefined, k);
    assert.equal(e.ANTHROPIC_API_KEY, 'k'); assert.equal(e.HTTPS_PROXY, 'p'); assert.equal(e.QA_AUTONOMOUS, '1'); assert.ok(e.PATH);
    const c = setup({ autonomy: AUTO });
    c.planWith([bugStep()]);
    c.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    await c.run({ env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_SECRET_ACCESS_KEY: 'a', GITHUB_TOKEN: 'g' } });
    const be = c.calls.find((x) => x.script === 'claude').env;
    assert.equal(be.AWS_SECRET_ACCESS_KEY, 'a', 'a session told to use Bedrock needs its cloud login'); assert.equal(be.GITHUB_TOKEN, undefined);
  });

  test('the model session runs in the harness root even when the launcher was started elsewhere', async () => {
    const w = setup({ autonomy: AUTO });
    w.planWith([bugStep()]);
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    await w.run({ cwd: os.tmpdir() });
    assert.equal(w.calls.find((c) => c.script === 'claude').cwd, REPO);
    assert.equal(w.calls.find((c) => c.script === 'act.js').cwd, os.tmpdir());
  });

  test('a dry run is any plausible spelling of yes, and it only ever tightens', async () => {
    for (const v of ['1', 'true', 'TRUE', 'yes', 'on']) {
      const w = setup({ autonomy: AUTO });
      w.planWith([bugStep()]);
      w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
      await w.run({ env: { QA_DRY_RUN: v } });
      assert.ok(!w.names().includes('act.js'), v);
      assert.equal(w.calls.find((c) => c.script === 'propose.js').env.QA_DRY_RUN, '1', v);
    }
  });

  test('a relative plan path from orchestrate is read from the directory orchestrate ran in, not from where the launcher was started', async () => {
    const w = setup({ autonomy: AUTO });
    fs.mkdirSync(path.join(w.dir, 'project', 'qa-results'), { recursive: true });
    fs.writeFileSync(path.join(w.dir, 'project', 'qa-results', 'plan.json'), JSON.stringify({ ok: true, data: { runId: 'x', actions: [bugStep()], flaky: [], warnings: [] } }));
    w.handlers['orchestrate.js'] = (c) => {
      const p = JSON.parse(fs.readFileSync(path.join(w.dir, 'project', 'qa-results', 'plan.json'), 'utf8'));
      p.data.runId = c.env.QA_RUN_ID; fs.writeFileSync(path.join(w.dir, 'project', 'qa-results', 'plan.json'), JSON.stringify(p));
      return { code: 0, stdout: w.json({ status: 'triaged', files: { plan: 'qa-results/plan.json' } }), stderr: '' };
    };
    w.handlers.claude = () => ({ code: 0, stdout: session(), stderr: '' });
    const r = await w.run({ cwd: path.join(w.dir, 'project') });
    assert.ok(w.names().includes('claude') && w.names().includes('act.js'), JSON.stringify(r.data.warnings));
    const act = w.calls.find((c) => c.script === 'act.js').args;
    assert.equal(act[act.indexOf('--plan') + 1], path.join(w.dir, 'project', 'qa-results', 'plan.json'));
  });
});

describe('the summary on the ticket (docs/phase-6-design.md, Part A)', () => {
  const after = (args, flag) => args[args.indexOf(flag) + 1];
  const reportWritesComment = (w, then) => {
    w.handlers['report.js'] = (call) => {
      if (call.args.includes('--comment-out')) fs.writeFileSync(after(call.args, '--comment-out'), JSON.stringify({ id: after(call.args, '--ticket'), body: 'summary', idempotencyKey: 'k' }));
      if (then) then();
      return { code: 0, stdout: w.json({}), stderr: '' };
    };
  };
  const at = (tier) => setup({ autonomy: { actions: { postResults: tier } } });

  test('a ticket run at auto hands report.js\'s comment to act.js as a one-step plan, after the report, and removes the folder', async () => {
    const w = at('auto');
    reportWritesComment(w);
    let plan; let planPath;
    w.handlers['act.js'] = (call) => { planPath = after(call.args, '--plan'); plan = JSON.parse(fs.readFileSync(planPath, 'utf8')); return { code: 0, stdout: w.json({}), stderr: '' }; };
    const r = await w.run({ kind: 'ticket', id: '12' });
    assert.equal(r.code, EXIT.PASS, JSON.stringify(r.data));
    assert.deepEqual(plan.actions, [{ step: 'post-report', commentInput: { id: '12', body: 'summary', idempotencyKey: 'k' } }]);
    assert.equal(plan.ticket, '12');
    assert.ok(w.names().indexOf('report.js') < w.names().indexOf('act.js'));
    assert.equal(fs.existsSync(path.dirname(planPath)), false, 'the temporary folder is gone');
  });

  test('at propose it goes to propose.js; at off report.js is not even asked for a comment', async () => {
    const p = at('propose');
    reportWritesComment(p);
    await p.run({ kind: 'ticket', id: '12' });
    assert.ok(p.names().includes('propose.js') && !p.names().includes('act.js'));
    const off = at('off');
    reportWritesComment(off);
    await off.run({ kind: 'ticket', id: '12' });
    assert.ok(!off.calls.find((c) => c.script === 'report.js').args.includes('--comment-out'));
    assert.ok(!off.names().includes('act.js') && !off.names().includes('propose.js'));
  });

  test('only a ticket run has a ticket: a nightly or pull request run posts no comment', async () => {
    for (const over of [{ kind: 'nightly' }, { kind: 'pr', id: '7' }]) {
      const w = at('auto');
      reportWritesComment(w);
      await w.run(over);
      assert.ok(!w.calls.find((c) => c.script === 'report.js').args.includes('--comment-out'), over.kind);
      assert.ok(!w.names().includes('act.js'), over.kind);
    }
  });

  test('a run its wall clock stopped posts no comment', async () => {
    const w = at('auto');
    reportWritesComment(w);
    w.planWith([], {}, { exit: 5 });
    const r = await w.run({ kind: 'ticket', id: '12' });
    assert.equal(r.code, EXIT.BUDGET, JSON.stringify(r.data));
    assert.ok(!w.calls.find((c) => c.script === 'report.js').args.includes('--comment-out'));
  });

  test('a post act.js refused or skipped is said, though it exits 0; an unusable temporary folder does not change the exit code', async () => {
    const w = at('auto');
    reportWritesComment(w);
    w.handlers['act.js'] = () => ({ code: 0, stdout: w.json({ done: [], refused: [{ reason: 'no such ticket' }] }), stderr: '' });
    const r = await w.run({ kind: 'ticket', id: '12' });
    assert.equal(r.code, EXIT.PASS);
    assert.match(r.data.warnings.join('\n'), /not posted on the ticket .*no such ticket/);
    const t = at('auto');
    const before = process.env.TMPDIR;
    let n;
    try { process.env.TMPDIR = path.join(t.dir, 'missing'); n = await t.run({ kind: 'ticket', id: '12' }); } finally { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; }
    assert.equal(n.code, EXIT.PASS, JSON.stringify(n.data));
    assert.match(n.data.warnings.join('\n'), /not posted on the ticket/);
    assert.ok(t.names().includes('cli.js:budget-record'));
  });

  test('a tier tightened by environment variable reaches propose.js as a flag; a failed post says why', async () => {
    const p = at('auto');
    reportWritesComment(p);
    await p.run({ kind: 'ticket', id: '12', env: { QA_TIERS: 'postResults=propose' } });
    const args = p.calls.find((c) => c.script === 'propose.js').args;
    assert.ok(args.includes('postResults=propose'), args.join(' '));
    const f = at('auto');
    reportWritesComment(f);
    f.handlers['act.js'] = () => ({ code: 1, stdout: f.json({ done: [], failed: [{ message: '401 bad credentials' }] }, false), stderr: '' });
    const r = await f.run({ kind: 'ticket', id: '12' });
    assert.match(r.data.warnings.join('\n'), /401 bad credentials/);
  });

  test('a switch thrown while the report is written stops the post: exit 3', async () => {
    const w = at('auto');
    reportWritesComment(w, () => fs.writeFileSync(path.join(w.dir, '.qa-halt'), ''));
    const r = await w.run({ kind: 'ticket', id: '12' });
    assert.equal(r.code, EXIT.HALTED, JSON.stringify(r.data));
    assert.ok(!w.names().includes('act.js'));
  });

  test('a post that fails, or a report with no comment, is a warning: the exit code still describes the tests', async () => {
    const failed = at('auto');
    reportWritesComment(failed);
    failed.handlers['act.js'] = () => ({ code: 1, stdout: failed.json({}, false), stderr: '' });
    const r = await failed.run({ kind: 'ticket', id: '12' });
    assert.equal(r.code, EXIT.PASS);
    assert.match(r.data.warnings.join('\n'), /not posted on the ticket/);
    const none = at('auto');
    const n = await none.run({ kind: 'ticket', id: '12' });
    assert.equal(n.code, EXIT.PASS);
    assert.match(n.data.warnings.join('\n'), /no comment for the ticket/);
    assert.ok(!none.names().includes('act.js'));
  });
});
