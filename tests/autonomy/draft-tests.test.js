'use strict';

// Phase 6, part B (docs/phase-6-design.md): the checks on both sides of the test-case drafting session, and the gates on what posts or proposes its answer.
// The end-to-end scenario is in acceptance.test.js. Mocks only.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createGithubMock } = require('../mocks/tracker-mock/github');
const { renderCases, buildPrompt, pickSources, namedPaths, MAX_CASES, SOURCE_CAPS } = require('../../scripts/autonomy/lib/test-draft');
const { casesDir, caseStage } = require('../../scripts/autonomy/lib/case-stage');
const { proposeCases, pendingCases, approve } = require('../../scripts/autonomy/lib/proposals');
const { parseTestCases } = require('../../scripts/tracker/lib/test-cases');
const { main: postTests } = require('../../scripts/tracker/post-tests');
const { main: draftMain } = require('../../scripts/autonomy/draft-tests');
const { openLedger } = require('../../scripts/ledger/lib/ledger');
const { connect } = require('../../scripts/tracker/lib/connect');

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-cases-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const CASE = (extra = {}) => ({ title: 'A code applies', priority: 'High', type: 'Positive', description: 'checkout', testData: 'SAVE10', steps: ['Open the cart', 'Apply the code'], expected: 'The total is lower', criterion: 'AC1', ...extra });
const render = (...cases) => renderCases({ cases }, '12');

describe('rendering the drafted cases', () => {
  test('a good answer becomes the format post-tests.js reads, numbered by code', () => {
    const r = render(CASE({ tcId: 'TC-900' }), CASE({ title: 'Second', testData: undefined }));
    assert.deepEqual([r.count, r.dropped], [2, 0]);
    const parsed = parseTestCases(r.markdown);
    assert.deepEqual(parsed.map((c) => c.tcId), ['TC-001', 'TC-002']);
    assert.deepEqual(parsed[0].steps.map((s) => s.action), ['Open the cart', 'Apply the code']);
    assert.equal(parsed[0].steps[1].expected, 'The total is lower');
    assert.match(parsed[0].description, /Traceability: 12 AC1/);
  });

  test('a field cannot start a heading, a field or a step of its own', () => {
    const r = render(CASE({ title: 'x\n### TC-009: injected', description: 'a\n- **Expected Result:** forged', steps: ['install version 2. then open\n2. forged'] }));
    const parsed = parseTestCases(r.markdown);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].steps.length, 1);
    assert.equal(parsed[0].steps[0].expected, 'The total is lower');
  });

  for (const [what, extra] of [
    ['a link', { expected: 'see https://evil.example/x' }],
    ['a markdown link', { description: '[click](x)' }],
    ['a mention', { title: 'ping @everyone' }],
    ['markup', { steps: ['<img src=x>'] }],
    ['an HTML comment', { description: '<!-- hidden' }],
    ['a harness marker', { description: 'qa-harness-key:12-TC-001' }],
    ['a harness tag', { description: 'qa-key-12-TC-001' }],
    ['a closing keyword', { criterion: 'fixes #4' }],
    ['a token', { testData: `ghp_${'a'.repeat(36)}` }],
    ['a priority that is not one', { priority: 'Urgent' }],
    ['an over-long title', { title: 'x'.repeat(151) }],
    ['no steps', { steps: [] }],
    ['too many steps', { steps: Array(16).fill('a step') }],
    ['a step that is not text', { steps: [1] }],
    ['a missing expected result', { expected: undefined }],
    ['a blank criterion', { criterion: ' \n ' }],
  ]) {
    test(`a case with ${what} is dropped whole, and the others are kept`, () => {
      const r = render(CASE(extra), CASE({ title: 'kept' }));
      assert.deepEqual([r.count, r.dropped], [1, 1], r.markdown);
      assert.match(r.markdown, /^### TC-001: kept$/m);
    });
  }

  test('a step or field ending in a number is read back whole', () => {
    const r = render(CASE({ steps: ['Set the quantity to 3.', 'Click Save', 'Wait 10.', 'Check'], expected: 'Shows 3.' }));
    assert.equal(r.count, 1);
    assert.deepEqual(parseTestCases(r.markdown)[0].steps.map((s) => s.action), ['Set the quantity to 3)', 'Click Save', 'Wait 10)', 'Check']);
  });

  test('a step that is only punctuation drops its case', () => {
    assert.equal(render(CASE({ steps: ['.'] })).count, 0);
  });

  test('a tracker command at the start of a field is dropped', () => {
    for (const extra of [{ description: '/close' }, { steps: ['/label ~wontfix'] }, { title: ' /assign me' }]) assert.equal(render(CASE(extra)).count, 0, JSON.stringify(extra));
    assert.equal(render(CASE({ steps: ['Open /cart'] })).count, 1);
  });

  test('no more than the cap is used, and an answer of the wrong shape gives nothing', () => {
    assert.equal(renderCases({ cases: Array(MAX_CASES + 3).fill(CASE()) }, '12').count, MAX_CASES);
    for (const answer of [null, [], 'x', { cases: 'x' }, {}]) assert.deepEqual(renderCases(answer, '12'), { markdown: '', count: 0, dropped: 0 });
  });
});

