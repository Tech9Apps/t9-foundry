'use strict';

// Phase 5, slice 1: the quarantine file, `qa-quarantine.json` (scripts/quarantine/file.js). It is committed and reviewed in a pull request, so it must read
// back exactly what was written, be stable under rewriting (a diff shows only real changes), and be strict about what it accepts.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { read, write, serialize, parse, applyChanges, normalizeSpec, keyOf, VERSION } = require('../../scripts/quarantine/file');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-quarantine-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const entry = (spec, name, over = {}) => ({ spec, name, since: '2026-12-01T10:00:00.000Z', reason: 'flaky: 7 flips in 20 runs', evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 }, by: 'policy', ...over });

describe('reading', () => {
  test('a file that is not there is an empty list, and says it is not there', () => {
    assert.deepEqual(read(path.join(dir, 'qa-quarantine.json')), { present: false, entries: [] });
  });

  test('reads back what write wrote', () => {
    const file = path.join(dir, 'qa-quarantine.json');
    const entries = [entry('b.spec.ts', 'two'), entry('a.spec.ts', 'one', { by: 'jo' })];
    write(file, entries);
    const got = read(file);
    assert.equal(got.present, true);
    assert.deepEqual(got.entries, [entries[1], entries[0]], 'sorted by spec then name');
  });

  test('a file that is not JSON, not an object, or the wrong version is an error, never an empty list (an unreadable policy must not look like no policy)', () => {
    const file = path.join(dir, 'q.json');
    for (const text of ['{', '[]', '"x"', 'null', JSON.stringify({ version: 2, tests: [] }), JSON.stringify({ tests: [] })]) {
      fs.writeFileSync(file, text);
      assert.throws(() => read(file), /qa-quarantine|q\.json/, text);
    }
  });

  test('an entry must have a spec, a name, a time and a reason; unknown fields and bad evidence are refused', () => {
    const bad = [
      { ...entry('a', 'x'), spec: '' }, { ...entry('a', 'x'), name: 7 }, { ...entry('a', 'x'), since: 'yesterday' }, { ...entry('a', 'x'), reason: undefined },
      { ...entry('a', 'x'), by: '' }, { ...entry('a', 'x'), extra: 1 }, { ...entry('a', 'x'), evidence: { runs: 'many' } }, { ...entry('a', 'x'), evidence: { runs: 1, flips: 1, rate: 1, window: 1, more: 1 } },
      { ...entry('a', 'x'), evidence: { runs: 1, flips: 2, rate: 2, window: 1 } }, 'text', null,
    ];
    for (const e of bad) assert.throws(() => parse(JSON.stringify({ version: VERSION, tests: [e] }), 'q.json'), /q\.json/, JSON.stringify(e));
  });

  test('two entries for one test are an error: which one a run honours must not depend on order', () => {
    const text = JSON.stringify({ version: VERSION, tests: [entry('a', 'x'), entry('a', 'x', { reason: 'again' })] });
    assert.throws(() => parse(text, 'q.json'), /twice/);
  });

  test('a spec must be written the one plain repository-relative way, so what the policy proposes always matches what the file holds', () => {
    for (const spec of ['./a.spec.ts', '/abs/a.spec.ts', 'e2e\\a.spec.ts', 'e2e//a.spec.ts', 'e2e/../a.spec.ts', '../a.spec.ts', '..']) {
      assert.throws(() => parse(JSON.stringify({ version: VERSION, tests: [entry(spec, 'x')] }), 'q.json'), /repository-relative/, spec);
    }
    assert.doesNotThrow(() => parse(JSON.stringify({ version: VERSION, tests: [entry('e2e/a.spec.ts', 'x')] }), 'q.json'));
  });

  test('a file that is a symbolic link, or very large, is not read', () => {
    const real = path.join(dir, 'real.json');
    fs.writeFileSync(real, serialize([]));
    const link = path.join(dir, 'link.json');
    fs.symlinkSync(real, link);
    assert.throws(() => read(link), /symbolic link/);
    const big = path.join(dir, 'big.json');
    fs.writeFileSync(big, ' '.repeat(2 * 1024 * 1024));
    assert.throws(() => read(big), /too large/);
  });

  test('more than a thousand entries is not a quarantine list', () => {
    const tests = Array.from({ length: 1001 }, (_, i) => entry(`s${i}`, 'x'));
    assert.throws(() => parse(JSON.stringify({ version: VERSION, tests }), 'q.json'), /1000/);
  });

  test('text a person wrote is kept, but control characters and absurd lengths are refused', () => {
    assert.throws(() => parse(JSON.stringify({ version: VERSION, tests: [entry('a', 'x', { reason: 'a\u0007b' })] }), 'q.json'), /reason/);
    assert.throws(() => parse(JSON.stringify({ version: VERSION, tests: [entry('a', 'x', { reason: 'r'.repeat(501) })] }), 'q.json'), /reason/);
  });
});

