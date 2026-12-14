'use strict';

// Phase 5, slice 3: what the launcher does about quarantine. It passes the run's kind and the base ref to the run (so a pull request run reads the list from the base), runs the
// policy stage after a completed nightly run (propose: a proposal; auto: apply.js then publish-heal.js), never at tier off, never without a triage.quarantine block, and treats a run
// that changed the list file as a harness error. Every child is a stub that records how it was run.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch, parseArgs, EXIT } = require('../../scripts/autonomy/launch');

const REPO = path.resolve(__dirname, '..', '..');
const base = (n) => path.basename(n);
const NOW = Date.parse('2026-12-14T02:00:00Z');

function setup({ tier = 'propose', quarantine = {}, ledger = true } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-qlaunch-'));
  const config = path.join(dir, 'qa-config.json');
  fs.writeFileSync(config, JSON.stringify({ ...(ledger ? { ledger: { dir: 'ledger' } } : {}), ...(quarantine === null ? {} : { triage: { quarantine } }), autonomy: { actions: { quarantine: tier } } }));
  const calls = [];
  const handlers = {};
  const json = (data, ok = true) => JSON.stringify({ ok, data });
  const exec = async (file, args, opts = {}) => {
    const script = base(file) === 'bash' || base(file) === 'node' ? base(args[0]) : base(file);
    const sub = script === 'cli.js' ? args[1] : null;
    const call = { script, sub, args, env: opts.env || {}, cwd: opts.cwd };
    calls.push(call);
    const h = handlers[sub ? `${script}:${sub}` : script];
    if (h) return h(call);
    if (script === 'preflight.sh') return { code: 0, stdout: 'ok', stderr: '' };
    if (script === 'cli.js' && sub === 'budget-check') return { code: 0, stdout: json({ ok: true, reasons: [], limits: {} }), stderr: '' };
    if (script === 'orchestrate.js') return { code: 0, stdout: json({ status: 'green', totals: { passed: 3, failed: 0 } }), stderr: '' };
    if (script === 'evaluate.js') return { code: 0, stdout: json({ status: 'evaluated', tier, changes: [], held: [] }), stderr: '' };
    return { code: 0, stdout: json({}), stderr: '' };
  };
  const names = () => calls.map((c) => (c.sub ? `${c.script}:${c.sub}` : c.script));
  const arg = (script, flag) => { const c = calls.find((x) => x.script === script); const i = c.args.indexOf(flag); return i < 0 ? undefined : c.args[i + 1]; };
  const run = (over = {}) => launch({ kind: 'nightly', repoRoot: REPO, configPath: config, cwd: dir, exec, now: () => NOW, ...over, env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: dir, ...(over.env || {}) } });
  const evaluates = (changes, t = tier) => { handlers['evaluate.js'] = () => ({ code: 0, stdout: json({ status: 'evaluated', tier: t, changes, held: [] }), stderr: '' }); };
  return { dir, config, calls, handlers, names, arg, run, json, evaluates, list: path.join(dir, 'qa-quarantine.json') };
}
const CHANGES = [{ change: 'add', spec: 'e2e/a.spec.ts', name: 'logs in', evidence: { runs: 20, flips: 8, rate: 0.4, window: 20 } }];
const KEPT = (w) => ({ code: 0, stdout: w.json({ status: 'kept', branch: 'qa/quarantine-auto-nightly-20261214T020000Z', commit: 'abc', base: 'origin/main', applied: CHANGES, skipped: [] }), stderr: '' });

describe('what a run is told about the list', () => {
  test('the run is told its kind, and the base ref when one was given', async () => {
    const w = setup();
    await w.run({ quarantineBase: 'origin/main' });
    assert.equal(w.arg('orchestrate.js', '--run-kind'), 'nightly');
    assert.equal(w.arg('orchestrate.js', '--quarantine-base'), 'origin/main');
    const p = setup();
    await p.run({ kind: 'pr', id: '42', quarantineBase: 'origin/develop' });
    assert.equal(p.arg('orchestrate.js', '--run-kind'), 'pr');
    assert.equal(p.arg('orchestrate.js', '--quarantine-base'), 'origin/develop');
    const none = setup();
    await none.run();
    assert.equal(none.arg('orchestrate.js', '--quarantine-base'), undefined);
  });

  test('a base that is not a plain ref name is a harness error and starts nothing', async () => {
    for (const bad of ['--output=x', 'a b', 'x..y', '$(id)', '']) {
      const w = setup();
      const r = await w.run({ quarantineBase: bad });
      assert.equal(r.code, EXIT.HARNESS, JSON.stringify(bad));
      assert.equal(w.calls.length, 0);
    }
  });

  test('the kind and the base are the launcher\'s: they cannot be passed with the run flags', () => {
    for (const f of ['--run-kind', '--quarantine-base']) assert.throws(() => parseArgs(['nightly', '--', f, 'x']), (e) => e.isUsage && e.message.includes(f), f);
    assert.throws(() => parseArgs(['nightly', '--', '--run-kind=pr']), (e) => e.isUsage);
  });
});

