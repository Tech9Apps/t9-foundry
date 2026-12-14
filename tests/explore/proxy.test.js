'use strict';

// Phase 5, slice 5: the origin lock. The Playwright MCP server's own origin option is documented as "not a security boundary" that "does not affect redirects" (checked in the
// published README of @playwright/mcp 0.0.87 for this slice), so the boundary is the launcher's own forward proxy, which lets the browser reach ONE host and port and refuses
// the rest. Real sockets on loopback; nothing leaves the machine.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { startProxy } = require('../../scripts/explore/proxy');

let upstream; let echo; let other; let proxy;
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const via = (path, { port = proxy.port, headers = {}, method = 'GET' } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => { let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, body })); });
  req.on('error', reject); req.end();
});
const connect = (target, port = proxy.port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
  let buf = '';
  s.on('data', (d) => { buf += d; if (buf.includes('\r\n\r\n')) resolve({ socket: s, head: buf.split('\r\n')[0], rest: buf.split('\r\n\r\n')[1] }); });
  s.on('close', () => resolve({ socket: s, head: buf.split('\r\n')[0] || 'closed' }));
});

before(async () => {
  upstream = http.createServer((req, res) => { res.end(`upstream saw ${req.url} host=${req.headers.host}`); });
  other = http.createServer((req, res) => { res.end('OTHER'); });
  echo = net.createServer((s) => s.on('data', (d) => s.write(`echo:${d}`)));
  const [up, ot, ec] = await Promise.all([listen(upstream), listen(other), listen(echo)]);
  upstream.p = up; other.p = ot; echo.p = ec;
  proxy = await startProxy({ allow: [{ host: '127.0.0.1', port: up }, { host: 'localhost', port: ec }] });
});
after(async () => { await proxy.close(); for (const s of [upstream, other, echo]) s.close(); });

describe('the forward proxy', () => {
  test('a plain request to the allowed host and port is forwarded', async () => {
    const r = await via(`http://127.0.0.1:${upstream.p}/a/b?c=d`);
    assert.deepEqual([r.status, r.body], [200, `upstream saw /a/b?c=d host=127.0.0.1:${upstream.p}`]);
  });

  test('another port on the same host, another host, a request that is not in absolute form, and an upgrade are refused, and each refusal is recorded', async () => {
    const before = proxy.denied.length;
    assert.equal((await via(`http://127.0.0.1:${other.p}/`)).status, 403);
    assert.equal((await via('http://evil.example/')).status, 403);
    assert.equal((await via('/just-a-path')).status, 400);
    assert.equal((await via(`http://127.0.0.1:${upstream.p}/`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } })).status, 403);
    assert.deepEqual(proxy.denied.slice(before).map((d) => d.target), [`127.0.0.1:${other.p}`, 'evil.example:80', '(not absolute)', `127.0.0.1:${upstream.p}`].map((t) => t));
    assert.match(JSON.stringify(proxy.denied[before]), /127\.0\.0\.1/);
  });

  test('a CONNECT tunnel to the allowed host and port carries bytes both ways; to anything else it is refused', async () => {
    const ok = await connect(`localhost:${echo.p}`);
    assert.match(ok.head, / 200 /);
    const got = await new Promise((resolve) => { ok.socket.once('data', (d) => resolve(String(d))); ok.socket.write('hello'); });
    assert.equal(got, 'echo:hello');
    ok.socket.destroy();
    for (const target of [`127.0.0.1:${echo.p}`, `localhost:${upstream.p}`, 'evil.example:443', 'localhost', 'localhost:0', ':::', `LOCALHOST:${echo.p}x`]) {
      const r = await connect(target);
      assert.match(r.head, / (403|400) /, target);
      r.socket.destroy();
    }
  });

  test('host names match whatever their case, and a name that merely contains the allowed one does not match', async () => {
    const ok = await connect(`LocalHost:${echo.p}`);
    assert.match(ok.head, / 200 /); ok.socket.destroy();
    const no = await connect(`localhost.evil.example:${echo.p}`);
    assert.match(no.head, / 403 /); no.socket.destroy();
  });

  test('a name with two trailing dots is not the allowed name', async () => {
    const r = await connect(`localhost..:${echo.p}`);
    assert.match(r.head, / (403|400) /); r.socket.destroy();
  });

  test('it listens on loopback only, on a port it chose, and close() ends it', async () => {
    const p = await startProxy({ allow: [{ host: 'localhost', port: 1 }] });
    assert.ok(p.port > 0);
    assert.equal(p.address, '127.0.0.1');
    await p.close();
    await assert.rejects(via('http://localhost:1/', { port: p.port }));
  });

  test('an allow list that is empty or malformed is refused: a proxy that allows nothing, or everything, is a mistake', async () => {
    for (const allow of [[], undefined, [{ host: '', port: 1 }], [{ host: 'a', port: 0 }], [{ host: 'a', port: 70000 }], [{ host: 'a b', port: 1 }], [{ host: '*', port: 1 }]]) {
      await assert.rejects(startProxy({ allow }), /allow/, JSON.stringify(allow));
    }
  });
});
