'use strict';

// The exploratory stage of a launcher run (design: docs/phase-5-design.md, "The session"). The launcher calls this for `explore` runs; it does everything between "the project turned the stage
// on" and "here is a plan for propose.js", and nothing after: filing is the launcher's act/propose stages, behind the propose cap.
//
// In order: validate the config (the explore block, a test environment on its own origin that is not a production pattern, a storage state outside the repository) -> look at the kill switch ->
// start the origin-locking proxy -> write the generated MCP config and hooks file -> run the model session in an empty folder of its own -> close the proxy -> check the proof (the session's tool-call
// count against the hook's log, the tripwire) -> validate the findings in code -> add what the proxy refused -> write the plan and the drafts.
// Any failure of the proof is a harness error and the findings are thrown away: a run whose guard cannot be shown to have run is not a run that found nothing.
const fs = require('fs');
const os = require('os');
const path = require('path');
const cfgLib = require('./config');
const { originOf, mcpConfig } = require('./mcp');
const { buildSettings, writeSettings } = require('./settings');
const { buildExploreArgs, assertSafeExploreArgs, explorePrompt, parseStream, reconcile } = require('./session');
const { parseFindings } = require('./findings');
const { buildPlan } = require('./verdicts');
const { readGuardLog, readNetworkLog } = require('../../hooks/lib/explore-guard');
const { loadConfig, decide: urlDecide } = require('../../hooks/lib/url-guard');

const TARGET = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+):\d{1,5}$/; // host:port, as the proxy and the page's network log both write it
const fail = (status, error, extra = {}) => ({ status, error, warnings: [], spent: { costUsd: null, turns: null }, findings: 0, ...extra });
const mkdir = (p) => fs.mkdirSync(p, { mode: 0o700 });

// What the stage needs from the project before anything starts. -> { origin, base, explore } or { error }.
function inspect({ configFile, runCwd }) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { return { error: `qa-config.json cannot be read (${String(e.message).split('\n')[0].slice(0, 100)})` }; }
  let explore;
  try { explore = cfgLib.validate(doc && doc.explore, 'qa-config.json'); } catch (e) { return { error: e.message }; }
  if (!explore) return { off: true };
  const base = doc.environments && doc.environments.testEnvironmentBaseUrl;
  const origin = originOf(base);
  if (!origin) return { error: 'environments.testEnvironmentBaseUrl must be an http or https URL: the exploratory session needs a test environment to look at' };
  const { cfg, error } = loadConfig(configFile);
  if (error) return { error };
  if (urlDecide(base, { ...cfg, mode: 'enforce' }).decision !== 'allow') return { error: 'environments.testEnvironmentBaseUrl is a production URL (or matches a production pattern): the exploratory session will not be pointed at it' };
  if (explore.storageStatePath) {
    if (cfgLib.insideRepo(explore.storageStatePath, runCwd)) return { error: 'explore.storageStatePath is inside the repository: it is a credential and must live outside it' };
    let st = null;
    try { st = fs.statSync(explore.storageStatePath); } catch { st = null; }
    if (!st || !st.isFile()) return { error: 'explore.storageStatePath is not a file: the storage state is supplied by the owner and is never created by the harness' };
  }
  return { base, origin, explore };
}

