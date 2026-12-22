'use strict';

// The local-runner variant of the CI templates (docs/local-runner-design.md). The model stage can run on the owner's own signed-in machine instead of a hosted runner with a model key.
// The variant is DERIVED from the shipped templates by scripts/autonomy/localize-workflow.js, not kept as a second copy, so it cannot drift: every safety property the template tests
// check (the halt check first, the pinned harness, the concurrency group, the narrow permissions) is the template's own text, and these tests check that the only differences are the
// listed ones. Only the exploratory workflow is offered (see the first test). Ruby parses the YAML, as in templates.test.js; without it the structural and shell groups are skipped.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DIR = path.join(ROOT, 'templates', 'ci');
const TOOL = path.join(ROOT, 'scripts', 'autonomy', 'localize-workflow.js');
const { localize, DEFAULT_LABELS } = require(TOOL);

const LOCAL = ['qa-explore.yml'];
const NOT_LOCAL = ['qa-on-pr.yml', 'qa-on-ticket.yml'];
const template = (n) => fs.readFileSync(path.join(DIR, n), 'utf8');
const mk = (n, o = {}) => localize(template(n), { name: n, ...o });
const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-local-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const indent = (l) => l.length - l.trimStart().length;
function runLinesOf(t) {
  const ls = t.split('\n');
  const out = [];
  for (let i = 0; i < ls.length; i += 1) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(ls[i]);
    if (!m) continue;
    if (m[2] && !/^[|>][+-]?$/.test(m[2])) out.push(m[2]);
    for (let j = i + 1; j < ls.length && (ls[j].trim() === '' || indent(ls[j]) > indent(ls[i])); j += 1) out.push(ls[j]);
  }
  return out;
}

const rubyOk = spawnSync('ruby', ['-e', 'require "yaml"; puts 1']).status === 0;
function parse(text) {
  const f = path.join(tmp(), 'w.yml');
  fs.writeFileSync(f, text);
  const r = spawnSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.load_file(ARGV[0]))', f], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
// the lines that are in `a` and not in `b`, counting repeats
function minus(a, b) {
  const seen = new Map();
  for (const l of b) seen.set(l, (seen.get(l) || 0) + 1);
  return a.filter((l) => { const n = seen.get(l) || 0; if (n > 0) { seen.set(l, n - 1); return false; } return true; });
}

