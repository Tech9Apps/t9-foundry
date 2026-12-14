'use strict';

// The validated `triage.quarantine` block of the project's qa-config.json, for the programs that start from a config path (evaluate.js, apply.js). null when the block is
// absent: the policy does not run. A block that is there and wrong is a usage error naming the key, never "no policy".
const { findConfig } = require('../tracker/lib/connect');
const { usage, readJson } = require('../lib/cli');
const { validate } = require('./config');

function quarantineSettings({ configPath, env = process.env } = {}) {
  const file = findConfig(configPath, env);
  if (!file) return { file: null, config: null };
  const doc = readJson(file, { fail: usage });
  const triage = doc && typeof doc === 'object' ? doc.triage : undefined;
  return { file, config: validate(triage && typeof triage === 'object' ? triage.quarantine : undefined, `${file} triage.quarantine`) };
}

module.exports = { quarantineSettings };