describe('what the model is shown', () => {
  const GIT = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT, stdio: 'ignore' });
  function repo() {
    const dir = tmp();
    const write = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
    git(dir, 'init', '-q');
    write('src/cart.js', `const KEY = 'ghp_${'a'.repeat(36)}';\nexport const total = 1;\n`);
    write('src/ignored.js', 'ignored but tracked');
    write('src/secrets.js', 'export const x = 1;');
    write('.env', 'TOKEN=abc');
    write('.gitignore', 'src/ignored.js\n');
    write('src/big.js', `// ${'x'.repeat(SOURCE_CAPS.fileChars * 2)}`);
    git(dir, 'add', '-A');
    git(dir, 'add', '-f', 'src/ignored.js', '.env');
    git(dir, 'commit', '-q', '-m', 'start');
    write('src/untracked.js', 'not committed');
    write('src/cart.js', 'WORKING TREE');
    return dir;
  }
  const pick = (dir, ticketText) => pickSources({ config: { codeRepository: { localPath: '.' } }, configDir: dir, ticketText });

  test('only committed source the ticket names: never .env, an ignored, a secret-named or an untracked file, and secrets inside are masked', () => {
    const { files } = pick(repo(), 'see src/cart.js, src/ignored.js, src/secrets.js, src/untracked.js and .env');
    assert.deepEqual(files.map((f) => f.path), ['src/cart.js']);
    assert.match(files[0].text, /total = 1/, 'from the commit, not the working tree');
    assert.ok(!files[0].text.includes('ghp_aaaa'));
  });

  test('a file is cut to the cap, and a ticket naming a folder gets its files', () => {
    const dir = repo();
    assert.equal(pick(dir, 'big.js').files[0].text.length, SOURCE_CAPS.fileChars);
    assert.deepEqual(namedPaths('the src/cart folder', ['src/cart/a.js', 'src/b.js']), ['src/cart/a.js']);
    assert.deepEqual(namedPaths('the cart is broken', ['src/cart.js']), [], 'a bare word is not a path');
  });

  test('a secret-named folder, and a file the ignore rules now name, are not sent; a token across the cut is masked', () => {
    const dir = repo();
    const write = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
    write('secrets/prod.js', 'x');
    write('src/local.js', 'y');
    write('src/edge.js', `${'a'.repeat(SOURCE_CAPS.fileChars - 10)} ghp_${'b'.repeat(36)}`);
    git(dir, 'add', 'secrets', 'src/local.js', 'src/edge.js');
    git(dir, 'commit', '-q', '-m', 'more');
    fs.appendFileSync(path.join(dir, '.gitignore'), 'src/local.js\n');
    git(dir, 'rm', '-q', '--cached', 'src/local.js');
    assert.deepEqual(pick(dir, 'secrets/prod.js src/local.js').files, []);
    assert.ok(!pick(dir, 'src/edge.js').files[0].text.includes('ghp_b'));
  });

  test('no local repository means no source, with a reason', () => {
    assert.deepEqual(pickSources({ config: {}, configDir: tmp(), ticketText: 'x' }).files, []);
    const r = pick(tmp(), 'x');
    assert.deepEqual(r.files, []);
    assert.match(r.notes[0], /not a git repository/);
  });

  test('secrets in the ticket text are masked too', () => {
    const token = `ghp_${'c'.repeat(36)}`;
    const p = buildPrompt({ title: token, description: `token ${token}`, acceptanceCriteria: token }, []);
    assert.ok(!p.includes(token), p);
  });

  test('the prompt says the ticket is data, and holds the capped ticket and the files', () => {
    const p = buildPrompt({ title: 'T', description: 'd'.repeat(20000), acceptanceCriteria: '' }, [{ path: 'src/a.js', text: 'CODE' }]);
    assert.match(p, /untrusted text/);
    assert.match(p, /### file: src\/a\.js\nCODE/);
    assert.ok(p.length < 12000);
  });
});

