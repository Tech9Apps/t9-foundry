#!/usr/bin/env node
'use strict';

// The one code path in the harness that pushes. Phase 2's promise was "heal.js has no code path that publishes"; this is the narrower promise that replaces it:
// one script pushes, branches the harness itself made and kept, each behind its OWN tier, and a person merges. Two kinds exist: a self-heal (kept by heal.js, tier
// healTests) and a quarantine change (kept by scripts/quarantine/apply.js, tier quarantine). Which one a branch is comes from the ledger record that kept it, never from its
// name or a flag; a branch both kinds claim is refused, and each kind is checked against its own tier only.
//
//   node scripts/autonomy/publish-heal.js --branch qa/heal-... | qa/quarantine-... [--base B] [--remote R] [--cwd D] [--config P] [--ledger-dir D] [--run-id ID]
//                                         [--tier action=tier ...] [--dry-run] [--preview] [--approved RUN]
//
// It pushes ONE branch that heal.js (heal.end) or apply.js (quarantine.end) made and kept (the ledger holds that record with outcome `kept` for it) and opens a pull request for it. It refuses: a ref that is not
// refs/heads/qa/<plain name> (so never a default branch), a name that is shell-unsafe, an option, a path trick or a pattern, a ref that is a symlink, a tag, or not a local
// branch, a branch with no commits beyond the default branch, a remote that is not one of this repository's, and a repository whose default branch cannot be found. The push
// names exactly one ref (the commit the heal kept) and has no force: a branch that is not a fast-forward is refused. Opening a pull request is not a merge: the pull request is based on the default
// branch (or --base) and a person reviews and merges it. It runs only when the branch's own action (healTests, or quarantine) is auto, with the kill switch off and a config-resolved context (lib/may-write.js), and the
// allowance is on the ledger's audit log before the push. --preview checks everything and writes nothing, at any tier.
// Output: { ok, data: { status: published | preview, branch, base, remote, url?, deduplicated? } } or { ok: false, error: { code, message } }.
// Exit 0 = done, 1 = refused or failed, 2 = usage, 3 = halted by the kill switch.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { usage, codedError, jsonPrinter, parseFlags } = require('../lib/cli');
const { isValidRunId } = require('../lib/ids');
const { enabledLedger } = require('../ledger/lib/enable');
const { parseTierFlags } = require('./lib/tiers');
const { writeGuard } = require('./lib/may-write');
const { quarantineBranch } = require('../quarantine/branch');
const { keyOf: proposalKey, N: PROPOSAL_N } = require('./lib/quarantine-proposals');

const PART = '[A-Za-z0-9_][A-Za-z0-9._-]*';
const BRANCH = new RegExp(`^qa(/${PART})+$`);
const BASE = new RegExp(`^${PART}(/${PART})*$`);
const REMOTE = new RegExp(`^${PART}$`);
const goodRef = (name, re) => typeof name === 'string' && name.length > 0 && name.length <= 100 && re.test(name) && !name.split('/').some((p) => p.endsWith('.lock') || p.endsWith('.'));

// What a kept branch can be: the ledger record that says so, the action whose tier governs publishing it, and the words used about it.
const KINDS = {
  heal: { record: 'heal.end', action: 'healTests', step: 'publish-heal', title: 'QA self-heal', what: 'self-heal' },
  quarantine: { record: 'quarantine.end', action: 'quarantine', step: 'publish-quarantine', title: 'QA quarantine', what: 'quarantine change' },
};

const FLAGS = {
  '--branch': { key: 'branch' },
  '--approved': { key: 'approved' },
  '--base': { key: 'base' },
  '--remote': { key: 'remote' },
  '--cwd': { key: 'cwd' },
  '--config': { key: 'config' },
  '--ledger-dir': { key: 'ledgerDir' },
  '--run-id': { key: 'runId' },
  '--tier': { key: 'tier', list: true },
  '--dry-run': { key: 'dryRun', set: true },
  '--preview': { key: 'preview', set: true },
};

