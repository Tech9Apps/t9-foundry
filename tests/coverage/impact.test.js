'use strict';

// Phase 5, slice 4 (docs/phase-5-design.md, "Part 2: change-driven coverage"): impact.js reads a diff and says which changed modules have no test that references them,
// which tests may have gone stale, and which new modules have none. A STATIC HEURISTIC: it never runs code, never writes outside its own output files, and every finding says
// "no static reference found", never "not tested". Real git in a temporary repository; no network and no model.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Ajv = require('../node_modules/ajv');
const impact = require('../../scripts/coverage/impact');
const S = require('../../scripts/coverage/lib/static');

const validate = new Ajv({ allErrors: true, strict: false }).compile(require('../../schemas/coverage-impact.schema.json'));
const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-impact-'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (root, files) => { for (const [f, text] of Object.entries(files)) { const p = path.join(root, f); if (text === null) { fs.rmSync(p, { force: true }); continue; } fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); } };

// a repository whose `main` holds `base` and whose branch `pr` holds `head` on top of it (a file mapped to null is deleted)
function world(base, head, { sourceDirs, testDir } = {}) {
  const root = tmp();
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@example.com'); git(root, 'config', 'user.name', 't'); git(root, 'config', 'commit.gpgsign', 'false');
  put(root, base); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
  git(root, 'switch', '-q', '-c', 'pr');
  put(root, head); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'head', '--allow-empty');
  const config = { codeRepository: { type: 'local', ...(sourceDirs ? { sourceDirs } : {}) }, ...(testDir ? { testFramework: { type: 'playwright', testDir } } : {}) };
  const configFile = path.join(root, 'qa-config.json');
  fs.writeFileSync(configFile, JSON.stringify({ project: { name: 'p' }, ...config }));
  return { root, config, configFile, run: (extra = {}) => impact.analyze({ cwd: root, base: 'main', head: 'pr', config, ...extra }) };
}
const SRC = { services: 'src' };
const findings = (doc, kind) => doc.findings.filter((f) => f.kind === kind).map((f) => f.module);

describe('what counts as a changed module', () => {
  test('a changed file maps to the directory under a source dir that holds it, and two files of one directory are one module', () => {
    const w = world({ 'src/cart/a.ts': 'export const a = 1;\n', 'src/cart/b.ts': 'export const b = 1;\n' }, { 'src/cart/a.ts': 'export const a = 2;\n', 'src/cart/b.ts': 'export const b = 2;\n' }, { sourceDirs: SRC });
    const doc = w.run();
    assert.deepEqual(doc.modules.map((m) => m.module), ['src/cart']);
    assert.deepEqual(doc.modules[0].files, ['src/cart/a.ts', 'src/cart/b.ts']);
  });

  test('a file directly in a source dir is its own module, named without the extension', () => {
    const w = world({ 'src/util.ts': 'export const u = 1;\n' }, { 'src/util.ts': 'export const u = 2;\n' }, { sourceDirs: SRC });
    assert.deepEqual(w.run().modules.map((m) => m.module), ['src/util']);
  });

  test('with source dirs set, a changed file outside them is not a source; tests, docs and config are never sources', () => {
    const w = world({ 'src/a/x.ts': 'export const x = 1;\n' }, { 'src/a/x.ts': 'export const x = 2;\n', 'lib/y.ts': 'export const y = 1;\n', 'README.md': '# hi\n', 'package.json': '{}\n', 'src/a/x.test.ts': 'test(1)\n', 'e2e/z.spec.ts': 'test(2)\n', 'src/__tests__/q.ts': 'x\n' }, { sourceDirs: SRC });
    assert.deepEqual(w.run().changed.map((c) => c.file), ['src/a/x.ts']);
  });

  test('without source dirs any changed code file that is not a test is a source, and a directory named like node_modules or dist is not', () => {
    const w = world({ 'app/a.ts': 'export const a = 1;\n' }, { 'app/a.ts': 'export const a = 2;\n', 'app/b.py': 'x = 1\n', 'dist/c.js': 'x\n', 'node_modules/d/index.js': 'x\n', 'docs/e.md': 'x\n' });
    assert.deepEqual(w.run().changed.map((c) => c.file), ['app/a.ts', 'app/b.py']);
  });

  test('a deleted file is not a changed source, and a renamed one counts at its new path', () => {
    const w = world({ 'src/a/old.ts': 'export const old = 1;\n'.repeat(5), 'src/b/gone.ts': 'export const g = 1;\n' }, { 'src/a/old.ts': null, 'src/a/new.ts': 'export const old = 1;\n'.repeat(5), 'src/b/gone.ts': null }, { sourceDirs: SRC });
    assert.deepEqual(w.run().changed.map((c) => c.file), ['src/a/new.ts']);
  });
});

