'use strict';

// Shared by the slice 5 tests: a temporary project with a qa-config.json (a test environment, production patterns and an `explore` block) and a state directory for one exploratory
// run (what the launcher will create). Not a test file.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-xworld-'));
const TOOL = (name, server = 'playwright') => `mcp__${server}__${name}`;
const BASE = 'http://localhost:4173/Closet/';

function world({ explore = {}, config = {}, base = BASE, noConfig = false } = {}) {
  const root = tmp();
  const dir = path.join(root, 'explore-run');
  fs.mkdirSync(dir);
  const configPath = path.join(root, 'qa-config.json');
  const doc = {
    project: { name: 'p' },
    environments: { testEnvironmentBaseUrl: base },
    productionProtection: { prodUrlPatterns: ['://jgifford78\\.github\\.io(/|:|$)', '://prod\\.example\\.com(/|:|$)'], mode: 'enforce' },
    explore: { mode: 'observe', ...explore },
    ...config,
  };
  if (!noConfig) fs.writeFileSync(configPath, JSON.stringify(doc));
  const lines = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  return { root, dir, configPath, lines, write: (d) => fs.writeFileSync(configPath, typeof d === 'string' ? d : JSON.stringify(d)) };
}

module.exports = { world, tmp, TOOL, BASE };
