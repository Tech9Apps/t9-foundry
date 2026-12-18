'use strict';

// Phase 5, slice 6: the launcher's fourth kind, `explore`. What these tests hold: nothing runs unless the project turned the stage on; the browser is reached only through the launcher's own
// proxy, which is closed afterwards whatever happened; the model session gets the generated files and a clean environment; the model's answer is used only if the hook's log AGREES with the
// session's own count of tool calls (a hook that never loaded is a failed run, not a silent bypass); and a finding can only ever be PROPOSED, even at fileBug=auto. Child scripts (the ledger,
// propose.js) run for real; only the model CLI, preflight and the proxy are stand-ins.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch, parseArgs, EXIT, realExec } = require('../../scripts/autonomy/launch');
const { assertSafeExploreArgs } = require('../../scripts/explore/session');
const { stemOf, openLedger } = require('../../scripts/ledger/lib/ledger');

const REPO = path.resolve(__dirname, '..', '..');
const ORIGIN = 'http://localhost:4173';
const base = (n) => path.basename(n);
const argAfter = (args, flag) => args[args.indexOf(flag) + 1];

const assistant = (...blocks) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: blocks } });
const use = (id) => ({ type: 'tool_use', id, name: 'mcp__playwright__browser_snapshot', input: {} });
const finding = (over = {}) => ({
  kind: 'console-error', title: 'Cart page throws on load', url: `${ORIGIN}/Closet/cart`, steps: [`navigate to ${ORIGIN}/Closet/cart`],
  observed: 'The console shows a TypeError when the page loads.', evidence: { consoleErrors: ['TypeError: x is undefined'], failedRequests: [] }, ...over,
});

function setup({ config = {}, explore = {}, noExplore = false } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-xlaunch-'));
  const file = path.join(dir, 'qa-config.json');
  const doc = {
    ledger: { dir: 'ledger' },
    autonomy: { actions: { fileBug: 'auto' } },
    environments: { testEnvironmentBaseUrl: `${ORIGIN}/Closet/` },
    productionProtection: { prodUrlPatterns: ['://prod\\.example\\.com(/|:|$)'], mode: 'enforce' },
    ...(noExplore ? {} : { explore: { ...explore } }),
    ...config,
  };
  fs.writeFileSync(file, JSON.stringify(doc));
  const w = { dir, file, calls: [], cwdListings: [], claudeCalls: [], proxies: [], closed: 0, denied: [], handlers: {}, script: { tools: 2, findings: [finding()] } };
  const claude = (call) => {
    w.claudeCalls.push(call);
    const guardDir = path.join(path.dirname(argAfter(call.args, '--mcp-config')), 'guard');
    const s = w.script;
    const logged = s.guardPre === undefined ? s.tools : s.guardPre;
    const posted = s.guardPost === undefined ? logged : s.guardPost;
    const pages = s.guardPages === undefined ? posted : s.guardPages;
    w.cwdListings.push(fs.readdirSync(call.cwd));
    fs.writeFileSync(path.join(guardDir, 'guard.log'), Array.from({ length: logged }, () => `${JSON.stringify({ phase: 'pre', decision: 'allow' })}\n`).join('') + Array.from({ length: posted }, (_, i) => `${JSON.stringify({ phase: 'post', decision: 'ok', ...(i < pages ? { page: true } : {}) })}\n`).join('') + (s.torn ? '{"phase":"pre"\n' : ''));
    if (s.tripwire) fs.writeFileSync(path.join(guardDir, 'tripwire'), 'left the test environment');
    if (s.networkLog) fs.writeFileSync(path.join(guardDir, 'network-log'), ['read', ...(s.networkLog.seen || []).map((h) => `seen ${h}`), ...(s.networkLog.blocked || []).map((h) => `blocked ${h}`), ...(s.networkLog.nav ? ['nav'] : []), ...(s.networkLog.truncated ? ['truncated'] : [])].join('\n') + '\n');
    const lines = [JSON.stringify({ type: 'system', subtype: 'init' }), ...(s.tools ? [assistant(...Array.from({ length: s.tools }, (_, i) => use(`t${i}`)))] : []),
      ...(s.refusedAnswers ? [assistant(...Array.from({ length: s.refusedAnswers }, (_, i) => ({ type: 'tool_use', id: `r${i}`, name: 'StructuredOutput', input: {} }))), JSON.stringify({ type: 'user', message: { content: Array.from({ length: s.refusedAnswers }, (_, i) => ({ type: 'tool_result', tool_use_id: `r${i}`, is_error: true, content: '<tool_use_error>InputValidationError: could not be parsed as JSON</tool_use_error>' })) } })] : []),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.07, num_turns: 3, structured_output: { findings: s.findings }, ...(s.result || {}) })];
    return { code: s.code === undefined ? 0 : s.code, stdout: `${lines.join('\n')}\n`, stderr: '' };
  };
  w.exec = async (file2, args, opts = {}) => {
    const name = base(file2);
    const script = name === 'bash' || name === 'node' ? base(args[0]) : name;
    w.calls.push({ file: file2, script, args, env: opts.env || {}, cwd: opts.cwd, input: opts.input, group: opts.group });
    if (w.handlers[script]) return w.handlers[script](w.calls[w.calls.length - 1]);
    if (script === 'preflight.sh') return { code: 0, stdout: 'ok', stderr: '' };
    if (name === 'claude') return claude(w.calls[w.calls.length - 1]);
    if (name === 'node') return realExec(file2, args, opts);
    return { code: 0, stdout: '{}', stderr: '' };
  };
  w.startProxy = async ({ allow }) => { w.proxies.push(allow); return { port: 45555, address: '127.0.0.1', denied: w.denied, close: async () => { w.closed += 1; } }; };
  w.names = () => w.calls.map((c) => c.script);
  w.run = (over = {}) => launch({
    kind: 'explore', env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: dir, ...(over.env || {}) }, repoRoot: REPO, cwd: dir, configPath: file, exec: w.exec, startProxy: w.startProxy,
    now: () => Date.parse('2026-12-14T06:00:00Z'), ...over, env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: dir, ...(over.env || {}) },
  });
  w.runId = 'auto-explore-20261214T060000Z';
  w.proposals = () => { const d = path.join(dir, 'ledger', 'proposals', stemOf(w.runId)); try { return fs.readdirSync(d).map((f) => JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))); } catch { return []; } };
  w.plan = () => JSON.parse(fs.readFileSync(path.join(dir, 'qa-results', 'explore', w.runId, 'plan.json'), 'utf8')).data;
  return w;
}