describe('which tests reference a module, statically', () => {
  const base = { 'src/cart/index.ts': 'export const addItem = 1;\n', 'src/auth/login.ts': 'export const login = 1;\n' };
  const head = { 'src/cart/index.ts': 'export const addItem = 2;\n', 'src/auth/login.ts': 'export const login = 2;\n' };

  test('a test that imports the module by a relative path covers it; one that does not leaves it uncovered', () => {
    const w = world({ ...base, 'e2e/cart.spec.ts': "import { addItem } from '../src/cart/index';\n" }, head, { sourceDirs: SRC });
    const doc = w.run();
    assert.deepEqual(doc.modules.find((m) => m.module === 'src/cart').tests.map((t) => [t.file, t.via]), [['e2e/cart.spec.ts', 'import']]);
    assert.deepEqual(findings(doc, 'uncovered'), ['src/auth']);
  });

  test('every JavaScript way to name a module counts: import, require, a dynamic import with a literal, re-exports; a folder resolves to its index; .js resolves to .ts', () => {
    const w = world({
      ...base,
      'e2e/a.spec.ts': "import x from '../src/cart';\n",
      'e2e/b.spec.js': "const l = require('../src/auth/login');\n",
      'e2e/c.spec.ts': "const m = await import('../src/auth/login.js');\n",
      'e2e/d.spec.ts': "export * from '../src/cart/index';\n",
    }, head, { sourceDirs: SRC });
    const doc = w.run();
    assert.deepEqual(doc.modules.find((m) => m.module === 'src/cart').tests.map((t) => t.file), ['e2e/a.spec.ts', 'e2e/d.spec.ts']);
    assert.deepEqual(doc.modules.find((m) => m.module === 'src/auth').tests.map((t) => t.file), ['e2e/b.spec.js', 'e2e/c.spec.ts']);
    assert.deepEqual(doc.findings.filter((f) => f.kind === 'uncovered'), []);
  });

  test('a mention in a comment or a string that is not an import does not count, and neither does a package import', () => {
    const w = world({ ...base, 'e2e/a.spec.ts': "// ../src/cart/index\nconst s = '../src/cart/index';\nimport { test } from '@playwright/test';\n" }, head, { sourceDirs: SRC });
    assert.deepEqual(findings(w.run(), 'uncovered'), ['src/auth', 'src/cart']);
  });

  test('only test files are searched: an import from another source file is not coverage', () => {
    const w = world({ ...base, 'src/other/o.ts': "import { addItem } from '../cart/index';\n" }, head, { sourceDirs: SRC });
    assert.deepEqual(findings(w.run(), 'uncovered'), ['src/auth', 'src/cart']);
  });

  test('a test directory named in testFramework.testDir is searched even when its files are not named like tests', () => {
    const w = world({ ...base, 'checks/flow.ts': "import { addItem } from '../src/cart/index';\n" }, head, { sourceDirs: SRC, testDir: 'checks' });
    assert.deepEqual(findings(w.run(), 'uncovered'), ['src/auth']);
  });

  test('another language gets path and name matching only, and the report says so', () => {
    const w = world({ 'svc/cart/cart.py': 'def add(): pass\n', 'tests/test_cart.py': 'from svc.cart import cart\n', 'svc/auth/auth.py': 'def login(): pass\n' }, { 'svc/cart/cart.py': 'def add(): return 1\n', 'svc/auth/auth.py': 'def login(): return 1\n' });
    const doc = w.run();
    assert.deepEqual(doc.modules.find((m) => m.module === 'svc/cart').tests.map((t) => [t.file, t.via]), [['tests/test_cart.py', 'name']]);
    assert.deepEqual(findings(doc, 'uncovered'), ['svc/auth']);
    assert.match(doc.notes.join('\n'), /path and name matching only/i);
  });

  test('an alias import the tool cannot resolve is counted and reported as a limit, not guessed at', () => {
    const w = world({ ...base, 'e2e/a.spec.ts': "import x from '@/cart/index';\n" }, head, { sourceDirs: SRC });
    const doc = w.run();
    assert.match(doc.notes.join('\n'), /alias/i);
    assert.deepEqual(findings(doc, 'uncovered'), ['src/auth', 'src/cart']);
  });

  test('tests are read as they are at the head commit, not from the working tree', () => {
    const w = world({ ...base, 'e2e/a.spec.ts': "import x from '../src/cart';\n" }, head, { sourceDirs: SRC });
    fs.writeFileSync(path.join(w.root, 'e2e/a.spec.ts'), '// emptied after the commit\n');
    assert.deepEqual(w.run().modules.find((m) => m.module === 'src/cart').tests.map((t) => t.file), ['e2e/a.spec.ts']);
  });
});