describe('the policy stage', () => {
  test('after a completed nightly run, before the report: at propose it evaluates and does nothing else', async () => {
    const w = setup();
    const r = await w.run({ quarantineBase: 'origin/main' });
    assert.equal(r.code, EXIT.PASS);
    const n = w.names();
    assert.ok(n.indexOf('orchestrate.js') < n.indexOf('evaluate.js') && n.indexOf('evaluate.js') < n.indexOf('report.js'), n.join(' '));
    assert.ok(!n.includes('apply.js') && !n.includes('publish-heal.js'));
    assert.equal(w.arg('evaluate.js', '--kind'), 'nightly');
    assert.equal(w.arg('evaluate.js', '--cwd'), w.dir);
    assert.equal(w.arg('evaluate.js', '--run-id'), r.data.runId);
    assert.equal(w.arg('evaluate.js', '--quarantine-base'), 'origin/main');
    assert.deepEqual(r.data.stages.map((s) => s.stage).filter((s) => s.startsWith('quarantine')), ['quarantine-evaluate']);
  });

  test('at auto with changes: apply.js, then publish-heal.js for the branch apply.js made', async () => {
    const w = setup({ tier: 'auto' });
    w.evaluates(CHANGES);
    w.handlers['apply.js'] = () => KEPT(w);
    await w.run();
    const n = w.names();
    assert.deepEqual(n.filter((x) => ['evaluate.js', 'apply.js', 'publish-heal.js'].includes(x)), ['evaluate.js', 'apply.js', 'publish-heal.js']);
    assert.equal(w.arg('publish-heal.js', '--branch'), 'qa/quarantine-auto-nightly-20261214T020000Z');
    assert.equal(w.arg('publish-heal.js', '--cwd'), w.dir);
    assert.ok(!w.calls.find((c) => c.script === 'publish-heal.js').args.includes('--approved'), 'the launcher never passes --approved');
  });

  test('apply.js is told the hash of the list the policy read, so it refuses a branch built on another list', async () => {
    const w = setup({ tier: 'auto' });
    const hash = 'ab'.repeat(32);
    w.handlers['evaluate.js'] = () => ({ code: 0, stdout: w.json({ status: 'evaluated', tier: 'auto', changes: CHANGES, held: [], listHash: hash }), stderr: '' });
    w.handlers['apply.js'] = () => KEPT(w);
    await w.run();
    assert.equal(w.arg('apply.js', '--expect-list-hash'), hash);
    const odd = setup({ tier: 'auto' });
    odd.handlers['evaluate.js'] = () => ({ code: 0, stdout: odd.json({ status: 'evaluated', tier: 'auto', changes: CHANGES, held: [], listHash: '--x' }), stderr: '' });
    odd.handlers['apply.js'] = () => KEPT(odd);
    await odd.run();
    assert.equal(odd.arg('apply.js', '--expect-list-hash'), undefined, 'a value that is not a hash is not passed on');
  });

  test('at auto with no change nothing is built or pushed', async () => {
    const w = setup({ tier: 'auto' });
    await w.run();
    assert.deepEqual(w.names().filter((x) => ['apply.js', 'publish-heal.js'].includes(x)), []);
  });

  test('at propose a change is not built even when there is one: that is for a person\'s approval', async () => {
    const w = setup();
    w.evaluates(CHANGES);
    await w.run();
    assert.deepEqual(w.names().filter((x) => ['apply.js', 'publish-heal.js'].includes(x)), []);
  });

  test('it does not run: at tier off, without a triage.quarantine block, for a ticket or a pull request, or after a run stopped by a budget', async () => {
    const off = setup({ tier: 'off' });
    await off.run();
    assert.ok(!off.names().includes('evaluate.js'));
    const none = setup({ quarantine: null });
    await none.run();
    assert.ok(!none.names().includes('evaluate.js'));
    for (const over of [{ kind: 'ticket', id: 'ABC-1' }, { kind: 'pr', id: '5' }]) {
      const w = setup();
      await w.run(over);
      assert.ok(!w.names().includes('evaluate.js'), over.kind);
    }
    const cut = setup();
    cut.handlers['orchestrate.js'] = () => ({ code: 5, stdout: cut.json({ status: 'green', totals: {} }), stderr: '' });
    await cut.run();
    assert.ok(!cut.names().includes('evaluate.js'));
  });

  test('a --tier flag or a dry run tightens it: off stops it, and a dry run is passed on', async () => {
    const off = setup({ tier: 'auto' });
    await off.run({ tierFlags: { quarantine: 'off' } });
    assert.ok(!off.names().includes('evaluate.js'));
    const dry = setup({ tier: 'auto' });
    await dry.run({ dryRun: true });
    assert.ok(dry.calls.find((c) => c.script === 'evaluate.js').args.includes('--dry-run'));
  });

  test('the kill switch ends it before the policy runs: exit 3, nothing evaluated', async () => {
    const w = setup();
    w.handlers['orchestrate.js'] = () => { fs.writeFileSync(path.join(w.dir, '.qa-halt'), ''); return { code: 0, stdout: w.json({ status: 'green', totals: {} }), stderr: '' }; };
    const r = await w.run();
    assert.equal(r.code, EXIT.HALTED);
    assert.ok(!w.names().includes('evaluate.js'));
  });

  test('a halt between apply.js and the push stops the push', async () => {
    const w = setup({ tier: 'auto' });
    w.evaluates(CHANGES);
    w.handlers['apply.js'] = () => { fs.writeFileSync(path.join(w.dir, '.qa-halt'), ''); return KEPT(w); };
    const r = await w.run();
    assert.equal(r.code, EXIT.HALTED);
    assert.ok(!w.names().includes('publish-heal.js'));
  });

  test('a policy that fails, or an apply.js that refuses, is a warning: the run\'s own result stands and nothing is pushed', async () => {
    const bad = setup();
    bad.handlers['evaluate.js'] = () => ({ code: 2, stdout: '', stderr: 'list not valid' });
    const a = await bad.run();
    assert.equal(a.code, EXIT.PASS);
    assert.ok(a.data.warnings.some((x) => /could not be run/.test(x)));
    const refused = setup({ tier: 'auto' });
    refused.evaluates(CHANGES);
    refused.handlers['apply.js'] = () => ({ code: 1, stdout: refused.json({}, false), stderr: '' });
    const b = await refused.run();
    assert.equal(b.code, EXIT.PASS);
    assert.ok(b.data.warnings.some((x) => /apply\.js refused/.test(x)));
    assert.ok(!refused.names().includes('publish-heal.js'));
  });

  test('a branch name apply.js printed that is not a plain qa/ name is never handed to a push', async () => {
    for (const branch of ['main', 'qa/../main', 'qa/x y', `qa/${'a'.repeat(120)}`, '--force']) {
      const w = setup({ tier: 'auto' });
      w.evaluates(CHANGES);
      w.handlers['apply.js'] = () => ({ code: 0, stdout: w.json({ status: 'kept', branch }), stderr: '' });
      await w.run();
      assert.ok(!w.names().includes('publish-heal.js'), branch);
    }
  });

  test('a refused publish leaves the change a local branch and the run\'s result unchanged', async () => {
    const w = setup({ tier: 'auto' });
    w.evaluates(CHANGES);
    w.handlers['apply.js'] = () => KEPT(w);
    w.handlers['publish-heal.js'] = () => ({ code: 1, stdout: w.json({}, false), stderr: '' });
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.ok(r.data.warnings.some((x) => /stays a local branch/.test(x)));
  });
});