describe('launch explore: the run is in the ledger like any other', () => {
  const eventsOf = (w) => openLedger({ dir: path.join(w.dir, 'ledger') }).readRun(w.runId).events;
  test('a start, an end and the spend: so budget-record and report.js find the run, and the spend counts toward the budget', async () => {
    const w = setup();
    const r = await w.run();
    assert.deepEqual(r.data.warnings.filter((x) => /report|budget-record|ledger/.test(x)), [], JSON.stringify(r.data.warnings));
    const ev = eventsOf(w);
    assert.deepEqual(ev.filter((e) => ['run.start', 'run.end', 'budget'].includes(e.type)).map((e) => e.type), ['run.start', 'run.end', 'budget']);
    assert.equal(ev.find((e) => e.type === 'run.start').framework, 'explore', 'report.js reads this to say what kind of run it was');
    const end = ev.find((e) => e.type === 'run.end');
    assert.deepEqual([end.exit, end.complete], [0, true], 'findings are proposals: the run itself worked (the launcher still exits 1 so CI shows it)');
    assert.equal(r.code, EXIT.FAILED);
    assert.equal(ev.find((e) => e.type === 'budget').costUsd, 0.07);
  });
  test('a run whose proof failed ends as not complete, with the spend recorded all the same', async () => {
    const w = setup();
    w.script.tools = 0;
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
    const ev = eventsOf(w);
    const end = ev.find((e) => e.type === 'run.end');
    assert.deepEqual([end.exit, end.complete], [2, false]);
    assert.equal(ev.find((e) => e.type === 'budget').costUsd, 0.07);
  });
});

describe('launch explore: arguments', () => {
  test('explore takes no id and no flags for orchestrate.js (there is no test run)', () => {
    assert.deepEqual(parseArgs(['explore']), { kind: 'explore', id: undefined, runFlags: [] });
    for (const bad of [['explore', '5'], ['explore', 'x'], ['explore', '--', '--framework', 'node']]) assert.throws(() => parseArgs(bad), (e) => e.isUsage, JSON.stringify(bad));
  });
});