async function exploreStage({ runId, runCwd, configFile, repoRoot, env, exec, claudeBin = 'claude', model, sessionCap, wallMs, startProxy, halted }) {
  const info = inspect({ configFile, runCwd });
  if (info.off) return { status: 'off', warnings: [], spent: { costUsd: null, turns: null }, findings: 0 };
  if (info.error) return fail('harness', info.error);
  const { origin, base, explore } = info;
  if (halted('before-explore')) return fail('halted');

  const runDir = path.join(runCwd, 'qa-results', 'explore', runId);
  const guardDir = path.join(runDir, 'guard');
  const browserDir = path.join(runDir, 'browser');
  let workDir = null;
  const planFile = path.join(runDir, 'plan.json');
  let proxy = null;
  try {
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(runCwd, 'qa-results', 'explore'), { recursive: true });
    for (const d of [runDir, guardDir, browserDir]) mkdir(d);
    // The session's own folder: empty, private, and OUTSIDE the project, so the project's settings, memory and git root are not the session's (print mode loads them from where it runs).
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-explore-work-'));
    if (cfgLib.insideRepo(workDir, runCwd)) throw new Error('the temporary folder is inside the project; set TMPDIR to somewhere outside it');
    proxy = await startProxy({ allow: [{ host: origin.host, port: origin.port }] });

    const mcpFile = path.join(runDir, 'mcp.json');
    const settingsFile = path.join(runDir, 'settings.json');
    // Chromium sends WebRTC over UDP outside an HTTP proxy unless told not to; a page could use that to reach another host. Whether the switch is honoured is a live check (design, "Gates").
    const browserFile = path.join(runDir, 'browser.json');
    writeSettings(browserFile, { browser: { launchOptions: { args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] } } });
    writeSettings(mcpFile, mcpConfig({ server: explore.server, version: explore.serverVersion, proxyPort: proxy.port, origin: origin.text, outputDir: browserDir, browserConfig: browserFile, ...(explore.storageStatePath ? { storageState: explore.storageStatePath } : {}) }));
    writeSettings(settingsFile, buildSettings({ harness: repoRoot, configPath: path.resolve(configFile), dir: guardDir }));
    const args = buildExploreArgs({ maxBudgetUsd: sessionCap, model, mcpConfigPath: mcpFile, settingsPath: settingsFile, allowedTools: cfgLib.allowedTools(explore), server: explore.server });
    assertSafeExploreArgs(args, { server: explore.server });

    let r;
    try { r = await exec(claudeBin, args, { env, cwd: workDir, group: true, input: explorePrompt({ origin: origin.text, startUrl: base, maxSteps: explore.maxSteps, mode: explore.mode }), timeoutMs: wallMs }); } catch (e) { r = { code: 1, stdout: '', stderr: e.message }; }
    const denied = proxy.denied.slice();
    await proxy.close();
    proxy = null;

    const stream = parseStream(r.stdout);
    if (!stream.ok) return fail('harness', `${stream.error}${r.code ? ` (the session exited ${r.code})` : ''}`);
    const spent = { costUsd: stream.session.costUsd, turns: stream.session.turns };
    try { fs.writeFileSync(path.join(runDir, 'session-tools.json'), JSON.stringify(stream.calls), { mode: 0o600 }); } catch { /* a diagnostic: its absence never changes the run */ }
    const proof = reconcile({ toolUses: stream.hookedToolUses, guard: readGuardLog(guardDir), calls: stream.calls });
    if (!proof.ok) return fail('harness', proof.reason, { spent, toolCalls: stream.toolUses });
    if (stream.session.stop) return fail('budget', `the session stopped at its ${stream.session.stop} cap`, { spent, toolCalls: stream.toolUses });
    if (!stream.session.ok) return fail('harness', `the session failed: ${stream.session.error || 'no reason given'}`, { spent, toolCalls: stream.toolUses });

    // an answer that is not a findings document is a failed session, not "nothing found": prose, an array, `{}` or a schema the CLI did not apply would otherwise read as a clean site
    const answer = stream.session.drafts;
    if (!answer || typeof answer !== 'object' || Array.isArray(answer) || !Array.isArray(answer.findings)) return fail('harness', 'the session\'s answer was not a findings document ({"findings":[...]}): nothing can be said about the site', { spent, toolCalls: stream.toolUses });
    const parsed = parseFindings(answer, { origin: origin.text });
    const warnings = [];
    if (parsed.dropped) warnings.push(`${parsed.dropped} finding(s) were dropped: ${parsed.reasons.join('; ')}`);
    // What the PAGE asked for comes from its own network log. A host it shows as blocked is the app's, and so is a refusal by the proxy whose host the log also shows; a refusal the log does not show is
    // the browser's own background traffic (reaches the proxy too) and is named in a warning, never dropped silently. A session that never read the log cannot say what the page asked for: also a warning.
    const log = readNetworkLog(guardDir);
    const seen = new Set(log.seen);
    const norm = (d) => (d && typeof d.target === 'string' ? d.target.toLowerCase() : '');
    const unattributed = [...new Set(denied.filter((d) => !seen.has(norm(d))).map(norm).filter((x) => TARGET.test(x)))];
    const ofPage = [...new Set([...denied.filter((d) => seen.has(norm(d))).map(norm), ...log.blocked])].map((target) => ({ target, why: 'off-origin request' }));
    const unparsed = denied.filter((d) => !TARGET.test(norm(d))).length; // a malformed CONNECT, an Upgrade: no host to name, and not dropped without a trace
    if (!log.read) warnings.push('the session did not read the page\'s network log, so requests the page made to other hosts may be missing from this run\'s findings');
    else if (!log.complete) warnings.push('the session loaded or acted on a page after it last read the page\'s network log, so requests the page made to other hosts after that may be missing from this run\'s findings');
    if (log.truncated) warnings.push('the page\'s network log held more requests than the run records, so some hosts may be missing from this run\'s findings');
    if (unparsed) warnings.push(`${unparsed} refusal(s) by the proxy had no host and port to attribute (a malformed request or an upgrade attempt); they are counted in findings.json`);
    if (unattributed.length) warnings.push(`${unattributed.length} refused request(s) were not in the page's network log, so they are not reported as the app's (most likely the browser's own background traffic): ${unattributed.slice(0, 8).join(', ')}${unattributed.length > 8 ? ', …' : ''}`);
    const { plan, drafts } = buildPlan({ runId, findings: parsed.findings, offOrigin: ofPage });
    warnings.push(...plan.warnings);
    fs.writeFileSync(planFile, JSON.stringify({ ok: true, data: plan }), { mode: 0o600 });
    fs.writeFileSync(path.join(runDir, 'findings.json'), JSON.stringify({ findings: parsed.findings, refused: ofPage.map((d) => d.target), refusedUnattributed: unattributed, refusedUnparsed: unparsed }), { mode: 0o600 });
    return { status: 'ok', warnings, spent, findings: plan.actions.length, toolCalls: stream.toolUses, planFile, drafts };
  } catch (e) {
    return fail('harness', `the exploratory stage could not be run: ${String(e && e.message).split('\n')[0].slice(0, 200)}`);
  } finally {
    if (proxy) { try { await proxy.close(); } catch { /* it was being closed anyway */ } }
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = { exploreStage, inspect };
