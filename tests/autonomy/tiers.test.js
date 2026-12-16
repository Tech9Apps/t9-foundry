'use strict';

// Phase 4, slice 1 (docs/phase-4-design.md, "Tiers and configuration"): the `autonomy` block of qa-config.json and the resolver that turns it, the
// command-line flags and dry-run into one tier per action. Nothing here writes anywhere; the gate and the executors that act on a tier come later.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { autonomyConfig, validate, parseTierFlags, resolve, looseness, ACTIONS, TIERS, DEFAULT_TIER } = require('../../scripts/autonomy/lib/tiers');
const schema = require('../../qa-config.schema.json');

let work;
beforeEach(() => { work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-tiers-')); });
afterEach(() => fs.rmSync(work, { recursive: true, force: true }));
const cfg = (obj) => { const f = path.join(work, 'qa-config.json'); fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj)); return f; };
const load = (autonomy) => autonomyConfig({ configPath: cfg(autonomy === undefined ? {} : { autonomy }), env: {} });
const usageError = (re) => (e) => e.isUsage === true && re.test(e.message);

describe('the autonomy block of qa-config.json', () => {
  test('the vocabulary is the five actions of the design and the three tiers, and the default is propose', () => {
    assert.deepEqual(ACTIONS, ['draftTests', 'postTests', 'postResults', 'fileBug', 'healTests', 'quarantine']);
    assert.deepEqual(TIERS, ['off', 'propose', 'auto']);
    assert.equal(DEFAULT_TIER, 'propose');
  });

  test('no block at all means every action is propose, nothing is explicit, and dry-run is off', () => {
    const c = load(undefined);
    assert.equal(c.present, false);
    assert.equal(c.dryRun, false);
    for (const a of ACTIONS) { assert.equal(c.actions[a], 'propose', a); assert.equal(c.explicit[a], false, a); }
  });

  test('an absent action is propose: never auto, and never off by the accident of leaving it out', () => {
    const c = load({ actions: { fileBug: 'auto' } });
    assert.equal(c.actions.fileBug, 'auto');
    assert.equal(c.explicit.fileBug, true);
    for (const a of ACTIONS.filter((x) => x !== 'fileBug')) { assert.equal(c.actions[a], 'propose', a); assert.equal(c.explicit[a], false, a); }
  });

  test('an empty block counts as present (a project saying it knows about tiers) and changes nothing', () => {
    const c = load({});
    assert.equal(c.present, true);
    assert.ok(ACTIONS.every((a) => c.actions[a] === 'propose'));
  });

  test('every configured tier is read back, and dryRun with it', () => {
    const c = load({ dryRun: true, actions: { draftTests: 'auto', postTests: 'propose', postResults: 'auto', fileBug: 'off', healTests: 'propose', quarantine: 'off' } });
    assert.deepEqual(c.actions, { draftTests: 'auto', postTests: 'propose', postResults: 'auto', fileBug: 'off', healTests: 'propose', quarantine: 'off' });
    assert.equal(c.dryRun, true);
  });

  test('a bad value, an unknown key or a block that is not an object is a usage error naming the key', () => {
    const bad = [
      [{ actions: { fileBug: 'yes' } }, /autonomy\.actions\.fileBug/],
      [{ actions: { fileBug: 'AUTO' } }, /autonomy\.actions\.fileBug/],
      [{ actions: { fileBug: true } }, /autonomy\.actions\.fileBug/],
      [{ actions: { fileBug: null } }, /autonomy\.actions\.fileBug/],
      [{ actions: { deploy: 'auto' } }, /unknown action "autonomy\.actions\.deploy"/],
      [{ actions: [] }, /"autonomy\.actions" must be an object/],
      [{ actions: 'auto' }, /"autonomy\.actions" must be an object/],
      [{ dryRun: 'yes' }, /autonomy\.dryRun/],
      [{ dryRun: 1 }, /autonomy\.dryRun/],
      [{ colour: 1 }, /unknown key "autonomy\.colour"/],
      [null, /"autonomy" must be an object/],
      [[], /"autonomy" must be an object/],
      ['auto', /"autonomy" must be an object/],
    ];
    for (const [block, re] of bad) assert.throws(() => load(block), usageError(re), JSON.stringify(block));
  });

  test('a prototype-polluting key is an unknown key, not a tier', () => {
    assert.throws(() => validate(JSON.parse('{"actions":{"__proto__":"auto"}}'), 'x'), usageError(/unknown action/));
    assert.throws(() => validate(JSON.parse('{"__proto__":{"dryRun":true}}'), 'x'), usageError(/unknown key/));
    assert.throws(() => validate({ actions: { constructor: 'auto' } }, 'x'), usageError(/unknown action/));
  });

  test('a config that cannot be read is "no autonomy block": the other loaders report it, as they always did', () => {
    for (const body of ['{ not json', '', '[]', 'null']) assert.equal(autonomyConfig({ configPath: cfg(body), env: {} }).present, false, JSON.stringify(body));
  });

  test('the loader and qa-config.schema.json agree on the keys and the vocabulary', () => {
    const block = schema.properties.autonomy;
    assert.equal(block.additionalProperties, false);
    assert.deepEqual(Object.keys(block.properties).sort(), ['actions', 'dryRun']);
    assert.equal(block.properties.dryRun.type, 'boolean');
    assert.equal(block.properties.dryRun.default, false);
    assert.equal(block.properties.actions.additionalProperties, false);
    assert.deepEqual(Object.keys(block.properties.actions.properties).sort(), [...ACTIONS].sort());
    for (const a of ACTIONS) {
      const p = block.properties.actions.properties[a];
      assert.deepEqual(p.enum, TIERS, a);
      assert.equal(p.default, DEFAULT_TIER, a);
    }
  });

  test('everything the loader accepts the schema accepts, and the reverse', () => {
    const Ajv = require('../node_modules/ajv');
    const ok = new Ajv({ allErrors: true, strict: false }).compile(schema);
    const base = require('../../qa-config.example.json');
    const cases = [
      [{}, true], [{ dryRun: true }, true], [{ dryRun: false }, true], [{ actions: {} }, true],
      [{ actions: { draftTests: 'off', postTests: 'propose', postResults: 'auto', fileBug: 'auto', healTests: 'off' } }, true],
      [{ actions: { fileBug: 'yes' } }, false], [{ actions: { fileBug: 'Auto' } }, false], [{ actions: { fileBug: null } }, false],
      [{ actions: { deploy: 'auto' } }, false], [{ dryRun: 'true' }, false], [{ dryRun: 1 }, false], [{ extra: 1 }, false],
    ];
    for (const [block, good] of cases) {
      let loaderOk = true;
      try { validate(block, 'x'); } catch { loaderOk = false; }
      assert.equal(ok({ ...base, autonomy: block }), good, `schema: ${JSON.stringify(block)}`);
      assert.equal(loaderOk, good, `loader: ${JSON.stringify(block)}`);
    }
  });

  test('the shipped example configs that carry the block are valid', () => {
    const Ajv = require('../node_modules/ajv');
    const ok = new Ajv({ allErrors: true, strict: false }).compile(schema);
    for (const f of fs.readdirSync(path.join(__dirname, '../../examples')).filter((n) => /^qa-config\..*\.json$/.test(n))) {
      const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '../../examples', f), 'utf8'));
      if (doc.autonomy === undefined) continue;
      validate(doc.autonomy, f);
      assert.equal(ok(doc), true, f);
    }
  });
});