describe('launch explore: when it does not run', () => {
  test('with no `explore` block nothing runs: no preflight, no proxy, no model, exit 0 with a warning that says why', async () => {
    const w = setup({ noExplore: true });
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.equal(w.calls.length, 0);
    assert.equal(w.proxies.length, 0);
    assert.match(r.data.warnings.join(' '), /explore/i);
  });

  test('the kill switch, found when the stage is about to start the session, ends the run: exit 3, no proxy left open, no model', async () => {
    const w = setup();
    w.handlers['preflight.sh'] = () => { fs.writeFileSync(path.join(w.dir, '.qa-halt'), ''); return { code: 0, stdout: 'ok', stderr: '' }; };
    const r = await w.run();
    assert.equal(r.code, EXIT.HALTED);
    assert.equal(w.claudeCalls.length, 0);
    assert.equal(w.closed, w.proxies.length);
  });

  test('an invalid explore block, interact without disposableData, is exit 2 and starts nothing', async () => {
    const w = setup({ explore: { mode: 'interact' } });
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
    assert.match(r.data.error, /disposableData/);
    assert.equal(w.claudeCalls.length, 0);
  });

  for (const [name, config, re] of [
    ['no test environment URL', { environments: {} }, /testEnvironmentBaseUrl/],
    ['a test environment URL that is not http(s)', { environments: { testEnvironmentBaseUrl: 'file:///etc/passwd' } }, /testEnvironmentBaseUrl/],
    ['a test environment URL that matches a production pattern', { environments: { testEnvironmentBaseUrl: 'http://prod.example.com/' } }, /production/i],
  ]) {
    test(`${name} is exit 2: the session never starts`, async () => {
      const w = setup({ config });
      const r = await w.run();
      assert.equal(r.code, EXIT.HARNESS);
      assert.match(r.data.error, re);
      assert.equal(w.claudeCalls.length, 0);
      assert.equal(w.proxies.length, 0);
    });
  }

  test('a storage state inside the repository is exit 2 (it is a credential and must not be reachable from a checkout); a missing one is too', async () => {
    const w = setup();
    const doc = JSON.parse(fs.readFileSync(w.file, 'utf8'));
    doc.explore = { storageStatePath: path.join(w.dir, 'state.json') };
    fs.writeFileSync(w.file, JSON.stringify(doc));
    fs.writeFileSync(path.join(w.dir, 'state.json'), '{}');
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
    assert.match(r.data.error, /repository|inside/i);
    assert.equal(w.claudeCalls.length, 0);
    const missing = setup({ explore: { storageStatePath: '/nonexistent/qa-state.json' } });
    const r2 = await missing.run();
    assert.equal(r2.code, EXIT.HARNESS);
    assert.match(r2.data.error, /storage/i);
  });
});