describe('a test file is data from a stranger: it cannot make the analysis slow', () => {
  const took = (fn) => { const t = Date.now(); fn(); return Date.now() - t; };
  const SLOW = 1500; // generous: these inputs took seconds to minutes with the first regular expressions, and take milliseconds now

  test('a keyword followed by a very long run of spaces', () => {
    assert.ok(took(() => S.specifiers(`import${' '.repeat(40000)}`)) < SLOW);
    assert.ok(took(() => S.specifiers(`export${' '.repeat(250000)}`)) < SLOW);
  });

  test('a file that is nothing but openings: "import a " and "export {" repeated up to the size limit', () => {
    assert.ok(took(() => S.specifiers('import a '.repeat(28000))) < SLOW);
    assert.ok(took(() => S.specifiers('export {'.repeat(30000))) < SLOW);
    assert.ok(took(() => S.surface('export {'.repeat(30000))) < SLOW);
    assert.ok(took(() => S.surface('module.exports = {'.repeat(14000))) < SLOW);
    assert.ok(took(() => S.surface('export default async '.repeat(12000))) < SLOW);
  });

  test('the answers on ordinary text are unchanged by the bound: multi-line named imports, side-effect imports, type imports, re-exports', () => {
    const text = "import {\n  a,\n  b,\n} from './m';\nimport './side';\nimport type { T } from \"./t\";\nexport { z } from './z';\nexport * as ns from './ns';\nconst c = require('./c');\nconst d = await import('./d');\nexport const k = 'not/an/import';\n";
    assert.deepEqual(S.specifiers(text), ['./m', './side', './t', './z', './ns', './c', './d']);
    assert.deepEqual(S.reexports(text), ['./z', './ns']);
  });

  test('the coverage step has its own time limit, so a stall is a failed step (which the job survives) and not the job\'s whole timeout', () => {
    const yml = fs.readFileSync(path.join(__dirname, '../../templates/ci/qa-on-pr.yml'), 'utf8');
    assert.match(yml, /Change-driven coverage report[^\n]*\n(?:\s+[^\n]*\n)*?\s+timeout-minutes: [1-9]\b/);
  });
});

