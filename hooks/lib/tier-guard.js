#!/usr/bin/env node
'use strict';

// The tier gate's reader, shared by hooks/tier-guard.sh and its tests (docs/phase-4-design.md, "The tier gate"). It reads one PreToolUse hook input
// (JSON on stdin), decides, and prints `allow` or `deny` on the first line (a denial's reason after it) so the shell needs no jq to act on it.
// It always exits 0: a crash or a missing answer is the shell's cue to deny, never to allow.
//
// What it decides, in order, for an autonomous run (QA_AUTONOMOUS=1; the shell does not call this otherwise):
//   1. the kill switch (QA_KILL=1, or a .qa-halt file next to qa-config.json) denies every command that writes
//   2. a config it cannot read, or an `autonomy` block it cannot use, denies every command (fail closed, as prod-guard does)
//   3. the command is parsed into words, never matched as a raw string, and each simple command is classified: a read or a local run (allowed), or a
//      write that belongs to one action (draftTests, postTests, postResults, fileBug, healTests, quarantine) or to none (always denied: push, an arbitrary API write)
//   4. a write is allowed only at tier `auto` (after --tier tightening and dry-run, from QA_TIERS and QA_DRY_RUN); `propose` and `off` deny
//   5. when the run's context was resolved inline (QA_CONTEXT_MODE=inline) every write is denied, whatever the config says (plan finding F6)
//   An allowed write leaves a gate.allow record in the ledger's audit.jsonl first: no audit record, no write.
//
// What it is not: it reads the Bash commands the model issues. It does not see what a script does inside a process it allowed, so the writes sit
// behind a few scripts with their own checks, and a command it cannot parse is denied rather than guessed at.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ACTIONS, TIERS, autonomyConfig, parseTierFlags, resolve, looseness } = require('../../scripts/autonomy/lib/tiers');
const { ledgerConfig } = require('../../scripts/ledger/lib/config');
const { isSafeFile: isSafeQuarantineFile } = require('../../scripts/quarantine/config');

const MAX_DEPTH = 6;
const MAX_COMMAND_BYTES = 256 * 1024;
const DYNAMIC = /[$\u0001]/;
const MAX_WORK = 4000; // simple commands examined per check: a chain of wrappers must not make the gate slow enough to be timed out
let work = 0;
const tick = () => { work += 1; if (work > MAX_WORK) throw unparseable('too complex to check'); };

class Unparseable extends Error {}
const unparseable = (m) => new Unparseable(m);

// ---------------------------------------------------------------------------------------------------------------------------------
// Words. A small shell scanner: quotes, escapes, command separators, and the substitutions that run another command ($(...), backticks, <(...)),
// which come back as `nested` text to classify too. A construct it does not model (a here-document, an unmatched quote or bracket) is refused.
// ---------------------------------------------------------------------------------------------------------------------------------
function matchClose(input, from, open, close) { // index of the bracket that closes the one opened just before `from`, or -1
  let depth = 1;
  for (let i = from; i < input.length; i += 1) {
    const c = input[i];
    if (c === '\\') { i += 1; continue; }
    if (c === "'") { const j = input.indexOf("'", i + 1); if (j < 0) return -1; i = j; continue; }
    if (c === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') { if (input[i] === '\\') i += 1; i += 1; }
      if (i >= input.length) return -1;
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

function scan(input) {
  const segments = [];
  const nested = [];
  let words = [];
  let cur = null;
  const endWord = () => { if (cur !== null) { words.push(cur); cur = null; } };
  const endSegment = () => { endWord(); if (words.length) segments.push(words); words = []; };
  const add = (s) => { cur = (cur === null ? '' : cur) + s; };
  const substitution = (text) => { nested.push(text); add('\u0001'); };
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    const next = input[i + 1];
    if (c === "'") {
      const j = input.indexOf("'", i + 1);
      if (j < 0) throw unparseable('an unterminated single quote');
      add(input.slice(i + 1, j));
      i = j + 1;
    } else if (c === '"') {
      add(''); // "" is a word, even an empty one
      i += 1;
      let closed = false;
      while (i < input.length) {
        const d = input[i];
        if (d === '"') { closed = true; i += 1; break; }
        if (d === '\\' && i + 1 < input.length) {
          const e = input[i + 1];
          if (e === '\n') { i += 2; continue; }
          add('"$`\\'.includes(e) ? e : `\\${e}`);
          i += 2;
        } else if (d === '$' && input[i + 1] === '(') {
          const j = matchClose(input, i + 2, '(', ')');
          if (j < 0) throw unparseable('an unmatched $(');
          substitution(input.slice(i + 2, j));
          i = j + 1;
        } else if (d === '`') {
          const j = input.indexOf('`', i + 1);
          if (j < 0) throw unparseable('an unmatched backtick');
          substitution(input.slice(i + 1, j));
          i = j + 1;
        } else { add(d); i += 1; }
      }
      if (!closed) throw unparseable('an unterminated double quote');
    } else if (c === '\\') {
      if (next === '\n') { i += 2; continue; }
      if (next !== undefined) add(next);
      i += 2;
    } else if (c === '$' && next === '(') {
      const j = matchClose(input, i + 2, '(', ')');
      if (j < 0) throw unparseable('an unmatched $(');
      substitution(input.slice(i + 2, j));
      i = j + 1;
    } else if (c === '`') {
      const j = input.indexOf('`', i + 1);
      if (j < 0) throw unparseable('an unmatched backtick');
      substitution(input.slice(i + 1, j));
      i = j + 1;
    } else if ((c === '<' || c === '>') && next === '(') {
      const j = matchClose(input, i + 2, '(', ')');
      if (j < 0) throw unparseable('an unmatched process substitution');
      substitution(input.slice(i + 2, j));
      i = j + 1;
    } else if (c === '<' && next === '<' && input[i + 2] !== '<' && input[i - 1] !== '<') {
      throw unparseable('a here-document (write the file with the Write tool and pass its path)');
    } else if (c === '#' && cur === null) {
      while (i < input.length && input[i] !== '\n') i += 1;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i += 1;
    } else if (c === '&' && ((cur !== null && /[<>]$/.test(cur)) || next === '>')) {
      add(c); // `2>&1`, `>&2` and `&>file` are redirections: splitting there would make the redirection's target the command
      i += 1;
    } else if (c === '|' && cur !== null && /\d*>$/.test(cur)) {
      add(c); // `>|file` forces a write over a file: it is a redirection, not a pipe
      i += 1;
    } else if (c === '\n' || c === ';' || c === '&' || c === '|' || c === '(' || c === ')') {
      endSegment();
      i += 1;
    } else { add(c); i += 1; }
  }
  endSegment();
  return { segments, nested };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Classification.
// ---------------------------------------------------------------------------------------------------------------------------------
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'time']);

// The harness scripts that write. `suffix` is how a path ends; a script found by its bare name only (after a `cd`) counts when its operation is one it knows.
const SCRIPTS = [
  { id: 'tracker-cli', suffix: 'scripts/tracker/cli.js', base: 'cli.js' },
  { id: 'post-tests', suffix: 'scripts/tracker/post-tests.js', base: 'post-tests.js' },
  { id: 'report', suffix: 'scripts/report.js', base: 'report.js' },
  { id: 'heal', suffix: 'scripts/triage/heal.js', base: 'heal.js' },
  { id: 'smoke', suffix: 'scripts/tracker/smoke.js', base: 'smoke.js' },
  { id: 'orchestrate', suffix: 'scripts/triage/orchestrate.js', base: 'orchestrate.js' },
  { id: 'approve', suffix: 'scripts/autonomy/approve.js', base: 'approve.js' },
  { id: 'act', suffix: 'scripts/autonomy/act.js', base: 'act.js' },
  { id: 'publish-heal', suffix: 'scripts/autonomy/publish-heal.js', base: 'publish-heal.js' },
  { id: 'quarantine-apply', suffix: 'scripts/quarantine/apply.js', base: 'apply.js' },
  { id: 'launch', suffix: 'scripts/autonomy/launch.js', base: 'launch.js' },
  { id: 'launch', suffix: 'scripts/run-autonomous.sh', base: 'run-autonomous.sh' },
];
const TRACKER_VALUE_FLAGS = new Set(['--input', '--input-file', '--source', '--config', '--base-url', '--timeout-ms', '--context-file', '--ledger-dir', '--run-id']);
const POST_TESTS_VALUE_FLAGS = new Set(['--parent', '--cases', '--keys-file', '--only', '--ledger-dir', '--run-id', '--source', '--config', '--base-url', '--timeout-ms']);
const REPORT_VALUE_FLAGS = new Set(['--run-id', '--dir', '--config', '--ticket', '--comment-out', '--window']);
const PUBLISH_VALUE_FLAGS = new Set(['--approved', '--branch', '--base', '--remote', '--cwd', '--config', '--ledger-dir', '--run-id', '--tier']);
const HEAL_VALUE_FLAGS = new Set(['--report', '--main', '--framework', '--cwd', '--paths', '--spec', '--run-id', '--max-files', '--max-lines', '--out', '--config', '--ledger-dir']);

const normalizeProject = (w) => w.replace(/^\$\{?CLAUDE_PROJECT_DIR\}?(?=\/|$)/, '.');
const isDynamic = (w) => DYNAMIC.test(w);
const normalizePath = (w) => path.posix.normalize(w.replace(/\\/g, '/'));

// Case does not matter (macOS is case-insensitive) and neither does the extension (node resolves `cli` to `cli.js`).
const noExt = (s) => s.replace(/\.js$/, '');
function scriptFor(word) {
  const w = normalizePath(normalizeProject(word)).toLowerCase();
  for (const s of SCRIPTS) {
    for (const suffix of [s.suffix, noExt(s.suffix)]) if (w === suffix || w.endsWith(`/${suffix}`)) return { ...s, strong: true };
  }
  const base = path.posix.basename(w);
  for (const s of SCRIPTS) if (base === s.base || base === noExt(s.base)) return { ...s, strong: false };
  return null;
}

function positionals(args, valueFlags) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (a.startsWith('-') && a.length > 1) { if (valueFlags.has(a)) i += 1; continue; }
    out.push(a);
  }
  return out;
}

