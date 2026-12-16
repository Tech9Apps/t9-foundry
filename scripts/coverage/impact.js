#!/usr/bin/env node
'use strict';

// Change-driven coverage: what a diff touched, and which of it no test is statically seen to reach (design: docs/phase-5-design.md, "Part 2: change-driven coverage").
//
//   node scripts/coverage/impact.js --base REF [--head REF] [--cwd D] [--config P] [--out FILE] [--markdown-out FILE]
//
// It reads the diff from the merge base of --base and --head (so a base that moved on is not counted as this change) and the repository as it is AT --head (from git's own
// objects, never the working tree), and writes `coverage-impact.json` (default qa-results/coverage-impact.json under --cwd):
//   changed    the changed source files (codeRepository.sourceDirs if the config sets them, else any code file that is not a test, a type file, a tool's config or in a build folder)
//   modules    each changed file's module (the folder under its source dir), the test files that reference it, and whether it is new
//   findings   uncovered (a changed module no test references), new-untested (a new module no test references), stale (a referencing test that did not change in this diff
//              while the module's exported names or route strings did)
// A STATIC HEURISTIC, and the output says so. It reads text: imports and requires with a literal path for JavaScript and TypeScript, path and name matching for any other language.
// It cannot see a test that reaches code through a dynamic path, a framework convention, a path alias (counted and reported) or an HTTP call, so it misses real coverage and
// names gaps that are not. Every finding says "no static reference found", never "not tested", and nothing here measures coverage.
//
// It is READ-ONLY: it runs no code of the project and no test, starts no model, makes no request, and writes only --out, --markdown-out and (inside GitHub Actions) $GITHUB_STEP_SUMMARY,
// the last one opened the way report.js opens it. It reports and never judges: the exit code is 0 whatever it finds (1 = could not do it, 2 = usage).
// Output: { ok, data: <the document>, out, warnings }.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { usage, codedError, jsonPrinter, parseFlags, readJson } = require('../lib/cli');
const { findConfig } = require('../tracker/lib/connect');
const { appendStepSummary } = require('../lib/step-summary');
const { plain } = require('../ledger/lib/summary');
const { validRef } = require('../quarantine/load');
const S = require('./lib/static');

const FLAGS = {
  '--base': { key: 'base', parse: (v) => { if (!validRef(v)) throw usage(`--base ${JSON.stringify(String(v).slice(0, 40))} is not a plain ref name`); return v; } },
  '--head': { key: 'head', parse: (v) => { if (!validRef(v)) throw usage(`--head ${JSON.stringify(String(v).slice(0, 40))} is not a plain ref name`); return v; } },
  '--cwd': { key: 'cwd' },
  '--config': { key: 'config' },
  '--out': { key: 'out' },
  '--markdown-out': { key: 'markdownOut' },
};

// totalBytes stays well under the 64 MB a git call may print, so the read budget runs out before the buffer does
const LIMITS = { changed: 500, tests: 5000, barrels: 2000, fileBytes: 256 * 1024, totalBytes: 48 * 1024 * 1024, names: 20 };
const BARREL_DEPTH = 3;
const MAX_ROWS = 30;
const KINDS = ['uncovered', 'new-untested', 'stale'];

