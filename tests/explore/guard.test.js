'use strict';

// Phase 5, slice 5 (docs/phase-5-design.md, "The guard: the browser first, a hook second"): the PreToolUse and PostToolUse hooks of the exploratory session. Synthetic hook
// payloads for each browser tool against the real decision code, with a real state directory. Fail closed: anything the hook cannot read or check is a denial.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const guard = require('../../hooks/lib/explore-guard');
const { world, TOOL } = require('./world');

const pre = (w, tool, input = {}, extra = {}) => guard.decidePre({ payload: { tool_name: tool, tool_input: input }, configPath: w.configPath, dir: w.dir, env: {}, ...extra });
const post = (w, tool, response, input = {}) => guard.decidePost({ payload: { tool_name: tool, tool_input: input, tool_response: response }, configPath: w.configPath, dir: w.dir });
const NAV = TOOL('browser_navigate');
const verdict = (r) => [r.decision, r.code];

describe('what it cannot read, it refuses', () => {
  test('a payload that is empty, not JSON, not an object or without a tool name', () => {
    const w = world();
    for (const payload of [undefined, null, '', 'not json', [], 5, {}, { tool_name: '' }, { tool_name: 5 }]) {
      assert.deepEqual(verdict(guard.decidePre({ payload, configPath: w.configPath, dir: w.dir, env: {} })), ['deny', 'BAD_INPUT'], JSON.stringify(payload));
    }
  });

  test('a missing, unreadable or unusable config, and a state directory that is not there', () => {
    assert.deepEqual(verdict(pre(world({ noConfig: true }), TOOL('browser_snapshot'))), ['deny', 'CONFIG']);
    const bad = world(); bad.write('{not json');
    assert.deepEqual(verdict(pre(bad, TOOL('browser_snapshot'))), ['deny', 'CONFIG']);
    const noBase = world({ config: { environments: {} } });
    assert.deepEqual(verdict(pre(noBase, TOOL('browser_snapshot'))), ['deny', 'CONFIG']);
    const noBlock = world(); const d = JSON.parse(fs.readFileSync(noBlock.configPath, 'utf8')); delete d.explore; noBlock.write(d);
    assert.deepEqual(verdict(pre(noBlock, TOOL('browser_snapshot'))), ['deny', 'CONFIG']);
    const w = world();
    assert.deepEqual(verdict(guard.decidePre({ payload: { tool_name: TOOL('browser_snapshot'), tool_input: {} }, configPath: w.configPath, dir: path.join(w.root, 'nope'), env: {} })), ['deny', 'NO_STATE']);
    assert.deepEqual(verdict(guard.decidePre({ payload: { tool_name: TOOL('browser_snapshot'), tool_input: {} }, configPath: w.configPath, dir: undefined, env: {} })), ['deny', 'NO_STATE']);
  });

  test('interact mode without disposableData is refused by the hook too, not only by the validator', () => {
    const w = world({ explore: { mode: 'interact' } });
    assert.deepEqual(verdict(pre(w, TOOL('browser_snapshot'))), ['deny', 'CONFIG']);
  });
});

