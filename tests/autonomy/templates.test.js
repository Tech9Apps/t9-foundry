'use strict';

// Phase 4, slice 6: the CI templates. Their shape is a safety property, because they are what starts an unattended run from outside: text written by other people (a ticket
// body, a label, a branch name, a dispatch payload) must never reach a command line, a pull request from a fork must never get a secret, the halt variable is read before
// anything else, the harness is pinned, and two runs of one kind must not overlap. Where a step is a shell script these tests RUN it (the halt check, the pin check, the git
// preparation, the exit-code handling), and where it is structure they read the parsed YAML. Ruby parses the YAML (it is on every CI image and every Mac); without it the
// structural and behavioural groups are skipped and the text group still runs.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const DIR = path.resolve(__dirname, '..', '..', 'templates', 'ci');
const NAMES = ['qa-on-ticket.yml', 'qa-nightly.yml', 'qa-on-pr.yml', 'qa-explore.yml'];
const text = (n) => fs.readFileSync(path.join(DIR, n), 'utf8');
const indent = (l) => l.length - l.trimStart().length;
const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-tpl-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// every line that belongs to a `run:` value: the rest of its own line, and (for a block, folded or literal) the more-indented lines after it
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

describe('CI templates: text', () => {
  test('all four exist', () => {
    for (const n of NAMES) assert.ok(fs.existsSync(path.join(DIR, n)), n);
  });

  test('no pull_request_target anywhere (a fork\'s pull request would run with the base repository\'s secrets)', () => {
    for (const n of NAMES) assert.ok(!/pull_request_target/.test(text(n).replace(/^\s*#.*$/gm, '')), n);
    assert.match(text('qa-on-pr.yml'), /^\s{2}pull_request:/m);
  });

  test('no ${{ ... }} inside any run: line or block: event data and secrets reach a command only through an environment variable', () => {
    for (const n of NAMES) {
      const found = runLinesOf(text(n)).filter((l) => l.includes('${{'));
      assert.deepEqual(found, [], `${n}: ${found.join(' | ')}`);
    }
  });

  test('the run: scanner is the one used on the templates, and it sees one-liners, literal blocks and folded blocks', () => {
    const probe = [
      'steps:', '  - run: echo ${{ github.event.issue.title }}', '  - name: x', '    run: |', '      echo hi', '      echo ${{ secrets.X }}',
      '  - name: folded', '    run: >', '      echo ${{ github.head_ref }}', '  - name: y', '    env:', '      A: ${{ secrets.OK }}', '',
    ].join('\n');
    assert.equal(runLinesOf(probe).filter((l) => l.includes('${{')).length, 3);
  });

  test('they run the launcher, and nothing that skips the hooks or the permission checks', () => {
    for (const n of NAMES) {
      const t = text(n).replace(/^\s*#.*$/gm, '');
      assert.match(t, /run-autonomous\.sh (ticket|nightly|pr|explore) /, n);
      assert.ok(!/--bare|dangerously-skip-permissions|bypassPermissions|allowedTools|allowed-tools/.test(t), n);
    }
  });

  test('the nightly one has a schedule and a manual trigger; the ticket one takes the label or a dispatch', () => {
    assert.match(text('qa-nightly.yml'), /schedule:\n\s+- cron: '/);
    assert.match(text('qa-nightly.yml'), /workflow_dispatch/);
    assert.match(text('qa-on-ticket.yml'), /types: \[labeled\]/);
    assert.match(text('qa-on-ticket.yml'), /github\.event\.label\.name == 'ready-for-qa'/);
    assert.match(text('qa-on-ticket.yml'), /repository_dispatch:\n\s+types: \[qa-ticket\]/);
  });

  test('each has a concurrency group; the ones that write never cancel a run in flight; the ticket group is per ticket and an unrelated label gets a group of its own', () => {
    for (const n of NAMES) assert.match(text(n), /^concurrency:\n\s+group: .+\n\s+cancel-in-progress: (true|false)/m, n);
    for (const n of ['qa-on-ticket.yml', 'qa-nightly.yml', 'qa-explore.yml']) assert.match(text(n), /cancel-in-progress: false/, n);
    const g = /^\s+group: (qa-ticket-.+)$/m.exec(text('qa-on-ticket.yml'))[1];
    assert.match(g, /github\.event\.client_payload\.ticket \|\| github\.event\.issue\.number/, 'per ticket');
    assert.match(g, /'ready-for-qa'\) && 'run' \|\| github\.run_id/, 'a label that does not start a run gets its own group, so it cannot cancel a waiting run');
  });

  test('permissions are named and narrow: the pull-request workflow is read-only, the others write only what publishing a heal branch needs', () => {
    assert.match(text('qa-on-pr.yml'), /^permissions:\n\s+contents: read\n/m);
    assert.ok(!/(write)/.test(text('qa-on-pr.yml').replace(/^\s*#.*$/gm, '')), 'no write permission in the pull-request workflow');
    assert.match(text('qa-explore.yml'), /^permissions:\n {2}contents: read\n\n/m, 'the exploratory workflow is read-only: it files nothing');
    assert.ok(!/write/.test(text('qa-explore.yml').replace(/^\s*#.*$/gm, '')), 'no write permission or token anywhere in it');
    for (const n of ['qa-on-ticket.yml', 'qa-nightly.yml']) {
      const perms = /^permissions:\n((?: {2}\S.*\n)+)/m.exec(text(n))[1];
      const keys = perms.split('\n').filter(Boolean).map((l) => l.trim().split(':')[0]).sort();
      assert.deepEqual(keys, ['contents', 'pull-requests'], n);
    }
  });
});

const ruby = spawnSync('ruby', ['-e', 'require "yaml"; puts 1']);
const rubyOk = ruby.status === 0;
const load = (n) => JSON.parse(spawnSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.load_file(ARGV[0]))', path.join(DIR, n)], { encoding: 'utf8' }).stdout);
const stepNamed = (n, re) => load(n).jobs.qa.steps.find((s) => re.test(String(s.name || '')));
const jobEnv = (n) => load(n).jobs.qa.env || {};

describe('CI templates: structure, from the parsed YAML', { skip: rubyOk ? false : 'ruby is not installed' }, () => {
  test('each has one job with a timeout; the halt check is the first step and every later step waits on its result', () => {
    for (const n of NAMES) {
      const doc = load(n);
      const jobs = Object.values(doc.jobs);
      assert.equal(jobs.length, 1, n);
      assert.ok(jobs[0]['timeout-minutes'] > 0, n);
      const steps = jobs[0].steps;
      assert.equal(steps[0].name, 'Halt check', n);
      for (const s of steps.slice(1)) assert.match(String(s.if || ''), /QA_PROCEED == '1'/, `${n}: ${s.name || s.uses}`);
    }
  });

  test('no secret is in the job-level environment (the install steps would see it), and a secret reaches only the steps that need it', () => {
    for (const n of NAMES) {
      const env = jobEnv(n);
      assert.deepEqual(Object.entries(env).filter(([, v]) => /secrets\./.test(String(v))), [], `${n}: job-level secrets`);
      for (const s of load(n).jobs.qa.steps) {
        const inEnv = Object.entries(s.env || {}).filter(([, v]) => /secrets\./.test(String(v))).map(([k]) => k);
        if (inEnv.length) assert.match(String(s.name), /^Run\b/, `${n}: ${s.name} has ${inEnv.join(',')}`);
      }
    }
  });

  test('in the pull-request workflow a secret is on the same-repository step only, which compares the head repository\'s NAME with this one; the fork step has none and compares the other way', () => {
    const steps = load('qa-on-pr.yml').jobs.qa.steps;
    const same = steps.find((s) => /^Run \(same-repository/.test(s.name));
    const fork = steps.find((s) => /pull request from a fork/.test(s.name));
    const SAME = 'github.event.pull_request.head.repo.full_name == github.repository';
    const NOT_SAME = 'github.event.pull_request.head.repo.full_name != github.repository';
    // the exact text, not a substring: "... || true" appended to the secrets step must fail this
    assert.equal(same.if, `env.QA_PROCEED == '1' && ${SAME} && github.actor != 'dependabot[bot]'`);
    assert.equal(fork.if, `env.QA_PROCEED == '1' && (${NOT_SAME} || github.actor == 'dependabot[bot]')`);
    assert.deepEqual(Object.values(fork.env || {}).filter((v) => /secrets\./.test(String(v))), []);
    assert.ok(Object.values(same.env).some((v) => /secrets\.ANTHROPIC_API_KEY/.test(String(v))));
    // the model CLI is only installed for the step that uses it
    assert.equal(steps.find((s) => /Install the model CLI/.test(s.name)).if, same.if);
  });

  test('the pull-request run is read-only on its command line: --dry-run, self-heal off, and the pull request number from the environment', () => {
    const cmd = stepNamed('qa-on-pr.yml', /^Run \(same-repository/).run;
    assert.match(cmd, /run-autonomous\.sh pr "\$PR_NUMBER" .*--dry-run .*--tier healTests=off/);
  });

  // Phase 5, slice 4: the pull-request workflow reads the quarantine list from the BASE branch and reports change-driven coverage.
  test('the base branch name is checked as a plain ref name from the environment, never put into a command from an expression, and a bad one leaves the base out', () => {
    const wf = load('qa-on-pr.yml');
    assert.equal(wf.jobs.qa.env.BASE_REF, '${{ github.base_ref }}');
    const step = wf.jobs.qa.steps.find((s) => /^Check the base branch name/.test(s.name));
    assert.equal(step.if, "env.QA_PROCEED == '1'");
    assert.ok(!/\$\{\{/.test(step.run), 'no expression in the script');
    assert.match(step.run, /\^\[A-Za-z0-9\]\[A-Za-z0-9\._\/-\]\{0,100\}\$/);
    assert.match(step.run, /QA_BASE=origin\/\$BASE_REF/);
    assert.match(step.run, /!= \*\.\.\*/);
    assert.match(step.run, /::warning::/, 'a bad name is a warning, not a failure');
  });

  test('the checkout takes the full history, so the merge base can be found', () => {
    const first = load('qa-on-pr.yml').jobs.qa.steps.find((s) => /^actions\/checkout@/.test(s.uses || '') && !(s.with || {}).repository);
    assert.equal(first.with['fetch-depth'], 0);
    assert.equal(first.with['persist-credentials'], false);
  });

  test('the coverage report step is read-only and secret-free, runs for a fork too, and cannot fail the pull request', () => {
    const steps = load('qa-on-pr.yml').jobs.qa.steps;
    const step = steps.find((s) => /^Change-driven coverage report/.test(s.name));
    assert.equal(step.if, "env.QA_PROCEED == '1' && env.QA_BASE != ''", 'not tied to the same-repository condition: it holds no secret');
    assert.equal(step['continue-on-error'], true);
    assert.deepEqual(Object.keys(step.env || {}), []);
    assert.ok(!/\$\{\{/.test(step.run), 'no expression in the script');
    assert.match(step.run, /node \.qa-harness\/scripts\/coverage\/impact\.js --base "\$QA_BASE" --cwd "\$GITHUB_WORKSPACE"/);
    assert.ok(!/secrets\./.test(JSON.stringify(step)));
    // it runs after the harness is checked out and before the model CLI is installed
    assert.ok(steps.indexOf(step) > steps.findIndex((s) => (s.with || {}).path === '.qa-harness'));
    assert.ok(steps.indexOf(step) < steps.findIndex((s) => /^Install the model CLI/.test(s.name)));
    // its result is kept with the other results
    assert.match(String(steps.find((s) => /upload-artifact/.test(s.uses || '')).with.path), /qa-results\//);
  });

  test('the same-repository run reads the quarantine list from the base branch: --quarantine-base "$QA_BASE", only when there is one', () => {
    const cmd = stepNamed('qa-on-pr.yml', /^Run \(same-repository/).run;
    assert.match(cmd, /if \[ -n "\$QA_BASE" \]; then base_args=\(--quarantine-base "\$QA_BASE"\); fi/);
    assert.match(cmd, /run-autonomous\.sh pr "\$PR_NUMBER" --config "\$GITHUB_WORKSPACE\/qa-config\.json" "\$\{base_args\[@\]\}" --dry-run/);
    assert.match(cmd, /--tier healTests=off/);
  });

  test('nothing but a run: step carries an expression from event data: no github-script, no shell:, no working-directory:, no expression in a with: value except the pinned harness inputs', () => {
    const allowedWith = new Set(['repository', 'ref', 'token', 'name', 'path', 'key', 'node-version', 'persist-credentials', 'if-no-files-found', 'retention-days']);
    for (const n of NAMES) {
      for (const s of load(n).jobs.qa.steps) {
        assert.ok(!/github-script/.test(String(s.uses || '')), `${n}: ${s.name}`);
        assert.equal(s.shell, undefined, `${n}: ${s.name}`);
        assert.equal(s['working-directory'], undefined, `${n}: ${s.name}`);
        for (const [k, v] of Object.entries(s.with || {})) {
          if (/\$\{\{/.test(String(v))) assert.ok(allowedWith.has(k), `${n}: ${s.name} with.${k}`);
          if (/github\.event\./.test(String(v))) assert.fail(`${n}: ${s.name} with.${k} uses event data`);
        }
      }
    }
  });

  test('the ledger is restored before the run and saved after it even when the run failed, under one key per run; proposals and the audit log are kept for a person', () => {
    for (const n of ['qa-on-ticket.yml', 'qa-nightly.yml', 'qa-explore.yml']) {
      const steps = load(n).jobs.qa.steps;
      const restore = steps.find((s) => /^actions\/cache\/restore@/.test(s.uses || ''));
      const save = steps.find((s) => /^actions\/cache\/save@/.test(s.uses || ''));
      assert.ok(restore && save, n);
      assert.equal(save.with.key, restore.with.key, n);
      assert.equal(restore.with.key, 'qa-ledger-${{ github.run_id }}-${{ github.run_attempt }}', 'one key per attempt, so a re-run can save its own');
      assert.equal(restore.with['restore-keys'], 'qa-ledger-');
      assert.match(save.if, /^always\(\)/, 'saved even when the run failed');
      assert.ok(steps.indexOf(restore) < steps.findIndex((s) => s.name === 'Run') && steps.findIndex((s) => s.name === 'Run') < steps.indexOf(save), n);
      assert.equal(steps.some((s) => /^actions\/cache@/.test(s.uses || '')), false, 'the plain cache step saves only on success');
    }
    for (const n of NAMES) {
      const up = load(n).jobs.qa.steps.find((s) => /upload-artifact/.test(s.uses || ''));
      assert.match(up.with.path, /\.qa-ledger\/proposals\//, n);
    }
  });
});

describe('CI templates: details a mutation once got past', { skip: rubyOk ? false : 'ruby is not installed' }, () => {
  const stepsOf = (n) => load(n).jobs.qa.steps;
  const idx = (n, re) => stepsOf(n).findIndex((s) => re.test(String(s.name || s.uses || '')));

  test('every checkout keeps no credential in the repository, the harness checkout is the pinned variables and has the token input, and nothing floats on a branch', () => {
    for (const n of NAMES) {
      const checkouts = stepsOf(n).filter((s) => /^actions\/checkout@/.test(s.uses || ''));
      assert.equal(checkouts.length, 2, n);
      for (const c of checkouts) assert.equal(c.with['persist-credentials'], false, n);
      const harness = checkouts.find((c) => c.with.path === '.qa-harness');
      assert.equal(harness.with.repository, '${{ vars.QA_HARNESS_REPOSITORY }}');
      assert.equal(harness.with.ref, '${{ vars.QA_HARNESS_REF }}');
      assert.equal(harness.with.token, '${{ secrets.QA_HARNESS_TOKEN || github.token }}');
      for (const s of stepsOf(n)) if (s.uses) assert.match(s.uses, /@v\d+$/, `${n}: ${s.uses} must be a version tag, not a branch`);
    }
  });

  test('order: the pin is checked before the harness is fetched; the write token is put in git only after every install step and before the run, and the ledger is restored before it is used', () => {
    for (const n of NAMES) {
      assert.ok(idx(n, /^Check the harness pin/) < idx(n, /^actions\/checkout@/) + 1 && idx(n, /^Check the harness pin/) < stepsOf(n).findIndex((s) => s.with && s.with.path === '.qa-harness'), n);
    }
    for (const n of ['qa-nightly.yml', 'qa-on-ticket.yml']) {
      const prep = idx(n, /^Prepare git/);
      for (const re of [/^Install the model CLI/, /^Install the project/, /^actions\/setup-node/]) assert.ok(idx(n, re) < prep, `${n}: ${re} must come before the token is written`);
      assert.ok(prep < idx(n, /^Run$/), n);
      assert.ok(idx(n, /^actions\/cache\/restore/) < idx(n, /^Run$/), n);
    }
  });

  test('installs are pinned: the CLI by the exact version variable, every action by a version tag; no job-level token of any kind; the Run steps get the job token for gh', () => {
    for (const n of NAMES) {
      const cli = stepsOf(n).find((s) => /^Install the model CLI/.test(s.name));
      assert.match(cli.run, /@anthropic-ai\/claude-code@\$QA_CLAUDE_CLI_VERSION/, n);
      assert.deepEqual(Object.entries(jobEnv(n)).filter(([, v]) => /secrets\.|github\.token/.test(String(v))), [], `${n}: job-level token`);
      for (const r of stepsOf(n).filter((s) => /^Run( \(same-repository|$)/.test(s.name || ''))) assert.equal(r.env.GH_TOKEN, '${{ github.token }}', `${n}: ${r.name}`);
    }
  });

  test('the nightly schedule is one run a day at a fixed time (not every minute); every upload is kept even after a failure, for a limited time, hidden files included', () => {
    assert.match(text('qa-nightly.yml'), /cron: '\d{1,2} \d{1,2} \* \* \*'/);
    for (const n of NAMES) {
      const ups = stepsOf(n).filter((s) => /upload-artifact/.test(s.uses || ''));
      assert.equal(ups.length, 1, n);
      assert.match(ups[0].if, /^always\(\) && /, n);
      assert.equal(ups[0].with['include-hidden-files'], true, n);
      assert.equal(ups[0].with['if-no-files-found'], 'ignore', n);
      assert.equal(ups[0].with['retention-days'], 14, n);
    }
    for (const n of ['qa-nightly.yml', 'qa-on-ticket.yml', 'qa-explore.yml']) {
      for (const k of ['restore', 'save']) assert.equal(stepsOf(n).find((s) => new RegExp(`^actions/cache/${k}@`).test(s.uses || '')).with.path, '.qa-ledger', n);
    }
  });
});

// Run a step's shell exactly as the runner would: bash -e, the step's env on top of a clean one.
function runStep(step, { env = {}, cwd, input } = {}) {
  const r = spawnSync('bash', ['-e', '-c', step.run], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, cwd, encoding: 'utf8', input });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('CI templates: the shell steps, run for real', { skip: rubyOk ? false : 'ruby is not installed' }, () => {
  test('the halt check: QA_HALT=1 stops the run (exit 0, nothing written for later steps); anything else lets it go on', () => {
    for (const n of NAMES) {
      const step = load(n).jobs.qa.steps[0];
      const gh = path.join(tmp(), 'env');
      fs.writeFileSync(gh, '');
      const halted = runStep(step, { env: { QA_HALT: '1', GITHUB_ENV: gh } });
      assert.equal(halted.code, 0, n);
      assert.match(halted.out, /not started/, n);
      assert.equal(fs.readFileSync(gh, 'utf8'), '', `${n}: a halted run must not set QA_PROCEED`);
      for (const v of [undefined, '', '0', 'true']) {
        fs.writeFileSync(gh, '');
        const r = runStep(step, { env: { ...(v === undefined ? {} : { QA_HALT: v }), GITHUB_ENV: gh } });
        assert.equal(r.code, 0, `${n} QA_HALT=${v}`);
        assert.equal(fs.readFileSync(gh, 'utf8'), 'QA_PROCEED=1\n', `${n} QA_HALT=${v}`);
      }
    }
  });

  test('the harness pin: a full sha or a version tag passes; a branch, an empty value, a short sha or a malformed repository stops the run, and so does an unpinned CLI version', () => {
    for (const n of NAMES) {
      const step = stepNamed(n, /^Check the harness pin/);
      const good = { QA_HARNESS_REPOSITORY: 'Tech9Apps/t9-foundry', QA_HARNESS_REF: 'a'.repeat(40), QA_CLAUDE_CLI_VERSION: '2.1.294' };
      assert.equal(runStep(step, { env: good }).code, 0, n);
      assert.equal(runStep(step, { env: { ...good, QA_HARNESS_REF: 'v1.2.0' } }).code, 0, n);
      for (const bad of ['', 'main', 'feat/x', 'a'.repeat(39), 'A'.repeat(40), 'v1.2.0; rm -rf /', 'latest', 'main\nv1.2.0', 'v1.2.0\nmain', `${'a'.repeat(40)}\n`]) {
        const r = runStep(step, { env: { ...good, QA_HARNESS_REF: bad } });
        assert.notEqual(r.code, 0, `${n} ref=${JSON.stringify(bad)}`);
        assert.match(r.out, /QA_HARNESS_REF/);
      }
      for (const bad of ['', 'owner', ' ', 'a/b\nc/d', 'a/b/c', 'a b/c']) assert.notEqual(runStep(step, { env: { ...good, QA_HARNESS_REPOSITORY: bad } }).code, 0, `${n} repo=${JSON.stringify(bad)}`);
      for (const bad of ['', 'latest', '2.1', '2.1.294; id', 'x\n2.1.294', '2.1.294\nx']) assert.notEqual(runStep(step, { env: { ...good, QA_CLAUDE_CLI_VERSION: bad } }).code, 0, `${n} cli=${JSON.stringify(bad)}`);
    }
  });

  test('the exit codes: 0, and a test failure (1), a harness error (2) and a budget stop (5) end the job as they are; halted (3) and refused (4) end it green', () => {
    for (const n of NAMES) {
      const step = stepNamed(n, /^Run\b/);
      const dir = tmp();
      fs.mkdirSync(path.join(dir, '.qa-harness', 'scripts'), { recursive: true });
      for (const [code, want] of [[0, 0], [1, 1], [2, 2], [3, 0], [4, 0], [5, 5], [127, 127]]) {
        fs.writeFileSync(path.join(dir, '.qa-harness', 'scripts', 'run-autonomous.sh'), `#!/usr/bin/env bash\nexit ${code}\n`);
        const r = runStep(step, { cwd: dir, env: { GITHUB_WORKSPACE: dir, TICKET_ID: 'DEMO-1', PR_NUMBER: '7' } });
        assert.equal(r.code, want, `${n}: launcher exit ${code}`);
      }
    }
  });

  test('preparing git for a heal: an author, the default branch, and a credential in the GLOBAL config, which the repository\'s own config never carries', () => {
    for (const n of ['qa-nightly.yml', 'qa-on-ticket.yml']) {
      const step = stepNamed(n, /^Prepare git/);
      const home = tmp();
      const repo = tmp();
      const g = (...a) => execFileSync('git', a, { cwd: repo, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' }).trim();
      g('init', '-q', '-b', 'main');
      g('-c', 'user.email=t@e.x', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'x');
      g('update-ref', 'refs/remotes/origin/main', 'HEAD');
      const env = { HOME: home, GIT_CONFIG_NOSYSTEM: '1', DEFAULT_BRANCH: 'main', GIT_PUSH_TOKEN: 'tok-123' };
      const r = runStep(step, { cwd: repo, env });
      assert.equal(r.code, 0, `${n}: ${r.out}`);
      assert.equal(g('symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/main');
      assert.equal(g('config', '--global', 'user.name'), 'qa-harness');
      const header = g('config', '--global', 'http.https://github.com/.extraheader');
      assert.match(header, /^AUTHORIZATION: basic [A-Za-z0-9+/=]+$/, 'one line, base64');
      assert.equal(Buffer.from(header.replace('AUTHORIZATION: basic ', ''), 'base64').toString(), 'x-access-token:tok-123', 'the user name and token GitHub expects');
      assert.match(r.out, /::add-mask::/, 'the encoded value is masked in the log');
      assert.match(step.run, /base64 \| tr -d '\\n'\)/, 'GNU base64 (the runner) wraps long output at 76 characters; a newline in the header would break it, and macOS base64 cannot show that here');
      assert.equal(spawnSync('git', ['config', '--local', '--get-regexp', '^(http|credential|include|url)\\.'], { cwd: repo, env: { PATH: process.env.PATH, HOME: home } }).status, 1, 'the repository\'s own config has no credential, which is what publish-heal.js insists on');
      assert.ok(!r.out.includes('tok-123'), 'the token is not printed');
      const noRef = runStep(step, { cwd: repo, env: { ...env, DEFAULT_BRANCH: 'develop' } });
      assert.notEqual(noRef.code, 0, `${n}: a default branch that is not present locally is fetched, and with no remote that fails the step instead of leaving a dangling origin/HEAD`);
      for (const bad of ['', 'a b', 'x;y', '$(id)', 'main\nx']) assert.notEqual(runStep(step, { cwd: repo, env: { ...env, DEFAULT_BRANCH: bad } }).code, 0, `${n}: default branch ${JSON.stringify(bad)}`);
    }
  });
});

// Phase 5, slice 6: the exploratory workflow. It is the one template whose run gives a model a browser, so what it must NOT have matters as much as what it has.
describe('CI templates: the exploratory workflow', () => {
  const clean = () => text('qa-explore.yml').replace(/^\s*#.*$/gm, '');

  test('it runs weekly and by hand, and it starts the launcher\'s explore kind with no ticket and no flags for a test run', () => {
    assert.match(text('qa-explore.yml'), /schedule:\n\s+- cron: '\d{1,2} \d{1,2} \* \* [0-6]'/, 'one run a week, on a fixed day');
    assert.match(text('qa-explore.yml'), /workflow_dispatch/);
    assert.match(clean(), /run-autonomous\.sh explore --config "\$GITHUB_WORKSPACE\/qa-config\.json"\n/);
  });

  test('it holds no tracker token, no push credential and no way to file: nothing but the model key (and the job token for gh)', () => {
    const c = clean();
    assert.ok(!/QA_TRACKER_TOKEN|QA_SLACK_WEBHOOK|GIT_PUSH_TOKEN|extraheader|Prepare git/.test(c));
    assert.deepEqual([...c.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]).sort(), ['ANTHROPIC_API_KEY', 'QA_HARNESS_TOKEN']);
  });

  test('what it uploads is the plan, the findings and the proposals, never the browser\'s own output folder', () => {
    const up = /name: Keep the results[\s\S]*$/.exec(clean())[0];
    assert.match(up, /qa-results\/explore\/\*\/plan\.json/);
    assert.match(up, /qa-results\/explore\/\*\/findings\.json/);
    assert.ok(!/browser|qa-results\/\s*$|qa-results\/explore\/?\s*$/m.test(up.replace(/qa-results\/explore\/\*\/(plan|findings)\.json/g, '')), 'no broad qa-results path');
  });

  test('the browser install is pinned: its version comes from a variable and is checked as an exact version, and the CLI and browser are installed before the run', { skip: rubyOk ? false : 'ruby is not installed' }, () => {
    const steps = load('qa-explore.yml').jobs.qa.steps;
    const install = steps.find((s) => /^Install the browser/.test(s.name));
    assert.equal(install.if, "env.QA_PROCEED == '1'");
    assert.ok(!/\$\{\{/.test(install.run));
    assert.ok(steps.indexOf(install) < steps.findIndex((s) => s.name === 'Run'));
    const good = runStep({ run: install.run.replace(/^npx .*$/m, 'echo installing') }, { env: { QA_PLAYWRIGHT_VERSION: '1.55.0' } });
    assert.equal(good.code, 0, good.out);
    for (const bad of ['', 'latest', '1.55', '1.55.0; id', 'x\n1.55.0', '1.55.0\nx']) {
      assert.notEqual(runStep({ run: install.run.replace(/^npx .*$/m, 'echo installing') }, { env: { QA_PLAYWRIGHT_VERSION: bad } }).code, 0, JSON.stringify(bad));
    }
  });
});