describe('local-runner variant: what it accepts', () => {
  test('it is made from the exploratory template; the pull-request and ticket ones are refused because their triggers are events other people can cause, and the nightly one because its git step writes the runner\'s global git config (the owner\'s identity and an auth header)', () => {
    for (const n of LOCAL) assert.ok(mk(n).length > 0, n);
    for (const n of NOT_LOCAL) assert.throws(() => localize(template(n)), /workflow_dispatch/, n);
    assert.throws(() => localize(template('qa-nightly.yml')), /global git config/);
    // the refusal is by what the template does, not by its name: a template that can be started by hand and still writes the global config is refused too
    assert.throws(() => localize(template('qa-explore.yml').replace('      - name: Halt check', '      - name: x\n        run: git config --global user.name y\n      - name: Halt check')), /global git config/);
  });

  test('a template that has changed shape is refused rather than half-edited: each edit must find its one place', () => {
    const t = template('qa-explore.yml');
    assert.throws(() => localize(t.replace('runs-on: ubuntu-latest', 'runs-on: some-other-runner')), /runs-on/);
    assert.throws(() => localize(t.replace(/- name: Install the model CLI[^\n]*\n[^\n]*\n[^\n]*\n/, '')), /model CLI/);
    assert.throws(() => localize(t.replace(/  schedule:\n    - cron: '[^']*'\n/, '')), /schedule/);
    assert.throws(() => localize(t.replace('          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}\n', '')), /ANTHROPIC_API_KEY/);
    assert.throws(() => localize(localize(t)), /already/);
  });

  test('the labels are a short list of plain words; anything that could carry an expression, a quote or a line break is refused', () => {
    assert.deepEqual(DEFAULT_LABELS, ['self-hosted', 'macOS', 'qa-local']);
    assert.match(mk('qa-explore.yml', { labels: ['self-hosted', 'Linux', 'my-box'] }), /runs-on: \[self-hosted, Linux, my-box\]/);
    for (const bad of [[], ['self-hosted'], ['self-hosted', 'a b'], ['self-hosted', '${{ github.actor }}'], ['self-hosted', "x'y"], ['self-hosted', 'x\ny'], ['self-hosted', 'ubuntu-latest'], ['linux', 'x'], ['self-hosted', 'null'], ['self-hosted', 'true'], ['self-hosted', 'Yes'], ['self-hosted', '1.5'], ['self-hosted', '~']]) {
      assert.throws(() => mk('qa-explore.yml', { labels: bad }), /label/, JSON.stringify(bad));
    }
  });

  test('the finished text is checked, not only the template\'s current shape: a second trigger, a second job on a hosted runner, or a model key anywhere is refused', () => {
    const t = template('qa-explore.yml');
    assert.throws(() => localize(t.replace('  workflow_dispatch: {}\n', '  workflow_dispatch: {}\n  pull_request:\n    types: [opened]\n')), /trigger/);
    assert.throws(() => localize(t + '  other:\n    runs-on: ubuntu-22.04\n    steps: []\n'), /runs-on/);
    assert.throws(() => localize(t + '  other:\n    steps: []\n'), /runs-on/);
    assert.throws(() => localize(t.replace('GH_TOKEN: ${{ github.token }}', 'GH_TOKEN: ${{ github.token }}\n          ANTHROPIC_API_KEY: x')), /ANTHROPIC_API_KEY/);
    assert.throws(() => localize(t.replace(/^on:\n/m, 'on: [workflow_dispatch]\nxon:\n')), /trigger|workflow_dispatch/);
  });

  test('odd spellings do not get past the finished-text check: a quoted trigger key, a second document, a second on: block, a job with a quoted id and no runs-on (a reusable workflow), a model key under another case or by a lookup of every secret', () => {
    const t = template('qa-explore.yml');
    const withRun = (line) => t.replace('      - name: Halt check', `      - name: x\n        run: |\n          ${line}\n      - name: Halt check`);
    assert.throws(() => localize(t.replace('  workflow_dispatch: {}\n', '  workflow_dispatch: {}\n  "pull_request":\n    types: [opened]\n')), /trigger/);
    assert.throws(() => localize(t.replace('  workflow_dispatch: {}\n', '  workflow_dispatch: {}\n  push :\n    branches: [main]\n')), /trigger/);
    assert.throws(() => localize(t + '---\nname: second\n'), /document/);
    assert.throws(() => localize(t.replace('\njobs:', '\n"on":\n  push:\njobs:')), /on:|trigger/);
    assert.throws(() => localize(t + '  "other": # c\n    uses: org/repo/.github/workflows/x.yml@main\n'), /runs-on/);
    for (const line of ['# ${{ secrets.anthropic_api_key }}', 'echo ${{ toJSON(secrets) }}', 'echo ${{ secrets[format(\'A{0}\', 1)] }}']) assert.throws(() => localize(withRun(line)), /secret|ANTHROPIC/i, line);
    assert.throws(() => localize(t.replace('\njobs:', '\njobs:\n  reuse:\n    uses: org/repo/.github/workflows/x.yml@main\n    secrets: inherit')), /runs-on|secret/i);
  });

  test('the global git config refusal covers the other spellings of the same act, not only the literal command', () => {
    const t = template('qa-explore.yml');
    const withRun = (line) => t.replace('      - name: Halt check', `      - name: x\n        run: |\n          ${line}\n      - name: Halt check`);
    for (const line of ['git config --global user.name y', 'git config  --global user.name y', 'git config\t--global user.name y', 'git config user.name y --global', 'git --no-pager config --global user.name y', 'git config --add --global a b',
      'git config --system a b', 'git config --file ~/.gitconfig a b', 'git config -f ~/.gitconfig a b', 'export GIT_CONFIG_GLOBAL=/x', 'gh auth setup-git', 'git config \\\n  --global a b', '$GIT config --global a b']) {
      assert.throws(() => localize(withRun(line)), /global git config/, line);
    }
    assert.ok(localize(withRun('git status')).length > 0, 'an unrelated git command is fine');
  });

  test('the template name goes into a comment, so anything but a plain file name is ignored and cannot add a line', () => {
    const t = template('qa-explore.yml');
    assert.equal(localize(t, { name: 'a\nb: c' }), localize(t));
    assert.equal(localize(t, { name: 'x y' }), localize(t));
    assert.match(localize(t, { name: 'qa-explore.yml' }), /^# LOCAL-RUNNER VARIANT of templates\/ci\/qa-explore\.yml,/);
  });

  test('the output is the same every time', () => {
    for (const n of LOCAL) assert.equal(mk(n), mk(n));
  });
});

describe('local-runner variant: the text', () => {
  test('the only differences from the template are the listed ones, line for line: the banner, the trigger, the runner, the CLI step, the model key, the cron wording, and the apt flag of the browser install', () => {
    for (const n of LOCAL) {
      const out = mk(n).split('\n');
      assert.ok(out.slice(0, 5).every((l) => l.startsWith('# ')) && out[5] === '', `${n}: the banner is five comment lines and a blank line`);
      const a = template(n).split('\n').map((l) => l.trim());
      const b = out.slice(6).map((l) => l.trim());
      const added = minus(b, a);
      const removed = minus(a, b);
      const exactAdded = ['runs-on: [self-hosted, macOS, qa-local]', '- name: Check the signed-in model CLI is the pinned version', 'run: |', 'have=$(claude --version 2>&1 | head -1)', 'echo "claude reports: $have"',
        'if [ "${have%% *}" != "$QA_CLAUDE_CLI_VERSION" ]; then', 'fi', 'npx --yes "playwright@$QA_PLAYWRIGHT_VERSION" install chromium'];
      const addedOk = [...exactAdded.map((s) => (l) => l === s), (l) => /^# LOCAL: /.test(l), (l) => /^echo "::error::the signed-in claude is not exactly /.test(l), (l) => /^#\s+secrets:/.test(l) && !/ANTHROPIC_API_KEY/.test(l),
        (l) => /^# Weekly exploratory QA run .*there is no cron line in this variant/.test(l)];
      const exactRemoved = ['schedule:', "- cron: '0 7 * * 1'", 'runs-on: ubuntu-latest', '- name: Install the model CLI (a pinned version)', 'run: npm install --global "@anthropic-ai/claude-code@$QA_CLAUDE_CLI_VERSION"',
        'ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}', 'npx --yes "playwright@$QA_PLAYWRIGHT_VERSION" install --with-deps chromium'];
      const removedOk = [...exactRemoved.map((s) => (l) => l === s), (l) => /^#\s+secrets:/.test(l) && /ANTHROPIC_API_KEY/.test(l), (l) => /^# Weekly exploratory QA run .*edit the cron line, not the shape/.test(l)];
      for (const l of added) assert.ok(addedOk.some((ok) => ok(l)), `${n}: unexpected added line: ${l}`);
      for (const l of removed) assert.ok(removedOk.some((ok) => ok(l)), `${n}: unexpected removed line: ${l}`);
      assert.equal(removed.length, 9, `${n}: ${removed.length} lines removed`);
    }
  });

  test('it names where it came from and what to check, at the top, and says what is not done for you', () => {
    for (const n of LOCAL) {
      const out = mk(n);
      const top = out.split('\n').slice(0, 14).join('\n');
      assert.match(top, new RegExp(`templates/ci/${n.replace('.', '\\.')}`));
      assert.match(top, /localize-workflow\.js/);
      assert.match(top, /private repository/i);
      assert.match(top, /write access/i);
      assert.match(top, /ANTHROPIC_API_KEY/);
      assert.match(top, /build and start the app/i);
    }
  });

  test('no model key, no hosted runner, no CLI install and no schedule survive, in code or in the secrets list', () => {
    for (const n of LOCAL) {
      const out = mk(n);
      const code = out.replace(/^\s*#.*$/gm, '');
      assert.ok(!/ANTHROPIC_API_KEY/.test(code), n);
      assert.ok(!/ubuntu-latest|windows-latest|macos-latest/.test(code), n);
      assert.ok(!/npm install --global|--with-deps/.test(code), n);
      assert.ok(!/schedule:|cron:/.test(code), n);
      assert.match(code, /^\s*runs-on: \[self-hosted, macOS, qa-local\]$/m, n);
      assert.ok(!/^#\s+secrets:.*ANTHROPIC_API_KEY/m.test(out), `${n}: the secrets list still names the model key`);
      assert.ok(!/edit the cron line/.test(out), `${n}: the header still tells a person to edit a cron line that is not there`);
    }
  });

  test('nothing in the variant puts an expression in a run: line (event data and secrets reach a command only through the environment)', () => {
    for (const n of LOCAL) assert.deepEqual(runLinesOf(mk(n)).filter((l) => l.includes('${{')), [], n);
  });
});

describe('local-runner variant: structure, from the parsed YAML', { skip: rubyOk ? false : 'ruby is not installed' }, () => {
  test('the only trigger is a person starting it', () => {
    for (const n of LOCAL) { const p = parse(mk(n)); assert.deepEqual(Object.keys(p.true ?? p.on), ['workflow_dispatch'], n); } // Ruby's YAML 1.1 reads the key `on` as the boolean true
  });

  test('the job runs on the labelled runner, and everything that makes it safe is the template\'s own: permissions, concurrency, timeout, environment, and every step but the CLI one', () => {
    for (const n of LOCAL) {
      const a = parse(template(n));
      const b = parse(mk(n));
      assert.deepEqual(b.jobs.qa['runs-on'], DEFAULT_LABELS, n);
      assert.deepEqual(b.permissions, a.permissions, n);
      assert.deepEqual(b.concurrency, a.concurrency, n);
      assert.equal(b.jobs.qa['timeout-minutes'], a.jobs.qa['timeout-minutes'], n);
      assert.deepEqual(b.jobs.qa.env, a.jobs.qa.env, n);
      const keep = (s) => !/model CLI|browser \(a pinned version\)/.test(String(s.name || ''));
      const withoutKey = (s) => { if (!s.env || !('ANTHROPIC_API_KEY' in s.env)) return s; const { ANTHROPIC_API_KEY, ...env } = s.env; return { ...s, env }; }; // the model key is the one thing the Run step loses
      assert.deepEqual(b.jobs.qa.steps.filter(keep).filter((s) => !/signed-in/.test(String(s.name || ''))), a.jobs.qa.steps.filter(keep).map(withoutKey), n);
      assert.equal(b.jobs.qa.steps[0].name, a.jobs.qa.steps[0].name, `${n}: the halt check is still first`);
      assert.deepEqual(b.jobs.qa.steps[0], a.jobs.qa.steps[0], n);
    }
  });

  test('the CLI check sits where the install was, so it still comes after the pin check and before the run; and the Run step carries no model key', () => {
    for (const n of LOCAL) {
      const a = parse(template(n)).jobs.qa.steps;
      const b = parse(mk(n)).jobs.qa.steps;
      const at = a.findIndex((s) => /model CLI/.test(String(s.name || '')));
      assert.match(String(b[at].name), /signed-in model CLI/, n);
      assert.equal(b[at].if, a[at].if, n);
      const run = b.find((s) => /^Run$/.test(String(s.name || '')));
      assert.ok(!('ANTHROPIC_API_KEY' in (run.env || {})), n);
    }
  });

  test('the browser install of the exploratory run keeps its pin and loses only the Linux package flag', () => {
    const a = parse(template('qa-explore.yml')).jobs.qa.steps.find((s) => /browser \(a pinned version\)/.test(String(s.name || '')));
    const b = parse(mk('qa-explore.yml')).jobs.qa.steps.find((s) => /browser \(a pinned version\)/.test(String(s.name || '')));
    assert.equal(b.run, a.run.replace(' --with-deps', ''));
    assert.match(b.run, /QA_PLAYWRIGHT_VERSION/);
  });
});

describe('local-runner variant: the CLI check, run for real', { skip: rubyOk ? false : 'ruby is not installed' }, () => {
  const stepOf = () => parse(mk('qa-explore.yml')).jobs.qa.steps.find((s) => /signed-in model CLI/.test(String(s.name || '')));
  const withClaude = (version) => {
    const bin = tmp();
    if (version !== null) {
      fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "${version} (Claude Code)"\n`);
      fs.chmodSync(path.join(bin, 'claude'), 0o755);
    }
    return bin;
  };
  const run = (bin, pin) => {
    const r = spawnSync('/bin/bash', ['-e', '-c', stepOf().run], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME, QA_CLAUDE_CLI_VERSION: pin }, encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };

  test('the signed-in version equal to the pin passes; any other version, a longer one that merely starts with the pin, and no claude at all stop the run', () => {
    assert.equal(run(withClaude('2.1.294'), '2.1.294').code, 0);
    for (const [have, pin] of [['2.1.295', '2.1.294'], ['2.1.294', '2.1.29'], ['2.1.29', '2.1.294'], ['10.1.294', '0.1.294']]) {
      const r = run(withClaude(have), pin);
      assert.equal(r.code, 1, `${have} against ${pin}`);
      assert.match(r.out, /::error::/);
    }
    assert.equal(run(withClaude(null), '2.1.294').code, 1);
  });
});

describe('local-runner variant: the command line', () => {
  const cli = (args) => spawnSync('node', [TOOL, ...args], { encoding: 'utf8' });

  test('it prints the variant for a template path; --labels changes the runner labels', () => {
    const r = cli([path.join(DIR, 'qa-explore.yml')]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, mk('qa-explore.yml'));
    const l = cli([path.join(DIR, 'qa-explore.yml'), '--labels', 'self-hosted,Linux,box']);
    assert.match(l.stdout, /runs-on: \[self-hosted, Linux, box\]/);
  });

  test('--out writes the file only when the whole variant was made: a refusal leaves an existing file as it was, and nothing goes to stdout', () => {
    const dir = tmp();
    const file = path.join(dir, 'x.yml');
    const ok = cli([path.join(DIR, 'qa-explore.yml'), '--out', file]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, '');
    assert.equal(fs.readFileSync(file, 'utf8'), mk('qa-explore.yml'));
    fs.writeFileSync(file, 'keep me\n');
    for (const t of ['qa-on-pr.yml', 'qa-nightly.yml']) {
      const bad = cli([path.join(DIR, t), '--out', file]);
      assert.equal(bad.status, 2, t);
      assert.equal(fs.readFileSync(file, 'utf8'), 'keep me\n', t);
    }
    assert.equal(cli([path.join(DIR, 'qa-explore.yml'), '--out']).status, 2);
    // writing over the template itself would destroy the source of every later variant
    const copy = path.join(dir, 'qa-explore.yml');
    fs.copyFileSync(path.join(DIR, 'qa-explore.yml'), copy);
    const self = cli([copy, '--out', copy]);
    assert.equal(self.status, 2);
    assert.equal(fs.readFileSync(copy, 'utf8'), template('qa-explore.yml'));
    assert.equal(cli([path.join(DIR, 'qa-explore.yml'), '--labels=self-hosted,Linux']).stdout.includes('[self-hosted, Linux]'), true);
  });

  test('it exits 2 with a reason for a missing file, a template that cannot be made local, a bad label or no argument, and prints nothing on stdout', () => {
    for (const args of [[], [path.join(DIR, 'nope.yml')], [path.join(DIR, 'qa-on-pr.yml')], [path.join(DIR, 'qa-nightly.yml')], ['-h'], [path.join(DIR, 'qa-explore.yml'), '--labels', 'self-hosted,a b'], [path.join(DIR, 'qa-explore.yml'), '--bogus']]) {
      const r = cli(args);
      assert.equal(r.status, 2, JSON.stringify(args));
      assert.equal(r.stdout, '', JSON.stringify(args));
      assert.ok(r.stderr.length > 0, JSON.stringify(args));
    }
  });
});

describe('local-runner variant: where a person learns about it', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  test('the operator\'s guide, the setup skill and the design note name the generator, the one workflow it makes, and the three it refuses', () => {
    for (const p of ['docs/autonomy.md', '.claude/skills/setup-ci.md', 'docs/local-runner-design.md']) {
      const t = read(p);
      assert.ok(t.includes('localize-workflow.js'), `${p} does not name the generator`);
      for (const w of ['qa-explore.yml', 'qa-nightly.yml', 'qa-on-pr.yml', 'qa-on-ticket.yml']) assert.ok(t.includes(w), `${p} does not name ${w}`);
    }
    assert.match(read('docs/autonomy.md'), /global git config/);
    assert.match(read('docs/autonomy.md'), /--out/);
    assert.ok(!/not parameterised for this yet/.test(read('docs/autonomy.md')), 'the guide still says the templates are not parameterised');
  });
});
