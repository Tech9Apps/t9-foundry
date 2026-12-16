'use strict';

// The static reading behind scripts/coverage/impact.js (docs/phase-5-design.md, "Part 2: change-driven coverage"): which files a test names, and which exported names and
// route strings a source file holds. Plain text work on a string: nothing here runs code, reads a file or starts a process, and all of it is a HEURISTIC (it reads text, it does
// not parse a language, so a regular expression, a template with a quote in it or an unusual import form can fool it). Every function is linear in the text it is given (a pull request writes the test files, so a pattern that backtracks is a way to stall the job: see the time tests).

const path = require('path');

const JS_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const CODE_EXT = new Set([...JS_EXT, '.py', '.rb', '.go', '.java', '.kt', '.cs', '.php', '.rs', '.swift', '.vue', '.svelte']);
// the other extension a module import may be written with: an ES import of './x.js' names the file x.ts
const SWAP = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', 'out', '.next', '.nuxt', '.git', '.venv', 'venv', '__pycache__', 'target']);
const TEST_DIRS = new Set(['__tests__', 'tests', 'test', 'e2e', 'spec', 'specs', '__mocks__', 'fixtures']);

const extOf = (file) => path.posix.extname(file).toLowerCase();
const isJsFile = (file) => JS_EXT.has(extOf(file));
const isCodeFile = (file) => CODE_EXT.has(extOf(file));

// Is this path a test, by its name or by a folder it sits in? `testDirs` are the test folders the config names (relative to the repository root).
function isTestFile(file, testDirs = []) {
  const parts = file.split('/');
  const name = parts[parts.length - 1];
  if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(name)) return true;
  if (/^test_.*\.py$|_test\.(py|go)$|_spec\.rb$|(Test|Tests|IT)\.(java|kt|cs)$/.test(name)) return true;
  if (parts.slice(0, -1).some((p) => TEST_DIRS.has(p))) return true;
  return testDirs.some((d) => file === d || file.startsWith(`${d}/`));
}

// Is this a file a module is made of? Code, in no skipped folder, not a test, not a type declaration or a tool's own config.
function isSourceFile(file, testDirs = []) {
  if (!isCodeFile(file) || isTestFile(file, testDirs)) return false;
  const parts = file.split('/');
  if (parts.slice(0, -1).some((p) => SKIP_DIRS.has(p))) return false;
  const name = parts[parts.length - 1];
  return !/\.d\.[cm]?ts$/.test(name) && !/\.config\.[cm]?[jt]s$/.test(name);
}

// The module a source file belongs to: the folder directly under the source dir that holds it, or the file itself (no extension) when it sits in the source dir. With no source
// dir, the folder it sits in (or itself, at the top).
function moduleOf(file, sourceDirs) {
  const strip = (f) => f.slice(0, f.length - extOf(f).length);
  const dirs = (sourceDirs || []).slice().sort((a, b) => b.length - a.length);
  for (const d of dirs) {
    if (!file.startsWith(`${d}/`)) continue;
    const rest = file.slice(d.length + 1).split('/');
    return rest.length > 1 ? `${d}/${rest[0]}` : strip(file);
  }
  if (sourceDirs && sourceDirs.length) return null;
  const parts = file.split('/');
  return parts.length > 1 ? parts.slice(0, -1).join('/') : strip(file);
}

const inModule = (file, module) => file.startsWith(`${module}/`) || file.slice(0, file.length - extOf(file).length) === module;

// The text with its comments blanked out (a commented-out import is not a reference). Strings are walked, so a `//` inside one (a URL) is not a comment. A template literal is
// walked as a string; a regular expression literal that holds a quote can confuse it, which only costs accuracy.
function scrub(text) {
  const out = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') { while (i < n && text[i] !== '\n') { out.push(' '); i += 1; } continue; }
    if (c === '/' && d === '*') {
      out.push(' ', ' '); i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) { out.push(text[i] === '\n' ? '\n' : ' '); i += 1; }
      if (i < n) { out.push(' ', ' '); i += 2; }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      out.push(c); i += 1;
      while (i < n && text[i] !== c) {
        if (text[i] === '\\' && i + 1 < n) { out.push(text[i], text[i + 1]); i += 2; continue; }
        if (text[i] === '\n' && c !== '`') break; // an unterminated string ends at its line
        out.push(text[i]); i += 1;
      }
      if (i < n && text[i] === c) { out.push(c); i += 1; }
      continue;
    }
    out.push(c); i += 1;
  }
  return out.join('');
}

const KEYWORD = /\b(import|export|require)\b/g;
const SPACE = /\s/;
const REACH = 2000; // how far past `import` or `export` a "... from 'x'" may begin its string; a longer statement is not read

// The literal that opens at text[at] (a quote), or null: up to 500 characters, on one line.
function literalAt(text, at) {
  const q = text[at];
  if (q !== '"' && q !== "'") return null;
  const stop = Math.min(text.length, at + 501);
  for (let i = at + 1; i < stop; i += 1) {
    if (text[i] === q) return i > at + 1 ? { value: text.slice(at + 1, i), end: i + 1 } : null;
    if (text[i] === '\n') return null;
  }
  return null;
}
const skipSpace = (text, at) => { let i = at; while (i < text.length && SPACE.test(text[i])) i += 1; return i; };

