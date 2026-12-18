'use strict';

// Phase 5, slice 5: what the launcher hands the exploratory session: the settings file with the two hooks (passed with --settings, so they do not depend on the project's own settings
// loading) and the generated MCP configuration for the one browser server, behind the launcher's own proxy.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildSettings, writeSettings } = require('../../scripts/explore/settings');
const { mcpConfig, originOf, sameOrigin } = require('../../scripts/explore/mcp');
const { tmp } = require('./world');

const HARNESS = '/opt/qa-harness';
const sh = (cmd) => cmd; // the command string is what is checked

describe('the settings file', () => {
  const s = buildSettings({ harness: HARNESS, configPath: '/work/p/qa-config.json', dir: '/tmp/run 1/explore' });

  test('a PreToolUse, a PostToolUse and a PostToolUseFailure hook on every tool, each a command that sets its own environment', () => {
    assert.deepEqual(Object.keys(s.hooks).sort(), ['PostToolUse', 'PostToolUseFailure', 'PreToolUse']);
    for (const [event, phase] of [['PreToolUse', 'pre'], ['PostToolUse', 'post'], ['PostToolUseFailure', 'fail']]) {
      assert.equal(s.hooks[event].length, 1);
      assert.equal(s.hooks[event][0].matcher, '.*', 'every tool, built-ins too: a tool that is not on the allowlist is denied');
      const [h] = s.hooks[event][0].hooks;
      assert.equal(h.type, 'command');
      assert.equal(sh(h.command), `env QA_AUTONOMOUS=1 QA_EXPLORE=1 QA_EXPLORE_DIR='/tmp/run 1/explore' QA_EXPLORE_CONFIG='/work/p/qa-config.json' bash '/opt/qa-harness/hooks/explore-guard.sh' ${phase}`);
      assert.ok(h.timeout >= 5 && h.timeout <= 30);
    }
  });

  test('nothing else is in it: no permissions, no other hook, no env', () => {
    assert.deepEqual(Object.keys(s).sort(), ['hooks']);
  });

  test('a path with a quote or a dollar sign is quoted, not interpreted; a path with a line break or NUL is refused', () => {
    const q = buildSettings({ harness: HARNESS, configPath: "/w/it's $HOME/qa-config.json", dir: '/t/`x`' });
    assert.match(q.hooks.PreToolUse[0].hooks[0].command, /QA_EXPLORE_CONFIG='\/w\/it'\\''s \$HOME\/qa-config\.json'/);
    for (const bad of ['/a\nb', '/a\u0000b', 'relative/dir', '']) assert.throws(() => buildSettings({ harness: HARNESS, configPath: '/c.json', dir: bad }), /absolute path/);
  });

  test('writeSettings writes the file readable by its owner only, and not over a link or an existing different file', () => {
    const d = tmp();
    const f = path.join(d, 'settings.json');
    writeSettings(f, s);
    assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), s);
    assert.equal(fs.statSync(f).mode & 0o077, 0);
    const link = path.join(d, 'link.json'); fs.symlinkSync(f, link);
    assert.throws(() => writeSettings(link, s), /link|exists/);
    assert.throws(() => writeSettings(f, s), /exists/, 'a new file only: nothing is overwritten');
  });
});

describe('the MCP configuration and the origin it is locked to', () => {
  const origin = 'http://localhost:4173';
  test('one server, a pinned version, an isolated headless browser behind the proxy, with loopback sent through it, and the origin option as a second line', () => {
    const m = mcpConfig({ server: 'playwright', version: '0.0.87', proxyPort: 8123, origin, outputDir: '/tmp/out' });
    assert.deepEqual(Object.keys(m.mcpServers), ['playwright']);
    const { command, args } = m.mcpServers.playwright;
    assert.equal(command, 'npx');
    assert.deepEqual(args.slice(0, 2), ['-y', '@playwright/mcp@0.0.87']);
    const at = (flag) => args[args.indexOf(flag) + 1];
    assert.deepEqual([at('--proxy-server'), at('--proxy-bypass'), at('--allowed-origins'), at('--output-dir')], ['http://127.0.0.1:8123', '<-loopback>', origin, '/tmp/out']);
    for (const f of ['--isolated', '--headless']) assert.ok(args.includes(f), f);
  });

  test('it never carries what widens the browser: no unrestricted file access, no extra capabilities, no sandbox opt-out, no init scripts', () => {
    const args = mcpConfig({ server: 'playwright', version: '0.0.87', proxyPort: 1, origin, outputDir: '/o', storageState: '/s.json' }).mcpServers.playwright.args;
    for (const f of ['--allow-unrestricted-file-access', '--caps', '--no-sandbox', '--init-page', '--init-script', '--blocked-origins', '--secrets', '--user-data-dir']) assert.ok(!args.includes(f), f);
    assert.equal(args[args.indexOf('--storage-state') + 1], '/s.json');
    assert.ok(!mcpConfig({ server: 'playwright', version: '0.0.87', proxyPort: 1, origin, outputDir: '/o' }).mcpServers.playwright.args.includes('--storage-state'));
  });

  test('a browser config file, when given, is passed with --config and must be an absolute path', () => {
    const ok = { server: 'playwright', version: '0.0.87', proxyPort: 1, origin, outputDir: '/o' };
    const args = mcpConfig({ ...ok, browserConfig: '/run/browser.json' }).mcpServers.playwright.args;
    assert.equal(args[args.indexOf('--config') + 1], '/run/browser.json');
    assert.ok(!mcpConfig(ok).mcpServers.playwright.args.includes('--config'));
    for (const bad of ['browser.json', 5, '']) assert.throws(() => mcpConfig({ ...ok, browserConfig: bad }), /absolute/, String(bad));
  });

  test('a version, a port, an origin or a server name that is not plain is refused', () => {
    const ok = { server: 'playwright', version: '0.0.87', proxyPort: 1, origin, outputDir: '/o' };
    for (const bad of [{ version: 'latest' }, { version: '1.0.0;x' }, { proxyPort: 0 }, { proxyPort: 70000 }, { proxyPort: '80' }, { origin: 'http://a.example/path' }, { origin: 'a.example' }, { server: 'A B' }, { outputDir: 'relative' }]) {
      assert.throws(() => mcpConfig({ ...ok, ...bad }), /./, JSON.stringify(bad));
    }
  });

  test('originOf: scheme, host and port, with the default port made explicit, and null for anything it cannot tell', () => {
    assert.deepEqual(originOf('http://Localhost:4173/Closet/?x#y'), { scheme: 'http', host: 'localhost', port: 4173, text: 'http://localhost:4173' });
    assert.equal(originOf('https://staging.example.com').port, 443);
    assert.equal(originOf('http://[::1]:8080/').host, '::1');
    assert.equal(originOf('http://localhost.:4173/').host, 'localhost', 'one trailing dot is the same name');
    assert.equal(originOf('http://localhost..:4173/').host, 'localhost.', 'two are not');
    assert.equal(sameOrigin('http://localhost..:4173/', 'http://localhost:4173/'), false);
    for (const u of ['', 'x', '/path', 'ftp://a/', 'http://', 'http://a@b/', 'http://a b/', 'http://a\\b/', 'file:///x', null, 5]) assert.equal(originOf(u), null, String(u));
    assert.equal(sameOrigin('http://localhost:4173/a', 'http://localhost:4173/b'), true);
    assert.equal(sameOrigin('http://localhost:4173/', 'http://localhost:4174/'), false);
    assert.equal(sameOrigin('http://localhost:4173/', 'bogus'), false);
  });
});
