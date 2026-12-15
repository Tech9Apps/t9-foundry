'use strict';

// The docs and the skills that teach a person the autonomous features cannot drift from what the schema and the code offer: every autonomy action, every new config block, every workflow
// template and every launcher kind has to be named where an engineer will look for it, and the links between the pages have to land. A wording check, deliberately plain: it catches the
// day somebody adds a seventh action or a fifth workflow and forgets the pages that explain them. It reads files only.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const schema = JSON.parse(read('qa-config.schema.json'));
const ACTIONS = Object.keys(schema.properties.autonomy.properties.actions.properties);
const TEMPLATES = fs.readdirSync(path.join(ROOT, 'templates', 'ci')).filter((f) => f.endsWith('.yml')).sort();

const AUTONOMY = read('docs/autonomy.md');
const PROD = read('docs/prod-safety.md');
const README = read('README.md');
const CLAUDE = read('CLAUDE.md');
const INIT = read('.claude/skills/init.md');
const RECONFIGURE = read('.claude/skills/reconfigure.md');
const SETUP_CI = read('.claude/skills/setup-ci.md');

// GitHub's rule for the anchor of a heading: lower case, punctuation dropped (not hyphens), spaces to hyphens
const slug = (h) => h.trim().toLowerCase().replace(/`/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const headings = (text) => [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1]);

describe('the operator\'s guide names everything the schema offers', () => {
  test('every autonomy action, by name', () => {
    assert.ok(ACTIONS.length >= 6, ACTIONS.join());
    for (const a of ACTIONS) assert.ok(AUTONOMY.includes(`\`${a}\``), `docs/autonomy.md does not name the action ${a}`);
  });
  test('and says how many there are', () => {
    const words = { five: 5, six: 6, seven: 7, eight: 8 };
    const said = [...AUTONOMY.matchAll(/\b(five|six|seven|eight) actions\b/gi)].map((m) => words[m[1].toLowerCase()]);
    assert.ok(said.length > 0 && said.every((n) => n === ACTIONS.length), `the guide counts ${JSON.stringify(said)}; the schema has ${ACTIONS.length}`);
  });
  test('the three launcher kinds that are not tickets, and the exit codes of the exploratory one', () => {
    for (const k of ['nightly', 'pr', 'explore']) assert.ok(AUTONOMY.includes(`run-autonomous.sh ${k}`), k);
    const table = AUTONOMY.slice(AUTONOMY.indexOf('The `explore` kind has no test run'));
    for (const re of [/\*\*0\*\* nothing found/, /\*\*1\*\* something was found/, /\*\*2\*\*/, /\*\*3\*\* halted/, /\*\*5\*\*/]) assert.match(table.slice(0, 700), re);
  });
  test('the three Phase 5 parts have a section each', () => {
    const h = headings(AUTONOMY).map((x) => x.toLowerCase());
    for (const part of ['quarantin', 'coverage', 'exploratory testing']) assert.ok(h.some((x) => x.includes(part)), `no heading about ${part}`);
  });
  test('the config blocks that turn the parts on: triage.quarantine, explore, and the file the policy changes', () => {
    for (const s of ['triage.quarantine', '`explore`', 'qa-quarantine.json', 'explore.storageStatePath', 'disposableData', 'findings.json']) assert.ok(AUTONOMY.includes(s), `docs/autonomy.md does not mention ${s}`);
  });
  test('the variables and secrets a workflow needs are the ones the guide and /setup-ci tell the engineer to set', () => {
    const NAMES = (text, kind) => [...text.matchAll(new RegExp(`\\b(QA_[A-Z_]+|ANTHROPIC_API_KEY)\\b`, 'g'))].map((m) => m[1]);
    for (const t of TEMPLATES) {
      const body = read(`templates/ci/${t}`);
      const vars = [...new Set([...body.matchAll(/\$\{\{\s*vars\.([A-Z_]+)\s*\}\}/g)].map((m) => m[1]))];
      for (const v of vars) {
        assert.ok(AUTONOMY.includes(v), `docs/autonomy.md does not name the variable ${v} that ${t} needs`);
        assert.ok(SETUP_CI.includes(v), `/setup-ci does not tell the engineer to set ${v}, which ${t} needs`);
      }
    }
    assert.ok(NAMES(AUTONOMY).includes('QA_PLAYWRIGHT_VERSION'));
  });
  test('what the exploratory workflow uploads is what the guide says it uploads', () => {
    const body = read('templates/ci/qa-explore.yml');
    const paths = body.slice(body.indexOf('actions/upload-artifact'), body.indexOf('retention-days')).split('\n').map((l) => l.trim()).filter((l) => /^(qa-results|\.qa-ledger)/.test(l));
    assert.ok(paths.length >= 3, paths.join());
    assert.ok(AUTONOMY.includes('audit.jsonl'), 'the guide does not mention the audit log that the workflow uploads');
    assert.ok(!/counts toward the budget|adds? up (across|over) runs/i.test(AUTONOMY.slice(AUTONOMY.indexOf('## Exploratory testing'), AUTONOMY.indexOf('## Setting it up in CI'))), 'the guide claims explore spend counts toward a budget total, which nothing sums');
  });
  test('every workflow template is named, and the exploratory one says what it must not be given', () => {
    for (const t of TEMPLATES) assert.ok(AUTONOMY.includes(t), `docs/autonomy.md does not name ${t}`);
    assert.match(AUTONOMY, /qa-explore\.yml[\s\S]{0,1500}(no tracker token|never a tracker)/i);
  });
  test('what no mock could show is listed under "Before you turn anything to `auto`"', () => {
    const at = AUTONOMY.indexOf('## Before you turn anything to `auto`');
    assert.ok(at > 0);
    const section = AUTONOMY.slice(at, AUTONOMY.indexOf('\n## ', at + 5));
    for (const s of ['stream-json', 'QA_PLAYWRIGHT_VERSION', 'origin', 'WebRTC']) assert.ok(section.includes(s), `the live checks do not mention ${s}`);
  });
});