describe('what a test reaches through a barrel, and what it only seems to', () => {
  const head = { 'src/cart/index.ts': 'export const addItem = 2;\n' };
  const base = { 'src/cart/index.ts': 'export const addItem = 1;\n' };

  test('a test that imports a barrel which re-exports the module counts, and the report says it came through a barrel', () => {
    const w = world({ ...base, 'src/index.ts': "export * from './cart';\n", 'e2e/a.spec.ts': "import { addItem } from '../src';\n" }, head, { sourceDirs: SRC });
    const doc = w.run();
    assert.deepEqual(doc.modules[0].tests, [{ file: 'e2e/a.spec.ts', via: 'barrel' }]);
    assert.deepEqual(doc.findings, []);
  });

  test('a barrel of barrels is followed a few levels, and a cycle ends', () => {
    const w = world({ ...base, 'src/index.ts': "export * from './lib';\nexport * from './index';\n", 'src/lib/index.ts': "export * from '../cart';\nexport * from '../index';\n", 'e2e/a.spec.ts': "import x from '../src';\n" }, head, { sourceDirs: SRC });
    assert.deepEqual(w.run().findings.filter((f) => f.module === 'src/cart'), []);
  });

  test('an ordinary import in a source file is not a re-export: only "export ... from" carries a test across', () => {
    const w = world({ ...base, 'src/index.ts': "import { addItem } from './cart';\nexport const x = addItem;\n", 'e2e/a.spec.ts': "import { x } from '../src';\n" }, head, { sourceDirs: SRC });
    assert.deepEqual(w.run().findings.map((f) => f.module), ['src/cart']);
  });

  test('a bare import from a top-level folder of the repository (a baseUrl import) is counted with the aliases, not dropped', () => {
    const w = world({ ...base, 'e2e/a.spec.ts': "import { addItem } from 'src/cart/index';\n" }, head, { sourceDirs: SRC });
    const doc = w.run();
    assert.match(doc.notes.join('\n'), /alias/i);
    assert.deepEqual(findings(doc, 'uncovered'), ['src/cart']);
  });
});

describe('name matching for other languages does not match a substring', () => {
  const mk = (tests) => world({ 'app.py': 'x = 1\n', 'svc/app/core.py': 'y = 1\n', ...tests }, { 'app.py': 'x = 2\n', 'svc/app/core.py': 'y = 2\n' });

  test('"application" and "happy" do not name a module called app; a test file with app as a word does', () => {
    const none = mk({ 'tests/test_other.py': 'application = 1\nhappy = 2\nfrom svc.application import x\n' }).run();
    assert.deepEqual(findings(none, 'uncovered'), ['app', 'svc/app']);
    const some = mk({ 'tests/test_app.py': 'pass\n' }).run();
    assert.deepEqual(some.modules.find((m) => m.module === 'app').tests.map((t) => [t.file, t.via]), [['tests/test_app.py', 'name']]);
  });

  test('a path is matched whole: svc/app does not match svc/application, and a single-name module is never matched by its text', () => {
    assert.equal(S.mentionsPath('open("svc/application/x")', 'svc/app'), false);
    assert.equal(S.mentionsPath('from svc.application import x', 'svc/app'), false);
    assert.equal(S.mentionsPath('open("svc/app/x")', 'svc/app'), true);
    assert.equal(S.mentionsPath('from svc.app import x', 'svc/app'), true);
    assert.equal(S.mentionsPath('package main\nimport "application"', 'main'), false);
  });
});