// Is `flag` present as a flag, and not as the value of the flag before it?
function hasFlag(args, flag, valueFlags) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) return true;
    if (valueFlags.has(args[i])) i += 1;
  }
  return false;
}

// Leading words that are not the command: reserved words, VAR=value assignments and redirections.
// The NAME=value words a command starts with, whatever comes between them (FOO=1 GIT_CONFIG_COUNT=1 git ...).
function leadingAssignments(words) {
  const out = [];
  for (const w of words) { if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) out.push(w); else if (!RESERVED.has(w)) break; }
  return out;
}

function stripPrefixes(words) {
  let w = words;
  for (;;) {
    if (!w.length) return w;
    const first = w[0];
    if (RESERVED.has(first)) { w = w.slice(1); continue; }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) { w = w.slice(1); continue; }
    if (/^\d*[<>]/.test(first)) { w = /^\d*(>>?|<|>\||<>)$/.test(first) ? w.slice(2) : w.slice(1); continue; }
    return w;
  }
}

const finding = (actions, program, op, extra = {}) => ({ actions, program, op, ...extra });

function classifyScript(script, args, out) {
  const known = (actions, op) => out.push(finding(actions, script.id, op));
  // An approval is a person's decision about a proposal. A model that could run it would be approving its own proposals, so no tier allows it, not even `auto`.
  // A run is started by a person or a trigger (CI). A model session that could start one could start it with other tiers, other flags, or as a way round a halt that ends this one.
  if (script.id === 'launch') { out.push(finding([], script.id, 'launch', { deny: 'launcher' })); return; }
  // The quarantine list is changed by a pull request, written only by apply.js, which the launcher or approve.js runs. A model that could run it could add a test to the list and silence the failure it was asked to look at.
  if (script.id === 'quarantine-apply') { out.push(finding([], script.id, 'apply', { deny: 'quarantine-apply' })); return; }
  if (script.id === 'approve') { out.push(finding([], script.id, 'approve', { deny: 'approval' })); return; }
  if (script.id === 'tracker-cli') {
    const op = positionals(args, TRACKER_VALUE_FLAGS)[0];
    if (op === undefined || op === 'fetch' || op === 'search') return;
    if (op === 'create-test' || op === 'link') known(['postTests'], op);
    else if (op === 'comment') known(['postResults', 'fileBug'], op); // a results comment or a comment on a filed bug: the command cannot say, so the stricter tier governs
    else if (op === 'create-bug') known(['fileBug'], op);
    else if (script.strong) out.push(finding([], script.id, op, { deny: 'unmapped' })); // our script, an operation this gate does not know: not guessed at
  } else if (script.id === 'post-tests') {
    if (!hasFlag(args, '--dry-run', POST_TESTS_VALUE_FLAGS)) known(['postTests'], 'post');
  } else if (script.id === 'report') {
    if (hasFlag(args, '--slack', REPORT_VALUE_FLAGS) || hasFlag(args, '--slack-only-failures', REPORT_VALUE_FLAGS)) known(['postResults'], 'slack');
  } else if (script.id === 'heal') {
    if (hasFlag(args, '--apply', HEAL_VALUE_FLAGS) || hasFlag(args, '--enable', HEAL_VALUE_FLAGS)) known(['healTests'], 'apply');
  } else if (script.id === 'orchestrate') {
    if (args.includes('--heal')) known(['healTests'], 'heal'); // the orchestrator applies a heal only with --heal; whatever else it does stays local
  } else if (script.id === 'act') {
    known(['postResults', 'fileBug'], 'act'); // it files bugs and comments on them: a comment is both, so the stricter tier governs, as for cli.js comment
  } else if (script.id === 'publish-heal') {
    // it pushes a branch the harness kept (a heal, or a quarantine change) and opens a pull request; --preview only checks. The gate asks for healTests, which is stricter than the
    // branch's own tier: the script then checks the tier of the action that kept the branch, so a quarantine branch needs both to be auto when a model runs it
    // --approved <run id> is a person's authority to publish a quarantine proposal (approve.js passes it in-process). A model that could pass it would be using an approval nobody gave
    if (args.some((a) => a === '--approved' || String(a).startsWith('--approved='))) { out.push(finding([], script.id, 'publish', { deny: 'approved-flag' })); return; }
    if (!hasFlag(args, '--preview', PUBLISH_VALUE_FLAGS)) known(['healTests'], 'publish');
  } else if (script.id === 'smoke') {
    if (args.includes('--yes')) known(['postTests', 'fileBug', 'postResults'], 'smoke'); // it creates real items and comments in the configured tracker: all three tiers must be auto
  }
}

