'use strict';

// The test-case stage of an unattended ticket run (docs/phase-6-design.md, "Part B"): after the budget check and before the tests. It is code around one model
// session with no tools: draft-tests.js decides whether to draft and builds the prompt, the session answers in JSON, draft-tests.js checks it, and then
// post-tests.js posts it (postTests=auto) or draft-tests.js proposes it (propose). Every failure here is a note and the suite still runs; only the kill switch
// and the session's cost or turn cap stop the run.
//
// Because it runs before the tests, nothing the project's own code does in this run can change what is posted.

const fs = require('fs');
const path = require('path');
const { buildClaudeArgs, assertSafeArgs, parseSession } = require('./headless');
const { CASES_SCHEMA } = require('./test-draft');
const { fileHash } = require('../../lib/ids');

const parseDoc = (s) => { try { const d = JSON.parse(String(s)); return d && typeof d === 'object' ? d : null; } catch { return null; } };
const why = (r, doc) => String((doc && doc.error && doc.error.message) || String(r.stderr).split('\n')[0] || `exit ${r.code}`).slice(0, 200);

// A new folder for this run's cases, under the run's results folder. A link where qa-results goes is refused: the folder is one the project can write to.
function casesDir(runCwd, runId) {
  const results = path.join(runCwd, 'qa-results');
  fs.mkdirSync(results, { recursive: true });
  if (!fs.lstatSync(results).isDirectory()) throw new Error(`${results} is not a folder`);
  const dir = path.join(results, `${runId}-cases`);
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

// -> { status: 'done' | 'halted' | 'budget', ran, costUsd, turns, notes[], casesFile?, casesState? }. `ran` says a model session was started. `casesFile` is the checked file of
// this run's cases, for the spec stage (lib/spec-stage.js), and is set only when those cases are the ticket's: not when others were found posted or waiting already.
// `casesState` is 'approved' (postTests=auto), 'waiting' (for a person) or 'not-posted'.
async function caseStage(args) {
  const out = { status: 'done', ran: false, costUsd: null, turns: null, notes: [] };
  // nothing in this stage may end the run or lose what it spent: a surprise is a note, and the tests still run
  try { await stages(args, out); } catch (e) { out.notes.push(`the test-case stage failed: ${String(e.message).split('\n')[0]}`.slice(0, 300)); }
  return out;
}

async function stages({ ticket, runId, runCwd, cfg, config, tiers, halted, node, stage, session }, out) {
  const note = (m) => out.notes.push(m);
  const stop = () => { out.status = 'halted'; return out; };
  if (tiers.draft === 'off') return out;
  if (tiers.draft === 'propose') {
    stage('cases', 0);
    note('draftTests is propose: at auto, this run would draft test cases for the ticket. No model session was started');
    return out;
  }
  const draft = 'draft-tests.js';
  if (halted('before-cases')) return stop();
  let dir;
  try { dir = casesDir(runCwd, runId); } catch (e) { note(`no test cases were drafted: ${e.message}`); return out; }
  const promptFile = path.join(dir, 'prompt.txt');
  const p = await node('cases-prepare', draft, ['prepare', '--ticket', ticket, '--prompt-out', promptFile, ...cfg]);
  const pdoc = parseDoc(p.stdout);
  if (p.code !== 0 || !pdoc || !pdoc.data) { note(`no test cases were drafted: ${why(p, pdoc)}`); return out; }
  if (pdoc.data.status !== 'draft') { note(`no test cases were drafted: ${pdoc.data.reason}`); return out; }
  for (const n of pdoc.data.notes || []) note(`test cases: ${n}`);

  if (halted('before-cases-session')) return stop();
  const args = buildClaudeArgs({ maxBudgetUsd: session.capUsd, model: session.model, schema: CASES_SCHEMA });
  assertSafeArgs(args);
  let r;
  try { r = await session.exec(args, fs.readFileSync(promptFile, 'utf8')); } catch (e) { r = { code: 1, stdout: '', stderr: e.message }; }
  stage('cases-draft', r.code);
  const s = parseSession(r.stdout);
  Object.assign(out, { ran: true, costUsd: s.costUsd, turns: s.turns });
  if (s.stop) { out.status = 'budget'; note(`the model session that drafts test cases stopped at its ${s.stop} cap`); return out; }
  if (!s.ok) { note(`the model session gave no test cases: ${s.error || why(r, null)}`.slice(0, 300)); return out; }

  const answerFile = path.join(dir, 'answer.json');
  const casesFile = path.join(dir, `${ticket}.md`);
  fs.writeFileSync(answerFile, JSON.stringify(s.drafts === undefined ? null : s.drafts), { flag: 'wx', mode: 0o600 });
  const rn = await node('cases-render', draft, ['render', '--ticket', ticket, '--answer', answerFile, '--cases-out', casesFile]);
  const rdoc = parseDoc(rn.stdout);
  if (rn.code !== 0 || !rdoc || !rdoc.data) { note(`the drafted test cases could not be checked: ${why(rn, rdoc)}`); return out; }
  if (rdoc.data.dropped) note(`${rdoc.data.dropped} drafted test case(s) were dropped (too long, the wrong shape, or unsafe text)`);
  const { count } = rdoc.data;
  if (!count) { note('no drafted test case passed the checks, so none was posted'); return out; }

  Object.assign(out, { casesFile, casesState: tiers.post === 'auto' ? 'approved' : 'not-posted' });
  if (tiers.post === 'off') { note(`${count} test case(s) were drafted to ${casesFile}; postTests is off, so none was posted`); return out; }
  if (halted('before-cases-post')) return stop();
  if (tiers.post === 'propose') {
    const pr = await node('cases-propose', draft, ['propose', '--ticket', ticket, '--cases', casesFile, '--run-id', runId, ...cfg]);
    const doc = parseDoc(pr.stdout);
    const written = doc && doc.data && doc.data.written;
    if (pr.code !== 0 || !Array.isArray(written)) note(`the test cases were not proposed: ${why(pr, doc)} (they are in ${casesFile})`);
    else if (!written.length && doc.data.skipped) { delete out.casesFile; note(`the test cases were not proposed: ${doc.data.skipped}`); }
    else { out.casesState = 'waiting'; note(`${written.length} test case(s) wait for a person: approve.js ${runId} <n> --confirm <hash>, for ${written.map((w) => `${w.n} (${w.hash})`).join(', ')}`); }
    return out;
  }
  const keys = path.join(dir, 'test-keys.json');
  // taken now, before the project's tests run: the command a person is given to finish a post refuses a file that changed since
  const hash = rdoc.data.count ? fileHash(fs.readFileSync(casesFile, 'utf8')) : '';
  const po = await node('cases-post', 'post-tests.js', ['--parent', ticket, '--cases', casesFile, '--keys-file', keys, '--only-if-none', '--run-id', runId, ...cfg]);
  const doc = parseDoc(po.stdout);
  if (po.code === 3) return stop();
  if (po.code === 0 && doc && doc.alreadyPosted) { delete out.casesFile; note(`no test cases were posted: ${doc.reason}`); }
  else if (po.code === 0 && doc) note(`${doc.total} test case(s) posted on the ticket (${doc.created} new, ${doc.linked} linked)`);
  // The command is given only when something is on the ticket: then no later run drafts, so finishing cannot mix two drafts. With nothing posted a later run
  // drafts again, and this file finished by hand after that would add its cases under the other draft's keys.
  else if (doc && doc.created + doc.deduplicated > 0) note(`not every test case was posted (${why(po, doc)}); a later run does not redraft them. To finish: node scripts/tracker/post-tests.js --expect-hash ${hash} --parent ${ticket} --cases ${casesFile} --config ${config}`);
  else note(`no test case was posted (${why(po, doc)}); a later run drafts them again, unless the tracker turns out to hold some`);
  return out;
}

module.exports = { caseStage, casesDir };
