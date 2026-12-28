'use strict';

// Builds qa/draft-<ticket> on the default branch from checked drafts, with git plumbing and a temporary index (docs/phase-7-design.md, step 6). Nothing is checked out or
// switched, the files are never written into the working tree, and HEAD and the person's index are not touched. It never pushes, and it never moves a branch that exists.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { codedError } = require('../../lib/cli');
const { resolveBase } = require('../../quarantine/apply');

// git with no GIT_* variable from the caller's environment, no replacement objects (`git replace` would put another tree behind the base's id), no hooks and no file-system monitor (both run programs named by the repository's config)
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)).concat([['GIT_TERMINAL_PROMPT', '0'], ['GIT_NO_REPLACE_OBJECTS', '1']]));
const gitRunner = (cwd, extra = {}) => (args, input) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false', ...args], { cwd, encoding: 'utf8', input, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], env: { ...cleanEnv(), ...extra } }).trim();
const tried = (git, args) => { try { return git(args); } catch { return null; } };

// A ticket id that is already a plain name is used as it is; anything else keeps a readable start and a hash of the whole id, so two tickets never share a branch.
function draftBranch(ticket) {
  const id = String(ticket);
  const safe = id.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe === id && id.length <= 40 && !/-[0-9a-f]{12}$/.test(id) ? `qa/draft-${id}` : `qa/draft-${safe.slice(0, 30) || 'ticket'}-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

// The branch is here already, or a remote-tracking copy of it is (someone pushed it, and this machine's ledger may not know).
function branchExists(git, branch) {
  return tried(git, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) !== null || tried(git, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`]) !== null;
}

// Is `file` (and the name it would be accepted as, without .draft) free in the tree of `ref`, with only folders above it? Names that differ only in case are one file on
// some machines, so they count as the same.
function freeInTree(git, ref, file) {
  const parts = file.split('/');
  const last = parts.pop();
  const wanted = new Set([last, last.replace(/\.draft$/, '')].map((n) => n.toLowerCase()));
  let at = '';
  for (let depth = 0; depth <= parts.length; depth += 1) {
    const entries = git(['ls-tree', '-z', '--full-tree', ref, ...(at ? ['--', `${at}/`] : [])]).split('\0').filter(Boolean)
      .map((e) => ({ mode: e.slice(0, 6), name: e.slice(e.indexOf('\t') + 1).split('/').pop() }));
    if (depth === parts.length) return !entries.some((e) => wanted.has(e.name.toLowerCase()));
    const same = entries.filter((e) => e.name.toLowerCase() === parts[depth].toLowerCase());
    if (!same.length) return true;
    if (same.length !== 1 || same[0].mode !== '040000' || same[0].name !== parts[depth]) return false;
    at = at ? `${at}/${parts[depth]}` : parts[depth];
  }
  return false;
}

// Everything that can be refused before anything is written: the branch name, the base and the paths. -> { git, root, baseRef, baseSha }
function planDraftBranch({ cwd, base, branch, files }) {
  const git = gitRunner(cwd);
  if (tried(git, ['rev-parse', '--git-dir']) === null) throw codedError('NOT_A_REPO', `${cwd} is not a git repository`);
  if (!/^qa\/draft-[A-Za-z0-9_-]+$/.test(branch)) throw codedError('BAD_BRANCH', `${JSON.stringify(String(branch).slice(0, 60))} is not a draft branch name`);
  if (!files.length) throw codedError('NOTHING', 'there is no file to commit');
  const root = fs.realpathSync(git(['rev-parse', '--show-toplevel']));
  const { baseRef, baseSha } = resolveBase({ git, base });
  if (branchExists(git, branch)) throw codedError('BRANCH_EXISTS', `the branch ${branch} already exists; nothing was changed`);
  if (tried(git, ['show-ref', '--verify', '--quiet', 'refs/heads/qa']) !== null) throw codedError('BRANCH_COLLISION', `a local branch named \`qa\` exists, so git cannot make ${branch}: rename that branch (git branch -m qa <new name>) and try again`);
  if (git(['for-each-ref', '--format=%(refname)', `refs/heads/${branch}/`])) throw codedError('BRANCH_COLLISION', `there are branches under ${branch}/, so git cannot make ${branch}: rename them and try again`);
  const taken = new Set();
  for (const f of files) {
    if (!f.path.endsWith('.draft') || taken.has(f.path.toLowerCase())) throw codedError('BAD_PATH', `${f.path} is not a new .draft path`);
    if (!freeInTree(git, baseSha, f.path)) throw codedError('PATH_EXISTS', `${f.path} (or the name it would be accepted as) is taken on ${baseRef}: nothing is overwritten`);
    taken.add(f.path.toLowerCase());
  }
  return { git, root, baseRef, baseSha };
}

// The commit holds what was approved and nothing else: each path added as a plain file, with the id its content has, computed here rather than asked of git.
function verifyCommit(git, baseSha, commit, expected) {
  const parts = git(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', baseSha, commit]).split('\0').filter(Boolean);
  const found = [];
  for (let i = 0; i + 1 < parts.length; i += 2) { const [was, mode, , blob, status] = parts[i].slice(1).split(' '); found.push([parts[i + 1], was, mode, blob, status].join(' ')); }
  const want = expected.map((f) => [f.path, '000000', '100644', f.blob, 'A'].join(' '));
  if (JSON.stringify(found.sort()) !== JSON.stringify(want.sort())) throw codedError('COMMIT_MISMATCH', 'the commit that was made does not hold exactly the approved files, so no branch was made');
}

// -> { branch, commit, base, baseSha, root }. `gate()` is asked once more just before the branch is made, and throws to stop it.
function buildDraftBranch({ cwd, base, branch, files, message, gate = () => {} }) {
  const { git, root, baseRef, baseSha } = planDraftBranch({ cwd, base, branch, files });
  const format = tried(git, ['rev-parse', '--show-object-format']) === 'sha256' ? 'sha256' : 'sha1';
  const expected = files.map((f) => { const bytes = Buffer.from(f.content, 'utf8'); return { path: f.path, blob: crypto.createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex') }; });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-draft-index-'));
  try {
    const indexed = gitRunner(cwd, { GIT_INDEX_FILE: path.join(tmp, 'index') });
    indexed(['read-tree', baseSha]);
    for (const f of files) {
      const blob = indexed(['hash-object', '-w', '--no-filters', '--stdin'], f.content);
      indexed(['update-index', '--add', '--cacheinfo', `100644,${blob},${f.path}`]);
    }
    const commit = indexed(['commit-tree', indexed(['write-tree']), '-p', baseSha, '-F', '-'], message);
    verifyCommit(git, baseSha, commit, expected);
    gate();
    git(['update-ref', '--no-deref', `refs/heads/${branch}`, commit, '']); // '': only if there is no such ref yet
    return { branch, commit, base: baseRef, baseSha, root };
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* a temporary folder left behind changes nothing */ } }
}

// Takes back a branch this just made, only while it is still the commit this made.
function dropDraftBranch({ cwd, branch, commit }) {
  gitRunner(cwd)(['update-ref', '--no-deref', '-d', `refs/heads/${branch}`, commit]);
}

module.exports = { draftBranch, branchExists, freeInTree, planDraftBranch, verifyCommit, buildDraftBranch, dropDraftBranch, gitRunner };