function gitRunner(cwd, maxBuffer = 64 * 1024 * 1024) {
  return (args, { input, binary = false } = {}) => {
    try { return execFileSync('git', args, { cwd, input, ...(binary ? {} : { encoding: 'utf8' }), maxBuffer, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) {
      throw Object.assign(new Error(String((e.stderr || e.message || '')).trim().split('\n')[0] || 'git failed'), { gitFailed: true });
    }
  };
}

// The text of `rev:path` for each ref given (a Map ref -> text, null when it is missing or too big), through two git calls however many there are. `skipped` collects what was
// too big and what the total budget cut. A path with a line break cannot be given to git on a line, so it is not read.
function readBlobs(git, refs, { fileBytes, totalBytes }) {
  const texts = new Map();
  const skipped = [];
  const usable = refs.filter((r) => !/[\r\n]/.test(r));
  if (!usable.length) return { texts, skipped };
  const check = git(['cat-file', '--batch-check'], { input: `${usable.join('\n')}\n` }).split('\n');
  const want = [];
  let budget = totalBytes;
  usable.forEach((ref, i) => {
    const m = /^[0-9a-f]+ blob (\d+)$/.exec(check[i] || '');
    if (!m) { texts.set(ref, null); return; }
    const size = Number(m[1]);
    if (size > fileBytes) { texts.set(ref, null); skipped.push({ ref, why: `over ${fileBytes} bytes` }); return; }
    if (size > budget) { texts.set(ref, null); skipped.push({ ref, why: 'over the total read budget' }); return; }
    budget -= size;
    want.push(ref);
  });
  if (want.length) {
    const buf = git(['cat-file', '--batch'], { input: `${want.join('\n')}\n`, binary: true });
    let at = 0;
    for (const ref of want) {
      const nl = buf.indexOf(0x0a, at);
      if (nl < 0) break;
      const m = /^[0-9a-f]+ blob (\d+)$/.exec(buf.toString('utf8', at, nl));
      if (!m) break;
      const size = Number(m[1]);
      texts.set(ref, buf.toString('utf8', nl + 1, nl + 1 + size));
      at = nl + 1 + size + 1;
    }
  }
  return { texts, skipped };
}

const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const rel = (top, abs) => { const r = path.relative(top, real(abs)).split(path.sep).join('/'); return r === '' ? '.' : r; };
const inside = (r) => r !== '..' && !r.startsWith('../') && !path.isAbsolute(r);

// What the diff touches and what reaches it. `config` is the parsed qa-config.json (or {}), `configDir` where it lives (its relative paths start there).
function analyze({ cwd, base, head = 'HEAD', config = {}, configDir, git, limits = {} }) {
  const lim = { ...LIMITS, ...limits };
  const run = git || gitRunner(cwd);
  const notes = ['This is a static heuristic: it reads imports and names and runs nothing. A finding says no static reference was found, which is weaker than a statement about testing.'];
  let top;
  try { top = real(run(['rev-parse', '--show-toplevel']).trim()); } catch { throw codedError('NOT_A_REPO', `${cwd} is not inside a git repository`); }
  const sha = (ref) => {
    try { return run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim(); } catch { throw codedError('BAD_REF', `${JSON.stringify(String(ref).slice(0, 60))} is not a commit in this repository`); }
  };
  const baseSha = sha(base);
  const headSha = sha(head);
  let mb;
  try { mb = run(['merge-base', baseSha, headSha]).trim(); } catch { throw codedError('BAD_REF', `${base} and ${head} have no common ancestor to compare from`); }

  const cr = config.codeRepository || {};
  const baseDir = cr.localPath ? path.resolve(configDir || cwd, cr.localPath) : top;
  const repoRel = (dir, from) => { const r = rel(top, path.resolve(from, dir)); return inside(r) ? r : null; };
  const sourceDirs = cr.sourceDirs && typeof cr.sourceDirs === 'object'
    ? [...new Set(Object.values(cr.sourceDirs).filter((d) => typeof d === 'string' && d).map((d) => repoRel(d, baseDir)).filter((d) => d && d !== '.'))]
    : [];
  if (cr.sourceDirs && Object.keys(cr.sourceDirs).length && !sourceDirs.length) notes.push('codeRepository.sourceDirs names no folder inside this repository, so it was ignored: every code file that is not a test counts as a source.');
  const td = config.testFramework && typeof config.testFramework.testDir === 'string' ? repoRel(config.testFramework.testDir, configDir || cwd) : null;
  const testDirs = td && td !== '.' ? [td] : [];
  const dirs = sourceDirs.length ? sourceDirs : null;

  const names = (out) => out.split('\0').filter(Boolean);
  const diffTokens = names(run(['diff', '--name-status', '-z', '--no-renames', mb, headSha, '--']));
  const entries = [];
  for (let i = 0; i + 1 < diffTokens.length; i += 2) entries.push({ status: diffTokens[i][0], file: diffTokens[i + 1] });
  const odd = entries.filter((e) => /[\r\n]/.test(e.file)).length;
  if (odd) notes.push(`${odd} changed file(s) with a line break in the path were left out.`);
  const diffPaths = new Set(entries.map((e) => e.file));

  const isSrc = (f) => !/[\r\n]/.test(f) && S.isSourceFile(f, testDirs) && S.moduleOf(f, dirs) !== null;
  const changedAll = entries.filter((e) => e.status !== 'D' && isSrc(e.file)).map((e) => e.file).sort();
  const deleted = entries.filter((e) => e.status === 'D' && isSrc(e.file)).map((e) => e.file);
  const truncated = {};
  let changed = changedAll;
  if (changedAll.length > lim.changed) {
    changed = changedAll.slice(0, lim.changed);
    truncated.changed = changedAll.length;
    notes.push(`Only the first ${lim.changed} of ${changedAll.length} changed source files were analysed.`);
  }

  const tree = (rev) => new Set(names(run(['ls-tree', '-r', '-z', '--full-tree', '--name-only', rev])));
  const headTree = tree(headSha);
  const baseTree = tree(mb);

  const byModule = new Map();
  for (const f of changed) { const m = S.moduleOf(f, dirs); if (!byModule.has(m)) byModule.set(m, { files: [], deleted: [] }); byModule.get(m).files.push(f); }
  for (const f of deleted) { const m = S.moduleOf(f, dirs); if (byModule.has(m)) byModule.get(m).deleted.push(f); }

  // the tests: every test-looking code file at the head, read through git
  let testFiles = [...headTree].filter((f) => !/[\r\n]/.test(f) && S.isCodeFile(f) && S.isTestFile(f, testDirs)).sort();
  if (testFiles.length > lim.tests) {
    truncated.tests = testFiles.length;
    notes.push(`Only the first ${lim.tests} of ${testFiles.length} test files were read.`);
    testFiles = testFiles.slice(0, lim.tests);
  }
  const surfacePaths = [];
  for (const { files, deleted: gone } of byModule.values()) for (const f of [...files, ...gone]) if (S.isJsFile(f)) surfacePaths.push(f);
  const refs = [...testFiles.map((f) => `${headSha}:${f}`), ...surfacePaths.flatMap((f) => [`${headSha}:${f}`, `${mb}:${f}`])];
  const first = readBlobs(run, [...new Set(refs)], lim);
  const texts = new Map(first.texts);
  const skipped = [...first.skipped];
  const textOf = (rev, f) => texts.get(`${rev}:${f}`) || '';

  // what each test names
  let aliasCount = 0;
  const topDirs = new Set([...headTree].filter((f) => f.includes('/')).map((f) => f.split('/')[0]));
  const reaches = new Map(); // test file -> Set of repository files it imports
  for (const t of testFiles) {
    if (!S.isJsFile(t)) continue;
    const set = new Set();
    for (const spec of S.specifiers(textOf(headSha, t))) {
      const kind = S.kindOf(spec);
      // an alias, or a bare path from a top-level folder of this repository (a baseUrl import): not resolved, and counted so the report says so
      if (kind === 'alias' || (kind === 'other' && spec.includes('/') && !spec.startsWith('@') && topDirs.has(spec.split('/')[0]))) aliasCount += 1;
      else if (kind === 'relative') { const r = S.resolveSpecifier(t, spec, headTree); if (r) set.add(r); }
    }
    reaches.set(t, set);
  }
  // a barrel (an index file that says `export * from './cart'`) hands a module on: follow `export ... from` a few levels from what the tests import
  const edges = new Map(); // file -> the files it re-exports
  let frontier = new Set([...reaches.values()].flatMap((s) => [...s]).filter((f) => S.isJsFile(f) && !S.isTestFile(f, testDirs)));
  for (let depth = 0; depth < BARREL_DEPTH && frontier.size; depth += 1) {
    const todo = [...frontier].filter((f) => !edges.has(f)).slice(0, Math.max(0, lim.barrels - edges.size));
    if (!todo.length) break;
    const r = readBlobs(run, todo.map((f) => `${headSha}:${f}`), lim);
    skipped.push(...r.skipped);
    const next = new Set();
    for (const f of todo) {
      const targets = [];
      for (const spec of S.reexports(r.texts.get(`${headSha}:${f}`) || '')) {
        if (S.kindOf(spec) !== 'relative') continue;
        const target = S.resolveSpecifier(f, spec, headTree);
        if (target && S.isJsFile(target)) { targets.push(target); next.add(target); }
      }
      edges.set(f, targets);
    }
    frontier = next;
  }
  // what a test reaches: directly (via import) or through barrels (via barrel)
  const through = (t) => {
    const seen = new Map([...reaches.get(t)].map((f) => [f, 'import']));
    let level = [...seen.keys()];
    for (let depth = 0; depth < BARREL_DEPTH && level.length; depth += 1) {
      const next = [];
      for (const f of level) for (const g of edges.get(f) || []) if (!seen.has(g)) { seen.set(g, 'barrel'); next.push(g); }
      level = next;
    }
    return seen;
  };
  if (skipped.length) {
    const shown = skipped.slice(0, 5).map((s) => `${s.ref.slice(s.ref.indexOf(':') + 1)} (${s.why})`).join(', ');
    notes.push(`Not read: ${shown}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ''}.`);
  }
  if (aliasCount) notes.push(`${aliasCount} import(s) in test files use a path alias (@/, ~/, # or $) that this tool does not resolve, so a module they reach is reported as having no static reference.`);

  const modules = [];
  const found = [];
  const otherLanguage = [];
  for (const [module, { files, deleted: gone }] of [...byModule.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const tests = new Map();
    for (const t of reaches.keys()) {
      const seen = through(t);
      const hit = [...seen.entries()].filter(([f]) => S.inModule(f, module));
      if (hit.length) tests.set(t, hit.some(([, via]) => via === 'import') ? 'import' : 'barrel');
    }
    if (files.some((f) => !S.isJsFile(f))) {
      otherLanguage.push(module);
      const leaf = module.split('/').pop().toLowerCase();
      for (const t of testFiles) {
        if (tests.has(t)) continue;
        if (S.nameHasWord(t, leaf) || S.mentionsPath(textOf(headSha, t), module)) tests.set(t, 'name');
      }
    }
    const isNew = ![...baseTree].some((f) => S.inModule(f, module));
    const testList = [...tests.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([file, via]) => ({ file, via }));
    modules.push({ module, files, tests: testList, new: isNew });
    if (!testList.length) {
      found.push({ kind: isNew ? 'new-untested' : 'uncovered', module, evidence: `no static reference found in ${testFiles.length} test file(s)${isNew ? ' (a new module)' : ''}` });
      continue;
    }
    if (isNew) continue;
    const before = new Set(); const after = new Set();
    for (const f of [...files, ...gone]) {
      if (!S.isJsFile(f)) continue;
      for (const n of S.surface(textOf(mb, f))) before.add(n);
      if (!gone.includes(f)) for (const n of S.surface(textOf(headSha, f))) after.add(n);
    }
    const added = [...after].filter((n) => !before.has(n)).sort();
    const removed = [...before].filter((n) => !after.has(n)).sort();
    const idle = testList.filter((t) => !diffPaths.has(t.file)).map((t) => t.file);
    if ((added.length || removed.length) && idle.length) {
      found.push({ kind: 'stale', module, tests: idle, added: added.slice(0, lim.names), removed: removed.slice(0, lim.names), evidence: `exported names or routes changed (${added.length} added, ${removed.length} removed) and ${idle.length} referencing test file(s) did not change in this diff` });
    }
  }
  if (otherLanguage.length) notes.push(`Path and name matching only (no import analysis) was used for ${otherLanguage.join(', ')}: a test is counted when its file name has the module's name as a word or its text names the module's whole path (a module that is a single name is matched by file name only).`);
  found.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || (a.module < b.module ? -1 : a.module > b.module ? 1 : 0));

  return {
    v: 1, heuristic: 'static', base, head, mergeBase: mb, sourceDirs: dirs,
    changed: changed.map((file) => ({ file, module: S.moduleOf(file, dirs) })),
    modules, findings: found, notes, truncated,
  };
}

const LABEL = { uncovered: 'No test references a changed module', 'new-untested': 'New module, no test references it', stale: 'Referencing tests did not change' };

// The summary, as Markdown for a step summary or a pull request. Everything in it comes from a diff, which is somebody's data: it is cut and made harmless like a run summary's cells.
function renderMarkdown(doc) {
  const out = ['### Change-driven coverage (static heuristic)', ''];
  const mods = doc.modules.length;
  out.push(`${doc.changed.length} changed source file(s) in ${mods} module(s) from ${plain(doc.base, 80)} to ${plain(doc.head, 80)}. This is a static heuristic: it reads imports and names, runs nothing, and cannot see a test that reaches code another way. A finding means no static reference was found, which is weaker than a statement about testing.`, '');
  if (!doc.findings.length) out.push(mods ? 'Every changed module has a test that references it, and no referencing test looks out of step with it.' : 'No source file changed that this analysis covers.', '');
  else {
    out.push('| Finding | Module | What was found |', '|---|---|---|');
    for (const f of doc.findings.slice(0, MAX_ROWS)) {
      const detail = f.kind === 'stale'
        ? `${plain(f.evidence, 200)}; added: ${f.added.map((n) => plain(n, 60)).join(', ') || 'none'}; removed: ${f.removed.map((n) => plain(n, 60)).join(', ') || 'none'}; tests: ${f.tests.slice(0, 5).map((n) => plain(n, 80)).join(', ')}`
        : plain(f.evidence, 200);
      out.push(`| ${LABEL[f.kind]} | ${plain(f.module, 120)} | ${detail} |`);
    }
    if (doc.findings.length > MAX_ROWS) out.push('', `…and ${doc.findings.length - MAX_ROWS} more finding(s) not listed.`);
    out.push('');
  }
  for (const n of doc.notes.slice(1, 6)) out.push(`- ${plain(n, 300)}`);
  if (doc.notes.length > 1) out.push('');
  return out.join('\n');
}

// Written over a regular file or a new path, never over a link, a folder or a device; opened without following a link, so one swapped in after the check fails.
function safeWrite(file, text, cwd) {
  // below the working directory no folder on the way may be a link: a pull request can commit qa-results as a link to somewhere else
  const below = path.relative(cwd, path.dirname(file));
  if (below && !below.startsWith('..') && !path.isAbsolute(below)) {
    let dir = cwd;
    for (const part of below.split(path.sep)) {
      dir = path.join(dir, part);
      let s = null;
      try { s = fs.lstatSync(dir); } catch (e) { if (e.code === 'ENOENT') break; throw e; }
      if (s.isSymbolicLink()) throw codedError('BAD_OUT', `${dir} is a link: the report is not written through it`);
    }
  }
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (st && !st.isFile()) throw codedError('BAD_OUT', `${file} exists and is not a regular file (a link, a folder, a device...)`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants;
  let fd;
  try { fd = fs.openSync(file, O_WRONLY | O_CREAT | O_TRUNC | (typeof O_NOFOLLOW === 'number' ? O_NOFOLLOW : 0), 0o644); } catch (e) { throw codedError('BAD_OUT', `${file} cannot be written (${e.code || 'error'})`); }
  try { fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
}

async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const out = jsonPrinter(stdout);
  try {
    if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
      stderr.write('Usage: impact.js --base REF [--head REF] [--cwd D] [--config P] [--out FILE] [--markdown-out FILE]\n');
      return argv.length ? 0 : 2;
    }
    const opts = parseFlags(argv, FLAGS);
    if (!opts.base) throw usage('--base <the branch the change is against> is required');
    const cwd = path.resolve(opts.cwd || process.cwd());
    const file = findConfig(opts.config, env);
    const config = file ? readJson(file, { fail: usage }) : {};
    const doc = analyze({ cwd, base: opts.base, head: opts.head || 'HEAD', config: config && typeof config === 'object' ? config : {}, configDir: file ? path.dirname(file) : cwd });
    const warnings = [];
    const target = path.resolve(cwd, opts.out || path.join('qa-results', 'coverage-impact.json'));
    safeWrite(target, `${JSON.stringify(doc, null, 2)}\n`, cwd);
    const markdown = renderMarkdown(doc);
    if (opts.markdownOut) safeWrite(path.resolve(cwd, opts.markdownOut), `${markdown}\n`, cwd);
    if (env.GITHUB_STEP_SUMMARY) {
      if (env.GITHUB_ACTIONS !== 'true') warnings.push('the step summary was not written (GITHUB_STEP_SUMMARY is only used inside GitHub Actions, where GITHUB_ACTIONS is "true")');
      else { try { appendStepSummary(env.GITHUB_STEP_SUMMARY, markdown); } catch (e) { warnings.push(`the step summary was not written (${e.message})`); } }
    }
    out({ ok: true, data: { ...doc, out: target, warnings } });
    return 0;
  } catch (err) {
    if (err && err.isUsage) { stderr.write(`impact.js: ${err.message}\n`); return 2; }
    out({ ok: false, error: { code: err.code || 'UNEXPECTED', message: err.message } });
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { analyze, renderMarkdown, main, FLAGS };
