#!/usr/bin/env node
'use strict';

// The hooks of the exploratory session (design: docs/phase-5-design.md, "The guard: the browser first, a hook second", layers 2 and 3). The session is the first one that gives a model
// tools, so this is the second line behind the launcher's origin-locking proxy, and it is built to FAIL CLOSED: anything it cannot read or check is a denial.
//
//   PreToolUse   one call at a time: the kill switch, the tripwire, the config, the tool allowlist for the mode, the arguments (no file written, no URL on a tool that is not for
//                navigating, no submit, no typing into what looks like a secret), a navigation URL on the test environment's OWN origin and not a production pattern, and the step budget.
//   PostToolUse  after a call: the page URL the tool reports. Another origin (or scheme) writes the tripwire, and every later call is denied: a hook cannot end a session, so
//                "deny everything after" is the mechanism. It cannot undo a request already sent, which is why the proxy is the boundary and this is not.
//
// State lives in one directory the launcher creates for the run (QA_EXPLORE_DIR): `steps` (a line per allowed call, appended), `guard.log` (a JSON line per decision: the proof that
// the hook ran, which the launcher compares with the session's own tool-call count), `tripwire` (the reason, once tripped). Active only when QA_AUTONOMOUS=1 and QA_EXPLORE=1.
//
//   node hooks/lib/explore-guard.js pre|post     the hook payload on stdin; first line of the answer: allow|deny (pre), ok|trip (post), then a reason

const fs = require('fs');
const path = require('path');
const { loadConfig, decide: urlDecide } = require('./url-guard');
const { haltSource } = require('./tier-guard');
const cfgLib = require('../../scripts/explore/config');
const { originOf, sameOrigin } = require('../../scripts/explore/mcp');

const MAX_URL = 2048;
const ANSWER_TOOL = 'StructuredOutput'; // the CLI's own tool for a --json-schema answer; there is no way to name a tool of ours this way: ours are mcp__<server>__<tool>
const MAX_TYPED = 200;
const MAX_RESPONSE = 5000000; // characters of a tool response the post hook will read; more than this and it trips (it cannot check what it did not read)
const SENSITIVE = /pass(word|code|phrase)?|secret|token|api[-_ ]?key|credit|card|cvv|cvc|ssn|social security|pin\b/i;
const cut = (v, n = 200) => String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, n);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const deny = (code, reason) => ({ decision: 'deny', code, reason });
const files = (dir) => ({ steps: path.join(dir, 'steps'), log: path.join(dir, 'guard.log'), wire: path.join(dir, 'tripwire'), net: path.join(dir, 'network-log') });
const dirOk = (dir) => { try { return typeof dir === 'string' && dir !== '' && fs.statSync(dir).isDirectory(); } catch { return false; } };