describe('the three findings', () => {
  test('uncovered: a changed module that existed before and that no test references', () => {
    const w = world({ 'src/auth/login.ts': 'export const login = 1;\n' }, { 'src/auth/login.ts': 'export const login = 2;\n' }, { sourceDirs: SRC });
    const [f] = w.run().findings;
    assert.deepEqual([f.kind, f.module], ['uncovered', 'src/auth']);
    assert.match(f.evidence, /no static reference found/);
    assert.doesNotMatch(f.evidence, /not tested/i);
  });

  test('new-untested: a module that did not exist before and has no test (it is not also uncovered)', () => {
    const w = world({ 'src/auth/login.ts': 'export const login = 1;\n' }, { 'src/auth/login.ts': 'export const login = 1;\n', 'src/pay/charge.ts': 'export const charge = 1;\n' }, { sourceDirs: SRC });
    const doc = w.run();
    assert.deepEqual(doc.findings.map((f) => [f.kind, f.module]), [['new-untested', 'src/pay']]);
  });

  test('a new module that has a test is a finding of neither kind', () => {
    const w = world({ 'e2e/pay.spec.ts': "import { charge } from '../src/pay/charge';\n" }, { 'src/pay/charge.ts': 'export const charge = 1;\n' }, { sourceDirs: SRC });
    assert.deepEqual(w.run().findings, []);
  });

  test('stale: a test references the module, did not change, and the module\'s exported names did', () => {
    const w = world({ 'src/cart/index.ts': 'export const addItem = 1;\nexport function removeItem() {}\n', 'e2e/cart.spec.ts': "import { addItem } from '../src/cart/index';\n" },
      { 'src/cart/index.ts': 'export const addItem = 1;\nexport function clearCart() {}\n' }, { sourceDirs: SRC });
    const [f] = w.run().findings;
    assert.deepEqual([f.kind, f.module, f.tests], ['stale', 'src/cart', ['e2e/cart.spec.ts']]);
    assert.deepEqual([f.added, f.removed], [['clearCart'], ['removeItem']]);
  });

  test('stale: a route string that came or went counts as well as an exported name', () => {
    const w = world({ 'src/api/routes.ts': "router.get('/cart', h);\n", 'e2e/api.spec.ts': "import r from '../src/api/routes';\n" }, { 'src/api/routes.ts': "router.get('/basket', h);\n" }, { sourceDirs: SRC });
    const [f] = w.run().findings;
    assert.deepEqual([f.kind, f.added, f.removed], ['stale', ['/basket'], ['/cart']]);
  });

  test('not stale: the test changed in the same diff, or only the body of the module changed', () => {
    const files = { 'src/cart/index.ts': 'export const addItem = 1;\n', 'e2e/cart.spec.ts': "import { addItem } from '../src/cart/index';\n" };
    const bodyOnly = world(files, { 'src/cart/index.ts': 'export const addItem = 2;\n' }, { sourceDirs: SRC });
    assert.deepEqual(bodyOnly.run().findings, []);
    const withTest = world(files, { 'src/cart/index.ts': 'export const addItem = 1;\nexport const more = 1;\n', 'e2e/cart.spec.ts': "import { addItem, more } from '../src/cart/index';\n" }, { sourceDirs: SRC });
    assert.deepEqual(withTest.run().findings, []);
  });

  test('findings are in a stable order: by kind, then module', () => {
    const w = world({ 'src/b/b.ts': 'export const b = 1;\n', 'src/a/a.ts': 'export const a = 1;\n' }, { 'src/b/b.ts': 'export const b = 2;\n', 'src/a/a.ts': 'export const a = 2;\n', 'src/z/z.ts': 'export const z = 1;\n' }, { sourceDirs: SRC });
    assert.deepEqual(w.run().findings.map((f) => `${f.kind}:${f.module}`), ['uncovered:src/a', 'uncovered:src/b', 'new-untested:src/z']);
  });
});

