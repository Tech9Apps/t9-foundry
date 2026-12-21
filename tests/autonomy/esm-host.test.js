'use strict';

// The CI workflows check the harness out INTO the project (`.qa-harness/` in the workspace), and Node decides whether a `.js` file is CommonJS or an ES module from the nearest
// package.json above it. The harness has always been CommonJS, so in a project that says `"type": "module"` (most Vite and modern React apps) every harness script crashed with
// "require is not defined in ES module scope" before doing anything: the first real GitHub Actions run, against an ES-module app, died exactly there. These tests put a copy of the
// harness inside such a project and load every harness script, so the day that stops holding is a red test, not a failed run.
//
// The marker is a package.json in scripts/ and in hooks/ (each `"type": "commonjs"`), NOT one at the repository root: the TypeScript templates under templates/ are loaded by the guard
// tests with `node --experimental-strip-types`, which relies on Node finding no explicit module type and detecting their `export` syntax as ESM. A root package.json saying commonjs
// breaks that (found in review; layer5-guard.bats and guard-parity.bats cover it).

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const SOURCES = ['scripts', 'hooks'];

function jsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') out.push(...jsFiles(p)); } else if (entry.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// Copies what a workflow's checkout brings (the scripts and the hooks, with the package.json each carries) under <project>/.qa-harness and returns the project's folder.
function projectWithHarness(projectPackageJson) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'esm-host-'));
  if (projectPackageJson) fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify(projectPackageJson));
  const harness = path.join(project, '.qa-harness');
  fs.mkdirSync(harness);
  for (const d of SOURCES) fs.cpSync(path.join(ROOT, d), path.join(harness, d), { recursive: true });
  return project;
}

// Loads each file with require() in one child process and reports the ones that threw. Entry points are written to do nothing when they are only loaded.
const LOADER = `
  const path = require('path');
  const failed = [];
  for (const f of JSON.parse(process.argv[1])) {
    try { require(f); } catch (e) { failed.push({ file: f, error: String(e && e.message || e).split('\\n')[0] }); }
  }
  process.stdout.write(JSON.stringify(failed));
`;

function loadAll(project) {
  const harness = path.join(project, '.qa-harness');
  const files = SOURCES.flatMap((d) => jsFiles(path.join(harness, d))).sort();
  const r = spawnSync(process.execPath, ['-e', LOADER, JSON.stringify(files)], { cwd: project, encoding: 'utf8', input: '', timeout: 120000 });
  assert.equal(r.status, 0, `the loader itself failed: ${r.stderr}`);
  return JSON.parse(r.stdout).map((f) => ({ file: path.relative(harness, f.file), error: f.error }));
}

describe('the harness runs as CommonJS wherever it is checked out', () => {
  test('a project that is an ES module does not turn the harness into one', () => {
    const plain = projectWithHarness(null);
    const esm = projectWithHarness({ name: 'a-vite-app', private: true, type: 'module' });
    try {
      const baseline = new Set(loadAll(plain).map((f) => f.file));
      const broken = loadAll(esm).filter((f) => !baseline.has(f.file));
      assert.deepEqual(broken, [], 'these harness files load in a plain project but fail inside an ES-module one');
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
      fs.rmSync(esm, { recursive: true, force: true });
    }
  });

  test('the launcher itself starts inside an ES-module project (the failure the first Actions run hit)', () => {
    const esm = projectWithHarness({ name: 'a-vite-app', private: true, type: 'module' });
    try {
      const r = spawnSync(process.execPath, [path.join(esm, '.qa-harness', 'scripts', 'autonomy', 'launch.js')], { cwd: esm, encoding: 'utf8', input: '', timeout: 60000 });
      assert.doesNotMatch(`${r.stdout}${r.stderr}`, /ES module scope|require is not defined|ERR_REQUIRE_ESM/);
    } finally {
      fs.rmSync(esm, { recursive: true, force: true });
    }
  });

  test('scripts/ and hooks/ each say commonjs, and no folder under them overrides that with another module type', () => {
    for (const d of SOURCES) {
      const own = path.join(ROOT, d, 'package.json');
      assert.ok(fs.existsSync(own), `${d}/package.json is missing`);
      assert.equal(JSON.parse(fs.readFileSync(own, 'utf8')).type, 'commonjs');
      for (const f of jsFiles(path.join(ROOT, d))) {
        let dir = path.dirname(f);
        while (dir !== ROOT) {
          const pj = path.join(dir, 'package.json');
          if (fs.existsSync(pj)) assert.notEqual(JSON.parse(fs.readFileSync(pj, 'utf8')).type, 'module', `${path.relative(ROOT, pj)} would make ${path.relative(ROOT, f)} an ES module`);
          dir = path.dirname(dir);
        }
      }
    }
  });

  test('the repository root and the TypeScript templates carry no explicit module type (the guard tests load the templates by detecting their ESM syntax)', () => {
    for (const p of [path.join(ROOT, 'package.json'), path.join(ROOT, 'templates', 'package.json')]) {
      if (fs.existsSync(p)) assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).type, undefined, `${path.relative(ROOT, p)} sets a module type, which stops Node detecting the templates' \`export\` syntax`);
    }
  });
});