describe('the tool allowlist', () => {
  test('observe mode allows the looking tools, and only those', () => {
    const w = world();
    for (const t of ['browser_snapshot', 'browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_network_request', 'browser_navigate_back', 'browser_wait_for']) assert.deepEqual(verdict(pre(w, TOOL(t))), ['allow', undefined], t);
  });

  test('everything else is denied: no click, typing, script, upload, tabs, key press, other server, built-in tool or unknown name', () => {
    const w = world();
    for (const t of ['browser_click', 'browser_type', 'browser_evaluate', 'browser_run_code_unsafe', 'browser_file_upload', 'browser_tabs', 'browser_press_key', 'browser_fill_form', 'browser_select_option', 'browser_cookie_set', 'browser_route', 'browser_made_up']) {
      assert.deepEqual(verdict(pre(w, TOOL(t))), ['deny', 'TOOL_NOT_ALLOWED'], t);
    }
    for (const t of ['Bash', 'Read', 'Write', 'WebFetch', TOOL('browser_snapshot', 'other'), 'mcp__playwright', 'mcp__playwright__', 'browser_snapshot', `${TOOL('browser_snapshot')}x`]) assert.deepEqual(verdict(pre(w, t)), ['deny', 'TOOL_NOT_ALLOWED'], t);
  });

  test('an argument that writes a file, or carries a url on a tool that is not for navigating, is denied', () => {
    const w = world();
    for (const [t, args] of [['browser_snapshot', { filename: 'x.md' }], ['browser_take_screenshot', { filename: '/etc/x.png' }], ['browser_console_messages', { filename: 'c' }], ['browser_network_requests', { url: 'http://evil.example/' }], ['browser_wait_for', { href: 'x' }]]) {
      assert.deepEqual(verdict(pre(w, TOOL(t), args)), ['deny', 'ARGS'], t);
    }
  });

  test('explore.tools replaces a class, and the server name is configurable; a tool in two classes is a config error', () => {
    const w = world({ explore: { server: 'pw', tools: { observe: ['look'] } } });
    assert.deepEqual(verdict(pre(w, TOOL('look', 'pw'))), ['allow', undefined]);
    assert.deepEqual(verdict(pre(w, TOOL('browser_snapshot', 'pw'))), ['deny', 'TOOL_NOT_ALLOWED']);
    assert.deepEqual(verdict(pre(w, TOOL('look'))), ['deny', 'TOOL_NOT_ALLOWED'], 'another server name');
    const both = world({ explore: { tools: { observe: ['a'], navigate: ['a'] } } });
    assert.deepEqual(verdict(pre(both, TOOL('a'))), ['deny', 'CONFIG']);
  });
});

describe('navigation: the test environment\'s own origin, and nothing else', () => {
  const go = (w, url) => verdict(pre(w, NAV, { url }));
  test('the same origin is allowed, with any path, query or fragment, and default ports are the same as none', () => {
    const w = world();
    for (const u of ['http://localhost:4173/', 'http://localhost:4173/Closet/#/x', 'http://localhost:4173/a/b?c=d', 'HTTP://LOCALHOST:4173/x']) assert.deepEqual(go(w, u), ['allow', undefined], u);
    const s = world({ base: 'https://staging.example.com' });
    for (const u of ['https://staging.example.com/', 'https://staging.example.com:443/x']) assert.deepEqual(go(s, u), ['allow', undefined], u);
  });

  test('another port, scheme, host, a look-alike host, userinfo, a relative or a non-http URL, or no URL, is denied', () => {
    const w = world();
    for (const u of ['http://localhost:4174/', 'https://localhost:4173/', 'http://localhost/', 'http://evil.example/', 'http://localhost:4173@evil.example/', 'http://evil.example@localhost:4173/', 'http://localhost.evil.example:4173/', 'http://127.0.0.1:4173/', '/relative', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'about:blank', 'http://localhost:4173\\@evil.example/', '', '   ']) {
      assert.deepEqual(go(w, u)[0], 'deny', JSON.stringify(u));
    }
    for (const input of [{}, { url: 5 }, { url: null }, { url: ['http://localhost:4173/'] }, { url: 'x'.repeat(5000) }]) assert.deepEqual(verdict(pre(w, NAV, input)), ['deny', 'URL']);
  });

  test('a configured production pattern is denied even when it is also the test environment\'s origin', () => {
    const w = world({ base: 'http://localhost:4173/' });
    assert.equal(go(w, 'https://prod.example.com/')[0], 'deny');
    const same = world({ base: 'https://prod.example.com/' });
    assert.equal(go(same, 'https://prod.example.com/x')[0], 'deny', 'an allowlisted URL is not enough: production patterns win');
  });
});