describe('launch explore: the session', () => {
  test('a clean run with one finding: the browser is behind the proxy for the test origin only, and the proxy is closed', async () => {
    const w = setup();
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data));
    assert.deepEqual(w.proxies, [[{ host: 'localhost', port: 4173 }]]);
    assert.equal(w.closed, 1);
    const mcp = JSON.parse(fs.readFileSync(argAfter(w.claudeCalls[0].args, '--mcp-config'), 'utf8'));
    const args = mcp.mcpServers.playwright.args;
    assert.equal(argAfter(args, '--proxy-server'), 'http://127.0.0.1:45555');
    assert.equal(argAfter(args, '--proxy-bypass'), '<-loopback>');
    assert.equal(argAfter(args, '--allowed-origins'), ORIGIN);
  });

  test('the browser is also told not to use UDP outside the proxy (WebRTC would be a way round an HTTP proxy), through a config file the launcher writes', async () => {
    const w = setup();
    await w.run();
    const mcpFile = argAfter(w.claudeCalls[0].args, '--mcp-config');
    const args = JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers.playwright.args;
    const cfgFile = argAfter(args, '--config');
    assert.equal(cfgFile, path.join(path.dirname(mcpFile), 'browser.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')), { browser: { launchOptions: { args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] } } });
    assert.equal(fs.statSync(cfgFile).mode & 0o077, 0);
  });

  test('the model is started once, with a command line that passes the exploratory assertion: no tools of its own, the generated files, only the observe tools', async () => {
    const w = setup();
    await w.run();
    assert.equal(w.claudeCalls.length, 1, 'one session: the words of a finding are written by code, not by a second session');
    const { args } = w.claudeCalls[0];
    assertSafeExploreArgs(args, { server: 'playwright' });
    const tools = args[args.length - 1].split(',');
    assert.ok(tools.includes('mcp__playwright__browser_navigate') && tools.includes('mcp__playwright__browser_snapshot'));
    assert.ok(!tools.some((t) => /click|type|hover|evaluate|run_code|file_upload/.test(t)), 'observe mode: nothing that acts');
    const settings = JSON.parse(fs.readFileSync(argAfter(args, '--settings'), 'utf8'));
    assert.ok(settings.hooks.PreToolUse && settings.hooks.PostToolUse);
    assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /QA_EXPLORE=1/);
    assert.equal(argAfter(args, '--max-budget-usd'), '1', 'the launcher default when the budget sets no cost cap');
  });

  test('interact mode (with disposableData) adds the interact tools, and still only the browser server\'s', async () => {
    const w = setup({ explore: { mode: 'interact', disposableData: true } });
    await w.run();
    const tools = w.claudeCalls[0].args[w.claudeCalls[0].args.length - 1].split(',');
    assert.ok(tools.includes('mcp__playwright__browser_click'));
    assert.ok(tools.every((t) => /^mcp__playwright__browser_/.test(t)));
  });

  test('the session runs in an empty folder of its own (no project settings or memory to load), with an environment that holds no tracker token, webhook or cloud key', async () => {
    const w = setup();
    await w.run({ env: { QA_TRACKER_TOKEN: 't', GH_TOKEN: 'g', QA_SLACK_WEBHOOK: 'https://hooks.slack.com/x', AWS_SECRET_ACCESS_KEY: 'a', ANTHROPIC_API_KEY: 'k' } });
    const c = w.claudeCalls[0];
    assert.ok(!path.resolve(c.cwd).startsWith(`${w.dir}${path.sep}`), 'outside the project: its settings, memory and git root are not the session\'s');
    assert.deepEqual(w.cwdListings[0], [], 'empty when the session started');
    assert.equal(fs.existsSync(c.cwd), false, 'and removed afterwards');
    assert.equal(c.group, true, 'in its own process group, so a timeout can take the browser down with it');
    for (const k of ['QA_TRACKER_TOKEN', 'GH_TOKEN', 'QA_SLACK_WEBHOOK', 'AWS_SECRET_ACCESS_KEY']) assert.equal(c.env[k], undefined, k);
    assert.equal(c.env.ANTHROPIC_API_KEY, 'k');
    assert.equal(c.env.QA_AUTONOMOUS, '1');
    assert.equal(c.env.QA_RUN_ID, w.runId);
    assert.match(c.input, /Closet/);
  });

  test('the state folder is private: the files the launcher wrote are readable by their owner only', async () => {
    const w = setup();
    await w.run();
    const run = path.join(w.dir, 'qa-results', 'explore', w.runId);
    for (const f of ['mcp.json', 'settings.json']) assert.equal(fs.statSync(path.join(run, f)).mode & 0o077, 0, f);
    assert.equal(fs.statSync(path.join(run, 'guard')).mode & 0o077, 0);
  });
});

