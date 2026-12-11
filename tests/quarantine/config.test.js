'use strict';

// Phase 5, slice 1: the `triage.quarantine` block (scripts/quarantine/config.js; schema: qa-config.schema.json). Absent means the policy does not run at all
// (decision 5 of docs/phase-5-design.md); present means it is on with these numbers.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validate, resolveReadFrom, DEFAULTS, LIMITS } = require('../../scripts/quarantine/config');
const { validate: validateTriage } = require('../../scripts/triage/lib/config');

const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'qa-config.schema.json'), 'utf8'));
const block = schema.properties.triage.properties.quarantine;

describe('the block', () => {
  test('absent is null: the policy does not run', () => {
    assert.equal(validate(undefined, 'x'), null);
  });

  test('present but empty turns it on with the conservative defaults (decision 12)', () => {
    assert.deepEqual(validate({}, 'x'), {
      file: 'qa-quarantine.json', readFrom: null, minRate: 0.3, minRuns: 20, maxFraction: 0.05, maxTests: 3, consistentFailRuns: 3, cleanRuns: 20,
    });
  });

  test('every key can be set', () => {
    const v = validate({ file: 'qa/quarantine.json', readFrom: 'worktree', minRate: 0.5, minRuns: 8, maxFraction: 0.1, maxTests: 5, consistentFailRuns: 4, cleanRuns: 12 }, 'x');
    assert.deepEqual(v, { file: 'qa/quarantine.json', readFrom: 'worktree', minRate: 0.5, minRuns: 8, maxFraction: 0.1, maxTests: 5, consistentFailRuns: 4, cleanRuns: 12 });
  });

  test('null, an array and a string are not a block', () => {
    for (const bad of [null, [], 'on', 3, true]) assert.throws(() => validate(bad, 'cfg.json'), /"triage.quarantine" must be an object/);
  });

  test('an unknown key is refused by name', () => {
    assert.throws(() => validate({ minRuns: 10, window: 5 }, 'cfg.json'), /unknown key "triage.quarantine.window"/);
  });

  test('numbers outside their bounds are refused, naming the key', () => {
    const bad = { minRate: 0, minRuns: 1, maxFraction: 1.5, maxTests: 0, consistentFailRuns: 1, cleanRuns: 0 };
    for (const [k, v] of Object.entries(bad)) assert.throws(() => validate({ [k]: v }, 'cfg.json'), new RegExp(`"triage.quarantine.${k}"`), k);
    for (const k of ['minRuns', 'maxTests', 'consistentFailRuns', 'cleanRuns']) assert.throws(() => validate({ [k]: 5.5 }, 'cfg.json'), new RegExp(`"triage.quarantine.${k}"`), `${k} must be whole`);
    assert.throws(() => validate({ minRate: '0.3' }, 'cfg.json'), /"triage.quarantine.minRate"/);
    assert.throws(() => validate({ minRuns: Number.NaN }, 'cfg.json'), /"triage.quarantine.minRuns"/);
  });

  test('the file must be a relative path that stays inside the repository and outside the ledger', () => {
    for (const bad of ['/etc/passwd', '../qa-quarantine.json', 'a/../../b.json', '', 'x\u0000.json', '.qa-ledger/q.json', './.qa-ledger/q.json', '.QA-LEDGER/q.json', '.Git/q.json', 'C:\\q.json', 'q.txt']) {
      assert.throws(() => validate({ file: bad }, 'cfg.json'), /"triage.quarantine.file"/, JSON.stringify(bad));
    }
    assert.doesNotThrow(() => validate({ file: 'config/quarantine.json' }, 'cfg.json'));
  });

  test('the schema pattern for the file says the same as the loader, case by case', () => {
    const re = new RegExp(block.properties.file.pattern);
    const cases = ['qa-quarantine.json', 'config/quarantine.json', '.hidden.json', '.github/q.json', 'dir/..x.json', './q.json', '/etc/x.json', '../q.json', 'a/../b.json', 'a/..', '..', 'x\u0000.json',
      'C:\\q.json', 'a\\b.json', 'q.txt', 'q.json.txt', '.qa-ledger/q.json', './.qa-ledger/q.json', '.git/q.json', '.GIT/q.json', '.Qa-Ledger/q.json', 'dir/.qa-ledger/q.json'];
    for (const c of cases) {
      let loader = true;
      try { validate({ file: c }, 'cfg.json'); } catch { loader = false; }
      assert.equal(re.test(c) && c.length <= 200, loader, JSON.stringify(c));
    }
  });

  test('readFrom is base or worktree', () => {
    assert.throws(() => validate({ readFrom: 'main' }, 'cfg.json'), /"triage.quarantine.readFrom"/);
  });

  test('where a run reads the list: the base branch for a pull request, the working tree otherwise, unless the project said', () => {
    const c = validate({}, 'x');
    assert.equal(resolveReadFrom(c, 'pr'), 'base');
    assert.equal(resolveReadFrom(c, 'nightly'), 'worktree');
    assert.equal(resolveReadFrom(c, 'ticket'), 'worktree');
    assert.equal(resolveReadFrom(validate({ readFrom: 'worktree' }, 'x'), 'pr'), 'base', 'a pull request cannot opt out of the base read through its own config');
    assert.equal(resolveReadFrom(validate({ readFrom: 'base' }, 'x'), 'nightly'), 'base');
  });
});

describe('agreement with the schema and the triage config', () => {
  test('the schema has exactly the keys the loader knows, with the same defaults and bounds', () => {
    assert.deepEqual(Object.keys(block.properties).sort(), Object.keys(DEFAULTS).sort());
    assert.equal(block.additionalProperties, false);
    for (const k of ['minRuns', 'maxTests', 'consistentFailRuns', 'cleanRuns']) {
      assert.equal(block.properties[k].default, DEFAULTS[k], `${k} default`);
      assert.deepEqual([block.properties[k].minimum, block.properties[k].maximum], LIMITS[k], `${k} bounds`);
      assert.equal(block.properties[k].type, 'integer');
    }
    for (const k of ['minRate', 'maxFraction']) {
      assert.equal(block.properties[k].default, DEFAULTS[k], `${k} default`);
      assert.equal(block.properties[k].exclusiveMinimum, 0);
      assert.equal(block.properties[k].maximum, 1);
    }
    assert.equal(block.properties.file.default, DEFAULTS.file);
    assert.deepEqual(block.properties.readFrom.enum, ['base', 'worktree']);
  });

  test('the triage block accepts it and hands the validated numbers on; without it there is nothing to run', () => {
    const t = validateTriage({ quarantine: { minRuns: 8 } }, 'cfg.json');
    assert.equal(t.quarantine.minRuns, 8);
    assert.equal(t.quarantine.minRate, 0.3);
    assert.equal(validateTriage({}, 'cfg.json').quarantine, undefined);
  });

  test('a bad quarantine block fails the whole triage config with its own message', () => {
    assert.throws(() => validateTriage({ quarantine: { minRuns: 0 } }, 'cfg.json'), /"triage.quarantine.minRuns"/);
  });
});