describe('interact mode', () => {
  const w = () => world({ explore: { mode: 'interact', disposableData: true } });
  test('clicking, hovering and typing are allowed; typing that submits, or into a field that looks like a secret, is not', () => {
    const x = w();
    for (const t of ['browser_click', 'browser_hover', 'browser_handle_dialog']) assert.deepEqual(verdict(pre(x, TOOL(t), { target: 'e1' })), ['allow', undefined], t);
    assert.deepEqual(verdict(pre(x, TOOL('browser_type'), { target: 'e2', element: 'Search box', text: 'shirt' })), ['allow', undefined]);
    assert.deepEqual(verdict(pre(x, TOOL('browser_type'), { target: 'e2', element: 'Search box', text: 'shirt', submit: true })), ['deny', 'ARGS']);
    for (const element of ['Password', 'Confirm passcode', 'API key', 'Card number', 'CVV', 'Social security number (SSN)', 'Secret token']) {
      assert.deepEqual(verdict(pre(x, TOOL('browser_type'), { target: 'e2', element, text: 'x' })), ['deny', 'ARGS'], element);
    }
  });

  test('typing: control characters in the text (a newline presses Enter), long text, and a secret-looking ref or target are denied, for any interact tool', () => {
    const x = w();
    for (const text of ['abc\n', 'a\rb', 'a\tb', 'x'.repeat(201)]) assert.deepEqual(verdict(pre(x, TOOL('browser_type'), { target: 'e2', element: 'Search', text })), ['deny', 'ARGS'], JSON.stringify(text).slice(0, 30));
    assert.deepEqual(verdict(pre(x, TOOL('browser_type'), { target: 'input[type=password]', element: 'Search', text: 'x' })), ['deny', 'ARGS']);
    assert.deepEqual(verdict(pre(x, TOOL('browser_click'), { target: '#card-number', element: 'field' })), ['deny', 'ARGS']);
    const custom = world({ explore: { mode: 'interact', disposableData: true, tools: { interact: ['enter_text'] } } });
    assert.deepEqual(verdict(pre(custom, TOOL('enter_text'), { target: 'e2', text: 'a\n' })), ['deny', 'ARGS'], 'a custom interact tool not named *type');
    assert.deepEqual(verdict(pre(custom, TOOL('enter_text'), { target: 'e2', text: 'ok', submit: true })), ['deny', 'ARGS']);
  });

  test('it still refuses what observe refuses: scripts, uploads, file writes, off-origin navigation', () => {
    const x = w();
    for (const t of ['browser_evaluate', 'browser_run_code_unsafe', 'browser_file_upload', 'browser_press_key']) assert.deepEqual(verdict(pre(x, TOOL(t))), ['deny', 'TOOL_NOT_ALLOWED'], t);
    assert.deepEqual(verdict(pre(x, NAV, { url: 'http://evil.example/' }))[0], 'deny');
    assert.deepEqual(verdict(pre(x, TOOL('browser_click'), { target: 'e1', filename: 'x' })), ['deny', 'ARGS']);
  });
});