// Every module specifier a JavaScript or TypeScript file names, with the keyword that introduced it, in the order found: `import x from 'a'`, `import 'a'`, `export ... from 'a'`,
// `require('a')` and `import('a')` with a literal. A scanner, not one regular expression: the first version used `import\s+[^'"]*?\s+from\s+` and a file that is the word import and
// a few thousand spaces took seconds (it backtracked cubically), which a pull request could use to stall the job. Each keyword here looks ahead at most REACH characters, so the
// whole scan is linear in the text.
function scanImports(text) {
  const clean = scrub(text);
  const n = clean.length;
  const found = [];
  KEYWORD.lastIndex = 0;
  let m;
  while ((m = KEYWORD.exec(clean)) !== null) {
    const kw = m[1];
    const j = skipSpace(clean, m.index + kw.length);
    if (kw === 'require') {
      if (clean[j] !== '(') continue;
      const lit = literalAt(clean, skipSpace(clean, j + 1));
      if (lit && clean[skipSpace(clean, lit.end)] === ')') found.push({ kw, spec: lit.value });
      continue;
    }
    if (clean[j] === '"' || clean[j] === "'") {
      const lit = literalAt(clean, j);
      if (lit && kw === 'import') found.push({ kw, spec: lit.value });
      continue;
    }
    if (clean[j] === '(') {
      if (kw !== 'import') continue;
      const lit = literalAt(clean, skipSpace(clean, j + 1));
      if (lit && clean[skipSpace(clean, lit.end)] === ')') found.push({ kw, spec: lit.value });
      continue;
    }
    const stop = Math.min(n, j + REACH);
    let q = j;
    while (q < stop && clean[q] !== '"' && clean[q] !== "'" && clean[q] !== '`' && clean[q] !== ';') q += 1;
    if (q >= stop || (clean[q] !== '"' && clean[q] !== "'")) continue;
    const before = clean.slice(j, q).trimEnd();
    if (!before.endsWith('from') || (before.length > 4 && !/[\s}*,]/.test(before[before.length - 5]))) continue;
    const lit = literalAt(clean, q);
    if (lit) found.push({ kw, spec: lit.value });
  }
  return found;
}

const specifiers = (text) => scanImports(text).map((f) => f.spec);
// the specifiers of `export ... from`: what a file hands on, which is what makes an index file a barrel
const reexports = (text) => scanImports(text).filter((f) => f.kw === 'export').map((f) => f.spec);

// What kind of specifier is this: a relative path (resolved), an alias a bundler or tsconfig defines (not resolved), or a package or absolute path (not a file of this repository).
function kindOf(spec) {
  if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') return 'relative';
  if (/^(@\/|~\/|#|\$)/.test(spec)) return 'alias';
  return 'other';
}

// The file in `files` (a Set of repository paths) that `spec`, written in `from`, names, or null.
function resolveSpecifier(from, spec, files) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  if (base.startsWith('../') || base === '..') return null;
  const tries = [base];
  const ext = path.posix.extname(base);
  for (const e of JS_EXT) tries.push(base + e);
  if (SWAP[ext]) for (const e of SWAP[ext]) tries.push(base.slice(0, -ext.length) + e);
  for (const e of JS_EXT) tries.push(`${base}/index${e}`);
  return tries.find((t) => files.has(t)) || null;
}

// The exported names and the route strings of a JavaScript or TypeScript file, as a Set of strings. A name is its own text; a route starts with a slash.
function surface(text) {
  const clean = scrub(text);
  const names = new Set();
  let m;
  const decl = /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
  while ((m = decl.exec(clean)) !== null) names.add(m[1]);
  const list = /\bexport\s*(?:type\s*)?\{([^}]{0,4000})\}/g;
  while ((m = list.exec(clean)) !== null) {
    for (const part of m[1].split(',')) {
      const bits = part.trim().split(/\s+as\s+/);
      const name = (bits[1] || bits[0] || '').trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  const dot = /\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g;
  while ((m = dot.exec(clean)) !== null) names.add(m[1]);
  const obj = /\bmodule\.exports\s*=\s*\{([^}]{0,4000})\}/g;
  while ((m = obj.exec(clean)) !== null) {
    for (const part of m[1].split(',')) {
      const key = /^\s*([A-Za-z_$][\w$]*)/.exec(part);
      if (key) names.add(key[1]);
    }
  }
  const routes = new Set();
  const call = /\.\s*(?:get|post|put|patch|delete|all|use|route)\s*\(\s*(['"`])(\/[^'"`\n]{0,300})\1/g;
  while ((m = call.exec(clean)) !== null) routes.add(m[2]);
  const prop = /\bpath\s*[=:]\s*\{?\s*(['"`])(\/[^'"`\n]{0,300})\1/g;
  while ((m = prop.exec(clean)) !== null) routes.add(m[2]);
  return new Set([...names, ...routes]);
}

const isWord = (ch) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
function whole(text, needle) {
  let from = 0;
  for (;;) {
    const i = text.indexOf(needle, from);
    if (i < 0) return false;
    if (!isWord(text[i - 1]) && !isWord(text[i + needle.length])) return true;
    from = i + 1;
  }
}

// Does this test text name a module that is not JavaScript, by its path (written with slashes or dots)? The WHOLE path: svc/app is not svc/application. A module that is one name
// (app, main) is never matched by what a test says, only by the test's file name: the word "app" is in every other sentence.
function mentionsPath(text, module) {
  if (!module.includes('/')) return false;
  return whole(text, module) || whole(text, module.split('/').join('.'));
}

// Does a test's file name carry the module's name as a word (test_cart.py, cart.spec.py, cart_test.go)? Words are the runs of letters and digits.
function nameHasWord(file, word) {
  return word.length >= 3 && path.posix.basename(file).toLowerCase().split(/[^a-z0-9]+/).includes(word.toLowerCase());
}

module.exports = { JS_EXT, CODE_EXT, isJsFile, isCodeFile, isTestFile, isSourceFile, moduleOf, inModule, scrub, specifiers, reexports, kindOf, resolveSpecifier, surface, mentionsPath, nameHasWord, extOf };
