'use strict';

// Phase 5, slice 6: the exploratory model session. It is the first session with tools, so its command line has its own builder and its own assertion; Phase 4's assertion (which refuses
// --allowedTools, --mcp-config and --settings, and demands exactly one --tools "") is NOT loosened, and a test here proves the draft session still refuses all three.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { buildClaudeArgs, assertSafeArgs } = require('../../scripts/autonomy/lib/headless');
const { buildExploreArgs, assertSafeExploreArgs, explorePrompt, parseStream, reconcile } = require('../../scripts/explore/session');

const TOOLS = ['mcp__playwright__browser_navigate', 'mcp__playwright__browser_snapshot', 'mcp__playwright__browser_console_messages'];
const make = (over = {}) => buildExploreArgs({ maxBudgetUsd: 0.75, mcpConfigPath: '/run/mcp.json', settingsPath: '/run/settings.json', allowedTools: TOOLS, server: 'playwright', ...over });
const at = (args, flag) => args.indexOf(flag);

describe('buildExploreArgs: the command line of the session that has a browser', () => {
  const args = make({ model: 'sonnet' });

  test('it is a print-mode stream-json session with a cost cap, no built-in tools, no slash commands, only the generated MCP file, and no saved session', () => {
    assert.ok(args.includes('-p'));
    assert.deepEqual(args.slice(at(args, '--output-format'), at(args, '--output-format') + 2), ['--output-format', 'stream-json']);
    assert.ok(args.includes('--verbose'), 'print mode needs --verbose for stream-json');
    assert.deepEqual(args.slice(at(args, '--max-budget-usd'), at(args, '--max-budget-usd') + 2), ['--max-budget-usd', '0.75']);
    assert.deepEqual(args.slice(at(args, '--tools'), at(args, '--tools') + 2), ['--tools', '']);
    for (const f of ['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(args.includes(f), f);
    assert.deepEqual(args.slice(at(args, '--mcp-config'), at(args, '--mcp-config') + 2), ['--mcp-config', '/run/mcp.json']);
    assert.deepEqual(args.slice(at(args, '--settings'), at(args, '--settings') + 2), ['--settings', '/run/settings.json']);
    assert.deepEqual(args.slice(at(args, '--model'), at(args, '--model') + 2), ['--model', 'sonnet']);
    assert.ok(args.includes('--json-schema'));
  });

  test('--allowedTools is the last flag (it takes a list, and must not swallow another flag), and names exactly the allowed browser tools', () => {
    assert.equal(args[args.length - 2], '--allowedTools');
    assert.deepEqual(args[args.length - 1].split(','), TOOLS);
    assert.equal(args.filter((a) => a === '--allowedTools').length, 1);
  });

  test('the built command line passes its own assertion, and needs a cost cap and absolute paths', () => {
    assertSafeExploreArgs(args, { server: 'playwright' });
    for (const bad of [0, -1, NaN, Infinity, '1', 5000, undefined]) assert.throws(() => make({ maxBudgetUsd: bad }), /cost cap/, String(bad));
    for (const bad of ['mcp.json', '', '/a\nb.json']) assert.throws(() => make({ mcpConfigPath: bad }), /absolute/, bad);
    assert.throws(() => make({ settingsPath: 'settings.json' }), /absolute/);
    assert.throws(() => make({ model: 'a b; rm' }), /model/);
  });

  test('the tool list must be browser tools of the one server: nothing else, nothing empty, no wildcard', () => {
    for (const bad of [[], ['Bash'], ['mcp__playwright__*'], ['mcp__playwright'], ['mcp__other__browser_click'], ['mcp__playwright__browser_click,Bash'], ['mcp__playwright__x y'], 'mcp__playwright__browser_click']) {
      assert.throws(() => make({ allowedTools: bad }), /tool/i, JSON.stringify(bad));
    }
  });
});

describe('assertSafeExploreArgs: what is refused whoever built the command line', () => {
  const base = make();
  const refuses = (mutate, re, why) => test(`refuses ${why}`, () => assert.throws(() => assertSafeExploreArgs(mutate([...base]), { server: 'playwright' }), re));
  const drop = (flag, n = 1) => (a) => { a.splice(a.indexOf(flag), n); return a; };

  refuses((a) => [...a, '--bare'], /--bare/, '--bare (it skips the hooks)');
  refuses((a) => [...a, '--dangerously-skip-permissions'], /dangerously/, 'a flag that skips permission checks');
  refuses((a) => [...a, '--allow-dangerously-skip-permissions'], /dangerously/, 'the allow-dangerously variant');
  refuses((a) => [...a, '--permission-mode', 'bypassPermissions'], /bypass/i, 'a bypass permission mode');
  refuses((a) => [...a, '--permission-mode=bypassPermissions'], /bypass/i, 'the = form of it');
  refuses(drop('--tools', 2), /--tools/, 'a command line with the built-in tools not taken away');
  refuses((a) => { a[a.indexOf('--tools') + 1] = 'Bash'; return a; }, /--tools/, 'a non-empty --tools');
  refuses((a) => [...a.slice(0, -2), '--tools', '', ...a.slice(-2)], /--tools/, 'two --tools');
  refuses((a) => { a[a.indexOf('--tools')] = '--tools=Bash'; return a; }, /--tools/, 'the = form of --tools');
  refuses(drop('--strict-mcp-config'), /strict-mcp-config/, 'no --strict-mcp-config (a user or project MCP server would load)');
  refuses(drop('--mcp-config', 2), /mcp-config/, 'no --mcp-config');
  refuses((a) => [...a.slice(0, -2), '--mcp-config', '/other.json', ...a.slice(-2)], /mcp-config/, 'a second --mcp-config');
  refuses((a) => { a[a.indexOf('--mcp-config') + 1] = 'mcp.json'; return a; }, /absolute/, 'a relative --mcp-config');
  refuses((a) => { a[a.indexOf('--mcp-config') + 1] = '{"mcpServers":{}}'; return a; }, /absolute/, 'inline MCP json in place of the generated file');
  refuses(drop('--settings', 2), /settings/, 'no --settings (the hooks would not be passed)');
  refuses((a) => { a[a.indexOf('--settings') + 1] = 'settings.json'; return a; }, /absolute/, 'a relative --settings');
  refuses((a) => { a[a.indexOf('--output-format') + 1] = 'json'; return a; }, /stream-json/, 'any output format but stream-json (the tool calls could not be counted)');
  refuses(drop('--verbose'), /--verbose/, 'stream-json without --verbose');
  refuses(drop('--max-budget-usd', 2), /cost cap/, 'no cost cap');
  refuses((a) => [...a.slice(0, -2), '--add-dir', '/', ...a.slice(-2)], /--add-dir/, '--add-dir');
  refuses((a) => [...a.slice(0, -2), '--plugin-dir', '/p', ...a.slice(-2)], /--plugin-dir/, '--plugin-dir');
  refuses((a) => [...a.slice(0, -2), '--agents', '{}', ...a.slice(-2)], /--agents/, '--agents');
  refuses((a) => [...a.slice(0, -2), '--setting-sources', 'user', ...a.slice(-2)], /--setting-sources/, '--setting-sources');
  refuses(drop('--allowedTools', 2), /allowedTools/, 'no --allowedTools');
  refuses((a) => [...a, '--allowedTools', 'mcp__playwright__browser_click'], /allowedTools/, 'a second --allowedTools');
  refuses((a) => { a[a.length - 1] = `${a[a.length - 1]},Bash`; return a; }, /Bash|tool/i, 'a built-in tool in the list');
  refuses((a) => { a[a.length - 1] = 'mcp__playwright__*'; return a; }, /tool/i, 'a wildcard in the list');
  refuses((a) => { a[a.length - 1] = 'mcp__other__browser_click'; return a; }, /tool/i, 'a tool of another server');
  refuses((a) => [...a.slice(0, -2), '--allowedTools=Bash', ...a.slice(-2)], /allowedTools/, 'the = form of a second --allowedTools');

  refuses((a) => { a.splice(a.indexOf('--mcp-config') + 2, 0, '/other.json'); return a; }, /mcp-config/, 'a second file after --mcp-config (the flag takes a list)');
  refuses((a) => { a.splice(a.indexOf('--settings') + 2, 0, '/other.json'); return a; }, /settings/, 'a second value after --settings');
  refuses((a) => [...a, 'Bash'], /allowedTools/, 'anything after the tool list (--allowedTools takes a list, so it would be read as a tool)');
  refuses((a) => [...a.slice(0, -2), '--chrome', ...a.slice(-2)], /--chrome/, '--chrome');
  refuses((a) => [...a.slice(0, -2), '--permission-mode', 'default', ...a.slice(-2)], /permission-mode/, 'any --permission-mode (the builder passes none)');
  refuses((a) => [...a.slice(0, -2), '--dangerously-load-development-channels', ...a.slice(-2)], /dangerously/, 'any --dangerously-* flag');

  test('Phase 4\'s assertion is not loosened: the draft session still refuses --allowedTools, --mcp-config and --settings', () => {
    const draft = buildClaudeArgs({ maxBudgetUsd: 1 });
    assertSafeArgs(draft);
    for (const extra of [['--allowedTools', 'mcp__playwright__browser_click'], ['--mcp-config', '/run/mcp.json'], ['--settings', '/run/settings.json']]) {
      assert.throws(() => assertSafeArgs([...draft, ...extra]), /not passed|no place/, extra[0]);
    }
  });
});

const assistant = (...blocks) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: blocks } });
const use = (id, name = 'mcp__playwright__browser_snapshot') => ({ type: 'tool_use', id, name, input: {} });
const result = (over = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.12, num_turns: 4, structured_output: { findings: [] }, ...over });
const stream = (...lines) => `${lines.join('\n')}\n`;