describe('launch explore: what comes of the answer', () => {
  test('a finding becomes one proposal even at fileBug=auto: act.js is never run, the plan step is marked exploratory, and the proposal is for a person to approve', async () => {
    const w = setup();
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED);
    assert.ok(!w.names().includes('act.js'));
    assert.ok(w.names().includes('propose.js'));
    assert.equal(w.plan().actions[0].origin, 'exploratory');
    const [p] = w.proposals();
    assert.equal(w.proposals().length, 1);
    assert.equal(p.status, 'pending');
    assert.equal(p.op, 'create-bug');
    assert.match(p.input.title, /^\[exploratory\]/);
    assert.ok(!w.names().includes('orchestrate.js'), 'there is no test run in an exploratory run');
  });

  test('the spend is recorded: the session\'s cost and turns reach the ledger', async () => {
    const w = setup();
    await w.run();
    const rec = w.calls.find((c) => c.script === 'cli.js' && c.args[1] === 'budget-record');
    assert.ok(rec.args.includes('--cost-usd') && rec.args.includes('0.07'));
    assert.ok(rec.args.includes('--turns') && rec.args.includes('3'));
  });

  test('no findings is exit 0, with nothing proposed and no propose.js run', async () => {
    const w = setup();
    w.script.findings = [];
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.ok(!w.names().includes('propose.js'));
    assert.deepEqual(w.proposals(), []);
  });

  test('a finding that fails the checks (another origin) is dropped, with a warning that carries none of its text', async () => {
    const w = setup();
    w.script.findings = [finding({ url: 'http://evil.test/x', title: 'SENTINEL-TITLE' })];
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.deepEqual(w.proposals(), []);
    assert.ok(r.data.warnings.some((m) => /dropped/i.test(m)));
    assert.ok(!JSON.stringify(r.data).includes('SENTINEL-TITLE'));
  });

  test('a request the proxy refused is a finding even when the model reported nothing, when the page\'s own network log shows it', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: ['localhost:4173', 'api.prod.example.com:443'] };
    w.denied.push({ target: 'api.prod.example.com:443', why: 'off-origin request', at: 'x' });
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED);
    assert.equal(w.proposals().length, 1);
    assert.match(w.proposals()[0].input.title, /api\.prod\.example\.com:443/);
  });

  // Found by the first live runs: Chromium's own background requests (autofill, updates, connectivity checks) reach the proxy and were proposed as "the app requested another host".
  test('a refusal the page\'s network log does not show is not a finding: it is named in a warning and in findings.json, and the run is clean', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: ['localhost:4173'] };
    w.denied.push({ target: 'clients2.google.com:80', why: 'off-origin request', at: 'x' }, { target: 'www.gstatic.com:443', why: 'off-origin request', at: 'x' }, { target: 'www.gstatic.com:443', why: 'off-origin request', at: 'x' });
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.equal(w.proposals().length, 0);
    const warning = r.data.warnings.find((m) => /network log/i.test(m));
    assert.ok(warning, JSON.stringify(r.data.warnings));
    assert.match(warning, /clients2\.google\.com:80/);
    assert.match(warning, /www\.gstatic\.com:443/);
    const f = JSON.parse(fs.readFileSync(path.join(path.dirname(argAfter(w.claudeCalls[0].args, '--mcp-config')), 'findings.json'), 'utf8'));
    assert.deepEqual(f.refusedUnattributed.sort(), ['clients2.google.com:80', 'www.gstatic.com:443']);
    assert.deepEqual(f.refused, []);
  });

  test('with no network log at all (the session never read it), every refusal is unattributed: named, not silently dropped and not proposed', async () => {
    const w = setup();
    w.script.findings = [];
    w.denied.push({ target: 'api.prod.example.com:443', why: 'off-origin request', at: 'x' });
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.equal(w.proposals().length, 0);
    assert.ok(r.data.warnings.some((m) => /network log/i.test(m) && /api\.prod\.example\.com:443/.test(m)));
  });

  test('of two refusals only the one in the page\'s log is proposed, and host case does not matter', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: ['API.Prod.Example.com:443'] };
    w.denied.push({ target: 'api.prod.example.com:443', why: 'off-origin request', at: 'x' }, { target: 'www.google.com:443', why: 'off-origin request', at: 'x' });
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED);
    assert.equal(w.proposals().length, 1);
    assert.match(w.proposals()[0].input.title, /api\.prod\.example\.com:443/);
    assert.ok(r.data.warnings.some((m) => /network log/i.test(m) && /www\.google\.com:443/.test(m)));
  });

  test('a refusal that is not attributed never hides what the model itself reported', async () => {
    const w = setup();
    w.denied.push({ target: 'www.google.com:443', why: 'off-origin request', at: 'x' });
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED);
    assert.equal(w.proposals().length, 1);
    assert.match(w.proposals()[0].input.title, /Cart page throws/);
  });
});