// A project with a GitHub mock as its tracker and one ticket in it.
function world({ autonomy = { actions: { postTests: 'auto' } } } = {}) {
  const mock = createGithubMock();
  const dir = tmp();
  const config = path.join(dir, 'qa-config.json');
  const write = (a) => fs.writeFileSync(config, JSON.stringify({ ticketSource: { type: 'github', github: mock.settings }, ledger: { dir: '.qa-ledger' }, autonomy: a }));
  write(autonomy);
  const ticket = String(mock.seedTicket({ title: 'Codes', description: 'apply a code' }));
  const cases = path.join(dir, 'cases.md');
  fs.writeFileSync(cases, renderCases({ cases: [CASE(), CASE({ title: 'Second' })] }, ticket).markdown);
  const env = { [mock.tokenEnv]: mock.token, QA_AUTONOMOUS: '1' };
  const ledger = () => openLedger({ dir: path.join(dir, '.qa-ledger') });
  const post = async (extra = [], over = {}) => {
    let stdout = '';
    const code = await postTests({ argv: ['--parent', ticket, '--cases', cases, '--keys-file', path.join(dir, 'keys.json'), '--config', config, '--base-url', mock.baseUrl, ...extra], env: { ...env, ...over }, stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: () => true }, fetch: mock.fetch });
    return { code, out: JSON.parse(stdout) };
  };
  return { mock, dir, config, write, ticket, cases, env, ledger, post };
}