describe('the step budget, the kill switch, the tripwire', () => {
  test('after maxSteps allowed calls the next is denied; a denied call does not use a step', () => {
    const w = world({ explore: { maxSteps: 3 } });
    pre(w, TOOL('browser_evaluate')); // denied: not counted
    for (let i = 0; i < 3; i += 1) assert.equal(pre(w, TOOL('browser_snapshot')).decision, 'allow', `call ${i + 1}`);
    assert.deepEqual(verdict(pre(w, TOOL('browser_snapshot'))), ['deny', 'BUDGET']);
    assert.equal(guard.readGuardLog(w.dir).allow, 3);
  });

  test('parallel calls cannot overshoot the budget: 30 hooks at once against maxSteps 5 allow at most 5', async () => {
    const w = world({ explore: { maxSteps: 5 } });
    const HOOK = path.join(__dirname, '../../hooks/explore-guard.sh');
    const input = JSON.stringify({ tool_name: TOOL('browser_snapshot'), tool_input: {} });
    const env = { PATH: process.env.PATH, QA_AUTONOMOUS: '1', QA_EXPLORE: '1', QA_EXPLORE_DIR: w.dir, QA_EXPLORE_CONFIG: w.configPath };
    const codes = await Promise.all(Array.from({ length: 30 }, () => new Promise((resolve) => { const c = spawn('bash', [HOOK, 'pre'], { env, stdio: ['pipe', 'ignore', 'ignore'] }); c.stdin.end(input); c.on('close', resolve); })));
    assert.ok(codes.filter((c) => c === 0).length <= 5, `allowed ${codes.filter((c) => c === 0).length}`);
    assert.ok(codes.every((c) => c === 0 || c === 2));
  });

  test('QA_KILL=1 and a .qa-halt file next to the config deny every call', () => {
    const w = world();
    assert.deepEqual(verdict(pre(w, TOOL('browser_snapshot'), {}, { env: { QA_KILL: '1' } })), ['deny', 'HALTED']);
    assert.equal(pre(w, TOOL('browser_snapshot')).decision, 'allow');
    fs.writeFileSync(path.join(w.root, '.qa-halt'), '');
    assert.deepEqual(verdict(pre(w, TOOL('browser_snapshot'))), ['deny', 'HALTED']);
  });

  test('a response that shows another origin writes the tripwire, and then every call is denied, with a reason that says why', () => {
    const w = world();
    assert.equal(pre(w, NAV, { url: 'http://localhost:4173/' }).decision, 'allow');
    assert.equal(post(w, NAV, '### Page state\n- Page URL: http://localhost:4173/Closet/\n- Page Title: x').tripped, false);
    const t = post(w, NAV, '- Page URL: http://evil.example/login');
    assert.equal(t.tripped, true);
    assert.ok(fs.existsSync(path.join(w.dir, 'tripwire')));
    const r = pre(w, TOOL('browser_snapshot'));
    assert.deepEqual(verdict(r), ['deny', 'TRIPWIRE']);
    assert.match(r.reason, /evil\.example/);
  });

  test('which page URLs trip it: another origin, another scheme (javascript, data, file), a production pattern; and which do not: about:blank, the browser\'s own error page', () => {
    const trips = (u) => { const w = world(); return post(w, TOOL('browser_snapshot'), `- Page URL: ${u}`).tripped; };
    for (const u of ['http://localhost:4174/', 'https://localhost:4173/', 'http://prod.example.com/', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'http://localhost:4173@evil.example/']) assert.equal(trips(u), true, u);
    for (const u of ['about:blank', 'chrome-error://chromewebdata/', 'http://localhost:4173/x']) assert.equal(trips(u), false, u);
  });

  test('a response too large to scan, or one that hides the page URL behind a lot of earlier text, trips the wire', () => {
    const w = world();
    const filler = 'x'.repeat(300000);
    assert.equal(post(w, TOOL('browser_console_messages'), `${filler}\n- Page URL: http://evil.example/`).tripped, true);
    const v = world();
    assert.equal(post(v, TOOL('browser_console_messages'), 'y'.repeat(6000000)).tripped, true, 'too large to check: closed');
    const ok = world();
    assert.equal(post(ok, TOOL('browser_console_messages'), `${filler}\n- Page URL: http://localhost:4173/`).tripped, false);
  });

  test('the response may be a string, or an object with content parts; several URLs in one are all checked; no URL at all is not a trip', () => {
    const w = world();
    assert.equal(post(w, TOOL('browser_snapshot'), { content: [{ type: 'text', text: '- Page URL: http://localhost:4173/' }, { type: 'text', text: '- Page URL: http://evil.example/' }] }).tripped, true);
    const v = world();
    for (const r of [undefined, null, '', 'no url here', { content: [] }, { content: [{ type: 'image', data: 'AAAA' }] }, 5]) assert.equal(post(v, TOOL('browser_console_messages'), r).tripped, false, JSON.stringify(r));
  });
});

