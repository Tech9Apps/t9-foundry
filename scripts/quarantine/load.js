'use strict';

// Where a run reads the quarantine list from (design: docs/phase-5-design.md, "Who may change the file, and where a run reads it from"). A pull request run reads it
// from the BASE branch (`git show <base>:<file>`), never from its own working tree: otherwise a change could quarantine its own failing tests in the very pull request
// that breaks them. Every other kind reads its working tree unless the project said otherwise (`triage.quarantine.readFrom`).
//
// It throws when the list cannot be read (an invalid file, a base that is not there, no base named for a base read); a MISSING file is the one empty case. What a run
// does about a thrown error is the caller's: the orchestrator warns and honours nothing, so a failure is never hidden by a list it could not read.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { usage } = require('../lib/cli');
const { read, parse, MAX_FILE_BYTES } = require('./file');
const { resolveReadFrom } = require('./config');

// A plain ref name: it starts with a letter or digit (so it is never read as a git option), has no ".." or spaces, and nothing that makes it anything but a name or HEAD~n.
const validRef = (ref) => typeof ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/~-]{0,199}$/.test(ref) && !ref.includes('..') && !ref.endsWith('/') && !ref.endsWith('.lock');

// git, asked with an argument list (never a shell string), from `root`, with every GIT_* variable of the caller's environment dropped (a GIT_DIR or GIT_WORK_TREE
// would point it somewhere else) and no prompting.
function defaultGit(root) {
  return (args) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
    return { code: r.status === null ? 1 : r.status, stdout: r.stdout || '' };
  };
}

// { source: 'worktree' | 'base', present, entries }. `config` is a validated triage.quarantine block, `kind` the run's kind (pr, nightly, ticket), `root` where the run
// started (the file is relative to it), `base` the ref a base read uses, `git` a function (args) => { code, stdout } for a test to stand in for git.
function loadList({ config, kind, root, base, git } = {}) {
  const from = resolveReadFrom(config, kind);
  if (from === 'worktree') return { source: 'worktree', ...read(path.resolve(root, config.file)) };
  if (base === undefined || base === null || base === '') throw usage(`the quarantine list is read from the base branch (${kind === 'pr' ? 'this is a pull request run' : 'readFrom is "base"'}), but no base ref was given (--quarantine-base)`);
  if (!validRef(base)) throw usage(`the quarantine base "${String(base).slice(0, 40)}" is not a plain ref name`);
  const run = git || defaultGit(root);
  if (run(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).code !== 0) throw usage(`the quarantine base "${base}" was not found in this repository (fetch it, or name another base)`);
  const listed = run(['ls-tree', '--name-only', base, '--', config.file]);
  if (listed.code !== 0) throw usage(`git could not look in ${base} for ${config.file}`);
  if (listed.stdout.trim() === '') return { source: 'base', present: false, entries: [] };
  const shown = run(['show', `${base}:./${config.file}`]);
  if (shown.code !== 0) throw usage(`git could not read ${config.file} from ${base}`);
  if (Buffer.byteLength(shown.stdout) > MAX_FILE_BYTES) throw usage(`${config.file} on ${base} is too large to be a quarantine list`);
  return { source: 'base', present: true, entries: parse(shown.stdout, `${base}:${config.file}`) };
}

module.exports = { loadList, validRef };
