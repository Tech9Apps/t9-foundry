'use strict';

// The settings file the launcher passes with `--settings`: the exploratory session's two hooks (design: "The guard", layer 2). Passed explicitly, so they do not depend on the
// project's own settings being loaded. Each hook is a command that sets its own environment, so it does not depend on the session's environment either.
const fs = require('node:fs');
const path = require('node:path');
const { usage } = require('../lib/cli');

const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const absolute = (p) => typeof p === 'string' && p.length > 0 && p.length <= 1000 && path.isAbsolute(p) && !/[\u0000\r\n]/.test(p);

function buildSettings({ harness, configPath, dir }) {
  for (const [name, p] of [['harness', harness], ['configPath', configPath], ['dir', dir]]) if (!absolute(p)) throw usage(`${name} must be an absolute path with no line break (got ${JSON.stringify(String(p).slice(0, 60))})`);
  const hook = (phase) => ({
    matcher: '.*',
    hooks: [{ type: 'command', command: `env QA_AUTONOMOUS=1 QA_EXPLORE=1 QA_EXPLORE_DIR=${quote(dir)} QA_EXPLORE_CONFIG=${quote(configPath)} bash ${quote(path.join(harness, 'hooks', 'explore-guard.sh'))} ${phase}`, timeout: 10 }],
  });
  return { hooks: { PreToolUse: [hook('pre')], PostToolUse: [hook('post')], PostToolUseFailure: [hook('fail')] } };
}

// A new file, readable by its owner only, never over a link or something that is already there.
function writeSettings(file, settings) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600); } catch (e) {
    throw new Error(`the settings file ${file} was not written: ${e.code === 'EEXIST' || e.code === 'ELOOP' ? 'it exists already (or is a link)' : e.code || e.message}`);
  }
  try { fs.writeSync(fd, `${JSON.stringify(settings, null, 2)}\n`); } finally { fs.closeSync(fd); }
}

module.exports = { buildSettings, writeSettings };
