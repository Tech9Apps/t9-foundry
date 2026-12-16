'use strict';

// The `explore` block of qa-config.json (schema: qa-config.schema.json; design: docs/phase-5-design.md, "Part 3: exploratory testing"). The block being ABSENT means the exploratory
// stage does not run; present, even as `{}`, it is on with the safe defaults. `interact` mode needs `disposableData: true`, said outright: a click cannot be told from a click on a
// delete button, so the owner has to state that the test environment holds nothing anybody minds losing.
const path = require('node:path');
const { usage } = require('../lib/cli');

// The tool names of the Playwright MCP server (@playwright/mcp, version below), by what they can do. Read from the published README of that version for slice 5, not recalled.
//   navigate  takes a URL: the hook checks it is the test environment's own origin
//   observe   looks: no state change, no URL argument, no file argument
//   interact  clicks and types: only in `interact` mode
// Deliberately in no class: evaluate and run_code (scripts), file_upload, press_key, fill_form, select_option, drag, tabs (opens a new tab at a URL), cookies, storage, routes
// and network_state_set (they change what the page sees), resize, close, install.
const DEFAULT_TOOLS = {
  navigate: ['browser_navigate'],
  observe: ['browser_snapshot', 'browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_network_request', 'browser_navigate_back', 'browser_wait_for'],
  interact: ['browser_click', 'browser_type', 'browser_hover', 'browser_handle_dialog'],
};
const CLASSES = Object.keys(DEFAULT_TOOLS);
const DEFAULTS = { mode: 'observe', disposableData: false, maxSteps: 40, server: 'playwright', serverVersion: '0.0.87', storageStatePath: null, tools: null };
const MODES = ['observe', 'interact'];
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const SERVER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const VERSION = /^\d+\.\d+\.\d+$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// null when the block is absent; otherwise every key, the configured value or the default, with `tools` resolved to the three lists.
function validate(block, where) {
  if (block === undefined) return null;
  if (!isObject(block)) throw usage(`${where}: "explore" must be an object`);
  for (const k of Object.keys(block)) if (!Object.hasOwn(DEFAULTS, k)) throw usage(`${where}: unknown key "explore.${k}" (known: ${Object.keys(DEFAULTS).join(', ')})`);
  if (block.mode !== undefined && !MODES.includes(block.mode)) throw usage(`${where}: "explore.mode" must be one of ${MODES.join(', ')}`);
  if (block.disposableData !== undefined && typeof block.disposableData !== 'boolean') throw usage(`${where}: "explore.disposableData" must be true or false`);
  if (block.mode === 'interact' && block.disposableData !== true) throw usage(`${where}: "explore.mode": "interact" needs "explore.disposableData": true, an explicit statement that the test environment holds data nobody minds losing`);
  if (block.maxSteps !== undefined && !(Number.isInteger(block.maxSteps) && block.maxSteps >= 1 && block.maxSteps <= 200)) throw usage(`${where}: "explore.maxSteps" must be a whole number from 1 to 200`);
  if (block.server !== undefined && !(typeof block.server === 'string' && SERVER_NAME.test(block.server))) throw usage(`${where}: "explore.server" must be a plain name (lower-case letters, digits, - and _)`);
  if (block.serverVersion !== undefined && !(typeof block.serverVersion === 'string' && VERSION.test(block.serverVersion))) throw usage(`${where}: "explore.serverVersion" must be an exact version such as 0.0.87`);
  if (block.storageStatePath !== undefined && !(typeof block.storageStatePath === 'string' && path.isAbsolute(block.storageStatePath) && !block.storageStatePath.includes('\u0000') && block.storageStatePath.length <= 500)) {
    throw usage(`${where}: "explore.storageStatePath" must be an absolute path (a file the owner supplies, outside the repository)`);
  }
  const tools = {};
  if (block.tools !== undefined && !isObject(block.tools)) throw usage(`${where}: "explore.tools" must be an object with the lists ${CLASSES.join(', ')}`);
  for (const k of Object.keys(block.tools || {})) if (!CLASSES.includes(k)) throw usage(`${where}: unknown tool class "explore.tools.${k}" (known: ${CLASSES.join(', ')})`);
  const seen = new Map();
  for (const c of CLASSES) {
    const given = block.tools && block.tools[c];
    if (given !== undefined && !Array.isArray(given)) throw usage(`${where}: "explore.tools.${c}" must be an array of tool names`);
    tools[c] = given === undefined ? [...DEFAULT_TOOLS[c]] : given;
    for (const name of tools[c]) {
      if (!(typeof name === 'string' && TOOL_NAME.test(name))) throw usage(`${where}: "explore.tools.${c}" holds ${JSON.stringify(String(name).slice(0, 40))}, which is not a tool name (lower-case letters, digits and _)`);
      if (seen.has(name) && seen.get(name) !== c) throw usage(`${where}: the tool "${name}" is in more than one class of "explore.tools"`);
      seen.set(name, c);
    }
  }
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = block[k] === undefined ? DEFAULTS[k] : block[k];
  out.tools = tools;
  return out;
}

const fullName = (explore, tool) => `mcp__${explore.server}__${tool}`;

// The class of a full MCP tool name in this mode (`interact` only counts in interact mode), or null: not allowed.
function classOf(explore, name) {
  if (typeof name !== 'string') return null;
  for (const c of CLASSES) {
    if (c === 'interact' && explore.mode !== 'interact') continue;
    if (explore.tools[c].some((t) => fullName(explore, t) === name)) return c;
  }
  return null;
}

// Every full tool name this mode allows: what the session's --allowedTools names.
const allowedTools = (explore) => CLASSES.filter((c) => c !== 'interact' || explore.mode === 'interact').flatMap((c) => explore.tools[c].map((t) => fullName(explore, t)));

// Is a file inside the repository? The storage state is a credential and must not be committed or reachable from a checkout. Checked where the repository's root is known.
function insideRepo(file, root) {
  const r = path.relative(path.resolve(root), path.resolve(file));
  return r !== '' && !r.startsWith('..') && !path.isAbsolute(r);
}

module.exports = { validate, classOf, allowedTools, insideRepo, DEFAULT_TOOLS, DEFAULTS, CLASSES, fullName };
