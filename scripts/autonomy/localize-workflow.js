#!/usr/bin/env node
'use strict';

// Make the local-runner variant of a CI template (docs/local-runner-design.md): the same workflow, run on the owner's own machine, where `claude` is already signed in, so no model key is
// stored in GitHub and no hosted runner is used. The variant is DERIVED from the shipped template, never kept as a second copy, so every safety property the template has (the halt check
// first, the pinned harness, the concurrency group, the narrow permissions) is the template's own text. Each edit must find exactly one place in the template; if a template changes
// shape this refuses instead of half-editing it, and tests/autonomy/local-runner.test.js fails.
//
//   node scripts/autonomy/localize-workflow.js templates/ci/qa-explore.yml [--labels self-hosted,macOS,qa-local] --out .github/workflows/qa-explore.yml
//
// Only the exploratory template is made. It is refused for what it DOES, not by its name: a template with no workflow_dispatch trigger (the pull-request and ticket workflows start on events other
// people can cause, and on a self-hosted runner that would run their text on the owner's machine), and a template that writes the runner's global git config (the nightly one: its git step sets
// the owner's git identity and leaves an auth header in ~/.gitconfig of a machine that persists between runs). The finished text is checked too, so a template that later grows another trigger,
// another job or a model key is refused rather than passed through. --out writes the file only when the whole variant was made (a shell redirect would truncate an existing file first).

const fs = require('node:fs');

const DEFAULT_LABELS = ['self-hosted', 'macOS', 'qa-local'];
const MARK = '# LOCAL-RUNNER VARIANT';

function oneOf(text, find, what) {
  const n = text.split(find).length - 1;
  if (n !== 1) throw new Error(`the template has changed shape: expected exactly one ${what}, found ${n}`);
}
function replaceOnce(text, find, to, what) {
  oneOf(text, find, what);
  return text.replace(find, () => to);
}
function removeOnceMatching(text, re, what) {
  const found = text.match(new RegExp(re.source, `${re.flags.replace('g', '')}g`)) || [];
  if (found.length !== 1) throw new Error(`the template has changed shape: expected exactly one ${what}, found ${found.length}`);
  return text.replace(re, () => '');
}

function checkLabels(labels) {
  if (!Array.isArray(labels) || labels.length < 2) throw new Error('the runner labels must be a list of at least two labels, including self-hosted');
  for (const l of labels) {
    if (typeof l !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]*$/.test(l)) throw new Error(`a runner label must start with a letter and hold only letters, digits, dot, dash and underscore: ${JSON.stringify(l)}`);
    if (/^(y|n|yes|no|true|false|on|off|null)$/i.test(l)) throw new Error(`a runner label must not be a word YAML reads as something other than text: ${l}`);
    if (/^(ubuntu|windows|macos)-/i.test(l)) throw new Error(`a runner label must not name a hosted runner: ${l}`);
  }
  if (!labels.includes('self-hosted')) throw new Error('the runner labels must include self-hosted, in any position (a job without it could run on a hosted runner)');
}

const CLI_CHECK = [
  '      # LOCAL: the owner\'s own signed-in CLI is used, so this checks its version against the pin instead of installing one over it.',
  '      - name: Check the signed-in model CLI is the pinned version',
  '        if: env.QA_PROCEED == \'1\'',
  '        run: |',
  '          have=$(claude --version 2>&1 | head -1)',
  '          echo "claude reports: $have"',
  '          if [ "${have%% *}" != "$QA_CLAUDE_CLI_VERSION" ]; then',
  '            echo "::error::the signed-in claude is not exactly $QA_CLAUDE_CLI_VERSION: set the variable QA_CLAUDE_CLI_VERSION to the version it reports, after checking that version"; exit 1',
  '          fi',
  '',
].join('\n');