describe('launch explore: the page\'s own requests to other hosts, from its network log', () => {
  // Found live: the page's off-origin requests are blocked by the browser server's origin setting (net::ERR_BLOCKED_BY_CLIENT) before the proxy sees them, so the proxy's list never held them.
  const blockedHost = 'probe.example.org:443';

  test('a host the page\'s log shows as blocked is proposed as an off-origin request, written by code, though the proxy refused nothing and the model reported nothing', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: ['localhost:4173', blockedHost], blocked: [blockedHost] };
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED);
    assert.equal(w.proposals().length, 1);
    assert.match(w.proposals()[0].input.title, /probe\.example\.org:443/);
    assert.equal(w.proposals()[0].origin, 'exploratory');
  });

  test('a host both blocked in the page\'s log and refused by the proxy is one proposal', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: [blockedHost], blocked: [blockedHost] };
    w.denied.push({ target: blockedHost, why: 'off-origin request', at: 'x' });
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED);
    assert.equal(w.proposals().length, 1);
  });

  test('a session that never read the page\'s network log says so in a warning: what the page asked for may be missing from the findings', async () => {
    const w = setup();
    w.script.findings = [];
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.ok(r.data.warnings.some((m) => /did not read the page's network log/i.test(m)), JSON.stringify(r.data.warnings));
  });

  test('one that read it, and found nothing blocked, has no such warning', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: ['localhost:4173'] };
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.ok(!r.data.warnings.some((m) => /did not read the page's network log/i.test(m)));
  });

  test('findings.json names what was blocked', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: [blockedHost], blocked: [blockedHost] };
    await w.run();
    const f = JSON.parse(fs.readFileSync(path.join(path.dirname(argAfter(w.claudeCalls[0].args, '--mcp-config')), 'findings.json'), 'utf8'));
    assert.deepEqual(f.refused, [blockedHost]);
  });
});

describe('launch explore: an answer the CLI turned down before any hook ran', () => {
  test('a StructuredOutput call the CLI refused (and then retried) does not fail the count proof', async () => {
    const w = setup();
    w.script = { ...w.script, refusedAnswers: 1 };
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED, JSON.stringify(r.data));
    assert.equal(r.data.error, undefined);
    assert.equal(w.plan().actions.length, 1, 'the finding was proposed');
  });

  test('but a missing hook decision for any other call still does', async () => {
    const w = setup();
    w.script = { ...w.script, refusedAnswers: 1, tools: 3, guardPre: 2 };
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
  });
});

describe('launch explore: the session\'s calls are kept for the person who has to find out what went wrong', () => {
  test('session-tools.json in the run folder lists the calls in order, names only', async () => {
    const w = setup();
    const r = await w.run();
    assert.equal(r.code, EXIT.FAILED);
    const dir = path.dirname(argAfter(w.claudeCalls[0].args, '--mcp-config'));
    const calls = JSON.parse(fs.readFileSync(path.join(dir, 'session-tools.json'), 'utf8'));
    assert.deepEqual(calls.map((c) => c.name), ['mcp__playwright__browser_snapshot', 'mcp__playwright__browser_snapshot']);
    assert.equal(fs.statSync(path.join(dir, 'session-tools.json')).mode & 0o077, 0);
  });

  test('a count mismatch fails the run with the calls named in the error', async () => {
    const w = setup();
    w.script = { ...w.script, tools: 3, guardPre: 2 };
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
    assert.match(r.data.error, /browser_snapshot/);
  });
});

describe('launch explore: what a run says when its network log cannot be trusted to be whole', () => {
  test('a page loaded or acted on after the last read of the log: a warning, because what came later was not seen', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: ['localhost:4173'], nav: true };
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.ok(r.data.warnings.some((m) => /after it (last )?read the page's network log/i.test(m)), JSON.stringify(r.data.warnings));
  });

  test('a log longer than the hook records: a warning, because some hosts may be missing', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: ['localhost:4173'], truncated: true };
    const r = await w.run();
    assert.ok(r.data.warnings.some((m) => /more requests than the run records|longer than/i.test(m)), JSON.stringify(r.data.warnings));
  });

  test('a refusal with no host and port in it (a malformed CONNECT, an Upgrade) is counted in a warning and in findings.json, not dropped without a trace', async () => {
    const w = setup();
    w.script.findings = [];
    w.script.networkLog = { seen: ['localhost:4173'] };
    w.denied.push({ target: '(not absolute)', why: 'x', at: 'x' }, { target: '(unknown)', why: 'upgrade', at: 'x' }, { target: 'not a host:port', why: 'x', at: 'x' }, { target: 'www.gstatic.com:443', why: 'x', at: 'x' });
    const r = await w.run();
    assert.equal(r.code, EXIT.PASS);
    assert.ok(r.data.warnings.some((m) => /3 refusal\(s\) .*no host and port/i.test(m)), JSON.stringify(r.data.warnings));
    assert.ok(!r.data.warnings.some((m) => m.includes('(not absolute)') || m.includes('not a host:port')), 'the raw text is not repeated');
    const f = JSON.parse(fs.readFileSync(path.join(path.dirname(argAfter(w.claudeCalls[0].args, '--mcp-config')), 'findings.json'), 'utf8'));
    assert.equal(f.refusedUnparsed, 3);
  });
});