describe('writing', () => {
  test('is stable: writing the same list twice gives the same bytes, with a trailing newline, so a diff shows only real changes', () => {
    const file = path.join(dir, 'q.json');
    const entries = [entry('b', 'y'), entry('a', 'x')];
    write(file, entries);
    const first = fs.readFileSync(file, 'utf8');
    write(file, read(file).entries);
    assert.equal(fs.readFileSync(file, 'utf8'), first);
    assert.ok(first.endsWith('\n'));
    assert.equal(first, serialize(entries));
  });

  test('an empty list is still a valid file', () => {
    const file = path.join(dir, 'q.json');
    write(file, []);
    assert.deepEqual(read(file), { present: true, entries: [] });
  });

  test('leaves no temporary file behind, and creates the folder it needs', () => {
    const file = path.join(dir, 'config', 'q.json');
    write(file, [entry('a', 'x')]);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'config')), ['q.json']);
  });

  test('refuses to overwrite a file that is not a quarantine list (a project could point "file" at package.json), and leaves it as it was', () => {
    const other = path.join(dir, 'package.json');
    fs.writeFileSync(other, '{"name":"x"}');
    assert.throws(() => write(other, [entry('a', 'x')]), /package\.json/);
    assert.equal(fs.readFileSync(other, 'utf8'), '{"name":"x"}');
  });

  test('refuses to write through a symbolic link, and refuses an invalid list (nothing is written)', () => {
    const real = path.join(dir, 'real.json');
    fs.writeFileSync(real, 'keep');
    const link = path.join(dir, 'link.json');
    fs.symlinkSync(real, link);
    assert.throws(() => write(link, [entry('a', 'x')]), /symbolic link/);
    assert.equal(fs.readFileSync(real, 'utf8'), 'keep');
    const file = path.join(dir, 'q.json');
    assert.throws(() => write(file, [{ spec: 'a' }]), /q\.json|entry/);
    assert.equal(fs.existsSync(file), false);
  });
});

