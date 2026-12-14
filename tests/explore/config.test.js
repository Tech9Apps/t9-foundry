'use strict';

// Phase 5, slice 5: the `explore` block of qa-config.json (schema: qa-config.schema.json; design: "The guard", decisions 13-16). Absent = the exploratory stage does not run.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('../node_modules/ajv');
const config = require('../../scripts/explore/config');

const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '../../qa-config.schema.json'), 'utf8'));
const validateSchema = new Ajv({ allErrors: true, strict: false }).compile(schema);
const base = { project: { name: 'p' }, ticketSource: { type: 'github' }, codeRepository: { type: 'local' }, environments: { testEnvironmentBaseUrl: 'http://localhost:4173/' }, productionProtection: { prodUrlPatterns: ['x'], mode: 'enforce' } };
const bad = (block, re) => assert.throws(() => config.validate(block, 'qa-config.json'), (e) => e.isUsage === true && re.test(e.message), JSON.stringify(block));

describe('the block', () => {
  test('absent means the stage does not run; present, even empty, is on with the safe defaults', () => {
    assert.equal(config.validate(undefined, 'c'), null);
    const v = config.validate({}, 'c');
    assert.deepEqual([v.mode, v.disposableData, v.maxSteps, v.server, v.storageStatePath], ['observe', false, 40, 'playwright', null]);
    assert.match(v.serverVersion, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(v.tools.navigate, ['browser_navigate']);
    assert.ok(!v.tools.observe.includes('browser_click') && !v.tools.observe.includes('browser_type'));
  });

  test('interact needs disposableData: true, said outright', () => {
    bad({ mode: 'interact' }, /disposableData/);
    bad({ mode: 'interact', disposableData: 'yes' }, /disposableData/);
    assert.equal(config.validate({ mode: 'interact', disposableData: true }, 'c').mode, 'interact');
    assert.equal(config.validate({ mode: 'observe', disposableData: true }, 'c').mode, 'observe');
  });

  test('values are checked: unknown keys, mode, step count, server name and version, storage path, tool lists', () => {
    bad({ nope: 1 }, /unknown key "explore\.nope"/);
    bad({ mode: 'free' }, /mode/);
    for (const maxSteps of [0, 201, 1.5, '40']) bad({ maxSteps }, /maxSteps/);
    for (const server of ['', 'Has Space', 'a'.repeat(40), '1abc', 'a__b?']) bad({ server }, /server/);
    for (const serverVersion of ['latest', '1', '1.2', 'v1.2.3', '^1.2.3', '1.2.3 --x']) bad({ serverVersion }, /serverVersion/);
    for (const storageStatePath of ['relative.json', '', 5, '/a\u0000b']) bad({ storageStatePath }, /storageStatePath/);
    bad({ tools: [] }, /tools/);
    bad({ tools: { click: ['x'] } }, /unknown tool class/);
    bad({ tools: { observe: 'x' } }, /array/);
    bad({ tools: { observe: ['Bad Name'] } }, /tool name/);
    bad({ tools: { observe: ['a'], interact: ['a'] } }, /more than one class/);
  });

  test('allowedTools: the full MCP names for the mode; interact adds its class', () => {
    const o = config.allowedTools(config.validate({}, 'c'));
    assert.ok(o.includes('mcp__playwright__browser_navigate') && o.includes('mcp__playwright__browser_snapshot') && !o.includes('mcp__playwright__browser_click'));
    const i = config.allowedTools(config.validate({ mode: 'interact', disposableData: true, server: 'pw' }, 'c'));
    assert.ok(i.includes('mcp__pw__browser_click') && i.includes('mcp__pw__browser_type'));
    assert.deepEqual(config.classOf(config.validate({}, 'c'), 'mcp__playwright__browser_navigate'), 'navigate');
    assert.equal(config.classOf(config.validate({}, 'c'), 'mcp__playwright__browser_click'), null);
    assert.equal(config.classOf(config.validate({ mode: 'interact', disposableData: true }, 'c'), 'mcp__playwright__browser_click'), 'interact');
  });

  test('a storage state path must be outside the repository (checked where the repository is known)', () => {
    assert.equal(config.insideRepo('/work/repo/auth.json', '/work/repo'), true);
    assert.equal(config.insideRepo('/work/repo-other/auth.json', '/work/repo'), false);
    assert.equal(config.insideRepo('/home/me/.auth/closet.json', '/work/repo'), false);
  });
});

describe('the schema says the same', () => {
  test('a config with an explore block validates, and one with an unknown key, a bad mode or interact without disposableData does not', () => {
    assert.equal(validateSchema({ ...base, explore: { mode: 'observe', maxSteps: 40, tools: { observe: ['browser_snapshot'] }, storageStatePath: '/home/me/s.json' } }), true, JSON.stringify(validateSchema.errors));
    assert.equal(validateSchema({ ...base, explore: {} }), true);
    for (const explore of [{ nope: 1 }, { mode: 'x' }, { maxSteps: 0 }, { maxSteps: 201 }, { mode: 'interact' }, { mode: 'interact', disposableData: false }, { serverVersion: 'latest' }, { tools: { click: [] } }]) {
      assert.equal(validateSchema({ ...base, explore }), false, JSON.stringify(explore));
    }
    assert.equal(validateSchema({ ...base, explore: { mode: 'interact', disposableData: true } }), true);
  });
});
