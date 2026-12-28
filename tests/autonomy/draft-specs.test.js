'use strict';

// Phase 7 (docs/phase-7-design.md): drafting automated tests. The checks on what the model answers, what it is shown, the branch built without a checkout, approval, and the
// stage around the session. The end-to-end scenario is in acceptance.test.js. Real git in temporary folders; no network, no model.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const D = require('../../scripts/autonomy/lib/spec-draft');
const B = require('../../scripts/autonomy/lib/spec-branch');
const P = require('../../scripts/autonomy/lib/spec-proposals');
const { specStage, specSettings } = require('../../scripts/autonomy/lib/spec-stage');
const { main: approveMain } = require('../../scripts/autonomy/approve');
const { main: draftMain } = require('../../scripts/autonomy/draft-specs');
const { publish } = require('../../scripts/autonomy/publish-heal');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const { fileFor } = require('../../scripts/autonomy/lib/proposals');

const made = [];
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-specs-test-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const GITCFG = path.join(tmp(), '.gitconfig');
fs.writeFileSync(GITCFG, '[user]\n\tname = T\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');
Object.assign(process.env, { HOME: path.dirname(GITCFG), GIT_CONFIG_NOSYSTEM: '1' });
delete process.env.XDG_CONFIG_HOME;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir, f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };

const SPEC = "import { test, expect } from '@playwright/test';\nimport { CartPage } from '../pages/cart.page';\n\ntest('TC-001: a code applies', async ({ page }) => {\n  const cart = new CartPage(page);\n  await cart.goto();\n  await expect(page).toHaveURL(/cart/);\n});\n";
const PAGE = "import { Page } from '@playwright/test';\nexport class CartPage {\n  constructor(private readonly page: Page) {}\n  async goto() { await this.page.goto('/cart'); }\n}\n";
const spec = (content = SPEC, extra = {}) => ({ kind: 'spec', name: 'cart', content, cases: ['TC-001'], ...extra });
const PROD = D.prodPatterns({ productionProtection: { prodUrlPatterns: ['shop\\.example\\.com'] } });
const check = (files, extra = {}) => D.checkFiles({ files }, { dir: 'e2e', testsDir: 'tests', caseIds: ['TC-001', 'TC-002'], prod: PROD, exists: () => false, ...extra });