const firstLine = (e) => String((e && (e.stderr || e.message)) || e).trim().split('\n')[0];
// git runs with no GIT_* variables from the caller's environment (GIT_CONFIG_COUNT/KEY/VALUE, GIT_SSH_COMMAND, GIT_DIR, GIT_EXEC_PATH can each change what is pushed, and where)
const cleanEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_/i.test(k)).concat([['GIT_TERMINAL_PROMPT', '0']]));
const gitRunner = (cwd) => (args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: cleanEnv() }).trim();
const ghRunner = (cwd) => (args) => execFileSync('gh', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
const tryGit = (git, args) => { try { return git(args); } catch { return null; } };

// A ref file that is a symlink, or lives under a symlinked folder, is a way to make one branch name mean another.
function symlinkedRef(git, cwd, branch) {
  const gitPath = tryGit(git, ['rev-parse', '--git-path', `refs/heads/${branch}`]);
  if (gitPath === null) return false;
  const full = path.resolve(cwd, gitPath);
  const root = path.resolve(cwd, tryGit(git, ['rev-parse', '--git-path', 'refs/heads']) || '');
  let at = full;
  while (at.startsWith(root) && at.length >= root.length) {
    try { if (fs.lstatSync(at).isSymbolicLink()) return true; } catch { /* a loose ref that is not there (packed) is not a symlink */ }
    if (at === root) break;
    at = path.dirname(at);
  }
  return false;
}

// What a heal kept is a commit in a repository, not a name: the ledger's heal.end says which commit the branch was left at and which repository it was made in, and only that
// is published. A commit added to the branch afterwards, a branch deleted and made again, or another repository given as --cwd are not what the heal kept.
// Returns the kinds that kept it (none, one, or, wrongly, both).
const keptBy = (ledger, { branch, commit, root }) => {
  const runs = ledger.readAllRuns({ types: Object.values(KINDS).map((k) => k.record) });
  return Object.entries(KINDS).filter(([, k]) => runs.some((r) => r.events.some((e) => e.type === k.record && e.branch === branch && e.outcome === 'kept' && e.commit === commit && e.root === root))).map(([name]) => name);
};

// Repository-local git settings that change where a push goes, what else it sends, or what runs around it. A person's own global settings are theirs; this is the repository.
const PUSH_CONFIG = /^(remote\..+\.(pushurl|push|receivepack|uploadpack|mirror|proxy|vcs)|url\..+|push\..+|core\.(hookspath|sshcommand|gitproxy|fsmonitor|askpass)|include\..+|includeif\..+|http\..+|credential\..+|protocol\..+|alias\..+|transfer\..+|receive\..+)$/i;
const riskyConfig = (git) => {
  let text = '';
  try { text = git(['config', '--local', '--get-regexp', '.']); } catch { return []; } // exit 1: no local settings
  return text.split('\n').map((l) => l.split(/\s/)[0]).filter((k) => PUSH_CONFIG.test(k));
};

// A person's approval of a quarantine proposal, as the audit log has it: the latest decision about the proposal of `proposalRun` is "approved", and it was about the input the harness
// recorded (a `proposal` record with the same hash). The proposal file is not looked at: it is not what is believed.
function approvedBy(ledger, proposalRun) {
  const events = ledger.readAudit().events.filter((e) => e.runId === proposalRun && e.n === PROPOSAL_N && e.key === proposalKey(proposalRun));
  const latest = events.filter((e) => e.type === 'approval').pop();
  return Boolean(latest && latest.decision === 'approved' && events.some((e) => e.type === 'proposal' && e.op === 'quarantine' && e.inputHash === latest.inputHash));
}

async function publish({ branch, base, remote = 'origin', cwd = process.cwd(), ledger, runId = 'publish', guard, approved, git = gitRunner(cwd), gh = ghRunner(cwd), preview = false, warn = () => {} }) {
  if (!goodRef(branch, BRANCH)) throw codedError('BAD_BRANCH', `${JSON.stringify(String(branch).slice(0, 60))} is not a branch name this can publish: it must be qa/ followed by plain names (letters, digits, ".", "_", "-"), at most 100 characters`);
  if (!goodRef(remote, REMOTE)) throw codedError('BAD_REMOTE', `${JSON.stringify(String(remote).slice(0, 60))} is not a plain remote name`);
  if (base !== undefined && !goodRef(base, BASE)) throw codedError('BAD_BASE', `${JSON.stringify(String(base).slice(0, 60))} is not a plain branch name`);
  if (tryGit(git, ['rev-parse', '--git-dir']) === null) throw codedError('NOT_A_REPO', `${cwd} is not a git repository`);
  if (!git(['remote']).split('\n').includes(remote)) throw codedError('BAD_REMOTE', `${remote} is not a remote of this repository`);
  if (tryGit(git, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) === null) throw codedError('NO_SUCH_BRANCH', `${branch} is not a local branch (a tag or a remote-only ref is not published)`);
  if (symlinkedRef(git, cwd, branch)) throw codedError('BAD_REF', `the ref for ${branch} is a symlink, or is under one`);
  const tip = git(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
  let top;
  try { top = fs.realpathSync(git(['rev-parse', '--show-toplevel'])); } catch { top = null; }
  const kinds = keptBy(ledger, { branch, commit: tip, root: top });
  if (!kinds.length) throw codedError('NOT_A_HEAL', `${branch} (at ${tip.slice(0, 12)}) is not what a heal or a quarantine change kept in this repository: the ledger has to say one of them kept this very commit, and nothing may have been added to the branch since`);
  if (kinds.length > 1) throw codedError('AMBIGUOUS_BRANCH', `${branch} is recorded as kept by both a heal and a quarantine change, so which tier governs it is not known: nothing was pushed`);
  const kind = KINDS[kinds[0]];
  // --approved <run id>: a person approved the quarantine proposal of that run (approve.js, in a terminal), which is the authority a `propose` tier waits for. It covers ONE branch, the one
  // that run's proposal builds, and a quarantine change only: never a heal, never another branch, never a tier of `off`.
  if (approved !== undefined) {
    if (kinds[0] !== 'quarantine') throw codedError('NOT_APPROVABLE', `${branch} is not a quarantine change: an approval covers a quarantine proposal and nothing else`);
    if (branch !== quarantineBranch(approved)) throw codedError('NOT_APPROVABLE', `the approval of run ${JSON.stringify(String(approved).slice(0, 60))} covers ${quarantineBranch(approved)}, not ${branch}`);
    // two run ids that share their first 40 characters name the same branch (sanitize cuts there): the record that kept this commit has to be the approved run's own
    const builtBy = ledger.readRun(approved).events.some((e) => e.type === 'quarantine.end' && e.outcome === 'kept' && e.branch === branch && e.commit === tip && e.root === top);
    if (!builtBy) throw codedError('NOT_APPROVABLE', `the approved run ${JSON.stringify(String(approved).slice(0, 60))} did not build ${branch} at ${tip.slice(0, 12)}: another run's branch is not covered by its approval`);
    if (!approvedBy(ledger, approved)) throw codedError('NOT_APPROVED', `the audit log holds no approval of the quarantine proposal of run ${JSON.stringify(String(approved).slice(0, 60))}`);
  }
  const risky = riskyConfig(git);
  if (risky.length) throw codedError('RISKY_GIT_CONFIG', `this repository's git config sets ${risky.slice(0, 4).join(', ')}, which can redirect or add to a push: remove it (git config --unset) and run this again`);
  let fetchUrl; let pushUrl;
  try { fetchUrl = git(['remote', 'get-url', remote]); pushUrl = git(['remote', 'get-url', '--push', remote]); } catch (e) { throw codedError('BAD_REMOTE', `the url of ${remote} cannot be read: ${firstLine(e)}`); }
  if (fetchUrl !== pushUrl) throw codedError('BAD_REMOTE', `${remote} pushes to a different url than it fetches from`);

  const head = tryGit(git, ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]);
  const dflt = head && head.startsWith(`${remote}/`) ? head.slice(remote.length + 1) : null;
  if (!dflt) throw codedError('NO_DEFAULT_BRANCH', `the default branch of ${remote} is not known here, so it cannot be told apart from a heal branch (git remote set-head ${remote} --auto)`);
  if (dflt === branch) throw codedError('BAD_BRANCH', `${branch} is the default branch`);
  const baseBranch = base === undefined ? dflt : base;
  const since = [`refs/remotes/${remote}/${dflt}`, `refs/heads/${dflt}`].find((r) => tryGit(git, ['show-ref', '--verify', '--quiet', r]) !== null);
  if (!since) throw codedError('NO_DEFAULT_BRANCH', `neither ${remote}/${dflt} nor ${dflt} exists here to compare ${branch} with`);
  const range = `${since}..refs/heads/${branch}`;
  const commits = Number(git(['rev-list', '--count', range]));
  if (!(commits > 0)) throw codedError('NOTHING_TO_PUBLISH', `${branch} has no commits beyond ${dflt}`);
  const subjects = git(['log', '--format=%s', '-n', '20', range]).split('\n').map((s) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)).filter(Boolean);
  const facts = { branch, base: baseBranch, remote, commits };
  if (preview) return { status: 'preview', ...facts, subjects };

  const verdict = guard.check([kind.action], { approved: approved !== undefined });
  if (!verdict.ok) {
    if (verdict.code === 'HALTED') { try { ledger.audit(runId, 'halt', { source: verdict.source, action: kind.action, program: 'publish-heal.js' }); } catch (e) { warn(`ledger: ${e.message}`); } }
    throw codedError(verdict.code, verdict.reason);
  }
  const key = `${kind.step}/${branch}`;
  try {
    ledger.audit(runId, 'gate.allow', { action: kind.action, tier: verdict.tier, program: 'publish-heal.js', op: approved !== undefined ? 'push+pr:approved' : 'push+pr', commandHash: crypto.createHash('sha256').update(`${remote}\n${branch}\n${baseBranch}`).digest('hex').slice(0, 16) });
    ledger.audit(runId, 'action.claimed', { key, step: kind.step, target: branch });
  } catch (e) {
    throw codedError('AUDIT', `the allow record could not be written, so nothing was pushed: ${e.message}`);
  }
  const failed = (code, message, extra = {}) => {
    try { ledger.audit(runId, 'action.failed', { key, code, message }); } catch (e) { warn(`ledger: ${e.message}`); }
    return Object.assign(codedError(code, message), extra);
  };

  try { git(['-c', 'core.hooksPath=/dev/null', '-c', 'push.followTags=false', 'push', '--no-verify', '--no-follow-tags', '--no-recurse-submodules', remote, `${tip}:refs/heads/${branch}`]); } catch (e) { throw failed('PUSH_FAILED', `git push of ${branch} failed (nothing was forced): ${firstLine(e)}`, { pushed: false }); }

  let url;
  let deduplicated = false;
  try {
    const open = JSON.parse(gh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url']) || '[]');
    if (Array.isArray(open) && open.length && typeof open[0].url === 'string') { url = open[0].url; deduplicated = true; } else {
      const body = [`Opened by the QA harness (${kind.what}), run ${runId}. Nothing here is merged automatically: review the change and merge it yourself, or close it.`, '', 'Commits:', ...subjects.map((s) => `- ${s}`)].join('\n');
      url = String(gh(['pr', 'create', '--base', baseBranch, '--head', branch, '--title', `${kind.title}: ${branch}`, '--body', body])).trim().split('\n').pop();
    }
  } catch (e) {
    throw failed('PR_FAILED', `${branch} was pushed, but the pull request could not be opened: ${firstLine(e)}. Run this again to open it`, { pushed: true });
  }
  const number = /\/pull\/(\d+)\b/.exec(url);
  try { ledger.audit(runId, 'action.done', { key, ...(number ? { id: number[1] } : {}), url, ...(deduplicated ? { deduplicated: true } : {}) }); } catch (e) { warn(`ledger: ${e.message}`); }
  return { status: 'published', ...facts, pushed: true, url, ...(deduplicated ? { deduplicated: true } : {}) };
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr, now = Date.now, gh, stdin = process.stdin } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: publish-heal.js --branch <qa/heal-... | qa/quarantine-...> [--base B] [--remote R] [--cwd D] [--config P] [--ledger-dir D] [--run-id ID] [--tier action=tier ...] [--dry-run] [--preview] [--approved RUN]\n');
      return argv.length ? 0 : 2;
    }
    const opts = parseFlags(argv, FLAGS);
    if (!opts.branch) throw usage('--branch <qa/heal-... | qa/quarantine-...> is required');
    if (opts.runId !== undefined && !isValidRunId(opts.runId)) throw usage('--run-id must be 1-128 characters with no control characters');
    const cwd = opts.cwd || process.cwd();
    const led = enabledLedger({ configPath: opts.config, env, ledgerDir: opts.ledgerDir, now });
    if (!led) throw usage('publish-heal.js publishes what the ledger says a heal kept: add a `ledger` block to qa-config.json or pass --ledger-dir');
    if (opts.approved !== undefined) {
      if (env.QA_AUTONOMOUS !== undefined && env.QA_AUTONOMOUS !== '' && env.QA_AUTONOMOUS !== '0') throw usage('--approved is a person\'s approval (approve.js): this is an autonomous run (QA_AUTONOMOUS is set), so nothing was published');
      if (!stdin || stdin.isTTY !== true) throw usage('--approved is a person\'s approval, given at a terminal (stdin is not one here), so nothing was published');
      if (!isValidRunId(opts.approved)) throw usage('--approved takes the run id of the proposal a person approved');
    }
    const guard = writeGuard({ env, configPath: opts.config, tierFlags: parseTierFlags(opts.tier), dryRun: opts.dryRun === true, cwd });
    const data = await publish({
      branch: opts.branch, base: opts.base, remote: opts.remote, approved: opts.approved, cwd, ledger: led.ledger, guard, preview: opts.preview === true, warn: (m) => stderr.write(`publish-heal.js: ${m}\n`),
      runId: opts.runId || env.QA_RUN_ID || `publish-${new Date(now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`, ...(gh ? { gh } : {}),
    });
    out({ ok: true, data });
    return 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`publish-heal.js: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message, ...(err.pushed !== undefined ? { pushed: err.pushed } : {}) } });
    return err && err.code === 'HALTED' ? 3 : 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { main, publish, goodRef, BRANCH, FLAGS, KINDS };