describe('the list file is hashed, and a run that changed it is a harness error', () => {
  const edit = (w) => fs.writeFileSync(w.list, '{"version":1,"tests":[]}\n');

  test('changed by the run itself: nothing is evaluated or built, and the run is exit 2', async () => {
    const w = setup({ tier: 'auto' });
    w.handlers['orchestrate.js'] = () => { edit(w); return { code: 0, stdout: w.json({ status: 'green', totals: {} }), stderr: '' }; };
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
    assert.ok(!w.names().includes('evaluate.js'));
    assert.ok(r.data.warnings.some((x) => /qa-quarantine\.json.*changed/.test(x)));
    assert.ok(w.names().includes('report.js'), 'the summary is still written');
  });

  test('changed by a later stage (a stand-in for a tool that wrote it while the policy ran)', async () => {
    const w = setup({ tier: 'auto' });
    w.evaluates(CHANGES);
    w.handlers['apply.js'] = () => { edit(w); return { code: 1, stdout: w.json({}, false), stderr: '' }; };
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
  });

  test('a list that is deleted, or replaced by a link, is a change too', async () => {
    const gone = setup();
    edit(gone);
    gone.handlers['orchestrate.js'] = () => { fs.rmSync(gone.list); return { code: 0, stdout: gone.json({ status: 'green', totals: {} }), stderr: '' }; };
    assert.equal((await gone.run()).code, EXIT.HARNESS);
    const link = setup();
    edit(link);
    link.handlers['orchestrate.js'] = () => { fs.rmSync(link.list); fs.symlinkSync('elsewhere.json', link.list); return { code: 0, stdout: link.json({ status: 'green', totals: {} }), stderr: '' }; };
    assert.equal((await link.run()).code, EXIT.HARNESS);
  });

  test('an unchanged list, present or absent, is no finding', async () => {
    const present = setup();
    edit(present);
    assert.equal((await present.run()).code, EXIT.PASS);
    assert.equal((await setup().run()).code, EXIT.PASS);
  });

  test('without a triage.quarantine block the file is nobody\'s business: a change to it is not looked at', async () => {
    const w = setup({ quarantine: null });
    w.handlers['orchestrate.js'] = () => { edit(w); return { code: 0, stdout: w.json({ status: 'green', totals: {} }), stderr: '' }; };
    assert.equal((await w.run()).code, EXIT.PASS);
  });
});