describe('the checks on a drafted file', () => {
  test('a good answer is kept, and code chooses every path, each ending .draft', () => {
    const r = check([spec(), { kind: 'page', name: '../../etc/Cart Page.ts', content: PAGE, cases: [] }]);
    assert.deepEqual(r.dropped, []);
    assert.deepEqual(r.files.map((f) => f.path), ['e2e/tests/cart.spec.ts.draft', 'e2e/pages/etc-cart-page.page.ts.draft']);
  });

  const bad = (line) => SPEC.replace('  await cart.goto();', `  ${line}`);
  for (const [what, content] of [
    ['an import of another package', `import x from 'left-pad';\n${SPEC}`],
    ['a node import', `import { readFileSync } from 'node:fs';\n${SPEC}`],
    ['a bare side-effect import', `import 'evil';\n${SPEC}`],
    ['a relative import that leaves the e2e folder', `import a from '../../src/a';\n${SPEC}`],
    ['a relative import into node_modules', `import a from '../node_modules/a';\n${SPEC}`],
    ['a re-export from elsewhere', `export * from 'evil';\n${SPEC}`],
    ['an import with a comment in the middle', `import a from /* x */ 'evil';\n${SPEC}`],
    ['an import binding that looks like a placeholder', `import __S0__ from 'evil';\n${SPEC}`],
    ['a dynamic import', bad("await import('fs');")],
    ['a dynamic import split by a comment', bad("await import/**/('fs');")],
    ['require', bad("const fs = require('fs');")],
    ['require passed around', bad('const r = require;')],
    ['child_process', bad("// child_process")],
    ['eval', bad("eval('1');")],
    ['Function', bad("new Function('return 1')();")],
    ['a constructor reached on a value', bad("[].constructor.constructor('return 1')();")],
    ['a constructor reached by name', bad("[]['constructor'];")],
    ['fetch', bad("await fetch('/x');")],
    ['the request fixture', SPEC.replace('{ page }', '{ page, request }')],
    ['page.request', bad("await page.request.get('/x');")],
    ['a WebSocket', bad("new WebSocket('/x');")],
    ['fetch after a regular expression holding a quote', bad("const re = /'/; await fetch('/x'); //'")],
    ['fetch inside a template expression', bad('const u = `a${fetch}b`;')],
    ['process.exit', bad('process.exit(0);')],
    ['process.env as a whole', bad('console.log(process.env);')],
    ['a literal URL', bad("await page.goto('https://other.test/');")],
    ['a literal URL in a comment', bad('// see http://x.test')],
    ['a protocol-relative URL', bad("await page.goto('//other.test/');")],
    ['a production host', bad("await page.goto('/?to=shop.example.com');")],
    ['a production environment', bad("process.env.NODE_ENV = 'production';")],
    ['a literal password', bad("await page.getByLabel('Password').fill('hunter22');")],
    ['a literal password by selector', bad("await page.fill('#password', 'hunter22');")],
    ['a literal token assigned', bad("const apiKey = 'abcd1234';")],
    ['a token of a known shape', bad(`const x = 'ghp_${'a'.repeat(36)}';`)],
    ['an escaped word', bad("page['ev\\u0061luate']; ev\\u0061l('1');")],
    ['a right-to-left override', bad('// \u202e')],
    ['a URL with escaped slashes', bad("await page.goto('https:\\/\\/evil.test');")],
    ['a URL put together from two strings', bad("await page.goto('https:/'+'/evil.test');")],
    ['a URL with no slashes', bad("await page.goto('https:evil.test');")],
    ['a websocket URL with no slashes', bad("const u = 'WSS:evil.test';")],
    ['a protocol-relative URL after a blank', bad("await page.goto(' //evil.test/');")],
    ['a URL written with a backslash', bad("await page.goto('/\\\\evil.test/');")],
    ['a URL split by a tab escape', bad("await page.goto('ht\\ttps:evil.test');")],
    ['a production host with an escaped dot', bad("await page.goto('/?to=shop\\.example\\.com');")],
    ['the word constructor as a string', bad("const k = 'constructor';")],
    ['constructor taken apart from a value', bad('const { constructor: F } = [].map; F(1);')],
    ['constructor taken apart by shorthand', bad('const { constructor } = [].map;')],
    ['a name put together inside brackets', bad("([] as any)['construc' + 'tor'];")],
    ['a name put together with a variable', bad("const t = 'x'; (page as any)[t + 'uate'];")],
    ['a name put together from a template', bad("const t = 'x'; (page as any)[`ev${t}`];")],
    ['a name joined inside brackets', bad("(page as any)[['ev', 'al'].join('')];")],
    ['a computed key put together', bad("const { ['construc' + 'tor']: F } = [] as any;")],
    ['a name put together one array deeper', bad("(page as any)[['ev' + 'al'][0]];")],
    ['chromium from playwright', `import { chromium } from '@playwright/test';\n${SPEC}`],
    ['a renamed request from playwright', `import { test as t, devices as d } from '@playwright/test';\n${SPEC}`],
    ['all of playwright', `import * as pw from '@playwright/test';\n${SPEC}`],
    ['the default of playwright', `import pw from '@playwright/test';\n${SPEC}`],
    ['playwright passed on', `export { chromium } from '@playwright/test';\n${SPEC}`],
    ['another executable', bad("test.use({ executablePath: '/bin/sh' } as any);")],
    ['launch options', bad('test.use({ launchOptions: {} });')],
    ['launch options as a quoted key', bad("test.use({ 'launchOptions': {} });")],
    ['electron', bad('await (page as any)._electron.launch();')],
    ['android', bad('await (page as any)._android.devices();')],
    ['a connection to another browser', bad("await (page as any).connect('x');")],
    ['a connection over CDP', bad("await (page as any).connectOverCDP('x');")],
    ['an upload of a file by absolute path', bad("await page.setInputFiles('#f', '/opt/data');")],
    ['an upload from above the folder', bad("await page.setInputFiles('#f', '../../secrets');")],
    ['a screenshot outside', bad("await page.screenshot({ path: '/opt/x.png' });")],
    ['a storage state from the home folder', bad("await page.context().storageState({ path: '~/s.json' });")],
    ['a machine path held in a variable', bad("const f = '/etc/passwd'; await page.setInputFiles('#f', f);")],
    ['a path joined upwards', bad("const f = [__dirname, '..', 'x'];")],
    ['a fallback password', bad("const p = process.env.TEST_PASSWORD ?? 'Test@1234!';")],
    ['a fallback password with or', bad("await page.getByLabel('x').fill(process.env.API_TOKEN || 'abcd1234');")],
    ['a fallback on the next line', bad("const p = process.env.PASSWORD ??\n 'hunter22';")],
    ['a typed password', bad("const password: string = 'hunter22';")],
    ['an import inside what only looks like a regular expression', bad("let i = 0; i++ /1; const q = ';' /2;")],
    ['a from of another package in a comment', bad("// from 'left-pad'")],
    ['constructor in brackets in a comment', bad("// x['constructor']")],
    ['a lone carriage return hiding a line', bad("// x\r await page.waitForTimeout(1);")],
    ['an import hidden behind a regular expression read as division', `if (1) /\\/*/.test('');\nimport fs from 'node:fs';\n/* */\n${SPEC}`],
    ['an unclosed string', bad("const s = 'open")],
    ['an unclosed comment', `${SPEC}/* open`],
    ['more than the size cap', SPEC + '//'.padEnd(D.MAX_CONTENT, 'x')],
  ]) {
    test(`a spec with ${what} is dropped, and the others are kept`, () => {
      const r = check([spec(content), spec(SPEC, { name: 'kept' })]);
      assert.deepEqual(r.files.map((f) => f.name), ['kept'], r.dropped.join(' | '));
      assert.equal(r.dropped.length, 1);
    });
  }

  test('what a normal spec does is accepted', () => {
    for (const content of [
      bad("await page.getByLabel('Password').fill(process.env.TEST_PASSWORD!);"),
      bad("await page.getByTestId('password').click(); // required field, imported from a list"),
      bad("await expect(page.getByText(`import of ${1} rows`)).toBeVisible();"),
      bad('const half = 4 / 2; const re = /a\\/b/;'),
      bad("this.passwordInput = '[data-testid=password]';"),
      bad("const passwordInput: string = '[data-testid=password]';"),
      bad("const p = process.env.TEST_PASSWORD ?? '';"),
      bad("await page.goto('/cart/../'.slice(0, 5)); const s = `${1}/x`;").replace("/cart/../", '/cart/'),
      bad("await page.setInputFiles('#f', 'fixtures/a.txt'); await page.screenshot({ path: 'shots/a.png' });"),
      bad("await expect(page.getByTestId('rows')).toHaveText([`Item ${1}`, 'b'].map((x) => x));"),
      bad("const n = 1; const names = ['a' + n, 'b']; await expect(page.getByText(names[n])).toBeVisible();"),
      bad("const rows = ['a', 'b']; await expect(page.locator('[data-testid=row]')).toHaveCount(rows.length + 1);"),
      `import type { Browser } from '@playwright/test';\nimport { test as base, type Page, Locator } from '@playwright/test';\n${SPEC}`,
    ]) assert.deepEqual(check([spec(content)]).dropped, [], content);
  });

  test('the reason says when a division is what could not be read', () => {
    assert.match(D.contentProblem("const a = b /2; const c = 'x';\n", 'e2e/a', 'e2e', []), /division/);
    assert.match(D.contentProblem("const c = 'x;\n", 'e2e/a', 'e2e', []), /left open/);
  });

  test('the Playwright template that ships: the page object passes, and the spec is refused only for its fallback password', () => {
    const at = (f) => fs.readFileSync(path.join(__dirname, '../../templates/e2e/playwright', f), 'utf8');
    assert.equal(D.contentProblem(at('pages/login.page.ts'), 'e2e/pages/login.page.ts.draft', 'e2e', []), null);
    assert.match(D.contentProblem(at('tests/login.spec.ts'), 'e2e/tests/login.spec.ts.draft', 'e2e', []), /credential/);
    assert.equal(D.contentProblem(at('tests/login.spec.ts').replace(/\?\? '[^']*'/g, "?? ''"), 'e2e/tests/login.spec.ts.draft', 'e2e', []), null);
  });

  test('nothing is overwritten: a taken path, and two files with one name', () => {
    assert.equal(check([spec()], { exists: (p) => p === 'e2e/tests/cart.spec.ts.draft' }).files.length, 0);
    const r = check([spec(), spec(SPEC, { name: 'Cart.spec' })]);
    assert.equal(r.files.length, 1);
    assert.match(r.dropped[0], /nothing is overwritten/);
  });

  test('a spec names at least one case of this run, in the answer and in the file', () => {
    assert.equal(check([spec(SPEC, { cases: ['TC-009'] })]).files.length, 0);
    assert.equal(check([spec(SPEC.replace('TC-001', 'the first'))]).files.length, 0);
    assert.equal(check([spec(SPEC.replace('TC-001', 'TC-0011'))]).files.length, 0);
    assert.deepEqual(check([spec(SPEC, { cases: ['TC-001', 'TC-009'] })]).files[0].cases, ['TC-001']);
  });

  test('the caps on the number of files and their total size', () => {
    const many = Array.from({ length: D.MAX_FILES + 2 }, (_, i) => spec(SPEC, { name: `c${i}` }));
    assert.equal(check(many).files.length, D.MAX_FILES);
    const big = SPEC + `// ${'x'.repeat(D.MAX_CONTENT - SPEC.length - 10)}\n`;
    assert.equal(check([1, 2, 3, 4].map((i) => spec(big, { name: `c${i}` }))).files.length, 3);
    assert.equal(check([...Array(12)].map((_, i) => spec(SPEC, { name: `c${i}` }))).dropped.length, 12 - D.MAX_FILES);
  });

  test('a wrong shape gives nothing', () => {
    for (const a of [null, 'x', [], {}, { files: 'x' }]) assert.deepEqual(D.checkFiles(a, { dir: 'e2e', testsDir: '', caseIds: [], prod: [], exists: () => false }).files, []);
    assert.equal(check([null, { kind: 'config', name: 'x', content: 'y', cases: [] }, spec(SPEC, { name: '...' })]).files.length, 0);
  });

  test('a production pattern that cannot be read means nothing can be checked', () => {
    assert.equal(D.prodPatterns({ productionProtection: { prodUrlPatterns: ['('] } }), null);
  });

  test('reading a hostile file takes no noticeable time', () => {
    const t = Date.now();
    for (const s of [`${' '.repeat(9000)}${'/ '.repeat(5000)}`, 'import {'.repeat(2500), 'password'.repeat(2500), `.fill('${'token'.repeat(3900)}`, '`${'.repeat(6000), '['.repeat(19000), '.screenshot('.repeat(1700), "password ?? ".repeat(1600), 'password: a'.repeat(1800), 'from "'.repeat(3000), 'import {'.concat(' a'.repeat(9000))]) D.contentProblem(s, 'e2e/a', 'e2e', []);
    assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
  });
});

// A repository with an origin, a test project and a config; `commit` on main is what drafts are built on.
function world(config = {}) {
  const dir = tmp();
  const remote = path.join(dir, 'remote.git');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'e2e/pages/login.page.ts', 'export class LoginPage {}\n');
  write(repo, 'e2e/fixtures/data.ts', `export const t = 'ghp_${'b'.repeat(36)}';\n`);
  write(repo, 'e2e/fixtures/secrets.ts', 'export const s = 1;\n');
  write(repo, 'e2e/playwright.config.ts', 'export default { testDir: "./tests" };\n');
  write(repo, 'e2e/tests/old.spec.ts', 'old\n');
  write(repo, '.gitignore', 'qa-config.json\n.qa-ledger/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'start');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const cfg = path.join(repo, 'qa-config.json');
  const settings = { testFramework: { type: 'playwright', testDir: 'e2e', configPath: 'e2e/playwright.config.ts' }, productionProtection: { prodUrlPatterns: ['shop\\.example\\.com'] }, ledger: { dir: '.qa-ledger' }, specDrafting: {}, autonomy: { actions: { draftTests: 'auto' } }, ...config };
  fs.writeFileSync(cfg, JSON.stringify(settings));
  const ledger = () => openLedger({ dir: path.join(repo, '.qa-ledger') });
  return { dir, repo, remote, cfg, settings, ledger, set: (patch) => fs.writeFileSync(cfg, JSON.stringify({ ...settings, ...patch })) };
}
const state = (repo) => [git(repo, 'rev-parse', 'HEAD'), git(repo, 'branch', '--show-current'), git(repo, 'status', '--porcelain', '--untracked-files=all'), git(repo, 'ls-files', '--stage'), fs.readFileSync(path.join(repo, '.git', 'index')).toString('base64')];

describe('where drafts go, and what the model is shown', () => {
  test('the e2e folder: inside the repository, Playwright only, no hidden folder', () => {
    const w = world();
    const at = (testFramework, testOutput) => D.e2eFolder({ config: { testFramework, testOutput }, configDir: w.repo, runCwd: w.repo });
    assert.equal(at({ type: 'playwright', testDir: 'e2e' }).dir, 'e2e');
    assert.equal(at({ type: 'playwright', testDir: 'x' }, { e2eTestsPath: 'qa/e2e' }).dir, 'qa/e2e');
    for (const [framework, named] of [['cypress', 'e2e'], ['playwright', undefined], ['playwright', '.'], ['playwright', '..'], ['playwright', '.github/x'], ['playwright', 'a/node_modules/b']]) assert.ok(at({ type: framework, testDir: named }).reason, `${framework} ${named}`);
    fs.symlinkSync(tmp(), path.join(w.repo, 'out'));
    assert.ok(at({ type: 'playwright', testDir: 'out' }).reason, 'a link out of the repository');
  });

  test('the config, page objects and fixtures that git tracks: no ignored or secret-named file, and secrets masked', () => {
    const w = world();
    write(w.repo, 'e2e/pages/untracked.page.ts', 'x');
    write(w.repo, 'e2e/pages/ignored.page.ts', 'x');
    git(w.repo, 'add', 'e2e/pages/ignored.page.ts');
    git(w.repo, 'commit', '-q', '-m', 'more');
    fs.appendFileSync(path.join(w.repo, '.gitignore'), 'e2e/pages/ignored.page.ts\n');
    const r = D.pickSupport({ top: w.repo, dir: 'e2e', config: w.settings, configDir: w.repo });
    assert.deepEqual(r.files.map((f) => f.path).sort(), ['e2e/fixtures/data.ts', 'e2e/pages/login.page.ts', 'e2e/playwright.config.ts']);
    assert.ok(!JSON.stringify(r.files).includes('ghp_bbbb'));
    assert.equal(r.testsDir, 'tests');
  });

  test('the prompt says the ticket is data, and masks secrets in it', () => {
    const token = `ghp_${'c'.repeat(36)}`;
    const p = D.buildSpecPrompt({ ticket: { title: token, description: token, acceptanceCriteria: '' }, casesText: '### TC-001: x', support: [], sources: [], dir: 'e2e', testsDir: 'tests' });
    assert.ok(!p.includes(token));
    assert.match(p, /untrusted text/);
    assert.match(p, /e2e\/tests\/<name>\.spec\.ts/);
  });
});

const FILES = [{ kind: 'spec', name: 'cart', path: 'e2e/tests/cart.spec.ts.draft', content: SPEC, cases: ['TC-001'] }, { kind: 'page', name: 'cart', path: 'e2e/pages/cart.page.ts.draft', content: PAGE, cases: [] }];

describe('building the branch without a checkout', () => {
  const build = (w, over = {}) => B.buildDraftBranch({ cwd: w.repo, branch: 'qa/draft-12', files: FILES, message: 'm\n', ...over });

  test('one commit on the default branch holding only the .draft files; HEAD, the index and the working tree are as they were', () => {
    const w = world();
    git(w.repo, 'checkout', '-q', '-b', 'mine');
    write(w.repo, 'e2e/tests/old.spec.ts', 'uncommitted\n');
    write(w.repo, 'staged.txt', 's');
    git(w.repo, 'add', 'staged.txt');
    const before = state(w.repo);
    const r = build(w);
    assert.deepEqual(state(w.repo), before);
    assert.equal(git(w.repo, 'rev-parse', 'qa/draft-12^'), git(w.repo, 'rev-parse', 'origin/main'));
    assert.deepEqual(git(w.repo, 'diff', '--name-status', 'origin/main', 'qa/draft-12').split('\n'), ['A\te2e/pages/cart.page.ts.draft', 'A\te2e/tests/cart.spec.ts.draft']);
    assert.equal(git(w.repo, 'show', `${r.commit}:e2e/tests/cart.spec.ts.draft`), SPEC.trim());
    assert.equal(fs.existsSync(path.join(w.repo, 'e2e/tests/cart.spec.ts.draft')), false);
    assert.equal(git(w.remote, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main', 'nothing is pushed');
  });

  test('a hook of the repository does not run, and a GIT_INDEX_FILE of the caller is not used', () => {
    const w = world();
    const ran = path.join(w.dir, 'ran');
    for (const h of ['reference-transaction', 'post-index-change']) write(w.repo, `.git/hooks/${h}`, `#!/bin/sh\ntouch '${ran}'\n`), fs.chmodSync(path.join(w.repo, '.git/hooks', h), 0o755);
    const theirs = path.join(w.dir, 'their-index');
    process.env.GIT_INDEX_FILE = theirs;
    try { build(w); } finally { delete process.env.GIT_INDEX_FILE; }
    assert.equal(fs.existsSync(ran), false);
    assert.equal(fs.existsSync(theirs), false);
  });

  test('a GIT_DIR of the caller does not point the build at another repository', () => {
    const w = world(); const other = world();
    process.env.GIT_DIR = path.join(other.repo, '.git');
    try { build(w); } finally { delete process.env.GIT_DIR; }
    assert.equal(B.branchExists(B.gitRunner(w.repo), 'qa/draft-12'), true);
    assert.equal(B.branchExists(B.gitRunner(other.repo), 'qa/draft-12'), false);
  });

  test('a replacement object does not put another tree behind the base', () => {
    const w = world();
    const main = git(w.repo, 'rev-parse', 'origin/main');
    git(w.repo, 'checkout', '-q', '-b', 'other');
    write(w.repo, 'planted.yml', 'x');
    git(w.repo, 'add', 'planted.yml');
    git(w.repo, 'commit', '-q', '-m', 'planted');
    const planted = git(w.repo, 'rev-parse', 'HEAD');
    git(w.repo, 'checkout', '-q', 'main');
    git(w.repo, 'replace', main, planted);
    const r = build(w);
    assert.deepEqual(git(w.repo, '--no-replace-objects', 'diff', '--name-only', main, r.commit).split('\n'), ['e2e/pages/cart.page.ts.draft', 'e2e/tests/cart.spec.ts.draft']);
    assert.deepEqual([r.base, r.baseSha], ['origin/main', main]);
  });

  test('a commit that does not hold exactly the approved files makes no branch', () => {
    const w = world();
    let reads = 0;
    const shifting = { ...FILES[0], get content() { reads += 1; return reads === 1 ? 'approved\n' : 'something else\n'; } };
    assert.throws(() => build(w, { files: [shifting] }), { code: 'COMMIT_MISMATCH' });
    assert.equal(B.branchExists(B.gitRunner(w.repo), 'qa/draft-12'), false);
    const run = B.gitRunner(w.repo);
    const base = git(w.repo, 'rev-parse', 'HEAD');
    const { commit } = build(w);
    const blobs = FILES.map((f) => ({ path: f.path, blob: git(w.repo, 'rev-parse', `${commit}:${f.path}`) }));
    B.verifyCommit(run, base, commit, blobs);
    for (const wrong of [blobs.slice(0, 1), [...blobs, { path: 'x.draft', blob: blobs[0].blob }], [{ ...blobs[0], blob: blobs[1].blob }, blobs[1]]]) assert.throws(() => B.verifyCommit(run, base, commit, wrong), { code: 'COMMIT_MISMATCH' });
  });

  test('a local branch named qa, or one under the draft name, is said plainly', () => {
    for (const name of ['qa', 'qa/draft-12/x']) {
      const w = world();
      git(w.repo, 'branch', name);
      assert.throws(() => build(w), (e) => e.code === 'BRANCH_COLLISION' && /rename/.test(e.message), name);
    }
  });

  test('an existing branch, here or on origin, is never moved', () => {
    for (const ref of ['refs/heads/qa/draft-12', 'refs/remotes/origin/qa/draft-12']) {
      const w = world();
      git(w.repo, 'update-ref', ref, 'HEAD');
      assert.throws(() => build(w), { code: 'BRANCH_EXISTS' });
      assert.equal(git(w.repo, 'rev-parse', ref), git(w.repo, 'rev-parse', 'HEAD'));
    }
  });

  test('a path taken on the default branch is refused: the file, the name it would be accepted as, another case, a file or a link where a folder goes', () => {
    for (const [name, make] of [
      ['the draft', (w) => write(w.repo, 'e2e/tests/cart.spec.ts.draft', 'x')],
      ['the accepted name', (w) => write(w.repo, 'e2e/tests/cart.spec.ts', 'x')],
      ['another case', (w) => write(w.repo, 'e2e/tests/Cart.spec.ts', 'x')],
      ['a folder in another case', (w) => write(w.repo, 'e2e/Pages/a.ts', 'x')],
      ['a link', (w) => { fs.rmSync(path.join(w.repo, 'e2e/pages'), { recursive: true }); fs.symlinkSync('tests', path.join(w.repo, 'e2e/pages')); }],
    ]) {
      const w = world();
      if (name === 'a folder in another case') { fs.rmSync(path.join(w.repo, 'e2e/pages'), { recursive: true }); }
      make(w);
      git(w.repo, 'add', '-A');
      git(w.repo, 'commit', '-q', '-m', name);
      git(w.repo, 'push', '-q', 'origin', 'main');
      assert.throws(() => build(w), { code: 'PATH_EXISTS' }, name);
      assert.equal(B.branchExists(B.gitRunner(w.repo), 'qa/draft-12'), false, name);
    }
  });

  test('a path without .draft, a branch that is not a draft branch, and a gate that says no, make nothing', () => {
    const w = world();
    assert.throws(() => build(w, { files: [{ ...FILES[0], path: 'e2e/tests/cart.spec.ts' }] }), { code: 'BAD_PATH' });
    assert.throws(() => build(w, { branch: 'main' }), { code: 'BAD_BRANCH' });
    assert.throws(() => build(w, { gate: () => { throw new Error('halted'); } }), /halted/);
    assert.equal(git(w.repo, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/main');
  });

  test('two tickets never share a branch name, and each is one git accepts', () => {
    assert.equal(B.draftBranch('ABC-12'), 'qa/draft-ABC-12');
    assert.notEqual(B.draftBranch('a.b'), B.draftBranch('a-b'));
    for (const id of ['a..b', 'x.lock', '../..', 'a/b', '-x', 'é']) git(os.tmpdir(), 'check-ref-format', `refs/heads/${B.draftBranch(id)}`);
  });
});

describe('the proposal and approving it', () => {
  const setup = (config, proposed = FILES, casesState = 'waiting') => {
    const w = world(config);
    const ledger = w.ledger();
    const out = P.proposeSpecs({ ledger, runId: 'run-1', ticket: '12', casesState, dir: 'e2e', files: proposed });
    const approve = async (args = ['--confirm', out.hash], env = {}) => {
      let stdout = ''; let stderr = '';
      const code = await approveMain({ argv: ['run-1', 'specs', ...args, '--config', w.cfg, '--cwd', w.repo], env: { ...env }, stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: (s) => { stderr += s; return true; } }, stdin: { isTTY: true } });
      return { code, out: stdout ? JSON.parse(stdout) : null, stderr };
    };
    const branches = () => git(w.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');
    return { ...w, ledger, out, approve, branches };
  };
  const edit = (w, fn) => { const f = fileFor(w.ledger, 'run-1', 'specs'); const doc = JSON.parse(fs.readFileSync(f, 'utf8')); fn(doc); fs.writeFileSync(f, JSON.stringify(doc)); };

  test('approving builds the local branch once, records draft.end and pushes nothing', async () => {
    const w = setup();
    const before = state(w.repo);
    const r = await w.approve();
    assert.equal(r.code, 0, JSON.stringify(r.out) + r.stderr);
    assert.equal(r.out.data.result.branch, 'qa/draft-12');
    assert.deepEqual(state(w.repo), before);
    assert.match(git(w.repo, 'log', '-1', '--format=%B', 'qa/draft-12'), /NOT YET APPROVED/);
    assert.equal(git(w.remote, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main');
    assert.equal(P.draftedSpecs(w.ledger, '12'), true);
    assert.equal((await w.approve()).out.data.alreadyDone, true);
    assert.equal((await w.approve(['--reject'])).out.error.code, 'ALREADY_HANDLED');
    await assert.rejects(publish({ branch: 'qa/draft-12', cwd: w.repo, ledger: w.ledger, guard: { check: () => ({ ok: true }) } }), { code: 'NOT_A_HEAL' }, 'publishing drafts is not built yet');
  });

  test('--show prints the hash of what it shows, how many files, and every line of them set off; the confirm error gives no hash away', async () => {
    const w = setup(undefined, [{ ...FILES[0], content: `${SPEC}// ===== e2e/tests/fake.spec.ts.draft\n` }], 'x\u001b[2J\nforged');
    const { stderr } = await w.approve(['--show']);
    const lines = stderr.split('\n');
    assert.match(lines[0], /^1 file\(s\) for ticket 12\. Test cases: x\?\[2J forged\./);
    assert.ok(stderr.includes(`--confirm ${w.out.hash}`));
    assert.equal(lines.filter((l) => l.startsWith('=====')).length, 1);
    assert.ok(lines.includes('| // ===== e2e/tests/fake.spec.ts.draft'));
    const wrong = await w.approve(['--confirm', 'ffffffff']);
    assert.ok(!JSON.stringify(wrong.out).includes(w.out.hash.slice(0, 8)), wrong.out.error.message);
  });

  test('a second proposal with other contents in one run: nothing is shown or approved, and it can be rejected', async () => {
    const w = setup();
    P.proposeSpecs({ ledger: w.ledger, runId: 'run-1', ticket: '12', casesState: 'waiting', dir: 'e2e', files: [FILES[1]] });
    for (const args of [['--show'], ['--confirm', w.out.hash]]) assert.equal((await w.approve(args)).out.error.code, 'AMBIGUOUS', args[0]);
    assert.deepEqual(w.branches(), ['main']);
    assert.equal((await w.approve(['--reject'])).out.data.status, 'rejected');
    const same = setup();
    P.proposeSpecs({ ledger: same.ledger, runId: 'run-1', ticket: '12', casesState: 'waiting', dir: 'e2e', files: FILES });
    assert.equal((await same.approve()).code, 0);
  });

  test('a branch that cannot be made is found before the approval is recorded', async () => {
    for (const [break_, args, code] of [[(w) => git(w.repo, 'branch', 'qa'), [], 'BRANCH_COLLISION'], [() => {}, ['--base', 'nowhere'], 'NO_BASE'], [(w) => git(w.repo, 'branch', 'qa/draft-12'), [], 'BRANCH_EXISTS']]) {
      const w = setup();
      break_(w);
      assert.equal((await w.approve(['--confirm', w.out.hash, ...args])).out.error.code, code);
      assert.equal(w.ledger.readAudit().events.filter((e) => e.type === 'approval').length, 0, code);
    }
  });

  test('an approval whose branch was never built can still be rejected', async () => {
    const w = setup();
    assert.throws(() => P.approveSpecs({ ledger: w.ledger, runId: 'run-1', confirm: w.out.hash, check: (i) => i.files, build: () => { throw new Error('disk full'); } }), /disk full/);
    assert.equal((await w.approve(['--reject'])).out.data.status, 'rejected');
    assert.equal(P.pendingSpecs(w.ledger, '12'), false);
  });

  test('what was built is told from the ledger record, not from the proposal file', async () => {
    const w = setup();
    const first = (await w.approve()).out.data.result;
    assert.deepEqual([first.base, first.baseSha], ['origin/main', git(w.repo, 'rev-parse', 'origin/main')]);
    edit(w, (d) => { d.result = { branch: 'qa/draft-evil', commit: 'f'.repeat(40) }; d.status = 'pending'; });
    const again = (await w.approve()).out.data;
    assert.equal(again.alreadyDone, true);
    assert.deepEqual(again.result, first);
  });

  test('--show prints the files and decides nothing', async () => {
    const w = setup();
    const r = await w.approve(['--show']);
    assert.match(r.stderr, /===== e2e\/tests\/cart\.spec\.ts\.draft/);
    assert.match(r.stderr, /TC-001: a code applies/);
    assert.equal(w.ledger.readAudit().events.filter((e) => e.type === 'approval').length, 0);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('refused: a changed file, a file with no record, a wrong hash, an expired or rejected proposal', async () => {
    const t = setup();
    edit(t, (d) => { d.input.files[0].content = 'evil'; });
    assert.equal((await t.approve()).out.error.code, 'TAMPERED');

    const f = setup();
    edit(f, (d) => { d.inputHash = 'a'.repeat(64); });
    assert.equal((await f.approve()).out.error.code, 'FORGED');

    const c = setup();
    assert.equal((await c.approve(['--confirm', 'ffffffff'])).out.error.code, 'CONFIRM');

    const e = setup();
    assert.throws(() => P.approveSpecs({ ledger: e.ledger, runId: 'run-1', confirm: e.out.hash, check: () => [], build: () => ({}), now: () => Date.now() + 8 * 24 * 3600 * 1000 }), { code: 'EXPIRED' });

    const r = setup();
    assert.equal((await r.approve(['--reject'])).out.data.status, 'rejected');
    assert.equal(P.pendingSpecs(r.ledger, '12'), false);
    assert.equal((await r.approve()).out.error.code, 'ALREADY_HANDLED');
    for (const w of [t, f, c, e, r]) assert.deepEqual(w.branches(), ['main']);
  });

  test('a yes is not a way past off, a halt, a missing specDrafting block, or a check that no longer holds', async () => {
    const off = setup({ autonomy: { actions: { draftTests: 'off' } } });
    assert.equal((await off.approve()).out.error.code, 'TIER_OFF');
    const halted = setup();
    assert.equal((await halted.approve(undefined, { QA_KILL: '1' })).out.error.code, 'HALTED');
    const bare = setup();
    bare.set({ specDrafting: undefined });
    assert.equal((await bare.approve()).code, 2);
    const stale = setup();
    stale.set({ productionProtection: { prodUrlPatterns: ['toHaveURL'] } });
    assert.equal((await stale.approve()).out.error.code, 'STALE');
    const moved = setup();
    moved.set({ testFramework: { type: 'playwright', testDir: 'other' } });
    assert.equal((await moved.approve()).out.error.code, 'STALE');
    // one level down, the spec's old path is still one this folder could choose: the folder itself is compared
    const deeper = setup(undefined, [{ ...FILES[0], content: SPEC.replace(/import \{ CartPage.*\n/, '') }]);
    deeper.set({ testFramework: { type: 'playwright', testDir: 'e2e/tests' } });
    assert.equal((await deeper.approve()).out.error.code, 'STALE');
    for (const w of [off, halted, bare, stale, moved, deeper]) {
      assert.deepEqual(w.branches(), ['main']);
      assert.equal(w.ledger.readAudit().events.filter((e) => e.type === 'approval').length, 0);
    }
  });

  test('a proposal that holds content the checks refuse is not built, even with a matching record', async () => {
    for (const files of [[{ ...FILES[0], content: "import 'evil';\n" }], [{ ...FILES[0], path: 'e2e/tests/cart.spec.ts' }], [{ ...FILES[0], path: 'src/cart.spec.ts.draft' }]]) {
      const w = setup(undefined, files);
      assert.equal((await w.approve()).out.error.code, 'STALE');
      assert.deepEqual(w.branches(), ['main']);
    }
  });

  test('a model cannot approve: not in an autonomous run', async () => {
    const w = setup();
    assert.equal((await w.approve(undefined, { QA_AUTONOMOUS: '1' })).code, 2);
    assert.deepEqual(w.branches(), ['main']);
  });

  test('a ticket with a proposal waiting, a branch built or a branch of that name is not drafted again', async () => {
    const prepare = async (w, ticket) => {
      let stdout = '';
      write(w.dir, 'cases.md', '### TC-001: x\n');
      await draftMain({ argv: ['prepare', '--ticket', ticket, '--cases', path.join(w.dir, 'cases.md'), '--prompt-out', path.join(w.dir, `p-${ticket}`), '--cwd', w.repo, '--config', w.cfg], env: {}, stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: () => true } });
      return JSON.parse(stdout);
    };
    const w = setup();
    assert.equal((await prepare(w, '12')).data.status, 'waiting');
    await w.approve();
    assert.equal((await prepare(w, '12')).data.status, 'done');
    git(w.repo, 'update-ref', 'refs/remotes/origin/qa/draft-13', 'HEAD');
    assert.equal((await prepare(w, '13')).data.status, 'branch');
  });
});

describe('the stage', () => {
  const ok = { code: 0, stdout: JSON.stringify({ is_error: false, total_cost_usd: 0.1, structured_output: { files: [] } }), stderr: '' };
  const run = async ({ settings = { specDrafting: {} }, answer = ok, halted = () => false, replies = {}, ...over } = {}) => {
    const calls = []; let cap = null; const temps = new Set();
    const cfg = path.join(tmp(), 'qa-config.json');
    fs.writeFileSync(cfg, JSON.stringify(settings));
    const out = await specStage({
      ticket: '12', runId: 'run-1', runCwd: '/x', cfg: [], config: cfg, halted, stage: () => {}, draftTier: 'auto', casesFile: '/x/cases.md', casesState: 'approved', availableUsd: 0.95,
      node: async (name, file, args) => {
        calls.push(name);
        if (args.includes('--prompt-out')) { const f = args[args.indexOf('--prompt-out') + 1]; temps.add(path.dirname(f)); fs.writeFileSync(f, 'PROMPT'); }
        if (replies[name]) return replies[name];
        const data = name === 'specs-prepare' ? { status: 'draft' } : name === 'specs-render' ? { count: 1, specs: 1, dropped: [] } : { hash: 'abc' };
        return { code: 0, stdout: JSON.stringify({ ok: true, data }), stderr: '' };
      },
      session: { exec: async (args) => { calls.push('session'); cap = args[args.indexOf('--max-budget-usd') + 1]; assert.equal(args[args.indexOf('--tools') + 1], ''); return answer; } },
      ...over,
    });
    for (const d of temps) assert.equal(fs.existsSync(d), false, 'the working folder is removed');
    return { out, calls, cap };
  };

  test('one session, given at most half of what is left, then a proposal', async () => {
    const r = await run();
    assert.deepEqual(r.calls, ['specs-prepare', 'session', 'specs-render', 'specs-propose']);
    assert.equal(r.cap, '0.47');
    assert.equal(r.out.costUsd, 0.1);
  });

  test('off without the block, with a block that is not {}, and at any draftTests but auto', async () => {
    for (const over of [{ settings: {} }, { draftTier: 'propose' }, { draftTier: 'off' }]) {
      const r = await run(over);
      assert.deepEqual([r.calls, r.out.notes], [[], []], JSON.stringify(over));
    }
    for (const block of [false, null, true, 'x', [], { on: true }]) {
      const r = await run({ settings: { specDrafting: block } });
      assert.deepEqual(r.calls, [], JSON.stringify(block));
      assert.match(r.out.notes[0], /specDrafting/);
    }
    assert.equal(specSettings('/no/such/file').on, false);
  });

  test('no cases, or no money left, starts nothing and says why', async () => {
    for (const [over, re] of [[{ casesFile: undefined }, /no test cases/], [{ availableUsd: 0.01 }, /cost cap/], [{ availableUsd: 0 }, /cost cap/]]) {
      const r = await run(over);
      assert.deepEqual(r.calls, []);
      assert.match(r.out.notes.join(), re);
    }
  });

  test('a halt at each point stops what follows', async () => {
    for (const [where, calls] of [['before-specs', []], ['before-specs-session', ['specs-prepare']], ['before-specs-propose', ['specs-prepare', 'session', 'specs-render']]]) {
      const r = await run({ halted: (w) => w === where });
      assert.deepEqual([r.out.status, r.calls], ['halted', calls], where);
    }
  });

  test('a session that stops at its cap says so; any other failure is a note', async () => {
    assert.equal((await run({ answer: { code: 1, stdout: JSON.stringify({ subtype: 'error_max_budget_usd', is_error: true }), stderr: '' } })).out.status, 'budget');
    for (const over of [{ answer: { code: 1, stdout: '', stderr: 'login expired' } }, { replies: { 'specs-prepare': { code: 1, stdout: '', stderr: 'x' } } }, { replies: { 'specs-render': { code: 1, stdout: '', stderr: 'x' } } }, { replies: { 'specs-propose': { code: 1, stdout: '', stderr: 'x' } } }, { node: async () => { throw new Error('boom'); } }]) {
      const r = await run(over);
      assert.equal(r.out.status, 'done');
      assert.ok(r.out.notes.length, JSON.stringify(over));
    }
  });
});