describe('the report document', () => {
  const w = () => world({ 'src/auth/login.ts': 'export const login = 1;\n' }, { 'src/auth/login.ts': 'export const login = 2;\n' }, { sourceDirs: SRC });

  test('it validates against its schema and says what it is: a static heuristic, with the refs it compared', () => {
    const doc = w().run();
    assert.deepEqual(validate(doc) ? [] : validate.errors, []);
    assert.equal(doc.heuristic, 'static');
    assert.deepEqual([doc.base, doc.head], ['main', 'pr']);
    assert.match(doc.notes.join('\n'), /static heuristic/i);
  });

  test('a diff with no changed source is an empty report, not an error', () => {
    const doc = world({ 'src/a/a.ts': 'export const a = 1;\n' }, { 'README.md': '# new\n' }, { sourceDirs: SRC }).run();
    assert.deepEqual([doc.changed, doc.modules, doc.findings], [[], [], []]);
    assert.equal(validate(doc), true);
  });

  test('a diff with a very large number of changed files is cut and says so', () => {
    const head = {}; for (let i = 0; i < 30; i += 1) head[`src/m${i}/f.ts`] = 'export const f = 1;\n';
    const doc = world({ 'src/x/x.ts': 'x\n' }, head, { sourceDirs: SRC }).run({ limits: { changed: 10 } });
    assert.equal(doc.changed.length, 10);
    assert.equal(doc.truncated.changed, 30);
    assert.match(doc.notes.join('\n'), /only the first 10/i);
  });

  test('a file too big to read is skipped and named, not read', () => {
    const w2 = world({ 'src/a/a.ts': 'export const a = 1;\n', 'e2e/big.spec.ts': `import x from '../src/a/a';\n${'//'.padEnd(2000, 'x')}\n` }, { 'src/a/a.ts': 'export const a = 2;\n' }, { sourceDirs: SRC });
    const doc = w2.run({ limits: { fileBytes: 500 } });
    assert.deepEqual(findings(doc, 'uncovered'), ['src/a']);
    assert.match(doc.notes.join('\n'), /e2e\/big\.spec\.ts/);
  });
});