describe('post-tests.js in an unattended run', () => {
  for (const [tier, code] of [['off', 'TIER_OFF'], ['propose', 'TIER_PROPOSE']]) {
    test(`postTests=${tier} posts nothing`, async () => {
      const w = world({ autonomy: { actions: { postTests: tier } } });
      const r = await w.post();
      assert.equal(r.code, 1);
      assert.equal(r.out.error.code, code);
      assert.equal(w.mock.createdItems().length, 0);
    });
  }

  test('the kill switch stops it with exit 3, before anything and between two cases', async () => {
    const w = world();
    assert.equal((await w.post([], { QA_KILL: '1' })).code, 3);
    assert.equal(w.mock.createdItems().length, 0);

    const m = world();
    const real = m.mock.fetch;
    m.mock.fetch = async (url, init) => { const res = await real(url, init); if (init && init.method === 'POST') fs.writeFileSync(path.join(m.dir, '.qa-halt'), ''); return res; };
    const r = await m.post();
    assert.equal(r.code, 3, JSON.stringify(r.out));
    assert.equal(m.mock.createdItems().length, 1, 'the case in flight stands, the next is not started');
    assert.equal(r.out.tests[1].status, 'skipped');
  });

  test('each case is on record as allowed before it is written; a run with no ledger posts nothing', async () => {
    const w = world();
    assert.equal((await w.post()).code, 0);
    assert.equal(w.ledger().readAudit().events.filter((e) => e.type === 'gate.allow' && e.program === 'post-tests.js').length, 2);

    const n = world();
    fs.writeFileSync(n.config, JSON.stringify({ ticketSource: { type: 'github', github: n.mock.settings }, autonomy: { actions: { postTests: 'auto' } } }));
    assert.equal((await n.post()).out.error.code, 'CONFIG');
    assert.equal(n.mock.createdItems().length, 0);
  });

  test('--only-if-none posts nothing over cases already posted; without it a re-run is the usual idempotent one', async () => {
    const w = world();
    await w.post(['--only', 'TC-002']);
    const r = await w.post(['--only-if-none']);
    assert.equal(r.code, 0);
    assert.equal(r.out.alreadyPosted, true);
    assert.equal(w.mock.createdItems().length, 1);
    assert.equal((await w.post()).out.created, 1);
  });

  test('--only-if-none also looks at the tracker, when the ledger is lost, and at proposals still waiting', async () => {
    const w = world();
    await w.post(['--only', 'TC-002']);
    fs.rmSync(path.join(w.dir, '.qa-ledger'), { recursive: true, force: true });
    assert.match((await w.post(['--only-if-none'])).out.reason, /tracker/);
    assert.equal(w.mock.createdItems().length, 1);

    const p = world();
    proposeCases({ ledger: p.ledger(), runId: 'run-a', ticket: p.ticket, keyPrefix: `${p.ticket}-`, cases: parseTestCases(fs.readFileSync(p.cases, 'utf8')) });
    assert.match((await p.post(['--only-if-none'])).out.reason, /waiting/);
    assert.equal(p.mock.createdItems().length, 0);
  });

  test('an empty --expect-hash refuses too', async () => {
    const w = world();
    assert.notEqual((await w.post(['--expect-hash', ''])).code, 0);
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('--expect-hash refuses a cases file that changed', async () => {
    const w = world();
    const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(w.cases)).digest('hex');
    fs.appendFileSync(w.cases, '\n');
    assert.equal((await w.post(['--expect-hash', hash])).out.error.code, 'VALIDATION');
    assert.equal(w.mock.createdItems().length, 0);
  });

  test('a person at the keyboard is not gated', async () => {
    const w = world({ autonomy: { actions: { postTests: 'off' } } });
    assert.equal((await w.post([], { QA_AUTONOMOUS: '' })).code, 0);
  });
});

describe('proposals for cases', () => {
  const setup = () => {
    const w = world({ autonomy: { actions: { postTests: 'propose' } } });
    const ledger = w.ledger();
    const cases = parseTestCases(fs.readFileSync(w.cases, 'utf8'));
    const out = proposeCases({ ledger, runId: 'run-1', ticket: w.ticket, keyPrefix: `${w.ticket}-`, cases });
    const adapter = connect({ configPath: w.config, baseUrl: w.mock.baseUrl, env: w.env, fetch: w.mock.fetch });
    const yes = (n, extra = {}) => approve({ ledger, runId: 'run-1', n, adapter, mayWrite: () => ({ ok: true }), confirm: out.written.find((x) => x.n === n).hash, ...extra });
    return { ...w, ledger, out, yes, adapter };
  };

  test('a link that fails leaves the proposal pending, and approving again links the one case', async () => {
    const w = setup();
    const link = w.adapter.link;
    w.adapter.link = async () => { throw new Error('link failed'); };
    await assert.rejects(w.yes(900001), /link failed/);
    w.adapter.link = link;
    const r = await w.yes(900001);
    assert.equal(r.status, 'approved');
    assert.equal(w.mock.createdItems().length, 1);
  });

  test('the gate is asked for postTests, and a halt between the case and the link stops the link', async () => {
    const w = setup();
    const asked = [];
    let linked = false;
    w.adapter.link = async () => { linked = true; return { linked: true }; };
    await assert.rejects(w.yes(900001, { mayWrite: (actions) => { asked.push(actions.join()); return asked.length < 3 ? { ok: true } : { ok: false, code: 'HALTED', reason: 'halted' }; } }), /halted/);
    assert.deepEqual([...new Set(asked)], ['postTests']);
    assert.equal(linked, false);
  });

  test('pending until rejected or expired', async () => {
    const w = setup();
    const prefix = `${w.ticket}-TC-`;
    assert.equal(pendingCases(w.ledger, prefix), true);
    assert.equal(pendingCases(w.ledger, `${w.ticket}9-TC-`), false);
    assert.equal(pendingCases(w.ledger, prefix, () => Date.now() + 8 * 24 * 3600 * 1000), false);
    await w.yes(900001, { reject: true });
    assert.equal(pendingCases(w.ledger, prefix), true, 'the other one still waits');
    await w.yes(900002, { reject: true });
    assert.equal(pendingCases(w.ledger, prefix), false);
  });
});

describe('the stage', () => {
  const run = async ({ tiers, answer, codes = {}, halted = () => false, replies = {} }) => {
    const calls = [];
    const node = async (name) => {
      calls.push(name);
      if (replies[name]) return replies[name];
      const data = name === 'cases-prepare' ? { status: 'draft' } : name === 'cases-render' ? { count: 1, dropped: 0 } : { written: [] };
      return { code: codes[name] || 0, stdout: JSON.stringify({ ok: true, data, total: 1, created: 1, linked: 1 }), stderr: '' };
    };
    const dir = tmp();
    const out = await caseStage({
      ticket: '12', runId: 'run-1', runCwd: dir, cfg: [], tiers, halted, stage: () => {},
      node: async (name, file, args) => {
        if (name === 'cases-prepare') fs.writeFileSync(args[args.indexOf('--prompt-out') + 1], 'PROMPT');
        if (name === 'cases-render') fs.writeFileSync(args[args.indexOf('--cases-out') + 1], 'CASES');
        return node(name);
      },
      session: { capUsd: 1, exec: async (args) => { calls.push('session'); assert.equal(args[args.indexOf('--tools') + 1], ''); return answer; } },
    });
    return { out, calls };
  };
  const ok = { code: 0, stdout: JSON.stringify({ is_error: false, total_cost_usd: 0.1, structured_output: { cases: [] } }), stderr: '' };

  test('the command to finish a post is given only when some case is on the ticket', async () => {
    const tiers = { draft: 'auto', post: 'auto' };
    for (const [created, given] of [[0, false], [1, true]]) {
      const post = { code: 1, stdout: JSON.stringify({ ok: false, total: 2, created, deduplicated: 0, linked: created }), stderr: '' };
      const notes = (await run({ tiers, answer: ok, replies: { 'cases-post': post } })).out.notes.join('\n');
      assert.equal(/--expect-hash [0-9a-f]{64}/.test(notes), given, notes);
    }
  });

  test('a failed session, post or check is a note, and the run goes on', async () => {
    const tiers = { draft: 'auto', post: 'auto' };
    for (const given of [{ answer: { code: 1, stdout: '', stderr: 'login expired' } }, { answer: ok, codes: { 'cases-render': 1 } }, { answer: ok, codes: { 'cases-post': 1 } }]) {
      const r = await run({ tiers, ...given });
      assert.equal(r.out.status, 'done');
      assert.equal(r.out.notes.length >= 1, true);
    }
  });

  test('off starts nothing; at postTests=off nothing is posted or proposed', async () => {
    assert.deepEqual((await run({ tiers: { draft: 'off', post: 'auto' }, answer: ok })).calls, []);
    assert.deepEqual((await run({ tiers: { draft: 'auto', post: 'off' }, answer: ok })).calls, ['cases-prepare', 'session', 'cases-render']);
  });

  test('a halt after the draft was checked proposes and posts nothing', async () => {
    for (const post of ['propose', 'auto']) {
      const r = await run({ tiers: { draft: 'auto', post }, answer: ok, halted: (where) => where === 'before-cases-post' });
      assert.equal(r.out.status, 'halted', post);
      assert.deepEqual(r.calls, ['cases-prepare', 'session', 'cases-render']);
    }
  });

  test('the cases file is handed on only when its cases are the ticket\'s', async () => {
    assert.match((await run({ tiers: { draft: 'auto', post: 'auto' }, answer: ok })).out.casesFile, /12\.md$/);
    const found = { code: 0, stdout: JSON.stringify({ ok: true, alreadyPosted: true, reason: 'the tracker has test cases' }), stderr: '' };
    assert.equal((await run({ tiers: { draft: 'auto', post: 'auto' }, answer: ok, replies: { 'cases-post': found } })).out.casesFile, undefined);
    const skipped = { code: 0, stdout: JSON.stringify({ ok: true, data: { written: [], skipped: 'waiting already' } }), stderr: '' };
    assert.equal((await run({ tiers: { draft: 'auto', post: 'propose' }, answer: ok, replies: { 'cases-propose': skipped } })).out.casesFile, undefined);
  });

  test('post-tests exit 3 is a halt', async () => {
    assert.equal((await run({ tiers: { draft: 'auto', post: 'auto' }, answer: ok, codes: { 'cases-post': 3 } })).out.status, 'halted');
  });

  test('a surprise inside the stage is a note, and keeps what the session cost', async () => {
    const dir = tmp();
    const out = await caseStage({
      ticket: '12', runId: 'run-1', runCwd: dir, cfg: [], config: 'c', tiers: { draft: 'auto', post: 'auto' }, halted: () => false, stage: () => {},
      node: async (name, file, args) => { fs.writeFileSync(args[args.indexOf('--prompt-out') + 1], 'P'); return { code: 0, stdout: JSON.stringify({ data: { status: 'draft' } }), stderr: '' }; },
      session: { capUsd: 1, exec: async () => { fs.rmSync(path.join(dir, 'qa-results'), { recursive: true }); return ok; } },
    });
    assert.deepEqual([out.status, out.ran, out.costUsd], ['done', true, 0.1]);
    assert.match(out.notes.join(), /stage failed/);
  });

  test('a link where qa-results goes is refused', () => {
    const dir = tmp();
    fs.symlinkSync(tmp(), path.join(dir, 'qa-results'));
    assert.throws(() => casesDir(dir, 'run-1'), /not a folder/);
  });
});

describe('draft-tests.js', () => {
  const cli = async (argv, deps = {}) => {
    let stdout = '';
    const code = await draftMain({ argv, env: {}, stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: () => true }, ...deps });
    return { code, stdout };
  };

  test('a tracker that cannot be asked is a failure, so nothing is drafted', async () => {
    const w = world();
    const prompt = path.join(w.dir, 'prompt.txt');
    const r = await cli(['prepare', '--ticket', w.ticket, '--prompt-out', prompt, '--config', w.config], { env: w.env, fetch: async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '{}', headers: { get: () => null } }) });
    assert.equal(r.code, 1);
    assert.equal(fs.existsSync(prompt), false);
  });

  test('a second draft of a ticket with cases waiting is not proposed, and a later case on the tracker stops a new draft', async () => {
    const w = world({ autonomy: { actions: { postTests: 'propose' } } });
    const propose = (runId) => cli(['propose', '--ticket', w.ticket, '--cases', w.cases, '--run-id', runId, '--config', w.config, '--base-url', w.mock.baseUrl], { env: w.env, fetch: w.mock.fetch });
    assert.equal(JSON.parse((await propose('run-a')).stdout).data.written.length, 2);
    assert.deepEqual(JSON.parse((await propose('run-b')).stdout).data.written, []);

    const t = world();
    await t.post(['--only', 'TC-002']);
    fs.rmSync(path.join(t.dir, '.qa-ledger'), { recursive: true, force: true });
    const prompt = path.join(t.dir, 'prompt.txt');
    const r = await cli(['prepare', '--ticket', t.ticket, '--prompt-out', prompt, '--config', t.config, '--base-url', t.mock.baseUrl], { env: t.env, fetch: t.mock.fetch });
    assert.equal(JSON.parse(r.stdout).data.status, 'posted', r.stdout);
  });

  test('the ledger alone stops a new draft, even when the tracker no longer shows the cases', async () => {
    const w = world();
    await w.post();
    w.mock.state.issues.forEach((issue, n) => { if (String(n) !== w.ticket) w.mock.state.issues.delete(n); });
    const r = await cli(['prepare', '--ticket', w.ticket, '--prompt-out', path.join(w.dir, 'p.txt'), '--config', w.config, '--base-url', w.mock.baseUrl], { env: w.env, fetch: w.mock.fetch });
    assert.equal(JSON.parse(r.stdout).data.status, 'posted', r.stdout);
  });

  test('a bad invocation is exit 2', async () => {
    for (const argv of [['nope', '--ticket', '1'], ['prepare'], ['render', '--ticket', '1']]) assert.equal((await cli(argv)).code, 2, argv.join(' '));
  });
});