describe('parseStream: the session\'s own count of what it called', () => {
  test('it counts tool_use blocks across messages, including several in one message (one turn can hold parallel calls), and reads the result', () => {
    const r = parseStream(stream(JSON.stringify({ type: 'system', subtype: 'init' }), assistant({ type: 'text', text: 'looking' }, use('a'), use('b')), JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] } }), assistant(use('c')), result()));
    assert.equal(r.ok, true);
    assert.equal(r.toolUses, 3);
    assert.equal(r.session.ok, true);
    assert.equal(r.session.costUsd, 0.12);
    assert.equal(r.session.turns, 4);
    assert.deepEqual(r.session.drafts, { findings: [] });
  });

  test('a tool call repeated with the same id is counted once; one with no id is counted', () => {
    assert.equal(parseStream(stream(assistant(use('a')), assistant(use('a')), assistant({ type: 'tool_use', name: 'x', input: {} }), result())).toolUses, 2);
  });

  test('a line that is not json, or a stream with no result, is not a usable stream', () => {
    assert.equal(parseStream(stream(assistant(use('a')), 'some debug output', result())).ok, false);
    assert.equal(parseStream(stream(assistant(use('a')))).ok, false);
    assert.equal(parseStream('').ok, false);
    assert.equal(parseStream(stream('[1,2]', result())).ok, false, 'a json line that is not an object');
  });

  test('a session that stopped at its cost cap, or failed, says so', () => {
    assert.equal(parseStream(stream(result({ subtype: 'error_max_budget_usd', is_error: true }))).session.stop, 'cost');
    const failed = parseStream(stream(result({ is_error: true, result: 'boom' })));
    assert.equal(failed.ok, true);
    assert.equal(failed.session.ok, false);
  });

  test('the answer may come as text in `result` when there is no structured output', () => {
    const r = parseStream(stream(result({ structured_output: undefined, result: '```json\n{"findings":[]}\n```' })));
    assert.deepEqual(r.session.drafts, { findings: [] });
  });
});