describe('applying changes', () => {
  const NOW = Date.parse('2026-12-11T09:00:00Z');
  const add = (spec, name) => ({ change: 'add', spec, name, evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 } });

  test('an add becomes an entry written by the policy, with the evidence and the time', () => {
    const r = applyChanges([], [add('a.spec.ts', 'x')], { now: () => NOW });
    assert.deepEqual(r.entries, [{ spec: 'a.spec.ts', name: 'x', since: '2026-12-11T09:00:00.000Z', reason: 'flaky: 7 flips in 20 runs (rate 0.35)', evidence: { runs: 20, flips: 7, rate: 0.35, window: 20 }, by: 'policy' }]);
    assert.equal(r.applied.length, 1);
  });

  test('a lift and a resurface both take the entry out', () => {
    const start = [entry('a', 'x'), entry('b', 'y'), entry('c', 'z')];
    const r = applyChanges(start, [{ change: 'lift', spec: 'a', name: 'x', evidence: { runs: 20, flips: 0, rate: 0, window: 20 } }, { change: 'resurface', spec: 'b', name: 'y', evidence: { runs: 3, flips: 0, rate: 0, window: 3 } }], { now: () => NOW });
    assert.deepEqual(r.entries.map(keyOf), [keyOf(entry('c', 'z'))]);
  });

  test('is idempotent: applying the same change twice changes nothing the second time, and says what it skipped', () => {
    const once = applyChanges([], [add('a', 'x')], { now: () => NOW });
    const twice = applyChanges(once.entries, [add('a', 'x')], { now: () => NOW });
    assert.deepEqual(twice.entries, once.entries);
    assert.deepEqual(twice.skipped.map((s) => s.why), ['already quarantined']);
    const gone = applyChanges([], [{ change: 'lift', spec: 'a', name: 'x', evidence: { runs: 1, flips: 0, rate: 0, window: 1 } }], { now: () => NOW });
    assert.deepEqual(gone.skipped.map((s) => s.why), ['not quarantined']);
  });

  test('an unknown kind of change is an error, not a skip', () => {
    assert.throws(() => applyChanges([], [{ change: 'delete', spec: 'a', name: 'x', evidence: { runs: 1, flips: 0, rate: 0, window: 1 } }], { now: () => NOW }), /change/);
  });

  test('matches an entry however its spec was spelled (a list written by hand, or by an older tool), so a lift is never silently skipped', () => {
    const r = applyChanges([entry('./a.spec.ts', 'x')], [{ change: 'lift', spec: 'a.spec.ts', name: 'x', evidence: { runs: 20, flips: 0, rate: 0, window: 20 } }], { now: () => NOW });
    assert.deepEqual(r.entries, []);
    assert.deepEqual(r.skipped, []);
  });

  test('does not change its input', () => {
    const start = [entry('a', 'x')];
    const before = JSON.stringify(start);
    applyChanges(start, [add('b', 'y')], { now: () => NOW });
    assert.equal(JSON.stringify(start), before);
  });
});

describe('spec paths', () => {
  test('are compared repository-relative, with forward slashes and no leading ./', () => {
    assert.equal(normalizeSpec('./e2e/a.spec.ts', '/repo'), 'e2e/a.spec.ts');
    assert.equal(normalizeSpec('/repo/e2e/a.spec.ts', '/repo'), 'e2e/a.spec.ts');
    assert.equal(normalizeSpec('e2e\\a.spec.ts', '/repo'), 'e2e/a.spec.ts');
    assert.equal(normalizeSpec('e2e//sub/../a.spec.ts', '/repo'), 'e2e/a.spec.ts');
  });

  test('a path outside the repository, or one that climbs out of it, keeps its full form', () => {
    assert.equal(normalizeSpec('/elsewhere/a.spec.ts', '/repo'), '/elsewhere/a.spec.ts');
    assert.equal(normalizeSpec('/repository/a.spec.ts', '/repo'), '/repository/a.spec.ts', 'a prefix is not a parent folder');
    assert.equal(normalizeSpec('../x/a.spec.ts', '/repo'), '../x/a.spec.ts');
  });

  test('an empty spec stays empty (some runners give no file) and there is no root to compare with', () => {
    assert.equal(normalizeSpec('', '/repo'), '');
    assert.equal(normalizeSpec('./a.spec.ts'), 'a.spec.ts');
  });

  test('a key is spec plus name, so the same title in another file is another test', () => {
    assert.notEqual(keyOf({ spec: 'a.spec.ts', name: 'x' }), keyOf({ spec: 'b.spec.ts', name: 'x' }));
    assert.notEqual(keyOf({ spec: 'a', name: 'bx' }), keyOf({ spec: 'ab', name: 'x' }));
  });
});