const GH_READ_VERBS = new Set(['view', 'list', 'status', 'diff', 'checks', 'download', 'watch', 'clone', 'get', 'browse']);
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);

// The method(s) a `gh api` or `curl` command names, in any spelling (-X POST, -XPOST, --method=POST, a cluster like -iXPOST). Every occurrence counts, not the first:
// the last one wins in the real tool, and this gate cannot afford to read it wrong.
function methodsOf(args, shortFlag, longFlag) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === longFlag) { out.push(String(args[i + 1] || '')); i += 1; continue; }
    if (a.startsWith(`${longFlag}=`)) { out.push(a.slice(longFlag.length + 1)); continue; }
    const m = /^-[A-Za-z]*([A-Za-z])(.*)$/.exec(a);
    if (!a.startsWith('--') && m) {
      const at = a.indexOf(shortFlag, 1);
      if (at > 0) { const rest = a.slice(at + 1); if (rest) out.push(rest); else { out.push(String(args[i + 1] || '')); i += 1; } }
    }
  }
  return out;
}
const isReadMethod = (m) => ['GET', 'HEAD'].includes(String(m).toUpperCase());

function classifyGh(args, out) {
  const pos = positionals(args, GH_VALUE_FLAGS);
  const [object, verb] = pos;
  if (object === undefined || object === 'help' || object === 'version' || object === 'status' || object === 'search' || object === 'browse') return;
  if (object === 'auth' && verb === 'status') return;
  if (object === 'issue' && verb === 'create') { out.push(finding(['fileBug'], 'gh', 'issue create')); return; }
  if (object === 'issue' && verb === 'comment') { out.push(finding(['postResults', 'fileBug'], 'gh', 'issue comment')); return; }
  if (object === 'pr' && verb === 'create') { out.push(finding([], 'gh', 'pr create', { deny: 'publish' })); return; }
  if (object === 'api') {
    const methods = methodsOf(args, 'X', '--method');
    // -f/-F (and any glued value: -fa=b), --field, --raw-field and --input all put a body on the request, which makes it a POST
    const body = args.some((a) => /^-[fF]/.test(a) || /^--(field|raw-field|input)(=|$)/.test(a));
    if (methods.some((m) => !isReadMethod(m)) || body) out.push(finding([], 'gh', 'api', { deny: 'unmapped' }));
    return;
  }
  if (verb !== undefined && GH_READ_VERBS.has(verb)) return;
  out.push(finding([], 'gh', pos.slice(0, 2).join(' ') || 'gh', { deny: 'unmapped' }));
}

// Git settings that move a push, add to it, or run something around it. Setting one is not something a model needs to do; the script that pushes also refuses a repository that has one.
const PUSH_SETTING = /^(remote\..+\.(pushurl|push|receivepack|uploadpack|mirror|proxy|vcs)|url\..+|push\..+|core\.(hookspath|sshcommand|gitproxy|fsmonitor|askpass)|include\..+|includeif\..+|alias\..+)$/i;
const CONFIG_READS = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin', '--get-urlmatch']);

function classifyGit(args, out) {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (isDynamic(a) || /[{}]/.test(a)) { out.push(finding([], 'git', 'subcommand', { deny: 'unresolved' })); return; } // `git $x`, `git {push,}`: what runs cannot be read
    if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--exec-path') { i += 2; continue; }
    if (a === '-c' || /^-c./.test(a) || a === '--config-env' || /^--config-env=/.test(a)) {
      const value = a === '-c' || a === '--config-env' ? args[i + 1] || '' : a.replace(/^-c/, '').replace(/^--config-env=/, '');
      if (PUSH_SETTING.test(value.split('=')[0])) { out.push(finding([], 'git', 'config-push', { deny: 'unmapped' })); return; }
      if (/^alias\./i.test(value)) { out.push(finding([], 'git', 'alias', { deny: 'unmapped' })); return; } // `git -c alias.x=push x` would hide a push
      i += a === '-c' || a === '--config-env' ? 2 : 1;
      continue;
    }
    if (a.startsWith('-')) { i += 1; continue; }
    break;
  }
  const sub = args[i];
  if (sub === 'push') out.push(finding([], 'git', 'push', { deny: 'publish' }));
  else if (sub === 'config' && args.slice(i + 1).some((a) => /^alias\./i.test(a))) out.push(finding([], 'git', 'alias', { deny: 'unmapped' }));
  else if (sub === 'config' && !args.slice(i + 1).some((a) => CONFIG_READS.has(a)) && args.slice(i + 1).some((a) => PUSH_SETTING.test(a))) out.push(finding([], 'git', 'config-push', { deny: 'unmapped' }));
  else if (sub === 'remote' && /^(set-url|add|rename|remove|rm|set-branches)$/.test(args[i + 1] || '')) out.push(finding([], 'git', 'remote-edit', { deny: 'unmapped' }));
}