describe('every internal link lands', () => {
  for (const [name, text, dir] of [['docs/autonomy.md', AUTONOMY, 'docs'], ['docs/prod-safety.md', PROD, 'docs'], ['README.md', README, '.'], ['CLAUDE.md', CLAUDE, '.']]) {
    test(name, () => {
      const own = new Set(headings(text).map(slug));
      for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1];
        if (/^[a-z]+:/i.test(target)) continue;
        const [file, anchor] = target.split('#');
        if (!file) { assert.ok(own.has(anchor), `${name}: no heading for #${anchor}`); continue; }
        const resolved = path.join(ROOT, dir, file);
        assert.ok(fs.existsSync(resolved), `${name}: ${file} does not exist`);
        if (anchor && file.endsWith('.md')) assert.ok(headings(fs.readFileSync(resolved, 'utf8')).map(slug).includes(anchor), `${name}: ${file} has no heading for #${anchor}`);
      }
    });
  }
});

describe('the other pages and the skills', () => {
  test('prod-safety.md explains the exploratory origin lock and what is protected', () => {
    for (const s of ['explore-guard', 'origin', 'proxy', 'qa-quarantine.json']) assert.ok(PROD.includes(s), `docs/prod-safety.md does not mention ${s}`);
  });
  test('the README and CLAUDE.md say the three parts exist (not "planned") and point at the guide', () => {
    assert.ok(!/phase-5-design\.md[^\n]*planned, not built/.test(README), 'the README still calls Phase 5 planned');
    for (const s of ['scripts/quarantine/', 'scripts/coverage/', 'scripts/explore/', 'hooks/explore-guard.sh']) assert.ok(CLAUDE.includes(s), `CLAUDE.md does not mention ${s}`);
    for (const s of ['quarantine', 'exploratory']) assert.ok(README.toLowerCase().includes(s), `the README does not mention ${s}`);
    assert.ok(README.includes('docs/autonomy.md'));
  });
  test('/reconfigure offers every action, the quarantine numbers and the explore block, and keeps the rule that one action moves to auto at a time', () => {
    const tiers = RECONFIGURE.slice(RECONFIGURE.indexOf('### 7. Autonomy tiers'), RECONFIGURE.indexOf('### 8.'));
    for (const a of ACTIONS) assert.ok(tiers.includes(`\`${a}\``), `/reconfigure's tier step does not list ${a}`);
    assert.ok(!/maxTests = [0-9]+/.test(RECONFIGURE), 'an example that sets a number loosens a default if applied verbatim');
    for (const s of ['triage.quarantine', 'explore', 'disposableData', 'storageStatePath']) assert.ok(RECONFIGURE.includes(s), `/reconfigure does not mention ${s}`);
    assert.match(RECONFIGURE, /Never move more than one action to `auto`/);
    assert.match(RECONFIGURE, /never (turn|set|write)[^\n]*interact[^\n]*(disposable|without)|interact[^\n]*never[^\n]*without[^\n]*disposableData/i);
  });
  test('/init writes none of the new blocks, and says why', () => {
    for (const s of ['triage.quarantine', '`explore`']) assert.ok(INIT.includes(s), `/init does not mention ${s}`);
    assert.match(INIT, /do NOT write an `explore` block/i);
    assert.match(INIT, /do NOT write a `triage\.quarantine` block/i);
  });
  test('/setup-ci offers every template that exists', () => {
    for (const t of TEMPLATES) assert.ok(SETUP_CI.includes(t), `/setup-ci does not offer ${t}`);
  });
});