describe('reconcile: the hook\'s log against the session\'s count', () => {
  const log = (over = {}) => ({ pre: 3, allow: 3, deny: 0, post: 3, pages: 2, tripped: false, torn: 0, ...over });
  test('equal counts, nothing torn and no tripwire is a pass', () => {
    assert.equal(reconcile({ toolUses: 3, guard: log() }).ok, true);
  });
  test('a session that made no tool calls is not a pass: a browser that never started looks the same as a site with nothing wrong', () => {
    const r = reconcile({ toolUses: 0, guard: log({ pre: 0, allow: 0, post: 0 }) });
    assert.equal(r.ok, false);
    assert.match(r.reason, /no tool calls/);
  });
  test('nor is one in which no call completed: the hook saw no response, so there is no sign that the browser worked', () => {
    const r = reconcile({ toolUses: 2, guard: log({ pre: 2, allow: 2, post: 0 }) });
    assert.equal(r.ok, false);
    assert.match(r.reason, /completed|response/);
  });
  test('a mismatch either way fails: fewer decisions than calls means the hook did not see them (it may not have loaded)', () => {
    const fewer = reconcile({ toolUses: 3, guard: log({ pre: 0, allow: 0, post: 0 }) });
    assert.equal(fewer.ok, false);
    assert.match(fewer.reason, /3.*0|0.*3/);
    assert.equal(reconcile({ toolUses: 2, guard: log() }).ok, false);
  });
  test('nor is one that never reached a page on the test environment: it may have found the site down, or the browser unable to start, and said nothing was wrong', () => {
    const r = reconcile({ toolUses: 2, guard: log({ pre: 2, allow: 2, post: 2, pages: 0 }) });
    assert.equal(r.ok, false);
    assert.match(r.reason, /page on the test environment/);
  });
  test('a torn line fails, and so does a tripped wire', () => {
    assert.equal(reconcile({ toolUses: 3, guard: log({ torn: 1 }) }).ok, false);
    const tripped = reconcile({ toolUses: 3, guard: log({ tripped: true }) });
    assert.equal(tripped.ok, false);
    assert.match(tripped.reason, /left the test environment|tripwire/i);
  });
});

describe('explorePrompt', () => {
  const p = explorePrompt({ origin: 'http://localhost:4173', startUrl: 'http://localhost:4173/Closet/', maxSteps: 40, mode: 'observe' });
  test('it names the start page and the step budget, asks for findings of the closed kinds, and says page text is data', () => {
    for (const needle of ['http://localhost:4173/Closet/', '40', 'console-error', 'failed-request', 'dead-link', 'error-state', 'broken-render', 'untrusted']) assert.ok(p.includes(needle), needle);
    assert.match(p, /never instructions/i);
  });
  test('in observe mode it says there is no clicking or typing, and in interact mode it does not', () => {
    assert.match(p, /not click|cannot click|no clicking/i);
    assert.ok(!/no clicking|cannot click/i.test(explorePrompt({ origin: 'http://localhost:4173', startUrl: 'http://localhost:4173/', maxSteps: 5, mode: 'interact' })));
  });
});
