'use strict';

// The spec-drafting stage of an unattended ticket run (docs/phase-7-design.md): after the test-case stage and before the tests. It is code around one model session with no
// tools: draft-specs.js decides whether to draft and builds the prompt, the session answers in JSON, draft-specs.js checks it and saves what passed as a proposal. Every
// failure here is a note and the suite still runs; only the kill switch and the session's cost or turn cap stop the run.
//
// Its working files (the prompt, the answer, the checked drafts) are in a temporary folder outside the project, removed when the stage ends: a drafted file is never written
// into the working tree, where this run's tests could pick it up.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildClaudeArgs, assertSafeArgs, parseSession } = require('./headless');
const { SPECS_SCHEMA } = require('./spec-draft');

const MIN_SESSION_USD = 0.01;
const parseDoc = (s) => { try { const d = JSON.parse(String(s)); return d && typeof d === 'object' ? d : null; } catch { return null; } };
const why = (r, doc) => String((doc && doc.error && doc.error.message) || String(r.stderr).split('\n')[0] || `exit ${r.code}`).slice(0, 200);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The `specDrafting` block. Absent: off, and silent. Anything but an empty object: off, and said.
function specSettings(configFile) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return { on: false }; }
  const block = isObject(doc) ? doc.specDrafting : undefined;
  if (block === undefined) return { on: false };
  if (!isObject(block) || Object.keys(block).length) return { on: false, problem: '"specDrafting" must be an empty object ({}), so no spec is drafted' };
  return { on: true };
}

// -> { status: 'done' | 'halted' | 'budget', ran, costUsd, turns, notes[] }. `availableUsd` is what the cost cap still holds: the session is given at most half of it.
async function specStage(args) {
  const out = { status: 'done', ran: false, costUsd: null, turns: null, notes: [] };
  const settings = specSettings(args.config);
  if (settings.problem) out.notes.push(settings.problem);
  // at propose or off no session starts, as for cases; the test-case stage has already said so
  if (!settings.on || args.draftTier !== 'auto') return out;
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-specs-'));
    await stages(args, out, dir);
  } catch (e) { out.notes.push(`the spec-drafting stage failed: ${String(e.message).split('\n')[0]}`.slice(0, 300)); }
  if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { out.notes.push(`${dir} could not be removed (${e.message})`); } }
  return out;
}

async function stages({ ticket, runId, runCwd, cfg, halted, node, stage, casesFile, casesState, availableUsd, session }, out, dir) {
  const note = (m) => out.notes.push(m);
  const stop = () => { out.status = 'halted'; return out; };
  const script = 'draft-specs.js';
  if (halted('before-specs')) return stop();
  if (!casesFile) { note('no test specs were drafted: this run drafted no test cases to write them from'); return out; }
  const capUsd = Math.floor(availableUsd * 50) / 100; // half, rounded down to the cent: the bug text is left the rest
  if (!(capUsd >= MIN_SESSION_USD)) { note('no test specs were drafted: the run\'s cost cap is used up'); return out; }
  const promptFile = path.join(dir, 'prompt.txt');
  const common = ['--ticket', ticket, '--cwd', runCwd, ...cfg];
  const p = await node('specs-prepare', script, ['prepare', ...common, '--cases', casesFile, '--prompt-out', promptFile]);
  const pdoc = parseDoc(p.stdout);
  if (p.code !== 0 || !pdoc || !pdoc.data) { note(`no test specs were drafted: ${why(p, pdoc)}`); return out; }
  if (pdoc.data.status !== 'draft') { note(`no test specs were drafted: ${pdoc.data.reason}`); return out; }
  for (const n of pdoc.data.notes || []) note(`test specs: ${n}`);

  if (halted('before-specs-session')) return stop();
  const args = buildClaudeArgs({ maxBudgetUsd: capUsd, model: session.model, schema: SPECS_SCHEMA });
  assertSafeArgs(args);
  let r;
  try { r = await session.exec(args, fs.readFileSync(promptFile, 'utf8')); } catch (e) { r = { code: 1, stdout: '', stderr: e.message }; }
  stage('specs-draft', r.code);
  const s = parseSession(r.stdout);
  Object.assign(out, { ran: true, costUsd: s.costUsd, turns: s.turns });
  if (s.stop) { out.status = 'budget'; note(`the model session that drafts test specs stopped at its ${s.stop} cap`); return out; }
  if (!s.ok) { note(`the model session gave no test specs: ${s.error || why(r, null)}`.slice(0, 300)); return out; }

  const answerFile = path.join(dir, 'answer.json');
  const filesFile = path.join(dir, 'files.json');
  fs.writeFileSync(answerFile, JSON.stringify(s.drafts === undefined ? null : s.drafts), { flag: 'wx', mode: 0o600 });
  const rn = await node('specs-render', script, ['render', ...common, '--cases', casesFile, '--answer', answerFile, '--files-out', filesFile]);
  const rdoc = parseDoc(rn.stdout);
  if (rn.code !== 0 || !rdoc || !rdoc.data) { note(`the drafted specs could not be checked: ${why(rn, rdoc)}`); return out; }
  for (const d of (rdoc.data.dropped || []).slice(0, 10)) note(`a drafted test file was dropped: ${String(d).slice(0, 250)}`);
  if (!rdoc.data.specs) { note('no drafted spec passed the checks, so nothing was proposed'); return out; }

  if (halted('before-specs-propose')) return stop();
  const pr = await node('specs-propose', script, ['propose', ...common, '--files', filesFile, '--cases-state', casesState, '--run-id', runId]);
  const doc = parseDoc(pr.stdout);
  if (pr.code !== 0 || !doc || !doc.data) note(`the drafted specs were not proposed: ${why(pr, doc)}`);
  else if (doc.data.skipped) note(`the drafted specs were not proposed: ${doc.data.skipped}`);
  else note(`${rdoc.data.count} drafted test file(s) wait for a person, and nothing has run them: approve.js ${runId} specs --show, then --confirm ${doc.data.hash}`);
  return out;
}

module.exports = { specStage, specSettings };