describe('the guard log: proof that it ran', () => {
  test('every decision, allowed or denied, is one line, and readGuardLog counts them', () => {
    const w = world();
    pre(w, TOOL('browser_snapshot')); pre(w, TOOL('browser_evaluate')); pre(w, NAV, { url: 'http://localhost:4173/' }); post(w, NAV, '- Page URL: http://localhost:4173/');
    const rows = w.lines('guard.log').map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => [r.phase, r.decision]), [['pre', 'allow'], ['pre', 'deny'], ['pre', 'allow'], ['post', 'ok']]);
    assert.equal(rows[1].code, 'TOOL_NOT_ALLOWED');
    assert.deepEqual(guard.readGuardLog(w.dir), { pre: 3, allow: 2, deny: 1, post: 1, pages: 1, tripped: false, torn: 0 });
  });

  test('a response counts as a page on the test environment only if it reports a Page URL on the origin: not no URL, not about:blank, not an error page', () => {
    const w = world();
    post(w, TOOL('browser_console_messages'), 'no url here');
    post(w, NAV, '- Page URL: about:blank');
    post(w, NAV, '- Page URL: chrome-error://chromewebdata/');
    assert.equal(guard.readGuardLog(w.dir).post, 3);
    assert.equal(guard.readGuardLog(w.dir).pages, 0);
    post(w, NAV, '- Page URL: http://localhost:4173/Closet/cart');
    assert.equal(guard.readGuardLog(w.dir).pages, 1);
  });

  test('a denial for a payload nobody could read is logged too, and a log with a torn line is counted as torn, not trusted', () => {
    const w = world();
    guard.decidePre({ payload: 'junk', configPath: w.configPath, dir: w.dir, env: {} });
    assert.equal(guard.readGuardLog(w.dir).deny, 1);
    fs.appendFileSync(path.join(w.dir, 'guard.log'), '{"phase":"pre","dec');
    assert.equal(guard.readGuardLog(w.dir).torn, 1);
    assert.deepEqual(guard.readGuardLog(path.join(w.root, 'nope')), { pre: 0, allow: 0, deny: 0, post: 0, pages: 0, tripped: false, torn: 0 });
  });

  test('model-chosen text (a URL, an element name) is cut and made one line before it is written', () => {
    const w = world();
    pre(w, NAV, { url: `http://evil.example/${'a'.repeat(2000)}\n{"phase":"pre","decision":"allow"}` });
    const rows = w.lines('guard.log');
    assert.equal(rows.length, 1);
    assert.ok(rows[0].length < 900);
  });
});

describe('the command line the generated settings run', () => {
  const HOOK = path.join(__dirname, '../../hooks/explore-guard.sh');
  const run = (phase, w, payload, env = {}) => spawnSync('bash', [HOOK, phase], { input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8', env: { PATH: process.env.PATH, QA_AUTONOMOUS: '1', QA_EXPLORE: '1', QA_EXPLORE_DIR: w.dir, QA_EXPLORE_CONFIG: w.configPath, ...env } });

  test('outside an exploratory run it does nothing (exit 0, nothing written)', () => {
    const w = world();
    for (const env of [{ QA_EXPLORE: '' }, { QA_AUTONOMOUS: '' }]) assert.equal(run('pre', w, { tool_name: 'Bash', tool_input: {} }, env).status, 0);
    assert.deepEqual(w.lines('guard.log'), []);
  });

  test('in one: an allowed call exits 0, a denied one exits 2 with the reason on stderr, and junk exits 2', () => {
    const w = world();
    assert.equal(run('pre', w, { tool_name: TOOL('browser_snapshot'), tool_input: {} }).status, 0);
    const denied = run('pre', w, { tool_name: TOOL('browser_evaluate'), tool_input: {} });
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /BLOCKED by the exploratory guard/);
    assert.equal(run('pre', w, 'junk').status, 2);
    assert.equal(run('pre', w, { tool_name: TOOL('browser_snapshot'), tool_input: {} }, { QA_EXPLORE_DIR: '' }).status, 2, 'no state directory: closed');
  });

  test('the post hook exits 0 and trips the wire on another origin; if it cannot run at all it trips the wire itself', () => {
    const w = world();
    assert.equal(run('post', w, { tool_name: NAV, tool_input: {}, tool_response: '- Page URL: http://evil.example/' }).status, 0);
    assert.ok(fs.existsSync(path.join(w.dir, 'tripwire')));
    const v = world();
    assert.equal(run('post', v, 'junk').status, 0);
    assert.ok(fs.existsSync(path.join(v.dir, 'tripwire')), 'a post hook that could not read what came back leaves the wire tripped');
  });
});