function appendLog(dir, row) {
  try { fs.appendFileSync(files(dir).log, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`); } catch { /* the launcher compares counts: a missing line is a failed run, not a pass */ }
}

// What the config says, or a CONFIG denial's reason: the explore block (validated: interact needs disposableData), the test environment's origin and the URL guard's own view.
function context(configPath) {
  if (!configPath) return { problem: 'no qa-config.json was given to the hook' };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (e) { return { problem: `qa-config.json cannot be read (${cut(e.message, 80)})` }; }
  let explore;
  try { explore = cfgLib.validate(doc && doc.explore, 'qa-config.json'); } catch (e) { return { problem: e.message }; }
  if (!explore) return { problem: 'qa-config.json has no "explore" block: the exploratory stage is not turned on' };
  const base = doc.environments && doc.environments.testEnvironmentBaseUrl;
  const origin = originOf(base);
  if (!origin) return { problem: 'environments.testEnvironmentBaseUrl is not an http(s) URL the guard can compare against' };
  const { cfg, error } = loadConfig(configPath);
  if (error) return { problem: error };
  return { explore, base, origin, urlCfg: { ...cfg, mode: 'enforce' } };
}

// Is this URL one the session may be on or go to? Same origin as the test environment, and the URL guard (production patterns first) agrees.
function urlOk(url, ctx) {
  const o = originOf(url);
  if (!o || !sameOrigin(url, ctx.base)) return false;
  return urlDecide(url, ctx.urlCfg).decision === 'allow';
}

function decidePre({ payload, configPath, dir, env = process.env } = {}) {
  if (!dirOk(dir)) return deny('NO_STATE', 'the exploratory run has no state folder, so nothing can be counted or logged');
  const f = files(dir);
  const finish = (r, tool, extra = {}) => { appendLog(dir, { phase: 'pre', tool: cut(tool, 120), decision: r.decision, ...(r.code ? { code: r.code } : {}), ...extra }); return r; };
  if (!isObject(payload) || typeof payload.tool_name !== 'string' || payload.tool_name === '') return finish(deny('BAD_INPUT', 'the tool call could not be read'), isObject(payload) ? payload.tool_name : '');
  const tool = payload.tool_name;
  const halted = haltSource({ env, configFile: configPath, projectDir: env.CLAUDE_PROJECT_DIR || '', cwd: process.cwd() });
  if (halted) return finish(deny('HALTED', `the kill switch is on (${halted.where}): the exploratory session is stopped`), tool);
  if (fs.existsSync(f.wire)) { let why = ''; try { why = fs.readFileSync(f.wire, 'utf8'); } catch { /* unreadable: still tripped */ } return finish(deny('TRIPWIRE', `an earlier call left the test environment (${cut(why, 200)}): every later call is refused`), tool); }
  const ctx = context(configPath);
  if (ctx.problem) return finish(deny('CONFIG', ctx.problem), tool);
  const { explore } = ctx;
  // The answer tool. With --json-schema the CLI gives the session one more tool, a built-in named exactly StructuredOutput, and the findings document is its input: it browses nothing, reads
  // nothing and writes nothing, and without it the session cannot answer at all (the first live run showed this). It is logged like every call (the launcher compares the count of decisions with
  // the session's own tool calls) but is not a step: a session that used its whole budget must still be able to report. The kill switch, the tripwire and the config checks above still apply.
  if (tool === ANSWER_TOOL) return finish({ decision: 'allow' }, tool);
  const cls = cfgLib.classOf(explore, tool);
  if (!cls) return finish(deny('TOOL_NOT_ALLOWED', `${cut(tool, 80)} is not a tool the exploratory session may use in ${explore.mode} mode`), tool);

  const input = payload.tool_input === undefined || payload.tool_input === null ? {} : payload.tool_input;
  if (!isObject(input)) return finish(deny('ARGS', 'the tool arguments are not an object'), tool);
  const keys = Object.keys(input).map((k) => k.toLowerCase());
  // The page's network log must be read whole: by default the list holds only what came after the LAST navigation, and a filter hides requests; a read that did not say all: true and carry no filter
  // would let a request the page made earlier, or one the filter skipped, go unseen. (A denied call uses no step.)
  if (tool === `mcp__${explore.server}__browser_network_requests` && (input.all !== true || (input.filter !== undefined && input.filter !== ''))) {
    return finish(deny('ARGS', 'read the whole network log: pass all: true and no filter (the default list is cleared by each navigation, and a filter hides requests)'), tool);
  }
  if (keys.includes('filename')) return finish(deny('ARGS', 'a filename argument would write a file: the session writes nothing but what the launcher\'s own browser configuration saves'), tool);
  if (cls !== 'navigate' && keys.some((k) => k === 'url' || k === 'uri' || k === 'href')) return finish(deny('ARGS', 'a URL argument on a tool that is not for navigating'), tool);

  let urlShown;
  if (cls === 'navigate') {
    const url = input.url;
    urlShown = cut(url, 200);
    if (typeof url !== 'string' || url.trim() === '' || url.length > MAX_URL) return finish(deny('URL', 'navigation needs one http(s) URL'), tool, { url: urlShown });
    if (!urlOk(url, ctx)) return finish(deny('URL', `${cut(url, 120)} is not on the test environment's origin (${ctx.origin.text}), or is a production URL`), tool, { url: urlShown });
  }
  if (cls === 'interact') {
    // by what the arguments carry, not by the tool's name: any interact tool that types, submits or names an element is held to the same rules
    if (input.submit === true) return finish(deny('ARGS', 'an action that submits is not allowed: a form submit changes data'), tool);
    if (input.text !== undefined && !(typeof input.text === 'string' && input.text.length <= MAX_TYPED && !/[\u0000-\u001f\u007f]/.test(input.text))) return finish(deny('ARGS', 'typed text must be one short line with no control characters (a newline presses Enter and can submit a form)'), tool);
    for (const k of ['element', 'target', 'ref']) if (input[k] !== undefined && SENSITIVE.test(typeof input[k] === 'string' ? input[k] : JSON.stringify(input[k]))) return finish(deny('ARGS', 'acting on what looks like a password, key or card field is not allowed'), tool);
  }
  // Parallel calls run their hooks at the same time, so a read-then-append would let a batch all see room. Append first (one O_APPEND write is atomic), then count: this call's position
  // is at most the count, so it is allowed only if the count is within the budget, and at most maxSteps calls ever are. A call over budget leaves its line behind, which is harmless.
  try { fs.appendFileSync(f.steps, `${new Date().toISOString()} ${cut(tool, 80)}\n`); } catch { return finish(deny('NO_STATE', 'the step count could not be written'), tool); }
  let used = Infinity;
  try { used = fs.readFileSync(f.steps, 'utf8').split('\n').filter(Boolean).length; } catch { /* cannot count: closed */ }
  if (used > explore.maxSteps) return finish(deny('BUDGET', `the step budget (${explore.maxSteps}) is used up`), tool);
  if (tool === `mcp__${explore.server}__browser_network_requests`) { try { fs.appendFileSync(f.net, 'readstart\n'); } catch { /* the read's own result then cannot be placed: it is not counted as complete */ } }
  return finish({ decision: 'allow' }, tool, urlShown ? { url: urlShown } : {});
}

// Every string in what a tool returned (a string, or an object with content parts), bounded.
// Every string, with `budget.over` set when there was more than the budget (or it nested too deep, or had too many parts): the caller must not treat unread text as clean.
function strings(v, out = [], depth = 0, budget = { left: MAX_RESPONSE, over: false }) {
  if (depth > 6) { budget.over = true; return out; }
  if (typeof v === 'string') { if (v.length > budget.left) { budget.over = true; return out; } budget.left -= v.length; out.push(v); } else if (Array.isArray(v)) {
    if (v.length > 1000) budget.over = true;
    for (const x of v.slice(0, 1000)) strings(x, out, depth + 1, budget);
  } else if (isObject(v)) {
    const vals = Object.values(v);
    if (vals.length > 200) budget.over = true;
    for (const x of vals.slice(0, 200)) strings(x, out, depth + 1, budget);
  }
  return out;
}

// The page's own network log, as browser_network_requests prints it: one line per request, "<n>. [GET] <url> => [200] OK" or "=> [FAILED] net::ERR_...". Two things are kept, as host:port with the
// scheme's default port filled in:
//   seen     every host the PAGE asked for. The launcher's proxy refuses every host but the test environment's and cannot tell a request the page made from one the BROWSER made on its own
//            (autofill, updates, connectivity checks: found live, hosts that appear nowhere in the app were proposed as bugs); the page's log holds only the page's.
//   blocked  hosts other than the test environment's whose request FAILED because the browser server's origin setting or the proxy stopped it (ERR_BLOCKED_BY_CLIENT, ERR_TUNNEL_CONNECTION_FAILED).
//            The page's own off-origin requests end here, before they reach the proxy (found live), so this is where "the app calls another host" is seen, by code.
// `read` says the session looked at the log at all: a run that never did cannot say what the page asked for.
const NET_TARGET = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+):\d{1,5}$/;
const MAX_NET_TARGETS = 2000;
const DEFAULT_PORT = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' };
const BLOCKED = /=>\s*\[FAILED\]\s*net::ERR_(?:BLOCKED_BY_CLIENT|TUNNEL_CONNECTION_FAILED)\b/;
// A request line is "<n>. [METHOD] <url> ..." and starts the line: the pattern is anchored because the same response can carry text the page controls (a title, a header, a body), which must not be able to
// pass for a request. Only the list tool is read, for the same reason (the detail tool prints headers and bodies).
const REQUEST_LINE = /^\d+\.\s+\[[A-Za-z]+\]\s+(\S+)(.*)$/;
// The response is sections, "### <title>" and then lines, and the Result section comes first. Later sections carry text the PAGE wrote (a dialog's message, a title) with line breaks it chose, so a request
// line, or a "### Result" heading, can be written into them: only the lines of the first section count, and only if the response begins with it. (A request line itself has no line break: a URL cannot.)
function resultLines(text) {
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length && lines[i].trim() === '') i += 1;
  if (lines[i] !== '### Result') return [];
  const out = [];
  for (let j = i + 1; j < lines.length && !lines[j].startsWith('### '); j += 1) out.push(lines[j]);
  return out;
}
function networkTargets(texts, originTarget) {
  const seen = new Set();
  const blocked = new Set();
  let truncated = false;
  for (const text of texts) {
    for (const line of resultLines(text)) {
      const m = REQUEST_LINE.exec(line);
      if (!m) continue;
      let u;
      try { u = new URL(m[1]); } catch { continue; }
      const port = u.port || DEFAULT_PORT[u.protocol];
      if (!port || !u.hostname) continue;
      const target = `${u.hostname.toLowerCase()}:${port}`;
      if (!NET_TARGET.test(target)) continue;
      if (seen.size < MAX_NET_TARGETS) seen.add(target); else if (!seen.has(target)) truncated = true;
      if (target !== originTarget && BLOCKED.test(m[2])) { if (blocked.size < MAX_NET_TARGETS) blocked.add(target); else if (!blocked.has(target)) truncated = true; }
    }
  }
  return { seen: [...seen], blocked: [...blocked], truncated };
}
const isNetworkLog = (tool, server) => tool === `mcp__${server}__browser_network_requests`;