const CURL_WRITE_LONG = /^--(data|data-raw|data-binary|data-urlencode|data-ascii|form|form-string|upload-file|json|post301|post302|post303)(=|$)/;
function classifyCurl(args, out) {
  let write = methodsOf(args, 'X', '--request').some((m) => !isReadMethod(m));
  for (const a of args) {
    if (CURL_WRITE_LONG.test(a)) write = true;
    else if (/^-[A-Za-z]*[dFT]/.test(a) && !a.startsWith('--')) write = true; // a cluster of short flags that includes -d, -F or -T, with its value glued on or not
  }
  if (write) out.push(finding([], 'curl', 'write', { deny: 'unmapped' }));
}
function classifyWget(args, out) {
  if (args.some((a) => /^--(post-data|post-file|body-data|body-file)(=|$)/.test(a)) || methodsOf(args, '\u0000', '--method').some((m) => !isReadMethod(m))) out.push(finding([], 'wget', 'write', { deny: 'unmapped' }));
}

// Programs that talk to a remote or change one. An autonomous run has no business running them from a shell, and this gate cannot tell their reads from their writes.
const REMOTE_PROGRAMS = new Set(['ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'aws', 'gcloud', 'az', 'kubectl', 'terraform', 'helm', 'glab', 'http', 'https', 'xh', 'httpie']);
const PUBLISHERS = {
  npm: new Set(['publish', 'unpublish', 'deprecate', 'dist-tag', 'owner', 'access', 'token', 'login', 'adduser']),
  pnpm: new Set(['publish', 'unpublish', 'deprecate', 'dist-tag', 'login']),
  yarn: new Set(['publish', 'npm']),
  docker: new Set(['push']),
  twine: new Set(['upload']),
  cargo: new Set(['publish', 'yank']),
  gem: new Set(['push', 'yank']),
};
// Programs whose arguments are text, not commands. Everything else may be a launcher, so its arguments are looked at as commands too.
const INERT = new Set(['echo', 'printf', 'cat', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ls', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'stat', 'file', 'pwd', 'cd', 'test', '[', 'true', 'false', 'sleep', 'date', 'basename', 'dirname',
  'realpath', 'jq', 'mkdir', 'rm', 'cp', 'mv', 'touch', 'chmod', 'sed', 'awk', 'which', 'type', 'export', 'unset', 'set', 'read', 'wait', 'exit', 'return', 'break', 'continue', 'local', 'declare', 'readonly', 'pushd', 'popd', 'less', 'more', 'tee']);

// Wrapper commands (`timeout 30 gh issue create`, `xargs -n1 ...`, `find -exec ...`, `sudo`, `su -c`, `trap '...' EXIT`): where the wrapped command starts depends on flags that take
// values, so every later word is tried as the start of one, and so is every argument that is itself a command line ("git push"). Each level costs depth, and the whole
// check has a budget, so a chain of wrappers cannot make the gate slow enough to be timed out.
function classifyLauncher(program, rest, out, depth) {
  const firstCandidate = rest.findIndex((w) => !w.startsWith('-') && !/^\d+(\.\d+)?[smhd]?$/.test(w) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  for (let i = 0; i < rest.length; i += 1) {
    if (isQaCli(rest[i]) && runsQa(program, rest, i)) out.push(qaFinding());
    classifyWords(rest.slice(i), out, depth + 1, i !== firstCandidate, true); // flat: every later start is tried here, so a chain of wrappers needs no recursion
    if (/\s/.test(rest[i])) walk(rest[i], depth + 1, out);
  }
}

// `qa` (bin/qa, the plugin's entry to the harness scripts) reaches the tracker under a name this gate does not classify, and refuses an unattended run only by
// reading QA_AUTONOMOUS, which the command itself can reset. So an unattended run does not run it at all, under any spelling.
const isQaCli = (w) => path.posix.basename(normalizePath(w)).toLowerCase() === 'qa';
const QA_SUBCOMMANDS = new Set(['tracker', 'post-tests', 'prereqs', 'run', 'normalize', 'report', 'preflight', 'triage', 'validate']);
const WRAPPERS = new Set(['env', 'timeout', 'gtimeout', 'nohup', 'nice', 'sudo', 'doas', 'command', 'exec', 'builtin', 'time', 'xargs', 'stdbuf', 'setsid', 'npx', 'caffeinate', 'ionice', 'watch']);
const qaFinding = () => finding([], 'qa', 'cli', { deny: 'qa' });
// flags whose value names a folder or a package, and the tools whose later words are their own names for things (a script, a target, a service)
const NAME_VALUE_FLAGS = new Set(['-C', '-w', '--prefix', '--filter', '--cwd', '--workspace']);
const OWN_NAMES = new Set(['npm', 'pnpm', 'yarn', 'make', 'docker']);
// Does the launcher `program rest...` run rest[i], a word named qa, as a command?
function runsQa(program, rest, i) {
  const prev = rest[i - 1] || '';
  if (NAME_VALUE_FLAGS.has(prev)) return false;
  if (/^-[vV]$/.test(prev) && (rest[i - 2] === 'command' || (i === 1 && program === 'command'))) return false; // `command -v qa` only looks it up
  if (/^-(exec|execdir|ok|okdir)$/.test(prev)) return true;
  // a wrapper with only options, their values, assignments, numbers and further wrappers before it
  const plain = (w, j) => w.startsWith('-') || (rest[j - 1] || '').startsWith('-') || WRAPPERS.has(path.posix.basename(w)) || /^([A-Za-z_][A-Za-z0-9_]*=.*|\d+(\.\d+)?[smhd]?)$/.test(w);
  if (WRAPPERS.has(program) && rest.slice(0, i).every(plain)) return true;
  return QA_SUBCOMMANDS.has(rest[i + 1]) && ![program, ...rest.slice(0, i)].some((w) => OWN_NAMES.has(path.posix.basename(w)));
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']);
const STDIN_SCRIPT = /^(-|\/dev\/(stdin|fd\/\d+|tty)|\/proc\/[^/]+\/fd\/\d+)$/;
function classifyShell(program, rest, out, depth) {
  const cIdx = rest.findIndex((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w) && !w.startsWith('--'));
  if (cIdx >= 0) {
    let at = cIdx + 1;
    if (rest[at] === '--') at += 1;
    const code = rest[at];
    if (code === undefined) return;
    if (code === '\u0001') { out.push(finding([], program, '-c', { deny: 'unresolved' })); return; }
    walk(code, depth + 1, out);
    return;
  }
  const pos = positionals(rest, new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']));
  if (pos.some((w) => /[*?[]/.test(w))) { out.push(finding([], program, 'glob', { deny: 'unresolved' })); return; } // bash scripts/run-aut*.sh: the file that runs cannot be read from the command
  if (pos.length && isQaCli(pos[0])) { out.push(qaFinding()); return; } // bash bin/qa
  if (pos.some((w) => { const sc = scriptFor(w); return sc && sc.id === 'launch'; })) { out.push(finding([], program, 'launch', { deny: 'launcher' })); return; } // bash scripts/run-autonomous.sh
  // commands from a pipe, a here-string, a process substitution or a file redirected in (`bash <<< "..."`, `bash <(...)`, `bash /dev/stdin`) are never seen by this gate
  if (pos.length === 0 || rest.includes('-s') || rest.some((w) => /^\d*</.test(w)) || pos.some((w) => isDynamic(w) || STDIN_SCRIPT.test(w))) out.push(finding([], program, 'stdin', { deny: 'stdin-shell' }));
}

const NODE_LIKE = new Set(['node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node']);
const NODE_INLINE_FLAGS = new Set(['-e', '--eval', '-p', '--print']);
const NODE_INFO_FLAGS = new Set(['-v', '--version', '-h', '--help', '--v8-options', '--completion-bash']);
// Node takes many flags with values (--title x, -r f, --import f), so the script is any word that is one of ours, not "the first word that is not a flag".
function classifyNode(program, rest, out, lenient) {
  // Node's own flags (-e, -p, --help) are the ones BEFORE the script: after it they are the script's arguments. `node scripts/tracker/cli.js create-bug -h` is a write.
  let at = -1;
  let script = null;
  for (let i = 0; i < rest.length && !script; i += 1) { script = rest[i].startsWith('-') ? null : scriptFor(rest[i]); if (script) at = i; }
  const before = at === -1 ? rest : rest.slice(0, at);
  if (before.some((a) => NODE_INLINE_FLAGS.has(a))) return; // inline code: opaque to this gate, and so is any script a process runs
  if (before.some((a) => NODE_INFO_FLAGS.has(a))) return;
  if (script) { classifyScript(script, rest.slice(at + 1), out); return; }
  const pos = rest.filter((a) => !a.startsWith('-') || a === '-');
  if (!lenient && pos.some((a) => GLOB.test(a))) { out.push(finding([], program, 'script', { deny: 'unresolved' })); return; } // `node scripts/autonomy/appro?e.js`: the name is a pattern, so what runs cannot be read
  if (pos.some((a) => a === '-' || STDIN_SCRIPT.test(a))) { out.push(finding([], program, 'stdin', { deny: 'stdin-shell' })); return; }
  if (!lenient && pos.some((a) => isDynamic(normalizeProject(a)))) { out.push(finding([], program, 'script', { deny: 'unresolved' })); return; }
  if (!pos.length && !rest.some((a) => a.startsWith('--env-file'))) out.push(finding([], program, 'stdin', { deny: 'stdin-shell' })); // `node` alone, or `node < f`, runs code the gate did not see
  else if (rest.some((a) => /^\d*</.test(a))) out.push(finding([], program, 'stdin', { deny: 'stdin-shell' }));
}

// Redirections (`2>/dev/null`, `>out`, `<in`, `2>&1`) are not arguments: `git 2>/dev/null push` is `git push`.
function stripRedirects(words) {
  const out = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (/^\d*(>>?|<|>\||<>|<<<)$/.test(w)) { i += 1; continue; }
    if (/^\d*[<>]/.test(w) || /^&>/.test(w)) continue;
    out.push(w);
  }
  return out;
}

// Names the model must never be the one to change: the tiers, the kill switch, the ledger. A command that would write to one is refused, whatever its tier.
const PROTECTED = new Set(['qa-config.json', '.qa-halt', '.qa-ledger', 'qa-quarantine.json']);
const MUTATORS = new Set(['rm', 'mv', 'cp', 'ln', 'tee', 'truncate', 'dd', 'chmod', 'chown', 'touch', 'install', 'shred', 'unlink', 'rmdir', 'sed', 'perl', 'ed', 'ex', 'vi', 'vim', 'nano', 'sponge', 'rsync', 'patch']);
// Any part of the path: `.qa-ledger/runs/x` is inside the ledger. A project may keep its ledger somewhere else (`ledger.dir` in qa-config.json): that folder is the
// ledger too, and it holds the audit log an approval is checked against, so it is protected by where it is, not by what it is called (resolved against the working
// directory, through symlinks, and without regard to case: macOS ignores it). The harness's own gate code and settings are protected too: a model that could edit
// approve.js or this hook would not need to get past them. `guard` is what the current decision was told about the project; decide() and decideFile() set it first.
// and so is the quarantine machinery (the policy, the reader, the one writer) and the exploratory session's: the code that decides what is quarantined, and the hooks that fence
// the browser, are not for a model to edit
const HARNESS = /(^|\/)(scripts\/autonomy|scripts\/quarantine|scripts\/explore|\.claude\/settings(\.local)?\.json|hooks\/tier-guard\.sh|hooks\/lib\/tier-guard\.js|hooks\/lib\/url-guard\.js|hooks\/lib\/explore-guard\.js|hooks\/explore-[^/]*)(\/|$)/;
const guard = { dirs: [], cwd: process.cwd() };
const lower = (p) => p.toLowerCase();
const isInside = (abs, dir) => abs === dir || abs.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
// The path with its symlinks resolved as far as it exists (a file that is not there yet is judged by the folder it would be in).
function realish(abs) {
  const tail = [];
  let head = abs;
  for (;;) {
    try { return path.join(fs.realpathSync(head), ...tail.reverse()); } catch {
      const up = path.dirname(head);
      if (up === head) return abs;
      tail.push(path.basename(head));
      head = up;
    }
  }
}
function setGuard({ configFile, cwd }) {
  guard.cwd = cwd || process.cwd();
  guard.dirs = [];
  sawCd = false;
  if (!configFile) return;
  // a quarantine list the project keeps under another name (triage.quarantine.file) is protected by where it is, the way a moved ledger is. The same rule as the config's own
  // check decides whether the name is usable; an odd one protects nothing extra (the default name still does).
  try {
    const q = (JSON.parse(fs.readFileSync(configFile, 'utf8')).triage || {}).quarantine;
    if (q && typeof q.file === 'string' && isSafeQuarantineFile(q.file)) {
      const abs = path.resolve(path.dirname(configFile), q.file);
      guard.dirs.push(lower(abs), lower(realish(abs)));
    }
  } catch { /* an unreadable config: the default name still protects */ }
  try {
    const { dir } = ledgerConfig({ configPath: configFile, env: {} });
    if (!dir) return;
    const abs = path.resolve(dir);
    // a ledger.dir that is the project or something above it would make every write in the project a denial: it is not a folder to protect
    if (isInside(path.resolve(guard.cwd), abs) || isInside(path.dirname(path.resolve(configFile)), abs)) return;
    guard.dirs.push(lower(abs), lower(realish(abs)));
  } catch { /* an unreadable config has no ledger block: the default names still protect */ }
}
function isProtectedPath(w, { harness = true } = {}) {
  const text = String(w).replace(/\$\{?PWD\}?/g, guard.cwd); // $PWD is the one variable whose value is known
  const norm = lower(normalizePath(text));
  if (norm.split('/').some((seg) => PROTECTED.has(seg)) || (harness && HARNESS.test(norm))) return true;
  if (isDynamic(text)) return false;
  const abs = path.resolve(guard.cwd, text.replace(/^~(?=\/|$)/, process.env.HOME || '~'));
  if (harness && HARNESS.test(lower(abs.split(path.sep).join('/')))) return true;
  if (!guard.dirs.length) return false;
  const candidates = [lower(abs), lower(realish(abs))];
  return guard.dirs.some((d) => candidates.some((c) => isInside(c, d)));
}
const FIND_WRITES = new Set(['-fprint', '-fprint0', '-fprintf', '-fls']); // find actions that write a file; -delete removes what it finds; -exec and -ok run a command, which is classified as one
const NOT_PATHS = new Set(['sed', 'perl', 'ed', 'ex', 'vi', 'vim', 'nano', 'patch']); // their arguments are scripts, not only paths: judged by what they name, not by how they are spelled
const GLOB = /[*?[\]{}]/;
let sawCd = false; // a `cd` earlier in this command: a relative path after it is no longer relative to where the gate looked
// false, 'protected' (it names one), or 'unresolved-path' (a command that changes files was given a path this gate cannot check).
function touchesProtected(program, original) {
  // a redirection into one: `> qa-config.json`, `>>.qa-halt`, `2>.qa-ledger/x`, `&>f`, `>|f`, `<>f`
  for (let i = 0; i < original.length; i += 1) {
    const m = /^(\d*|&)(>\||>>?|<>)(.*)$/.exec(original[i]); // `>|` before `>`: the first alternative that matches wins
    if (!m) continue;
    const target = m[3] !== '' ? m[3] : original[i + 1];
    if (target !== undefined && isProtectedPath(target)) return 'protected';
  }
  const args = original.slice(1);
  if (program === 'cd' || program === 'pushd' || program === 'chdir') { sawCd = true; return args.some((a) => isProtectedPath(a, { harness: false })) ? 'protected' : false; } // going INTO the harness's folder is harmless; its files are what is protected
  const find = program === 'find' && original.some((a) => a === '-delete' || FIND_WRITES.has(a));
  const mutator = MUTATORS.has(program) || find;
  if (!mutator) return false;
  // `dd of=PATH` and `KEY=value` words: the value is what is named
  const named = args.flatMap((a) => (/^[A-Za-z_][A-Za-z0-9_-]*=/.test(a) ? [a, a.slice(a.indexOf('=') + 1)] : [a]));
  if (named.some(isProtectedPath) || args.some((a) => { const sc = scriptFor(a); return sc && sc.strong; })) return 'protected'; // a harness script copied or moved is one under a name this gate does not know
  if (find) return original.includes('-delete') ? 'unresolved-path' : false; // what -delete removes is whatever the expression matches, from wherever it starts
  if (NOT_PATHS.has(program)) return false;
  const places = args.filter((a) => !a.startsWith('-'));
  const expanded = (a) => a.replace(/\$\{?PWD\}?/g, '.');
  if (places.some((a) => isDynamic(normalizeProject(expanded(a))) || GLOB.test(a) || (sawCd && normalizePath(a).split('/').includes('..')))) return 'unresolved-path';
  return false;
}

function classifyWords(words, out, depth, lenient = false, flat = false) {
  tick();
  if (depth > MAX_DEPTH) throw unparseable('commands nested too deeply');
  const w = stripPrefixes(words);
  if (!w.length) return;
  if (leadingAssignments(words).some((x) => /^GIT_CONFIG[A-Z_0-9]*=/.test(x))) { out.push(finding([], 'git', 'config-env', { deny: 'unmapped' })); return; } // GIT_CONFIG_COUNT/KEY/VALUE plant an alias
  const cmd = normalizeProject(w[0]);
  const script = scriptFor(cmd);
  const rest = stripRedirects(w.slice(1));
  if (script && /\.(js|sh)$/i.test(cmd)) { classifyScript(script, rest, out); return; } // a script run directly (it carries a shebang)
  if (isDynamic(cmd)) { if (!lenient) out.push(finding([], 'command', 'name', { deny: 'unresolved' })); return; }
  const program = path.posix.basename(cmd);
  const touched = touchesProtected(program, w);
  if (touched) { out.push(finding([], program, touched === 'protected' ? 'protected' : 'path', { deny: touched })); return; }
  if (isQaCli(cmd) && !flat) { out.push(qaFinding()); return; } // behind a wrapper, classifyLauncher decides
  if (SHELLS.has(program)) classifyShell(program, rest, out, depth);
  else if (program === 'eval') walk(rest.join(' '), depth + 1, out);
  else if (program === 'source' || program === '.') {
    if (rest.length && isQaCli(rest[0])) out.push(qaFinding()); // . bin/qa
    else if (rest.some((a) => isDynamic(a) || STDIN_SCRIPT.test(a))) out.push(finding([], program, 'stdin', { deny: 'stdin-shell' }));
    else if (rest.some((a) => { const sc = scriptFor(a); return sc && sc.id === 'launch'; })) out.push(finding([], program, 'launch', { deny: 'launcher' })); // source scripts/run-autonomous.sh
  }
  else if (NODE_LIKE.has(program)) classifyNode(program, rest, out, lenient);
  else if (program === 'gh') classifyGh(rest, out);
  else if (program === 'git') classifyGit(rest, out);
  else if (program === 'curl') classifyCurl(rest, out);
  else if (program === 'wget') classifyWget(rest, out);
  else if (REMOTE_PROGRAMS.has(program)) out.push(finding([], program, 'remote', { deny: 'unmapped' }));
  else {
    if (Object.hasOwn(PUBLISHERS, program) && (rest.some((a) => PUBLISHERS[program].has(a)) || rest.includes('--push'))) out.push(finding([], program, 'publish', { deny: 'publish' }));
    if (/^(python3?|ruby|perl)$/.test(program) && rest.some((a) => /^(-m|--module)$/.test(a)) && rest.includes('twine')) out.push(finding([], 'twine', 'upload', { deny: 'publish' }));
    if (program === 'alias') for (const x of rest) { const eq = x.indexOf('='); if (eq > 0) walk(x.slice(eq + 1), depth + 1, out); } // an alias's value is a command line
    if (!INERT.has(program) && !flat) classifyLauncher(program, rest, out, depth);
  }
}

function walk(command, depth, out) {
  tick();
  if (depth > MAX_DEPTH) throw unparseable('commands nested too deeply');
  const { segments, nested } = scan(command);
  for (const words of segments) classifyWords(words, out, depth);
  for (const inner of nested) walk(inner, depth + 1, out);
}

// -> { findings: [ { actions, program, op, deny? } ], problem: string|null }. `findings` are the writes (a read or local command has none). `actions` empty
// means no tier governs it. A command that cannot be parsed has a `problem`, and the caller denies it.
function classifyCommand(command) {
  if (typeof command !== 'string') return { findings: [], problem: 'the command is not text' };
  if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) return { findings: [], problem: 'the command is too long to check' };
  const found = [];
  work = 0;
  try { walk(command, 0, found); } catch (e) {
    if (e instanceof Unparseable) return { findings: [], problem: e.message };
    throw e;
  }
  // a wrapper tries the same command from several starting words, so one write can be found twice: it is one write
  const seen = new Set();
  const findings = found.filter((f) => { const k = JSON.stringify([f.actions, f.program, f.op, f.deny || '']); if (seen.has(k)) return false; seen.add(k); return true; });
  return { findings, problem: null };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The decision.
// ---------------------------------------------------------------------------------------------------------------------------------
const deny = (code, reason, extra = {}) => ({ decision: 'deny', code, reason, audit: [], ...extra });
const hashOf = (command) => crypto.createHash('sha256').update(String(command)).digest('hex').slice(0, 16);
const actionLabel = (f) => (f.actions.length ? f.actions.join('+') : 'unmapped');

// A dry run only ever tightens, so every plausible spelling of "yes" counts.
const dryRunOn = (v) => /^(1|true|yes|on)$/i.test(String(v || '').trim());

function haltSource({ env, configFile, projectDir, cwd }) {
  if (env.QA_KILL === '1') return { source: 'env', where: 'QA_KILL=1' };
  // Every place a person could have put it counts: next to the config in use, in the project, and where the command runs. A halt that has to be put in the one right place
  // is a halt a --config elsewhere (or a cd) can step around.
  const dirs = [configFile && path.dirname(path.resolve(configFile)), projectDir, cwd].filter(Boolean).map((d) => path.resolve(d));
  for (const dir of new Set(dirs)) {
    const file = path.join(dir, '.qa-halt');
    try { fs.lstatSync(file); return { source: 'file', where: `the file ${file}` }; } catch { /* not here */ }
  }
  return null;
}

// -> { decision: 'allow'|'deny', code, reason?, audit: [ { type, fields } ] }. Pure but for reading the config and the halt file; the caller writes the audit.
function decide({ command, env = process.env, configPath, cwd = process.cwd() } = {}) {
  const projectDir = env.CLAUDE_PROJECT_DIR || '';
  const configFile = configPath && fs.existsSync(configPath) ? configPath : null;
  setGuard({ configFile, cwd });
  const result = classifyCommand(command);
  const hash = hashOf(command);
  const writes = result.findings;
  const halted = haltSource({ env, configFile, projectDir, cwd });

  // 1. the kill switch: writes stop; reads and local runs go on, so a run can finish what it was doing
  if (halted && (writes.length || result.problem)) {
    const f = writes[0];
    return deny('HALTED', `BLOCKED by the kill switch (${halted.where}): autonomous writes are stopped. Do not retry; finish with what is already done and end the run.`,
      { audit: [{ type: 'halt', fields: { source: halted.source, ...(f ? { action: actionLabel(f), program: f.program } : {}) } }] });
  }

  // 2. fail closed on a config the gate cannot use
  if (!configFile) return deny('NO_CONFIG', 'BLOCKED by the tier gate: qa-config.json was not found, so the tiers cannot be read. In an autonomous run the gate fails closed. Run /init or set CLAUDE_PROJECT_DIR.');
  let doc;
  try { doc = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { return deny('BAD_CONFIG', `BLOCKED by the tier gate: ${configFile} cannot be read (${e.message.split('\n')[0]}). In an autonomous run the gate fails closed.`); }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return deny('BAD_CONFIG', `BLOCKED by the tier gate: ${configFile} is not a JSON object. In an autonomous run the gate fails closed.`);
  let resolved;
  try {
    const config = autonomyConfig({ configPath: configFile, env: {} });
    let flags = {};
    if (env.QA_TIERS) flags = parseTierFlags(env.QA_TIERS.split(',').map((s) => s.trim()).filter(Boolean));
    resolved = resolve({ config, tierFlags: flags, dryRun: dryRunOn(env.QA_DRY_RUN) });
  } catch (e) { return deny('BAD_TIERS', `BLOCKED by the tier gate: ${e.message}. In an autonomous run the gate fails closed.`); }

  // 3. what the command is
  if (result.problem) return deny('UNPARSEABLE', `BLOCKED by the tier gate: this command cannot be checked (${result.problem}). Split it into simple commands without that construct, or ask the user.`, { audit: [{ type: 'gate.deny', fields: { action: 'unparsed', reason: 'UNPARSEABLE', program: 'unknown', commandHash: hash } }] });
  if (!writes.length) return { decision: 'allow', code: 'NO_WRITE', audit: [] };

  // 4/5. each write: the inline boundary, then its tier
  const mode = env.QA_CONTEXT_MODE || 'config';
  const audit = [];
  let refusal = null;
  for (const f of writes) {
    const label = actionLabel(f);
    const base = { action: label, program: f.program, ...(f.op ? { op: f.op } : {}), commandHash: hash };
    let tier = null;
    let code = null;
    let why = null;
    if (mode !== 'config') {
      code = mode === 'inline' ? 'INLINE_CONTEXT' : 'BAD_CONTEXT_MODE';
      why = mode === 'inline'
        ? `this run's context was resolved inline (no qa-config.json production patterns), so it may draft manual tests and nothing else: ${label} (${f.program} ${f.op || ''}) is not allowed`
        : `QA_CONTEXT_MODE=${JSON.stringify(mode)} is not a mode this gate knows`;
    } else if (f.deny === 'qa') {
      code = 'QA_CLI';
      why = '`qa` is for interactive sessions only: an autonomous run calls the harness scripts it is allowed to by their own paths, so the gate can see what they write';
    } else if (f.deny === 'publish') {
      code = 'PUBLISH';
      why = `${f.program} ${f.op || ''} publishes to a remote. A shell command never does that in an autonomous run: a heal is published by scripts/autonomy/publish-heal.js, which refuses any branch outside qa/ and any default branch`;
    } else if (f.deny === 'unresolved-path') {
      code = 'UNRESOLVED_PATH';
      why = `${f.program} changes files and was given a path this gate cannot check (a variable, a glob, or a relative path after cd), so it might reach qa-config.json, the kill switch, the ledger or the harness itself. Write the path out in full`;
    } else if (f.deny === 'launcher') {
      code = 'LAUNCHER';
      why = 'starting an autonomous run (scripts/run-autonomous.sh, scripts/autonomy/launch.js) is for a person or a trigger, never for a run: it could choose its own tiers and flags, or start a run that outlives a halt';
    } else if (f.deny === 'quarantine-apply') {
      code = 'QUARANTINE_WRITE';
      why = 'writing the quarantine list (scripts/quarantine/apply.js) is for the launcher or a person\'s approval, never for a model: a model that could add a test to the list could silence the failure it was asked to look at';
    } else if (f.deny === 'approved-flag') {
      code = 'APPROVAL';
      why = '--approved on publish-heal.js stands for a person\'s approval of a proposal (scripts/autonomy/approve.js, in a terminal): a model never passes it, whatever its tiers';
    } else if (f.deny === 'approval') {
      code = 'APPROVAL';
      why = 'approving a proposal is a person\'s decision (scripts/autonomy/approve.js, run in a terminal): an autonomous run proposes and never approves, whatever its tiers';
    } else if (f.deny === 'unresolved') {
      code = 'UNRESOLVED';
      why = 'the command or script to run is built from a variable or a substitution, so what it does cannot be checked. Write the name out';
    } else if (f.deny === 'stdin-shell') {
      code = 'STDIN_SHELL';
      why = `${f.program} would run commands the gate has not seen (they come from a pipe). Run each command itself`;
    } else if (f.deny === 'protected') {
      code = 'PROTECTED';
      why = `${f.program} would change qa-config.json, the kill switch (.qa-halt), the ledger (.qa-ledger), the quarantine list (qa-quarantine.json) or the harness itself, which only a person may change`;
    } else if (f.deny === 'unmapped' || !f.actions.length) {
      code = 'NO_TIER';
      why = `${f.program} ${f.op || ''} is an external write that no tier covers, so an autonomous run may not do it`;
    } else {
      // the strictest of the actions the command could be
      let worst = 'auto';
      for (const a of f.actions) { const t = resolved.actions[a].effective; if (looseness(t) < looseness(worst)) worst = t; }
      tier = worst;
      if (tier !== 'auto') {
        code = tier === 'off' ? 'TIER_OFF' : 'TIER_PROPOSE';
        const names = f.actions.map((a) => `autonomy.actions.${a}`).join(' / ');
        why = tier === 'off'
          ? `${label} is off (${names}): this run may not do it. Do not retry it or look for another way`
          : `${label} is propose${resolved.dryRun ? ' (dry run)' : ''} (${names}): this run asks for approval instead of writing. Nothing was run; do not retry this command or look for another way to do it`;
      }
    }
    if (code) {
      audit.push({ type: 'gate.deny', fields: { ...base, ...(tier ? { tier } : {}), reason: code } });
      if (!refusal) refusal = { code, why };
    } else audit.push({ type: 'gate.allow', fields: { ...base, tier } });
  }
  if (refusal) return deny(refusal.code, `BLOCKED by the tier gate: ${refusal.why}.`, { audit: audit.filter((a) => a.type === 'gate.deny') });
  return { decision: 'allow', code: 'AUTO', audit };
}

// Writes the records of a decision to the ledger's audit.jsonl. An allowed write whose record cannot be written is denied: no audit, no write.
function record(result, { configPath, env }) {
  if (!result.audit.length) return result;
  const must = result.decision === 'allow';
  try {
    const { ledgerConfig } = require('../../scripts/ledger/lib/config');
    const { openLedger } = require('../../scripts/ledger/lib/ledger');
    const { isValidRunId } = require('../../scripts/lib/ids');
    const dir = ledgerConfig({ configPath, env: {}, strict: true }).dir;
    const runId = isValidRunId(env.QA_RUN_ID) ? env.QA_RUN_ID : 'gate';
    const ledger = openLedger({ dir });
    for (const a of result.audit) ledger.audit(runId, a.type, a.fields);
  } catch (e) {
    if (must) return deny('AUDIT_FAILED', `BLOCKED by the tier gate: the audit record could not be written (${String(e.message).split('\n')[0]}), and no write may go unrecorded. In an autonomous run the gate fails closed.`);
  }
  return result;
}

// Write, Edit and MultiEdit: the same three names are off limits to the model's file tools. Nothing else about a file write is this gate's business.
function decideFile(filePath, { configPath, cwd } = {}) {
  setGuard({ configFile: configPath && fs.existsSync(configPath) ? configPath : null, cwd });
  if (typeof filePath !== 'string') return deny('BAD_INPUT', 'BLOCKED by the tier gate: the file path in the hook input is not text.');
  if (isProtectedPath(filePath)) return deny('PROTECTED', 'BLOCKED by the tier gate: qa-config.json, the kill switch (.qa-halt), the ledger (.qa-ledger), the quarantine list and the harness can only be changed by a person, not by an autonomous run.');
  return { decision: 'allow', code: 'NO_WRITE', audit: [] };
}

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function main(argv = process.argv.slice(2), env = process.env) {
  const flag = argv.indexOf('--config');
  const configPath = flag >= 0 ? argv[flag + 1] : undefined;
  let result;
  try {
    const raw = readStdin();
    let input;
    try { input = JSON.parse(raw); } catch { return deny('BAD_INPUT', 'BLOCKED by the tier gate: the hook input is not JSON, so the command cannot be read.'); }
    const toolInput = input && typeof input === 'object' && input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
    const filePath = toolInput.file_path !== undefined ? toolInput.file_path : toolInput.notebook_path;
    if (filePath !== undefined) return decideFile(filePath, { configPath });
    const command = toolInput.command;
    if (command === undefined || command === '') return { decision: 'allow', code: 'NO_COMMAND', audit: [] };
    result = decide({ command, env, configPath });
    result = record(result, { configPath, env });
  } catch (e) {
    result = deny('INTERNAL', `BLOCKED by the tier gate: it failed (${String(e && e.message).split('\n')[0]}). In an autonomous run the gate fails closed.`);
  }
  return result;
}

if (require.main === module) {
  let result;
  try { result = main(); } catch (e) { result = deny('INTERNAL', `BLOCKED by the tier gate: it failed (${String(e && e.message).split('\n')[0]}).`); }
  process.stdout.write(result.decision === 'allow' ? 'allow\n' : `deny\n${result.reason}\n`);
}

module.exports = { classifyCommand, decide, decideFile, record, scan, main, haltSource, dryRunOn, ACTIONS, TIERS };