describe('refs and the command line', () => {
  const run = async (w, argv, env = {}) => {
    let text = ''; let err = '';
    const code = await impact.main({ argv: ['--cwd', w.root, '--config', w.configFile, ...argv], env, stdout: { write: (s) => { text += s; return true; } }, stderr: { write: (s) => { err += s; return true; } } });
    let doc = null; try { doc = JSON.parse(text); } catch { /* not json */ }
    return { code, doc, err };
  };
  const small = () => world({ 'src/auth/login.ts': 'export const login = 1;\n' }, { 'src/auth/login.ts': 'export const login = 2;\n' }, { sourceDirs: SRC });

  test('it writes coverage-impact.json (default under qa-results/) and exits 0 even with findings: it reports, it does not judge', async () => {
    const w = small();
    const r = await run(w, ['--base', 'main', '--head', 'pr']);
    assert.equal(r.code, 0);
    assert.equal(r.doc.ok, true);
    const out = path.join(w.root, 'qa-results', 'coverage-impact.json');
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).findings.length, 1);
    assert.equal(r.doc.data.out, out);
  });

  test('--head defaults to HEAD, and the three-dot form is used: a base that moved on does not show up as this change', async () => {
    const w = small();
    git(w.root, 'switch', '-q', 'main'); put(w.root, { 'src/other/o.ts': 'export const o = 1;\n' }); git(w.root, 'add', 'src/other/o.ts'); git(w.root, 'commit', '-qm', 'main moved');
    git(w.root, 'switch', '-q', 'pr');
    const r = await run(w, ['--base', 'main']);
    assert.ok(r.doc, r.err);
    assert.deepEqual(r.doc.data.findings.map((f) => f.module), ['src/auth']);
  });

  test('a ref that is not a plain ref name, or does not exist, is refused before git sees it', async () => {
    const w = small();
    for (const bad of ['--output=x', '-x', 'a..b', 'main;ls', '']) assert.equal((await run(w, ['--base', bad])).code, 2, bad);
    const r = await run(w, ['--base', 'nope']);
    assert.deepEqual([r.code, r.doc.error.code], [1, 'BAD_REF']);
    assert.equal(fs.existsSync(path.join(w.root, 'qa-results')), false, 'nothing written on a refusal');
  });

  test('--base is required, and a directory that is not a git repository is an error with its own code', async () => {
    const w = small();
    assert.equal((await run(w, [])).code, 2);
    const plain = tmp();
    const r = await impact.main({ argv: ['--base', 'main', '--cwd', plain], env: {}, stdout: { write: () => true }, stderr: { write: () => true } });
    assert.equal(r, 1);
  });

  test('--markdown-out writes the summary, which names the findings with escaped text and no claim of coverage', async () => {
    const w = world({ 'src/a/a.ts': 'export const a = 1;\n' }, { 'src/a/a.ts': 'export const a = 2;\n', 'src/<img src=x>/[l](http://e.example)|x.ts': 'export const q = 1;\n' }, { sourceDirs: SRC });
    const md = path.join(w.root, 'out', 'impact.md');
    await run(w, ['--base', 'main', '--markdown-out', md]);
    const text = fs.readFileSync(md, 'utf8');
    assert.match(text, /### Change-driven coverage/);
    assert.match(text, /static heuristic/);
    assert.doesNotMatch(text, /(^|[^\\])<img/m);
    assert.doesNotMatch(text, /\[l\]\(http/);
    assert.match(text, /no static reference found/);
    assert.doesNotMatch(text, /not tested|percent|%/i);
  });

  test('the step summary is appended only inside GitHub Actions, to a regular file owned by this user, never through a link', async () => {
    const w = small();
    const summary = path.join(w.root, 'step-summary.md'); fs.writeFileSync(summary, 'earlier\n');
    await run(w, ['--base', 'main'], { GITHUB_STEP_SUMMARY: summary });
    assert.equal(fs.readFileSync(summary, 'utf8'), 'earlier\n', 'not in Actions: untouched');
    await run(w, ['--base', 'main'], { GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: 'true' });
    assert.match(fs.readFileSync(summary, 'utf8'), /^earlier\n[\s\S]*Change-driven coverage/);
    const target = path.join(w.root, 'victim.txt'); fs.writeFileSync(target, 'keep\n');
    const link = path.join(w.root, 'link.md'); fs.symlinkSync(target, link);
    const r = await run(w, ['--base', 'main'], { GITHUB_STEP_SUMMARY: link, GITHUB_ACTIONS: 'true' });
    assert.equal(r.code, 0);
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep\n');
    assert.match(r.doc.data.warnings.join('\n'), /step summary was not written/);
  });

  test('--out will not write over a link, a folder or a device', async () => {
    const w = small();
    const target = path.join(w.root, 'victim.json'); fs.writeFileSync(target, 'keep\n');
    const link = path.join(w.root, 'l.json'); fs.symlinkSync(target, link);
    assert.equal((await run(w, ['--base', 'main', '--out', link])).code, 1);
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep\n');
    assert.equal((await run(w, ['--base', 'main', '--out', w.root])).code, 1);
  });

  test('a folder on the way to the output that is a link is not written through: a pull request can commit qa-results as a link', async () => {
    const w = small();
    const elsewhere = tmp();
    fs.symlinkSync(elsewhere, path.join(w.root, 'qa-results'));
    const r = await run(w, ['--base', 'main']);
    assert.deepEqual([r.code, r.doc.error.code], [1, 'BAD_OUT']);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    // the same for a folder further down, and for the markdown output
    fs.mkdirSync(path.join(w.root, 'real'));
    fs.symlinkSync(elsewhere, path.join(w.root, 'real', 'sub'));
    assert.equal((await run(w, ['--base', 'main', '--out', 'real/sub/x.json'])).code, 1);
    assert.equal((await run(w, ['--base', 'main', '--out', 'ok.json', '--markdown-out', 'real/sub/x.md'])).code, 1);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });

  test('it changes nothing in the repository: no ref moves, no file in the tree changes', async () => {
    const w = small();
    const before = [git(w.root, 'rev-parse', 'HEAD'), git(w.root, 'status', '--porcelain', '--untracked-files=no'), git(w.root, 'branch', '--list')];
    await run(w, ['--base', 'main', '--out', path.join(os.tmpdir(), `qa-impact-out-${process.pid}.json`)]);
    assert.deepEqual([git(w.root, 'rev-parse', 'HEAD'), git(w.root, 'status', '--porcelain', '--untracked-files=no'), git(w.root, 'branch', '--list')], before);
  });
});