// -> { read, complete, truncated, seen[], blocked[] }: what the page's network log showed in this run, well-formed entries only. `complete` is a read with nothing loaded or done to the page after it:
// a read is a snapshot, and a page that changed afterwards may have made requests nobody saw.
function readNetworkLog(dir) {
  const out = { read: false, complete: false, truncated: false, seen: [], blocked: [] };
  let text = '';
  try { text = fs.readFileSync(files(dir).net, 'utf8'); } catch { return out; }
  const seen = new Set();
  const blocked = new Set();
  // Events are in the order the hooks wrote them: "readstart" when a read was allowed to begin, "read" when its result came back, "nav" when a call that can change the page finished. A change that
  // finished after a read BEGAN is not covered by it (the page may have changed while it ran), so the read's mark is the count of changes at its start, and the log is complete only if none came since.
  let navs = 0;
  let pending = null;
  let readMark = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim().toLowerCase();
    if (line === 'readstart') { pending = navs; continue; }
    if (line === 'read') { out.read = true; readMark = pending !== null ? pending : navs; pending = null; continue; }
    if (line === 'nav') { navs += 1; continue; }
    if (line === 'truncated') { out.truncated = true; continue; }
    const m = /^(seen|blocked) (\S+)$/.exec(line);
    if (m && NET_TARGET.test(m[2])) (m[1] === 'seen' ? seen : blocked).add(m[2]);
  }
  out.complete = out.read && navs === readMark;
  out.seen = [...seen];
  out.blocked = [...blocked];
  return out;
}

