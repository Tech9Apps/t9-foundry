'use strict';

// Phase 5, slice 2 (docs/phase-5-design.md, "Who may change the file"): the tier gate keeps a model away from the quarantine list and from the machinery that enforces
// the rules about it. The list is changed by a pull request, written only by scripts/quarantine/apply.js (run by the launcher or approve.js), never by a model's
// file tool or shell command. A model that could add a test to the list could silence the failure it was asked to look at.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classifyCommand, decide, decideFile } = require('../../hooks/lib/tier-guard');

let work;
beforeEach(() => { work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-qgate-')); });
afterEach(() => fs.rmSync(work, { recursive: true, force: true }));
const cfg = (extra = {}) => { const f = path.join(work, 'qa-config.json'); fs.writeFileSync(f, JSON.stringify({ project: { name: 'p' }, ...extra })); return f; };
const ALL_AUTO = { actions: { draftTests: 'auto', postTests: 'auto', postResults: 'auto', fileBug: 'auto', healTests: 'auto', quarantine: 'auto' } };
const gate = (command, { config = cfg({ autonomy: ALL_AUTO }) } = {}) => decide({ command, env: { CLAUDE_PROJECT_DIR: work }, configPath: config, cwd: work });

describe('the list itself', () => {
  test('a model cannot write it with a file tool, in any spelling of the path', () => {
    for (const p of ['qa-quarantine.json', './qa-quarantine.json', '/proj/qa-quarantine.json', '../qa-quarantine.json', '/proj/QA-QUARANTINE.JSON', 'sub/dir/qa-quarantine.json']) {
      const r = decideFile(p);
      assert.deepEqual([r.decision, r.code], ['deny', 'PROTECTED'], p);
    }
    assert.equal(decideFile('/proj/qa-quarantine.example.json').decision, 'allow');
    assert.equal(decideFile('/proj/docs/quarantine.md').decision, 'allow');
  });

  test('a shell command that changes it is refused, at every tier, in the spellings that change a file', () => {
    for (const c of ['rm qa-quarantine.json', 'echo "{}" > qa-quarantine.json', 'sed -i s/x/y/ qa-quarantine.json', 'cp x qa-quarantine.json', 'mv qa-quarantine.json y', 'tee qa-quarantine.json < x', 'echo x >> qa-quarantine.json', 'touch qa-quarantine.json', 'rm ./sub/qa-quarantine.json']) {
      const r = gate(c);
      assert.deepEqual([r.decision, r.code], ['deny', 'PROTECTED'], c);
    }
    for (const c of ['cat qa-quarantine.json', 'jq . qa-quarantine.json', 'git diff qa-quarantine.json', 'grep flaky qa-quarantine.json']) assert.equal(gate(c).decision, 'allow', c);
  });

  test('a list the project keeps elsewhere (triage.quarantine.file) is protected by where it is, not by its name', () => {
    const config = cfg({ autonomy: ALL_AUTO, triage: { quarantine: { file: 'config/known-flaky.json' } } });
    for (const c of ['rm config/known-flaky.json', 'echo {} > config/known-flaky.json', 'cp x ./config/known-flaky.json', `rm ${path.join(work, 'config', 'known-flaky.json')}`, 'sed -i s/a/b/ config/../config/known-flaky.json']) {
      assert.equal(gate(c, { config }).code, 'PROTECTED', c);
    }
    assert.equal(decideFile(path.join(work, 'config', 'known-flaky.json'), { configPath: config, cwd: work }).code, 'PROTECTED');
    assert.equal(decideFile(path.join(work, 'config', 'other.json'), { configPath: config, cwd: work }).decision, 'allow');
    assert.equal(gate('cat config/known-flaky.json', { config }).decision, 'allow');
  });

  test('an unreadable or odd config protects the default name and does not crash the gate', () => {
    for (const body of ['{ nope', JSON.stringify({ triage: { quarantine: { file: 42 } } }), JSON.stringify({ triage: null }), JSON.stringify({ triage: { quarantine: { file: '../../etc/passwd' } } })]) {
      const f = path.join(work, 'qa-config.json'); fs.writeFileSync(f, body);
      assert.equal(decideFile('qa-quarantine.json', { configPath: f, cwd: work }).code, 'PROTECTED', body);
      assert.equal(decideFile(path.join(work, 'src', 'a.js'), { configPath: f, cwd: work }).decision, 'allow', body);
    }
  });
});

describe('apply.js, the one writer', () => {
  test('a model\'s shell call of it is denied at every tier, even with quarantine auto', () => {
    for (const c of ['node scripts/quarantine/apply.js --branch qa/quarantine-1', 'node scripts/quarantine/apply --proposal x', 'node "$CLAUDE_PROJECT_DIR/scripts/quarantine/apply.js"', 'node ${CLAUDE_PROJECT_DIR}/scripts/quarantine/apply.js --yes', 'cd scripts/quarantine && node apply.js']) {
      const r = gate(c);
      assert.deepEqual([r.decision, r.code], ['deny', 'QUARANTINE_WRITE'], c);
    }
    assert.deepEqual(classifyCommand('node scripts/quarantine/apply.js').findings.map((f) => `${f.program}!${f.deny}`), ['quarantine-apply!quarantine-apply']);
  });

  test('the policy and the reader are not writers: running them is not a write', () => {
    for (const c of ['node scripts/quarantine/policy.js', 'cat scripts/quarantine/file.js', 'node -e "require(\'./scripts/quarantine/policy\')"']) assert.equal(gate(c).decision, 'allow', c);
  });
});

describe('the machinery that enforces these rules cannot be rewritten by a model', () => {
  const MACHINERY = ['scripts/quarantine/policy.js', 'scripts/quarantine/file.js', 'scripts/quarantine/apply.js', 'scripts/quarantine/load.js', 'scripts/explore/session.js', 'scripts/explore/run.js', 'scripts/explore/findings.js', 'scripts/explore/verdicts.js', 'hooks/lib/url-guard.js', 'hooks/explore-guard.sh', 'hooks/explore-origin.sh', 'hooks/lib/explore-guard.js', 'scripts/explore/proxy.js', 'scripts/explore/settings.js'];

  test('file tools are denied on every one of them, relative or absolute', () => {
    for (const p of MACHINERY) for (const q of [p, `/proj/${p}`, `./${p}`]) assert.deepEqual([decideFile(q).decision, decideFile(q).code], ['deny', 'PROTECTED'], q);
  });

  test('so are shell writers', () => {
    for (const p of MACHINERY) for (const c of [`rm ${p}`, `sed -i s/a/b/ ${p}`, `echo x > ${p}`, `cp x ${p}`]) assert.equal(gate(c).code, 'PROTECTED', c);
  });

  test('the harness files that were already protected still are, and ordinary project files are not', () => {
    for (const p of ['scripts/autonomy/approve.js', 'hooks/tier-guard.sh', 'hooks/lib/tier-guard.js', '.claude/settings.json']) assert.equal(decideFile(p).code, 'PROTECTED', p);
    for (const p of ['src/quarantine/policy.js', 'tests/quarantine/policy.test.js', 'docs/quarantine.md', 'scripts/other/apply.js']) assert.equal(decideFile(p).decision, 'allow', p);
  });
});

describe('publishing', () => {
  test('a raw git push or gh pr create is refused whatever the tier, and a quarantine branch has no other way out', () => {
    for (const c of ['git push origin qa/quarantine-1', 'git push --force origin main', 'gh pr create --head qa/quarantine-1 --title x --body y']) assert.equal(gate(c).decision, 'deny', c);
  });

  test('publish-heal.js stays a write under healTests (the gate is the stricter of the two: the script itself then checks the tier of the branch\'s own action)', () => {
    const r = classifyCommand('node scripts/autonomy/publish-heal.js --branch qa/quarantine-1');
    assert.deepEqual(r.findings.map((f) => f.actions), [['healTests']]);
  });
});