describe('launch explore: a run whose proof does not hold is a harness error and its findings are thrown away', () => {
  const cases = [
    ['the hook decided fewer calls than the session made (it may not have loaded)', { tools: 3, guardPre: 1 }, /3.*1|1.*3/],
    ['the hook logged calls the session did not count', { tools: 1, guardPre: 4 }, /1.*4|4.*1/],
    ['the guard log has a torn line', { tools: 2, torn: true }, /unreadable|torn/i],
    ['the tripwire was tripped: a page was off the origin', { tools: 2, tripwire: true }, /left the test environment|tripwire/i],
    ['the session\'s stream has no result', { tools: 1, result: null }, /result|stream/i],
    ['the session made no tool calls (a browser that never started looks like a site with nothing wrong)', { tools: 0 }, /no tool calls/],
    ['no call completed: the hook saw no response', { tools: 2, guardPost: 0 }, /completed|response/],
    ['no response was a page on the test environment (the site was down, or the browser could not start)', { tools: 2, guardPages: 0 }, /page on the test environment/],
    ['the answer is prose, not a findings document', { tools: 1, result: { structured_output: undefined, result: 'I found a broken login page.' } }, /findings document|answer/i],
    ['the answer is an array', { tools: 1, result: { structured_output: [] } }, /findings document|answer/i],
    ['the answer is an empty object', { tools: 1, result: { structured_output: {} } }, /findings document|answer/i],
    ['the answer\'s findings are not a list', { tools: 1, result: { structured_output: { findings: 'x' } } }, /findings document|answer/i],
  ];
  for (const [name, script, re] of cases) {
    test(`${name}: exit 2, nothing proposed, the proxy closed`, async () => {
      const w = setup();
      Object.assign(w.script, script);
      if (script.result === null) w.handlers.claude = () => ({ code: 0, stdout: `${assistant(use('a'))}\n`, stderr: '' });
      const r = await w.run();
      assert.equal(r.code, EXIT.HARNESS, JSON.stringify(r.data));
      assert.match(`${r.data.error} ${r.data.warnings.join(' ')}`, re);
      assert.deepEqual(w.proposals(), []);
      assert.ok(!w.names().includes('propose.js'));
      assert.equal(w.closed, 1);
      assert.equal(r.data.complete, false);
    });
  }

  test('a session that fails (is_error) is a harness error, not "nothing found"', async () => {
    const w = setup();
    w.script.result = { is_error: true, result: 'the session failed' };
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
    assert.deepEqual(w.proposals(), []);
  });

  test('a session stopped at its cost cap is exit 5, complete: false, with nothing proposed', async () => {
    const w = setup();
    w.script.result = { subtype: 'error_max_budget_usd', is_error: true };
    const r = await w.run();
    assert.equal(r.code, EXIT.BUDGET);
    assert.equal(r.data.complete, false);
    assert.deepEqual(w.proposals(), []);
  });

  test('a session that timed out (the launcher kills it) is a harness error, with the proxy closed', async () => {
    const w = setup();
    w.handlers.claude = () => ({ code: 124, stdout: `${assistant(use('a'))}\n`, stderr: '' });
    const r = await w.run();
    assert.equal(r.code, EXIT.HARNESS);
    assert.equal(w.closed, 1);
  });
});

describe('realExec: a session started in its own process group is taken down whole on a timeout', () => {
  test('with group: true the grandchildren die with the child; the pid of one is printed first so the test can look', async () => {
    const r = await realExec('bash', ['-c', 'sleep 30 & echo $!; wait'], { env: { PATH: process.env.PATH }, cwd: os.tmpdir(), timeoutMs: 400, group: true });
    assert.equal(r.code, 124);
    const pid = Number(String(r.stdout).trim().split('\n')[0]);
    assert.ok(Number.isInteger(pid) && pid > 1);
    await new Promise((res) => setTimeout(res, 300));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    if (alive) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    assert.equal(alive, false, 'the grandchild outlived the timeout');
  });
});