// A tool that only looks. Every other tool of the browser server can load a page, wait for one or act on one, so a read before it is no longer the whole story.
const PURE_OBSERVERS = ['browser_snapshot', 'browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_network_request'];
const changesPage = (tool, server) => { const prefix = `mcp__${server}__`; return typeof tool === 'string' && tool.startsWith(prefix) && !PURE_OBSERVERS.includes(tool.slice(prefix.length)); };

// PostToolUseFailure: a call that failed may still have started a load (a navigation that timed out has requested its page). It marks the page as changed, and does nothing else: it is not a completed call.
function decideFail({ payload, configPath, dir } = {}) {
  if (!dirOk(dir) || !isObject(payload) || typeof payload.tool_name !== 'string') return { tripped: false };
  const ctx = context(configPath);
  const server = ctx.problem ? null : ctx.explore.server;
  const note = server === null || changesPage(payload.tool_name, server);
  if (note) { try { fs.appendFileSync(files(dir).net, 'nav\n'); } catch { /* the log then reads as complete when it may not be: said by the launcher's other warnings, and a failed write here is rare */ } }
  appendLog(dir, { phase: 'fail', tool: cut(payload.tool_name, 120), decision: note ? 'marked' : 'noted' });
  return { tripped: false };
}

function decidePost({ payload, configPath, dir } = {}) {
  if (!dirOk(dir)) return { tripped: true, reason: 'NO_STATE' };
  const f = files(dir);
  const trip = (reason, tool) => {
    try { fs.writeFileSync(f.wire, cut(reason, 300), { flag: 'wx' }); } catch { /* already tripped, or unwritable: the launcher's counts catch the latter */ }
    appendLog(dir, { phase: 'post', tool: cut(tool, 120), decision: 'trip' });
    return { tripped: true, reason };
  };
  if (!isObject(payload) || typeof payload.tool_name !== 'string') return trip('the result of a tool call could not be read', '');
  const ctx = context(configPath);
  if (ctx.problem) return trip(`the config could not be checked (${ctx.problem})`, payload.tool_name);
  const budget = { left: MAX_RESPONSE, over: false };
  const texts = strings(payload.tool_response, [], 0, budget);
  if (budget.over) return trip('a tool response was too large or too deeply nested to check for the page URL', payload.tool_name);
  let onOrigin = false;
  for (const text of texts) {
    for (const m of text.matchAll(/Page URL:\s*(\S+)/g)) {
      const url = m[1];
      if (url === 'about:blank' || /^chrome-error:\/\//.test(url)) continue;
      if (!urlOk(url, ctx)) return trip(`after ${cut(payload.tool_name, 60)} the page was at ${cut(url, 160)}`, payload.tool_name);
      onOrigin = true;
    }
  }
  const note = (lines) => { try { fs.appendFileSync(f.net, `${lines.join('\n')}\n`); } catch { /* a log that cannot be written is a log that was not read: the launcher says so */ } };
  if (isNetworkLog(payload.tool_name, ctx.explore.server)) {
    const originTarget = `${ctx.origin.host.includes(':') ? `[${ctx.origin.host}]` : ctx.origin.host}:${ctx.origin.port}`;
    const { seen, blocked, truncated } = networkTargets(texts, originTarget);
    note(['read', ...seen.map((h) => `seen ${h}`), ...blocked.map((h) => `blocked ${h}`), ...(truncated ? ['truncated'] : [])]);
  } else {
    // a page loaded, waited on or acted on since the last read: what it asked for after that was not seen
    if (changesPage(payload.tool_name, ctx.explore.server)) note(['nav']);
  }
  // `page: true` is the sign that the browser really showed a page on the test environment: the launcher will not believe a run in which none ever did
  appendLog(dir, { phase: 'post', tool: cut(payload.tool_name, 120), decision: 'ok', ...(onOrigin ? { page: true } : {}) });
  return { tripped: false };
}

// The guard log as numbers: how many calls the hook decided, how many of each, and whether the wire is tripped. A line that does not parse (a torn write) is counted, not trusted.
function readGuardLog(dir) {
  const out = { pre: 0, allow: 0, deny: 0, post: 0, pages: 0, tripped: false, torn: 0 };
  let text = '';
  try { text = fs.readFileSync(files(dir).log, 'utf8'); } catch { /* none yet */ }
  for (const line of text.split('\n').filter(Boolean)) {
    let r;
    try { r = JSON.parse(line); } catch { out.torn += 1; continue; }
    if (r.phase === 'pre') { out.pre += 1; if (r.decision === 'allow') out.allow += 1; else out.deny += 1; } else if (r.phase === 'post') { out.post += 1; if (r.page === true) out.pages += 1; }
  }
  out.tripped = fs.existsSync(files(dir).wire);
  return out;
}

function main(argv = process.argv.slice(2), env = process.env) {
  const phase = argv[0];
  if (env.QA_AUTONOMOUS !== '1' || env.QA_EXPLORE !== '1') { process.stdout.write(`${phase === 'post' || phase === 'fail' ? 'ok' : 'allow'}\n`); return 0; }
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
  let payload;
  try { payload = JSON.parse(raw); } catch { payload = undefined; }
  const args = { payload, configPath: env.QA_EXPLORE_CONFIG, dir: env.QA_EXPLORE_DIR, env };
  if (phase === 'fail') { decideFail(args); process.stdout.write('ok\n'); return 0; }
  if (phase === 'post') {
    const r = decidePost(args);
    process.stdout.write(`${r.tripped ? 'trip' : 'ok'}\n${r.reason || ''}\n`);
    return 0;
  }
  const r = decidePre(args);
  process.stdout.write(`${r.decision}\n${r.reason || ''}\n`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(); } catch (e) { process.stderr.write(`explore-guard: ${e.message}\n`); process.exitCode = 1; }
}

module.exports = { decidePre, decidePost, decideFail, readGuardLog, readNetworkLog, main, SENSITIVE };
