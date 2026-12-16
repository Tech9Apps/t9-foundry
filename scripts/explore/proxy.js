'use strict';

// The origin lock of the exploratory session (design: "The guard", layer 1). A forward proxy the launcher starts on loopback and the browser is told to use: it lets the browser reach
// the hosts and ports it is given (the test environment's own origin) and refuses everything else, whatever the model clicks and wherever a redirect points. The browser server's own
// origin option is not relied on (its README: "does not serve as a security boundary and does not affect redirects"); a proxy sees every connection, so it is.
//   plain HTTP     only in absolute form to an allowed host and port; forwarded; anything else 403 (a request not in absolute form is 400)
//   CONNECT        only to an allowed host and port; then bytes are copied both ways (TLS is not opened: the origin is the host and port)
//   Upgrade        refused (a plain-text WebSocket would be a way past the check); wss goes through CONNECT like any TLS
// Every refusal is recorded in `denied` ({ target, why, at }) for the launcher to report. It listens on 127.0.0.1 and nowhere else.
const http = require('node:http');
const net = require('node:net');

const HOP = new Set(['connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);
const HOST = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])$/;

function check(allow) {
  if (!Array.isArray(allow) || !allow.length) throw new Error('allow must be a non-empty list of { host, port }: a proxy that allows nothing is a mistake');
  return allow.map((a) => {
    const ok = a && typeof a.host === 'string' && HOST.test(a.host) && !a.host.includes('*') && Number.isInteger(a.port) && a.port >= 1 && a.port <= 65535;
    if (!ok) throw new Error(`allow holds an entry that is not a plain host and a port: ${JSON.stringify(a)}`);
    return { host: a.host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, ''), port: a.port };
  });
}

async function startProxy({ allow, log = () => {} } = {}) {
  const list = check(allow);
  const denied = [];
  const sockets = new Set();
  const permitted = (host, port) => list.some((a) => a.host === host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '') && a.port === port);
  const refuse = (target, why) => { const d = { target, why, at: new Date().toISOString() }; denied.push(d); log(d); };
  const parseTarget = (text) => { const m = /^(\[[^\]]+\]|[^:\s/]+):(\d{1,5})$/.exec(String(text)); if (!m) return null; const port = Number(m[2]); return port >= 1 && port <= 65535 && HOST.test(m[1]) ? { host: m[1], port } : null; };

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url); } catch { url = null; }
    if (!url || url.protocol !== 'http:') { refuse('(not absolute)', 'not an absolute http request'); res.writeHead(400).end('not an absolute-form request'); return; }
    const port = url.port ? Number(url.port) : 80;
    const target = `${url.hostname}:${port}`;
    if (!permitted(url.hostname, port)) { refuse(target, 'off-origin request'); res.writeHead(403).end('refused: not the test environment'); return; }
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k)));
    const out = http.request({ host: url.hostname.replace(/^\[|\]$/g, ''), port, method: req.method, path: `${url.pathname}${url.search}`, headers }, (up) => {
      res.writeHead(up.statusCode, Object.fromEntries(Object.entries(up.headers).filter(([k]) => !HOP.has(k))));
      up.pipe(res);
    });
    out.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(out);
  });
  server.on('upgrade', (req, socket) => {
    let t = '(unknown)';
    try { const u = new URL(req.url); t = `${u.hostname}:${u.port || 80}`; } catch { /* not a URL */ }
    refuse(t, 'upgrade refused');
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  server.on('connect', (req, client) => {
    const t = parseTarget(req.url);
    if (!t) { refuse(String(req.url).slice(0, 80), 'not host:port'); client.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return; }
    if (!permitted(t.host, t.port)) { refuse(`${t.host}:${t.port}`, 'off-origin tunnel'); client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    const up = net.connect(t.port, t.host.replace(/^\[|\]$/g, ''), () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.pipe(client); client.pipe(up);
    });
    const end = () => { up.destroy(); client.destroy(); };
    up.on('error', end); client.on('error', end); up.on('close', end); client.on('close', end);
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    port: server.address().port,
    address: '127.0.0.1',
    denied,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
  };
}

module.exports = { startProxy };
