'use strict';

// What the launcher generates for the exploratory session's ONE browser server (design: "The guard"). The boundary is the launcher's own proxy (scripts/explore/proxy.js): the
// server's origin option is added too, but its README says it "does not serve as a security boundary and does not affect redirects", so nothing relies on it.
const path = require('node:path');
const { usage } = require('../lib/cli');

// scheme, host and port of an http(s) URL, with the default port made explicit; null for anything else, for userinfo, for a backslash and for a host with odd characters.
function originOf(url) {
  if (typeof url !== 'string') return null;
  const m = /^(https?):\/\/([^/?#]*)/i.exec(url);
  if (!m) return null;
  const authority = m[2];
  if (!authority || authority.includes('@') || authority.includes('\\') || /\s/.test(authority)) return null;
  const hp = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/.exec(authority);
  if (!hp) return null;
  const scheme = m[1].toLowerCase();
  const host = hp[1].replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, ''); // one trailing dot is the same name; two are not (the browser keeps them apart)
  const port = hp[2] ? Number(hp[2]) : (scheme === 'https' ? 443 : 80);
  if (!host || port < 1 || port > 65535) return null;
  const shown = hp[1].startsWith('[') ? `[${host}]` : host;
  const dflt = (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80);
  return { scheme, host, port, text: `${scheme}://${shown}${dflt && !hp[2] ? '' : `:${port}`}` };
}

function sameOrigin(a, b) {
  const x = originOf(a); const y = originOf(b);
  return Boolean(x && y && x.scheme === y.scheme && x.host === y.host && x.port === y.port);
}

const SERVER = /^[a-z][a-z0-9_-]{0,31}$/;
const VERSION = /^\d+\.\d+\.\d+$/;

// { mcpServers: { <server>: { command, args } } } for `--mcp-config`. The browser is isolated (a memory profile) and headless, goes through the proxy on loopback (loopback too: Chromium
// skips a proxy for it unless told with <-loopback>), writes automatic files into the launcher's own output folder, and is given nothing that widens it.
function mcpConfig({ server, version, proxyPort, origin, outputDir, storageState, browserConfig }) {
  if (!SERVER.test(String(server))) throw usage('the browser server name is not a plain name');
  if (!VERSION.test(String(version))) throw usage('the browser server version must be exact, such as 0.0.87');
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw usage('the proxy port is not a port number');
  const o = originOf(origin);
  if (!o || o.text !== origin) throw usage('the origin must be scheme://host[:port] and nothing more');
  if (typeof outputDir !== 'string' || !path.isAbsolute(outputDir)) throw usage('the output folder must be an absolute path');
  const args = ['-y', `@playwright/mcp@${version}`, '--isolated', '--headless', '--proxy-server', `http://127.0.0.1:${proxyPort}`, '--proxy-bypass', '<-loopback>', '--allowed-origins', origin, '--output-dir', outputDir];
  // a config file the launcher writes (scripts/explore/run.js): launch options the command line has no flag for
  if (browserConfig !== undefined) {
    if (typeof browserConfig !== 'string' || !path.isAbsolute(browserConfig)) throw usage('the browser config must be an absolute path');
    args.push('--config', browserConfig);
  }
  if (storageState !== undefined) {
    if (typeof storageState !== 'string' || !path.isAbsolute(storageState)) throw usage('the storage state must be an absolute path');
    args.push('--storage-state', storageState);
  }
  return { mcpServers: { [server]: { command: 'npx', args } } };
}

module.exports = { originOf, sameOrigin, mcpConfig };