// The finished text, checked as text (no YAML parser is needed for the properties that matter, and an odd spelling is refused rather than interpreted): a person starting it by hand is the only
// trigger, every job is on a self-hosted runner, and no model key is anywhere in it. This is what makes "derived from the template" a promise about the output and not only about the template's
// current shape. It is a guard against an edit to the template, not a YAML validator: it fails closed on spellings it does not recognise.
function checkFinished(body) {
  if (/^(---|\.\.\.)/m.test(body)) throw new Error('the finished workflow holds more than one YAML document');
  const lines = body.split('\n').filter((l) => !/^\s*#/.test(l));
  const tops = lines.filter((l) => /^["']?on["']?\s*:/i.test(l));
  if (tops.length !== 1 || !/^on:\s*$/.test(tops[0])) throw new Error('the finished workflow must have exactly one block-style on: trigger list');
  const start = lines.indexOf(tops[0]);
  let triggers = 0;
  for (let i = start + 1; i < lines.length && (lines[i].trim() === '' || /^\s/.test(lines[i])); i += 1) {
    if (/\t/.test(lines[i])) throw new Error('the finished workflow has a tab in its on: trigger list');
    if (/^ {2}\S/.test(lines[i])) {
      if (!/^ {2}workflow_dispatch:\s*(\{\s*\})?\s*$/.test(lines[i])) throw new Error(`the finished workflow has a trigger other than workflow_dispatch: ${lines[i].trim()}`);
      triggers += 1;
    }
  }
  if (triggers !== 1) throw new Error(`the finished workflow must have exactly one trigger, workflow_dispatch (found ${triggers})`);
  const jobsStart = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  let jobs = 0;
  for (let i = jobsStart + 1; jobsStart >= 0 && i < lines.length && (lines[i].trim() === '' || /^\s/.test(lines[i])); i += 1) if (/^ {2}\S/.test(lines[i])) jobs += 1;
  const runsOn = lines.filter((l) => /^\s*runs-on:/.test(l));
  if (jobs === 0 || runsOn.length !== jobs || !runsOn.every((l) => /^\s*runs-on: \[(?:[^\]]*, )?self-hosted(?:, [^\]]*)?\]\s*$/.test(l))) {
    throw new Error(`the finished workflow must have a runs-on of self-hosted labels for every job (${jobs} jobs, ${runsOn.length} runs-on lines)`);
  }
  // the whole body, comments and script text included: a ${{ }} expression is expanded even inside a shell comment
  if (/anthropic_api_key/i.test(body) || /toJSON\(\s*secrets\s*\)|secrets\s*\[|secrets:\s*inherit/i.test(body)) throw new Error('the finished workflow still names the model key (ANTHROPIC_API_KEY) or reaches the secrets by a lookup');
}

// The act of writing git settings that outlive the job: --global (any position, any spacing), --system, --file/-f, the GIT_CONFIG_* variables, and `gh auth setup-git`. Comments are ignored and a
// backslash-continued line is read as one. A heuristic against a known shape (the nightly template's git step), not a proof: it errs towards refusing.
function writesGlobalGitConfig(text) {
  const code = text.replace(/\\\n/g, ' ').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  return /\bgit\b[^\n]*(--global|--system|--file\b|\s-f\s)/i.test(code) || /GIT_CONFIG_(GLOBAL|SYSTEM|COUNT|KEY_)/.test(code) || /\bsetup-git\b/.test(code);
}

function banner(name) {
  return [
    `${MARK} of templates/ci/${name}, made by scripts/autonomy/localize-workflow.js: edit the template and make this again, do not edit the differences by hand.`,
    '# What differs: it starts only when a person dispatches it (no schedule), it runs on the labelled self-hosted runner, it checks the signed-in `claude` version instead of installing one,',
    '# and it holds no model key. If ANTHROPIC_API_KEY is set in the shell that starts the runner, `claude` may use it in place of the login: unset it first.',
    '# Register the runner to ONE private repository only; anyone with write access to it can edit this workflow and run it on your machine, so keep write access to yourself.',
    '# Not done for you: a step to build and start the app (when the test URL is localhost) before the Run step, and one to stop it afterwards (the machine persists between runs).',
    '',
    '',
  ].join('\n');
}

function localize(text, { labels = DEFAULT_LABELS, name = null } = {}) {
  if (typeof text !== 'string') throw new Error('the template must be text');
  if (text.startsWith(MARK)) throw new Error('this is already a local-runner variant');
  checkLabels(labels);
  if (!/^ {2}workflow_dispatch:/m.test(text)) {
    throw new Error('the template has no workflow_dispatch trigger: only a workflow a person starts by hand can be made local, because the others start on events other people can cause');
  }
  if (writesGlobalGitConfig(text)) {
    throw new Error('the template writes the runner\'s global git config (git config --global): on a machine that persists between runs that changes the owner\'s git identity and leaves an auth header behind, so it is not offered');
  }
  let t = text;
  t = removeOnceMatching(t, /^ {2}schedule:\n {4}- cron: '[^'\n]*'\n/m, 'schedule trigger');
  t = replaceOnce(t, 'runs-on: ubuntu-latest', `runs-on: [${labels.join(', ')}]`, 'runs-on: ubuntu-latest');
  t = removeOnceMatching(
    t,
    /^ {6}- name: Install the model CLI \(a pinned version\)\n {8}if: env\.QA_PROCEED == '1'\n {8}run: npm install --global "@anthropic-ai\/claude-code@\$QA_CLAUDE_CLI_VERSION"\n/m,
    'model CLI install step',
  );
  // the check goes where the install was: after the setup-node step and before whatever follows it
  t = replaceOnce(t, "      - uses: actions/setup-node@v4\n        if: env.QA_PROCEED == '1'\n        with:\n          node-version: '22'\n\n", `      - uses: actions/setup-node@v4\n        if: env.QA_PROCEED == '1'\n        with:\n          node-version: '22'\n\n${CLI_CHECK}`, 'setup-node step');
  t = removeOnceMatching(t, /^ {10}ANTHROPIC_API_KEY: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}\n/m, 'ANTHROPIC_API_KEY line in the Run step');
  t = replaceOnce(t, 'secrets:   ANTHROPIC_API_KEY, ', 'secrets:   ', 'ANTHROPIC_API_KEY entry in the secrets list');
  t = replaceOnce(t, 'edit the cron line, not the shape.', 'there is no cron line in this variant; do not edit the shape.', 'cron wording in the header');
  if (t.includes(' install --with-deps chromium')) t = replaceOnce(t, ' install --with-deps chromium', ' install chromium', 'browser install with --with-deps');
  checkFinished(t);
  return banner(typeof name === 'string' && /^[A-Za-z0-9._-]+$/.test(name) ? name : 'the template') + t;
}

module.exports = { localize, DEFAULT_LABELS };

if (require.main === module) {
  const args = process.argv.slice(2);
  const fail = (msg) => { process.stderr.write(`localize-workflow: ${msg}\n`); process.exit(2); };
  let file = null;
  let out = null;
  let labels = DEFAULT_LABELS;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--labels') { i += 1; if (args[i] === undefined) fail('--labels needs a comma-separated list'); labels = args[i].split(','); }
    else if (args[i].startsWith('--labels=')) labels = args[i].slice('--labels='.length).split(',');
    else if (args[i] === '--out') { i += 1; if (args[i] === undefined || args[i].startsWith('-')) fail('--out needs a file path'); out = args[i]; }
    else if (args[i].startsWith('-')) fail(`unknown option ${args[i]}`);
    else if (file === null) file = args[i];
    else fail('only one template path is taken');
  }
  if (file === null) fail('usage: localize-workflow.js <template.yml> [--labels self-hosted,macOS,qa-local]');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { fail(`cannot read ${file}: ${e.code || e.message}`); }
  let made;
  try { made = localize(text, { labels, name: require('node:path').basename(file) }); } catch (e) { fail(e.message); }
  if (out !== null && require('node:path').resolve(out) === require('node:path').resolve(file)) fail('--out is the template itself: writing there would destroy the source of every later variant');
  if (out === null) process.stdout.write(made);
  else {
    // written whole or not at all: to a side file first, then moved into place
    const side = `${out}.tmp-${process.pid}`;
    let created = false;
    try { fs.writeFileSync(side, made, { flag: 'wx' }); created = true; fs.renameSync(side, out); } catch (e) { if (created) { try { fs.rmSync(side, { force: true }); } catch (_) { /* nothing to remove */ } } fail(`cannot write ${out}: ${e.code || e.message}`); }
  }
}