describe('--tier flags', () => {
  test('action=tier pairs are parsed, one per action', () => {
    assert.deepEqual(parseTierFlags(['fileBug=off', 'healTests=propose']), { fileBug: 'off', healTests: 'propose' });
    assert.deepEqual(parseTierFlags([]), {});
    assert.deepEqual(parseTierFlags(undefined), {});
  });

  test('a malformed pair, an unknown action or tier, or the same action twice is a usage error', () => {
    const bad = [['fileBug'], ['fileBug='], ['=off'], ['fileBug=maybe'], ['deploy=off'], ['fileBug=off', 'fileBug=propose'], ['fileBug=off=off'], [''], ['fileBug = off'], ['__proto__=off']];
    for (const list of bad) assert.throws(() => parseTierFlags(list), (e) => e.isUsage === true, JSON.stringify(list));
  });
});

describe('resolving the tier of each action', () => {
  const config = (actions = {}, dryRun = false) => autonomyConfig({ configPath: cfg({ autonomy: { dryRun, actions } }), env: {} });

  test('with no flags the configured tier is the tier, and an absent action is propose', () => {
    const r = resolve({ config: config({ postResults: 'auto', fileBug: 'off' }) });
    assert.equal(r.actions.postResults.tier, 'auto');
    assert.equal(r.actions.fileBug.tier, 'off');
    assert.equal(r.actions.healTests.tier, 'propose');
    assert.equal(r.dryRun, false);
  });

  test('a flag may TIGHTEN a tier: auto to propose or off, propose to off', () => {
    const r = resolve({ config: config({ postResults: 'auto', fileBug: 'auto', healTests: 'propose' }), tierFlags: { postResults: 'propose', fileBug: 'off', healTests: 'off' } });
    assert.deepEqual([r.actions.postResults.tier, r.actions.fileBug.tier, r.actions.healTests.tier], ['propose', 'off', 'off']);
    assert.equal(r.actions.postResults.configured, 'auto');
    assert.equal(r.actions.postResults.flagged, 'propose');
  });

  test('a flag that repeats the configured tier is fine', () => {
    const r = resolve({ config: config({ fileBug: 'propose' }), tierFlags: { fileBug: 'propose' } });
    assert.equal(r.actions.fileBug.tier, 'propose');
  });

  test('a flag may never LOOSEN a tier: off to propose or auto, propose to auto', () => {
    assert.throws(() => resolve({ config: config({ fileBug: 'off' }), tierFlags: { fileBug: 'propose' } }), usageError(/fileBug.*loosen.*off/i));
    assert.throws(() => resolve({ config: config({ fileBug: 'off' }), tierFlags: { fileBug: 'auto' } }), usageError(/fileBug.*loosen/i));
    assert.throws(() => resolve({ config: config({ fileBug: 'propose' }), tierFlags: { fileBug: 'auto' } }), usageError(/fileBug.*loosen/i));
  });

  test('over an absent block or action a flag still cannot say auto: the default it would loosen is propose', () => {
    assert.throws(() => resolve({ config: load(undefined), tierFlags: { fileBug: 'auto' } }), usageError(/fileBug.*loosen.*propose/i));
    assert.equal(resolve({ config: load(undefined), tierFlags: { fileBug: 'off' } }).actions.fileBug.tier, 'off');
  });

  test('dry-run turns auto into propose for the run, and leaves off and propose as they are', () => {
    const r = resolve({ config: config({ draftTests: 'auto', postTests: 'propose', fileBug: 'off' }, true) });
    assert.equal(r.dryRun, true);
    assert.equal(r.actions.draftTests.tier, 'auto', 'the configured tier is still what the project asked for');
    assert.equal(r.actions.draftTests.effective, 'propose');
    assert.equal(r.actions.postTests.effective, 'propose');
    assert.equal(r.actions.fileBug.effective, 'off');
  });

  test('the --dry-run flag can turn dry-run on and can never turn a configured one off', () => {
    const base = config({ fileBug: 'auto' }, false);
    assert.equal(resolve({ config: base, dryRun: true }).actions.fileBug.effective, 'propose');
    assert.equal(resolve({ config: base, dryRun: false }).actions.fileBug.effective, 'auto');
    assert.equal(resolve({ config: config({ fileBug: 'auto' }, true), dryRun: false }).actions.fileBug.effective, 'propose');
  });

  test('without dry-run the effective tier is the tier', () => {
    const r = resolve({ config: config({ draftTests: 'auto', fileBug: 'off', healTests: 'propose' }) });
    for (const a of ACTIONS) assert.equal(r.actions[a].effective, r.actions[a].tier, a);
  });

  test('every action is in the result, in the order of the design, whatever the config held', () => {
    assert.deepEqual(Object.keys(resolve({ config: load(undefined) }).actions), ACTIONS);
  });

  test('looseness orders off before propose before auto (a higher number is a looser tier)', () => {
    assert.ok(looseness('off') < looseness('propose'));
    assert.ok(looseness('propose') < looseness('auto'));
    assert.throws(() => looseness('maybe'), /tier/);
  });
});
