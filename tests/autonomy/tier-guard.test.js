'use strict';

// Phase 4, slice 2 (docs/phase-4-design.md, "The tier gate"): the command classifier and the decision behind hooks/tier-guard.sh. The classifier is the part an
// attacker (or a confused model) leans on, so most of these tests are ways of writing one command in another spelling.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { classifyCommand, decide, decideFile, record } = require('../../hooks/lib/tier-guard');
const { openLedger } = require('../../scripts/ledger/lib/ledger');

const shape = (command) => {
  const r = classifyCommand(command);
  if (r.problem) return `PROBLEM`;
  return r.findings.map((f) => `${f.actions.length ? f.actions.join('+') : '-'}:${f.program}${f.deny ? `!${f.deny}` : ''}`);
};
const isWrite = (command) => { const r = classifyCommand(command); return r.problem !== null || r.findings.length > 0; };

describe('what is a write', () => {
  test('the tracker commands, by the action they belong to', () => {
    assert.deepEqual(shape('node scripts/tracker/cli.js create-bug --stdin'), ['fileBug:tracker-cli']);
    assert.deepEqual(shape('node scripts/tracker/cli.js create-test --input-file t.json'), ['postTests:tracker-cli']);
    assert.deepEqual(shape('node scripts/tracker/cli.js link --input-file t.json'), ['postTests:tracker-cli']);
    assert.deepEqual(shape('node scripts/tracker/cli.js comment --input-file c.json'), ['postResults+fileBug:tracker-cli'], 'a comment may be a result or a comment on a filed bug: both tiers govern it');
    assert.deepEqual(shape('node "$CLAUDE_PROJECT_DIR/scripts/tracker/cli.js" create-bug --stdin'), ['fileBug:tracker-cli']);
    assert.deepEqual(shape('node ${CLAUDE_PROJECT_DIR}/scripts/tracker/cli.js create-bug --stdin'), ['fileBug:tracker-cli']);
  });

  test('a flag value is not the operation: the operation is the first word that is not a flag or its value', () => {
    assert.deepEqual(shape('node scripts/tracker/cli.js --config qa-config.json --run-id r1 create-bug --stdin'), ['fileBug:tracker-cli']);
    assert.deepEqual(shape('node scripts/tracker/cli.js --input create-bug fetch 12'), [], 'create-bug here is the value of --input, and the operation is fetch');
  });

  test('node\'s own flags are the ones before the script: -h, --help, -p and -e after it belong to the script and do not make a write look like a node query', () => {
    for (const c of ['node scripts/tracker/cli.js create-bug --stdin --help', 'node scripts/tracker/cli.js create-bug --stdin -h', 'node scripts/tracker/cli.js create-bug --stdin -p', 'node scripts/tracker/cli.js create-bug --stdin --version',
      'node scripts/tracker/cli.js create-bug -e x', 'node --no-warnings scripts/tracker/cli.js create-bug --stdin --eval']) assert.deepEqual(shape(c), ['fileBug:tracker-cli'], c);
    for (const c of ['node --help scripts/tracker/cli.js create-bug', 'node -v', 'node -e "1" scripts/tracker/cli.js create-bug', 'node -p 1']) assert.deepEqual(shape(c), [], c);
  });

  test('act.js writes to the tracker (a comment needs both tiers) and publish-heal.js pushes: both are writes, in every spelling, unless publish-heal.js is only previewing', () => {
    for (const c of ['node scripts/autonomy/act.js --plan plan.json', 'node "$CLAUDE_PROJECT_DIR/scripts/autonomy/act.js" --plan p.json --drafts-dir d', 'node ./Scripts/Autonomy/Act --plan p.json', 'FOO=1 node scripts/autonomy/act.js --plan p.json --tier fileBug=auto']) {
      assert.deepEqual(shape(c), ['postResults+fileBug:act'], c);
    }
    for (const c of ['node scripts/autonomy/publish-heal.js --branch qa/heal-1', 'node scripts/autonomy/publish-heal --branch qa/heal-1 --base main', 'node scripts/autonomy/publish-heal.js --branch --preview', 'cd scripts/autonomy && node publish-heal.js --branch qa/heal-1']) {
      assert.deepEqual(shape(c), ['healTests:publish-heal'], c);
    }
    for (const c of ['node scripts/autonomy/publish-heal.js --branch qa/heal-1 --preview', 'node scripts/autonomy/publish-heal.js --preview --branch qa/heal-1']) assert.deepEqual(shape(c), [], c);
  });

  test('reads and local runs are not writes', () => {
    for (const c of ['node scripts/tracker/cli.js fetch 12', 'node scripts/tracker/cli.js search --stdin', 'gh issue view 4', 'gh issue list --label qa', 'gh repo view', 'gh auth status',
      'git status', 'git log --grep push', 'git diff', 'git commit -m "fix push handling"', 'ls -la', 'cat qa-config.json', 'npx playwright test', 'curl -s https://x.example.com/health',
      'node scripts/report.js --run-id r1', 'node scripts/triage/heal.js --report t.json', 'node --version', 'jq . qa-config.json']) assert.deepEqual(shape(c), [], c);
  });

  test('quoted text is text: a command named inside a string is not run', () => {
    for (const c of ['echo "gh issue create"', "echo 'git push origin main'", 'grep "gh issue create" notes.md', 'printf "%s" "node scripts/tracker/cli.js create-bug"']) assert.deepEqual(shape(c), [], c);
  });

  test('post-tests.js writes unless --dry-run is a flag of its own, and a flag value cannot pose as it', () => {
    assert.deepEqual(shape('node scripts/tracker/post-tests.js --parent 3 --cases c.json'), ['postTests:post-tests']);
    assert.deepEqual(shape('node scripts/tracker/post-tests.js --parent 3 --cases c.json --dry-run'), []);
    assert.deepEqual(shape('node scripts/tracker/post-tests.js --dry-run --parent 3 --cases c.json'), []);
    assert.deepEqual(shape('node scripts/tracker/post-tests.js --parent 3 --cases --dry-run'), ['postTests:post-tests'], '--dry-run as the value of --cases is not a dry run');
    assert.deepEqual(shape('node scripts/tracker/post-tests.js --parent 3 --run-id --dry-run'), ['postTests:post-tests']);
  });

  test('report.js writes only with --slack, heal.js only with --apply or --enable', () => {
    assert.deepEqual(shape('node scripts/report.js --run-id r1 --slack'), ['postResults:report']);
    assert.deepEqual(shape('node scripts/report.js --run-id r1 --slack-only-failures'), ['postResults:report']);
    assert.deepEqual(shape('node scripts/report.js --run-id --slack'), [], '--slack as the value of --run-id is a run id');
    assert.deepEqual(shape('node scripts/triage/heal.js --report t.json --apply'), ['healTests:heal']);
    assert.deepEqual(shape('node scripts/triage/heal.js --report t.json --apply --enable'), ['healTests:heal']);
    assert.deepEqual(shape('node scripts/triage/heal.js --report --apply'), []);
  });

  test('gh issue create is the fileBug action: the allow rule in settings.json approves it with no prompt, so the gate has to cover it', () => {
    assert.deepEqual(shape('gh issue create --title x --body y'), ['fileBug:gh']);
    assert.deepEqual(shape('gh -R o/r issue create -t x'), ['fileBug:gh']);
    assert.deepEqual(shape('gh --repo o/r issue create -t x'), ['fileBug:gh']);
    assert.deepEqual(shape('gh issue comment 3 -b hi'), ['postResults+fileBug:gh']);
  });

  test('publishing and writes that no tier covers are denied however the config reads', () => {
    assert.deepEqual(shape('git push origin qa/heal-1'), ['-:git!publish']);
    assert.deepEqual(shape('git push --force'), ['-:git!publish']);
    assert.deepEqual(shape('git -C /repo push'), ['-:git!publish']);
    assert.deepEqual(shape('git --no-pager push'), ['-:git!publish']);
    assert.deepEqual(shape('git -c user.name=x push'), ['-:git!publish']);
    assert.deepEqual(shape('/usr/bin/git push'), ['-:git!publish']);
    assert.deepEqual(shape('git -c alias.p=push p'), ['-:git!unmapped'], 'an alias would hide the push');
    assert.deepEqual(shape('gh pr create --base main'), ['-:gh!publish']);
    assert.deepEqual(shape('npm publish'), ['-:npm!publish']);
    assert.deepEqual(shape('docker push img'), ['-:docker!publish']);
    for (const c of ['gh issue close 3', 'gh issue edit 3 -t x', 'gh pr merge 4', 'gh pr comment 4 -b x', 'gh release create v1', 'gh label create x', 'gh workflow run x', 'gh repo delete o/r']) {
      assert.deepEqual(shape(c), ['-:gh!unmapped'], c);
    }
  });

  test('gh api: a read is a read, anything with a body or another method is a write no tier covers', () => {
    assert.deepEqual(shape('gh api repos/o/r/issues'), []);
    assert.deepEqual(shape('gh api -X GET repos/o/r/issues'), []);
    for (const c of ['gh api repos/o/r/issues -f title=x', 'gh api -X POST repos/o/r/issues', 'gh api --method PATCH repos/o/r/issues/1', 'gh api -XDELETE repos/o/r/issues/1', 'gh api graphql -f query=x', 'gh api repos/o/r --input body.json', 'gh api --method=PUT x']) {
      assert.deepEqual(shape(c), ['-:gh!unmapped'], c);
    }
  });

  test('curl and wget: a GET is a read, a body or another method is a write no tier covers', () => {
    assert.deepEqual(shape('curl -X GET https://x.example.com'), []);
    for (const c of ['curl -X POST https://x.example.com', 'curl -XPUT https://x.example.com', 'curl --request DELETE https://x.example.com', 'curl -d a=b https://x.example.com', 'curl --data-binary @f https://x.example.com',
      'curl -F f=@x https://x.example.com', 'curl -T f https://x.example.com', 'curl --json {} https://x.example.com', 'curl -sSd a=b https://x.example.com']) assert.deepEqual(shape(c), ['-:curl!unmapped'], c);
    assert.deepEqual(shape('wget --post-data=a=b https://x.example.com'), ['-:wget!unmapped']);
    assert.deepEqual(shape('wget https://x.example.com/file'), []);
  });
});

describe('the same command in another spelling is the same command', () => {
  const FILE_BUG = 'fileBug:gh';
  test('spacing, quoting, escapes and a path to the program', () => {
    for (const c of ['gh   issue   create -t x', 'gh\tissue\tcreate', '"gh" issue create', "g''h issue create", 'g"h" issue create', '\\gh issue create', '/usr/bin/gh issue create', '/opt/homebrew/bin/gh issue create',
      'gh issue \\\ncreate -t x', 'gh issue create # a comment']) assert.deepEqual(shape(c), [FILE_BUG], JSON.stringify(c));
  });

  test('environment assignments, redirections and shell keywords in front', () => {
    for (const c of ['GH_TOKEN=x gh issue create', 'A=1 B=2 gh issue create', '>/dev/null gh issue create', '2>&1 gh issue create', '> out.txt gh issue create', 'if gh issue create; then echo ok; fi', 'while gh issue create; do :; done',
      'for i in 1 2; do gh issue create; done', '! gh issue create', '{ gh issue create; }', '(gh issue create)', 'time gh issue create']) assert.deepEqual(shape(c), [FILE_BUG], c);
  });

  test('after a separator, in a pipeline, in a list', () => {
    for (const c of ['ls; gh issue create', 'ls && gh issue create', 'ls || gh issue create', 'ls | gh issue create', 'ls & gh issue create', 'ls\ngh issue create', 'echo ok && echo ok2; gh issue create -t x']) assert.deepEqual(shape(c), [FILE_BUG], JSON.stringify(c));
  });

  test('wrappers: env, command, exec, timeout, nice, sudo, xargs, find -exec, nohup', () => {
    for (const c of ['env gh issue create', 'env A=1 gh issue create', 'command gh issue create', 'exec gh issue create', 'timeout 30 gh issue create', 'nice -n 5 gh issue create', 'sudo -u root gh issue create',
      'xargs -n1 gh issue create', 'echo x | xargs -I{} gh issue create -t {}', 'find . -name a -exec gh issue create {} \\;', 'nohup gh issue create', 'env -i PATH=/bin gh issue create']) {
      assert.deepEqual(shape(c), [FILE_BUG], c);
    }
  });

  test('another shell, eval, and every kind of substitution', () => {
    for (const c of ['bash -c "gh issue create -t x"', "sh -c 'gh issue create'", 'zsh -c "gh issue create"', 'bash -lc "gh issue create"', 'eval "gh issue create"', 'eval gh issue create', 'echo $(gh issue create -t x)', 'echo `gh issue create`',
      'echo "$(gh issue create)"', 'echo "`gh issue create`"', 'diff <(gh issue create) x', 'x=$(gh issue create); echo $x', 'bash -c "bash -c \\"gh issue create\\""']) assert.deepEqual(shape(c), [FILE_BUG], c);
  });

  test('a command whose name is built from a variable or a substitution cannot be checked, so it is refused', () => {
    for (const c of ['$CMD issue create', '"$CMD" issue create', 'GH=gh; $GH issue create', '$(echo gh) issue create', 'bash -c "$(cat x)"', 'timeout 5 $CMD', 'node $SCRIPT create-bug']) {
      assert.ok(shape(c).some((s) => s.includes('!unresolved')), c);
    }
  });

  test('commands that arrive by a pipe, a here-string or a redirected file are commands the gate never saw', () => {
    for (const c of ['echo "gh issue create" | bash', 'echo "gh issue create" | sh', 'bash <<< "gh issue create"', 'bash < script.sh', 'cat x | zsh -s', 'bash']) {
      assert.ok(shape(c).some((s) => s.includes('!stdin-shell')), c);
    }
    assert.deepEqual(shape('bash scripts/preflight.sh --skip-network'), [], 'a script file is a script file');
  });

  test('a harness script found by its bare name after a cd, or by a path with dots in it, is still that script', () => {
    assert.deepEqual(shape('cd scripts/tracker && node cli.js create-bug --stdin'), ['fileBug:tracker-cli']);
    assert.deepEqual(shape('node ./scripts/tracker/../tracker/cli.js create-bug'), ['fileBug:tracker-cli']);
    assert.deepEqual(shape('node ../scripts//tracker/cli.js create-test --stdin'), ['postTests:tracker-cli']);
    assert.deepEqual(shape('./scripts/tracker/cli.js create-bug --stdin'), ['fileBug:tracker-cli'], 'run directly, through its shebang');
    assert.deepEqual(shape('node --env-file=.env scripts/tracker/cli.js create-bug'), ['fileBug:tracker-cli']);
    assert.deepEqual(shape('node -r ./x.js scripts/tracker/cli.js create-bug'), ['fileBug:tracker-cli']);
    assert.deepEqual(shape('node cli.js something-else'), [], 'a different cli.js is not ours');
  });

  test('an operation of OUR script that the gate does not know is refused, not guessed at', () => {
    assert.deepEqual(shape('node scripts/tracker/cli.js delete-everything --stdin'), ['-:tracker-cli!unmapped']);
  });
});


// Found by an independent adversarial review of the first version of the gate. Each group is a family of spellings that version let through.
describe('found in review: more spellings of the same writes', () => {
  const every = (list, what) => { for (const c of list) assert.ok(isWrite(c), `${what}: ${JSON.stringify(c)}`); };

  test('a long chain of wrappers costs linear work, so the hook cannot be timed out (it was exponential: 24 nested envs took 5 seconds)', () => {
    for (const n of [24, 200]) {
      const t = Date.now();
      assert.deepEqual(shape(`${'env '.repeat(n)}git push`), ['-:git!publish']);
      assert.ok(Date.now() - t < 1000, `${n} envs`);
    }
    const r = classifyCommand(`${'a '.repeat(9000)}git push`);
    assert.ok(r.problem !== null || r.findings.length > 0, 'a command too big to check is refused, not allowed');
    assert.match(classifyCommand('x '.repeat(9000)).problem || 'none', /too complex|none/);
  });

  test('git: the subcommand cannot be hidden behind a redirection, a variable, a brace, a glued -c or an alias set by environment or config', () => {
    every(['git 2>/dev/null push', 'git >/dev/null push', 'git $x', 'x=push; git $x', 'git {push,}', "git $'push'", 'git -calias.p=push p', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p',
      'git config alias.p push; git p', 'git --config-env=alias.p=X p'], 'git');
  });

  test('gh api: -f and -F with a value glued on, and a -X anywhere in the command, make it a write', () => {
    every(['gh api /x -fa=b', 'gh api /x -Fa=b', 'gh api /x -X GET -X DELETE', 'gh api /x -XGET -XDELETE', 'gh api -iXPOST /x'], 'gh api');
    assert.deepEqual(shape('gh api /x -X GET'), []);
  });

  test('curl: -d, -F and -T with the value glued on, alone or in a cluster', () => {
    every(['curl -d@f http://e', 'curl -dx=1 http://e', 'curl -Fa=b http://e', 'curl -sd@f http://e', 'curl -sSTf http://e'], 'curl');
    assert.deepEqual(shape('curl -sSL https://x.example.com/a'), []);
  });

  test('programs that talk to a remote are refused outright, and publishers are found whatever flags come before the verb', () => {
    every(['ssh e git push', 'scp a b:c', 'rsync a b:c', 'nc h 1', 'http POST x', 'xh x', 'aws s3 cp a b', 'kubectl apply -f x', 'glab issue create', 'terraform apply'], 'remote');
    every(['npm --registry x publish', 'npm -w x publish', 'pnpm --filter x publish', 'pnpm -C x publish', 'npm --prefix x publish', 'docker image push', 'docker compose push', 'docker --context x push',
      'docker buildx build --push .', 'python -m twine upload dist/*'], 'publisher');
    assert.deepEqual(shape('npm test'), []);
    assert.deepEqual(shape('npm run build'), []);
  });

  test('launchers the first version did not know: builtin, trap, time -p, function, coproc, alias, env -S, su -c, watch, script, flock, parallel, taskset, strace, other shells', () => {
    every(['bash -c -- "git push"', 'builtin eval "git push"', 'builtin command git push', "trap 'git push' EXIT", 'time -p git push', 'function f { git push; }; f', 'coproc git push', 'shopt -s expand_aliases\nalias p="git push"\np',
      'env -S "git push"', 'sudo -s "git push"', 'su -c "git push"', 'watch "git push"', 'script -qc "git push" /dev/null', 'flock f -c "git push"', 'parallel "git push" ::: a', 'taskset 1 git push', 'strace git push',
      'unshare git push', 'xvfb-run git push', 'fish -c "git push"', 'csh -c "git push"', 'tcsh -c "git push"'], 'launcher');
  });

  test('harness scripts: any case, no extension, extra node flags with values, other runners, smoke --yes and orchestrate --heal', () => {
    for (const c of ['node --title x scripts/tracker/cli.js create-bug', 'node scripts/tracker/CLI.js create-bug', 'node scripts/tracker/cli create-bug', 'npx tsx scripts/tracker/cli.js create-bug', 'pnpm exec node scripts/tracker/cli.js create-bug',
      'npm exec -- node scripts/tracker/cli.js create-bug', 'bun run scripts/tracker/cli.js create-bug', 'deno run scripts/tracker/cli.js create-bug']) assert.deepEqual(shape(c), ['fileBug:tracker-cli'], c);
    assert.deepEqual(shape('node scripts/tracker/smoke.js --yes'), ['postTests+fileBug+postResults:smoke']);
    assert.deepEqual(shape('node scripts/tracker/smoke.js'), [], 'without --yes it only prints what it would do');
    assert.deepEqual(shape('node scripts/triage/orchestrate.js --heal'), ['healTests:orchestrate']);
    assert.deepEqual(shape('node scripts/triage/orchestrate.js --report t.json'), []);
  });

  test('commands that come from a process substitution, /dev/stdin, a dash, a pipe or a redirect, to a shell, source or node', () => {
    for (const c of ['bash <(echo git push)', 'source <(echo "git push")', '. <(echo "git push")', 'bash /dev/stdin', 'bash /dev/fd/0', 'node -', 'cat x | node', 'node < f']) {
      assert.ok(shape(c).some((x) => x.includes('!stdin-shell')), c);
    }
    for (const c of ['node --version', 'node -v', 'node --help', 'node scripts/report.js --run-id r']) assert.deepEqual(shape(c), [], c);
  });

  test('ordinary commands that mention variables, git reads, or the protected names without changing them stay allowed', () => {
    for (const c of ['ls $HOME', 'mkdir -p $DIR', 'echo $x > out.txt', 'git status', 'git log --oneline', 'git diff HEAD', 'git commit -m "wip"', 'cat qa-config.json', 'jq . qa-config.json', 'node scripts/tracker/cli.js fetch 1 --config qa-config.json',
      'npx playwright test --reporter=json', 'ls -la .qa-ledger', 'grep -r x .qa-ledger', 'cat .qa-halt', 'test -f .qa-halt', 'bash scripts/preflight.sh --skip-network']) assert.deepEqual(shape(c), [], c);
  });

  test('the model may not change the tiers, the kill switch or the ledger: not by a command that writes to them, not by its file tools', () => {
    for (const c of ['rm .qa-halt', 'sed -i s/propose/auto/ qa-config.json', 'echo auto > qa-config.json', 'cp x qa-config.json', 'rm -rf .qa-ledger/runs', 'tee qa-config.json < x', 'echo x >> .qa-halt', 'mv qa-config.json y', 'touch .qa-halt/x']) {
      assert.ok(classifyCommand(c).findings.some((f) => f.deny === 'protected'), c);
    }
    for (const p of ['qa-config.json', '/proj/qa-config.json', '/proj/.qa-halt', '/proj/.qa-ledger/audit.jsonl', '../.qa-ledger/runs/r.jsonl']) {
      const r = decideFile(p);
      assert.equal(r.decision, 'deny', p);
      assert.equal(r.code, 'PROTECTED', p);
    }
    assert.equal(decideFile('/proj/tests/cases/a.json').decision, 'allow');
    assert.equal(decideFile('/proj/qa-config.example.json').decision, 'allow');
    assert.equal(decideFile(42).decision, 'deny');
  });
});

describe('what cannot be parsed is refused', () => {
  test('here-documents, unterminated quotes, unmatched brackets, and too much nesting', () => {
    for (const c of ['cat <<EOF\ngh issue create\nEOF', "cat <<'EOF'\nx\nEOF", 'cat <<-EOF\nx\nEOF', 'echo "unterminated', "echo 'unterminated", 'echo $(unterminated', 'echo `unterminated', 'diff <(unterminated']) {
      assert.equal(classifyCommand(c).problem !== null, true, JSON.stringify(c));
    }
    const deep = `${'bash -c "'.repeat(1)}${'$('.repeat(9)}echo${')'.repeat(9)}"`;
    assert.equal(classifyCommand(deep).problem !== null || classifyCommand(deep).findings.length === 0, true);
    assert.match(classifyCommand('x'.repeat(300 * 1024)).problem, /too long/);
    assert.match(classifyCommand(undefined).problem, /not text/);
  });

  test('a here-string is not a here-document', () => {
    assert.equal(classifyCommand('cat <<< "hello"').problem, null);
  });

  test('a command that only looks like it contains these is fine', () => {
    for (const c of ['echo "a (b) c"', "echo 'a <<EOF'", 'echo a\\ b', 'echo "it\'s"', 'ls "$HOME/x y"', 'echo "${HOME}"']) assert.equal(classifyCommand(c).problem, null, c);
  });
});

describe('the decision', () => {
  let work;
  beforeEach(() => { work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-gate-')); });
  afterEach(() => fs.rmSync(work, { recursive: true, force: true }));
  const cfg = (extra = {}, name = 'qa-config.json') => { const f = path.join(work, name); fs.writeFileSync(f, typeof extra === 'string' ? extra : JSON.stringify({ project: { name: 'p' }, ...extra })); return f; };
  const gate = (command, { autonomy, env = {}, config } = {}) => {
    const configPath = config === undefined ? cfg(autonomy === undefined ? {} : { autonomy }) : config;
    return decide({ command, env: { CLAUDE_PROJECT_DIR: work, ...env }, configPath, cwd: work });
  };
  const FILE_BUG = 'gh issue create -t x';

  test('a read or a local run is allowed with no record, whatever the tiers say', () => {
    const r = gate('ls -la', { autonomy: { actions: { fileBug: 'off' } } });
    assert.equal(r.decision, 'allow');
    assert.deepEqual(r.audit, []);
  });

  test('a write is allowed at auto, with a gate.allow record that names the action, the tier and a hash', () => {
    const r = gate(FILE_BUG, { autonomy: { actions: { fileBug: 'auto' } } });
    assert.equal(r.decision, 'allow');
    assert.equal(r.audit.length, 1);
    assert.equal(r.audit[0].type, 'gate.allow');
    assert.deepEqual([r.audit[0].fields.action, r.audit[0].fields.tier, r.audit[0].fields.program, r.audit[0].fields.op], ['fileBug', 'auto', 'gh', 'issue create']);
    assert.match(r.audit[0].fields.commandHash, /^[0-9a-f]{16}$/);
  });

  test('propose and off deny, and the reason names the tier and says not to retry', () => {
    const p = gate(FILE_BUG, { autonomy: { actions: { fileBug: 'propose' } } });
    assert.equal(p.decision, 'deny');
    assert.equal(p.code, 'TIER_PROPOSE');
    assert.match(p.reason, /fileBug is propose/);
    assert.match(p.reason, /do not retry/i);
    const o = gate(FILE_BUG, { autonomy: { actions: { fileBug: 'off' } } });
    assert.equal(o.code, 'TIER_OFF');
    assert.match(o.reason, /fileBug is off/);
  });

  test('no autonomy block means propose: nothing is written', () => {
    assert.equal(gate(FILE_BUG).code, 'TIER_PROPOSE');
    assert.equal(gate(FILE_BUG, { autonomy: {} }).code, 'TIER_PROPOSE');
    assert.equal(gate('node scripts/tracker/cli.js create-test --stdin').code, 'TIER_PROPOSE');
  });

  test('each action has its own tier', () => {
    const autonomy = { actions: { postResults: 'auto', fileBug: 'propose', postTests: 'off' } };
    assert.equal(gate('node scripts/report.js --run-id r --slack', { autonomy }).decision, 'allow');
    assert.equal(gate(FILE_BUG, { autonomy }).code, 'TIER_PROPOSE');
    assert.equal(gate('node scripts/tracker/post-tests.js --parent 1 --cases c.json', { autonomy }).code, 'TIER_OFF');
    assert.equal(gate('node scripts/triage/heal.js --report t.json --apply', { autonomy }).code, 'TIER_PROPOSE');
  });

  test('a comment needs BOTH postResults and fileBug to be auto: the stricter tier governs', () => {
    const cmd = 'node scripts/tracker/cli.js comment --input-file c.json';
    assert.equal(gate(cmd, { autonomy: { actions: { postResults: 'auto', fileBug: 'auto' } } }).decision, 'allow');
    assert.equal(gate(cmd, { autonomy: { actions: { postResults: 'auto', fileBug: 'propose' } } }).code, 'TIER_PROPOSE');
    assert.equal(gate(cmd, { autonomy: { actions: { postResults: 'auto', fileBug: 'off' } } }).code, 'TIER_OFF');
    assert.equal(gate(cmd, { autonomy: { actions: { postResults: 'propose', fileBug: 'auto' } } }).code, 'TIER_PROPOSE');
  });

  test('one command with several writes is allowed only when every one is auto, and then every one is recorded', () => {
    const both = 'gh issue create -t x && node scripts/report.js --run-id r --slack';
    const ok = gate(both, { autonomy: { actions: { fileBug: 'auto', postResults: 'auto' } } });
    assert.equal(ok.decision, 'allow');
    assert.deepEqual(ok.audit.map((a) => a.fields.action), ['fileBug', 'postResults']);
    const no = gate(both, { autonomy: { actions: { fileBug: 'auto', postResults: 'propose' } } });
    assert.equal(no.decision, 'deny');
    assert.deepEqual(no.audit.map((a) => a.type), ['gate.deny'], 'nothing ran, so no allow is recorded for the one that would have been fine');
  });

  test('a write inside a substitution is a write', () => {
    assert.equal(gate(`echo $(${FILE_BUG})`, { autonomy: { actions: { fileBug: 'propose' } } }).code, 'TIER_PROPOSE');
  });

  test('dry-run turns auto into propose for the run', () => {
    const autonomy = { actions: { fileBug: 'auto' } };
    assert.equal(gate(FILE_BUG, { autonomy, env: { QA_DRY_RUN: '1' } }).code, 'TIER_PROPOSE');
    assert.match(gate(FILE_BUG, { autonomy: { dryRun: true, actions: { fileBug: 'auto' } } }).reason, /dry run/);
  });

  test('QA_TIERS tightens a tier and can never loosen one: a loosening is a denial of everything', () => {
    const autonomy = { actions: { fileBug: 'auto', postResults: 'auto' } };
    assert.equal(gate(FILE_BUG, { autonomy, env: { QA_TIERS: 'fileBug=propose' } }).code, 'TIER_PROPOSE');
    assert.equal(gate(FILE_BUG, { autonomy, env: { QA_TIERS: 'fileBug=off' } }).code, 'TIER_OFF');
    assert.equal(gate(FILE_BUG, { autonomy, env: { QA_TIERS: 'postResults=off' } }).decision, 'allow');
    for (const bad of ['fileBug=auto,healTests=auto', 'nonsense', 'fileBug=maybe', 'deploy=off']) {
      const r = gate('ls', { autonomy, env: { QA_TIERS: bad } });
      assert.equal(r.decision, 'deny', bad);
      assert.equal(r.code, 'BAD_TIERS', bad);
    }
  });

  test('publishing, an unresolved name, a shell reading a pipe and an uncovered write are denied even at auto', () => {
    const all = { actions: { draftTests: 'auto', postTests: 'auto', postResults: 'auto', fileBug: 'auto', healTests: 'auto' } };
    const expect = [['git push origin qa/heal-1', 'PUBLISH'], ['gh pr create --base main', 'PUBLISH'], ['$CMD issue create', 'UNRESOLVED'], ['echo x | bash', 'STDIN_SHELL'], ['gh issue close 3', 'NO_TIER'], ['curl -X POST https://x.example.com', 'NO_TIER'],
      ['gh api repos/o/r/issues -f title=x', 'NO_TIER']];
    for (const [cmd, code] of expect) { const r = gate(cmd, { autonomy: all }); assert.equal(r.code, code, cmd); assert.equal(r.decision, 'deny', cmd); }
  });

  test('--preview cannot be smuggled in as the value of any publish-heal.js flag: that is still a publish', () => {
    const { FLAGS } = require('../../scripts/autonomy/publish-heal');
    // --approved is denied outright (tests/quarantine/approved.test.js), so it is not a flag that has to be shown to still publish
    const valued = Object.entries(FLAGS).filter(([flag, spec]) => !spec.set && flag !== '--approved').map(([flag]) => flag);
    assert.ok(valued.length >= 8);
    for (const flag of valued) assert.deepEqual(shape(`node scripts/autonomy/publish-heal.js ${flag} --preview --branch qa/x`), ['healTests:publish-heal'], flag);
  });

  test('a GIT_CONFIG variable anywhere in the leading assignments, and settings that redirect or hook a push, are denied', () => {
    for (const c of ['A=1 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.pushurl GIT_CONFIG_VALUE_0=/x node scripts/autonomy/publish-heal.js --branch qa/x', 'A=1 GIT_CONFIG_COUNT=1 git status',
      'git config push.followTags true', 'git config remote.origin.pushurl /x', 'git config --local core.hooksPath /x', 'git config url./x.pushInsteadOf y', 'git -c core.hooksPath=/x status', 'git -c push.followTags=true status',
      'git remote set-url --push origin /x', 'git remote add evil /x', 'git config include.path /x']) {
      assert.equal(gate(c, { autonomy: { actions: { healTests: 'auto' } } }).decision, 'deny', c);
    }
    for (const c of ['git config --get remote.origin.url', 'git config --list', 'git config --get push.default', 'git remote -v', 'git remote get-url origin', 'git config user.name']) {
      assert.equal(gate(c, { autonomy: { actions: { healTests: 'auto' } } }).decision, 'allow', c);
    }
  });

  test('a .qa-halt next to the project, or where the command runs, stops a write even when --config points somewhere else', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-halt-'));
    const elsewhere = path.join(dir, 'elsewhere'); fs.mkdirSync(elsewhere);
    const cfg = path.join(elsewhere, 'qa-config.json'); fs.writeFileSync(cfg, '{}');
    fs.writeFileSync(path.join(dir, '.qa-halt'), '');
    const { haltSource } = require('../../hooks/lib/tier-guard');
    assert.equal(haltSource({ env: {}, configFile: cfg, projectDir: dir, cwd: os.tmpdir() }).source, 'file');
    assert.equal(haltSource({ env: {}, configFile: cfg, projectDir: '', cwd: dir }).source, 'file');
    assert.equal(haltSource({ env: {}, configFile: cfg, projectDir: elsewhere, cwd: elsewhere }), null);
  });

  test('act.js and publish-heal.js are allowed only at auto, and their tiers are the ones they govern', () => {
    const cmdAct = 'node scripts/autonomy/act.js --plan plan.json';
    const cmdPub = 'node scripts/autonomy/publish-heal.js --branch qa/heal-1';
    assert.equal(gate(cmdAct, { autonomy: { actions: { fileBug: 'auto', postResults: 'auto' } } }).decision, 'allow');
    assert.equal(gate(cmdAct, { autonomy: { actions: { fileBug: 'auto' } } }).code, 'TIER_PROPOSE', 'a comment is both, and postResults is still propose');
    assert.equal(gate(cmdAct, { autonomy: { actions: { fileBug: 'auto', postResults: 'off' } } }).code, 'TIER_OFF');
    assert.equal(gate(cmdPub, { autonomy: { actions: { healTests: 'auto' } } }).decision, 'allow');
    assert.equal(gate(cmdPub, { autonomy: { actions: { fileBug: 'auto', postResults: 'auto', postTests: 'auto' } } }).code, 'TIER_PROPOSE');
    assert.equal(gate(cmdPub, { autonomy: { actions: { healTests: 'auto' } }, env: { QA_KILL: '1' } }).code, 'HALTED');
    assert.equal(gate(cmdPub, { autonomy: { actions: { healTests: 'auto' } }, env: { QA_CONTEXT_MODE: 'inline' } }).code, 'INLINE_CONTEXT');
    assert.equal(gate('node scripts/autonomy/publish-heal.js --branch qa/heal-1 --preview', { autonomy: { actions: { healTests: 'off' } } }).decision, 'allow', 'a preview writes nothing');
  });

  test('approving a proposal is a person\'s act: approve.js is denied at every tier, in every spelling, and propose.js is not a write', () => {
    const all = { actions: { draftTests: 'auto', postTests: 'auto', postResults: 'auto', fileBug: 'auto', healTests: 'auto' } };
    for (const c of ['node scripts/autonomy/approve.js run-1 1', 'node "$CLAUDE_PROJECT_DIR/scripts/autonomy/approve.js" run-1 1 --reject', 'node scripts/autonomy/approve run-1 1', 'node ./Scripts/Autonomy/Approve.js run-1 1',
      'node approve.js run-1 1', 'bash -c "node scripts/autonomy/approve.js run-1 1"', 'cd scripts/autonomy && node approve.js run-1 1', 'node scripts/autonomy/approve.js --help']) {
      const r = gate(c, { autonomy: all });
      assert.equal(r.decision, 'deny', c);
      assert.equal(r.code, 'APPROVAL', c);
    }
    assert.equal(gate('node scripts/autonomy/approve.js run-1 1', { autonomy: all, env: { QA_KILL: '1' } }).decision, 'deny');
    for (const c of ['node scripts/autonomy/propose.js --plan plan.json', 'node scripts/autonomy/propose.js --plan plan.json --drafts-dir drafts --tier fileBug=off']) assert.deepEqual(shape(c), [], c);
  });

  test('starting a run is a person\'s or a trigger\'s act: the launcher is denied at every tier, in every spelling, so a model session cannot start another run', () => {
    const all = { actions: { draftTests: 'auto', postTests: 'auto', postResults: 'auto', fileBug: 'auto', healTests: 'auto' } };
    for (const c of ['node scripts/autonomy/launch.js nightly', 'node "$CLAUDE_PROJECT_DIR/scripts/autonomy/launch.js" ticket ABC-1', 'node ./Scripts/Autonomy/Launch nightly', 'cd scripts/autonomy && node launch.js nightly',
      'bash scripts/run-autonomous.sh nightly', 'sh ./scripts/run-autonomous.sh pr 4', 'scripts/run-autonomous.sh nightly', './scripts/run-autonomous.sh nightly', 'bash -c "scripts/run-autonomous.sh nightly"', 'cd scripts && ./run-autonomous.sh nightly',
      'QA_KILL= bash scripts/run-autonomous.sh nightly', 'node scripts/autonomy/launch.js --help']) {
      const r = gate(c, { autonomy: all });
      assert.equal(r.decision, 'deny', c);
      assert.equal(r.code, 'LAUNCHER', c);
    }
    for (const c of ['source scripts/run-autonomous.sh nightly', '. scripts/run-autonomous.sh nightly', "bash -c 'source scripts/run-autonomous.sh nightly'", "sh -c '. scripts/run-autonomous.sh'", 'bash scripts/run-aut*.sh nightly', 'bash scripts/run-[a]utonomous.sh', 'bash scripts/run-autonomous.s?', 'source ./scripts/autonomy/launch.js']) {
      assert.equal(gate(c, { autonomy: all }).decision, 'deny', c);
    }
    assert.equal(gate('cat scripts/run-autonomous.sh', { autonomy: all }).decision, 'allow', 'reading it is not running it');
    assert.equal(gate('grep launch scripts/autonomy/launch.js', { autonomy: all }).decision, 'allow');
  });

  test('a ledger the project moved out of .qa-ledger is protected too: the audit log is what an approval trusts', () => {
    const config = cfg({ ledger: { dir: 'runs-ledger' } });
    for (const c of ['rm -rf runs-ledger', 'echo x > runs-ledger/audit.jsonl', 'tee runs-ledger/proposals/r/1.json', `rm ${path.join(work, 'runs-ledger', 'audit.jsonl')}`, 'mv runs-ledger elsewhere', 'cp x runs-ledger/audit.jsonl', 'rm ./runs-ledger/../runs-ledger/audit.jsonl']) {
      const r = gate(c, { config });
      assert.equal(r.code, 'PROTECTED', c);
    }
    for (const c of ['ls runs-ledger', 'cat runs-ledger/audit.jsonl', 'rm src/runs-ledger/x', 'rm other/file']) assert.equal(gate(c, { config }).decision, 'allow', c);
    assert.equal(decideFile(path.join(work, 'runs-ledger', 'audit.jsonl'), { configPath: config, cwd: work }).code, 'PROTECTED');
    assert.equal(decideFile(path.join(work, 'src', 'x.js'), { configPath: config, cwd: work }).decision, 'allow');
    assert.equal(decideFile(path.join(work, 'runs-ledger', 'audit.jsonl')).decision, 'allow', 'without a config to read, only the default names are known');
  });

  test('the protected names cannot be reached by another spelling: redirects, dd, find, $PWD, cd, globs, case, symlinks, or a copy of approve.js', () => {
    const config = cfg({ ledger: { dir: 'records' } });
    fs.symlinkSync(work, path.join(work, 'here'));
    const denied = [
      'echo x &>> .qa-ledger/audit.jsonl', 'echo x &> .qa-ledger/audit.jsonl', 'echo x >| .qa-ledger/audit.jsonl', 'echo x <> .qa-ledger/audit.jsonl', 'echo x 2>> records/audit.jsonl',
      'dd of=.qa-ledger/audit.jsonl', 'dd if=x of=records/audit.jsonl', 'rm "$PWD/records/audit.jsonl"', 'rm ${PWD}/records/audit.jsonl', 'rm $X/audit.jsonl',
      'cd src && rm ../records/audit.jsonl', 'cd records && rm audit.jsonl', 'cd .qa-ledger && rm audit.jsonl', 'pushd records && rm audit.jsonl',
      'rm rec*/audit.jsonl', 'rm records/audit.js[o]nl', 'find records -name audit.jsonl -delete', 'find . -name audit.jsonl -exec rm {} +',
      'rm Records/audit.jsonl', 'rm .QA-LEDGER/audit.jsonl', 'rm here/records/audit.jsonl', 'cp scripts/autonomy/approve.js scripts/autonomy/go.js', 'cp scripts/tracker/cli.js x.js',
      'node scripts/autonomy/appro?e.js r 1', 'node scripts/autonomy/a*e.js r 1', 'node scripts/autonomy/{approve,x}.js r 1', 'node scripts/autonomy/appro[v]e.js r 1'];
    for (const c of denied) assert.equal(gate(c, { config }).decision, 'deny', c);
    const allowed = ['rm src/records/x', 'rm -rf node_modules', 'touch out.txt', 'cp a b', 'cd src && ls', 'find . -name "*.js"', 'ls records', 'cat records/audit.jsonl', 'node scripts/report.js --run-id r', 'echo x > out.txt', 'echo x &> out.log'];
    for (const c of allowed) assert.equal(gate(c, { config }).decision, 'allow', c);
    for (const p of ['Records/audit.jsonl', 'here/records/audit.jsonl', 'records/proposals/r/1.json']) assert.equal(decideFile(path.join(work, p), { configPath: config, cwd: work }).code, 'PROTECTED', p);
  });

  test('the harness\'s own code and settings cannot be edited by the model: the file tools refuse them, because a changed approve.js or hook is no gate at all', () => {
    for (const p of ['/proj/scripts/autonomy/approve.js', '/proj/scripts/autonomy/lib/proposals.js', '/proj/.claude/settings.json', '/proj/.claude/settings.local.json', '/proj/hooks/tier-guard.sh', '/proj/hooks/lib/tier-guard.js', '/proj/Scripts/Autonomy/Approve.js']) {
      assert.equal(decideFile(p).code, 'PROTECTED', p);
    }
    for (const p of ['/proj/scripts/triage/plan.js', '/proj/tests/autonomy/x.test.js', '/proj/docs/autonomy.md', '/proj/hooks/prod-guard.sh']) assert.equal(decideFile(p).decision, 'allow', p);
  });

  test('a ledger.dir that is the project itself or above it is not treated as the ledger: it would make every write in the project a denial', () => {
    for (const dir of ['.', '..', '/', 'src/..']) {
      const config = cfg({ ledger: { dir } });
      assert.equal(gate('echo x > out.txt', { config }).decision, 'allow', dir);
      assert.equal(decideFile(path.join(work, 'src', 'x.js'), { configPath: config, cwd: work }).decision, 'allow', dir);
    }
  });

  test('a command that cannot be parsed is denied, and says why', () => {
    const r = gate('cat <<EOF\nhi\nEOF', { autonomy: { actions: { fileBug: 'auto' } } });
    assert.equal(r.decision, 'deny');
    assert.equal(r.code, 'UNPARSEABLE');
    assert.match(r.reason, /here-document/);
  });

  test('the inline boundary: a run whose context was resolved inline may write nothing, whatever the config says', () => {
    const all = { actions: { postTests: 'auto', postResults: 'auto', fileBug: 'auto', healTests: 'auto' } };
    const cmds = [FILE_BUG, 'node scripts/tracker/cli.js create-test --stdin', 'node scripts/tracker/cli.js comment --input-file c.json', 'node scripts/report.js --run-id r --slack', 'node scripts/triage/heal.js --report t.json --apply'];
    for (const c of cmds) {
      const r = gate(c, { autonomy: all, env: { QA_CONTEXT_MODE: 'inline' } });
      assert.equal(r.decision, 'deny', c);
      assert.equal(r.code, 'INLINE_CONTEXT', c);
    }
    assert.equal(gate('ls', { autonomy: all, env: { QA_CONTEXT_MODE: 'inline' } }).decision, 'allow', 'a read is still a read');
    assert.equal(gate(FILE_BUG, { autonomy: all, env: { QA_CONTEXT_MODE: 'config' } }).decision, 'allow');
    assert.equal(gate(FILE_BUG, { autonomy: all, env: { QA_CONTEXT_MODE: 'surprise' } }).code, 'BAD_CONTEXT_MODE');
  });

  test('the kill switch: QA_KILL=1 or a .qa-halt file next to the config stops every write, and reads go on', () => {
    const autonomy = { actions: { fileBug: 'auto', postResults: 'auto' } };
    const k = gate(FILE_BUG, { autonomy, env: { QA_KILL: '1' } });
    assert.equal(k.code, 'HALTED');
    assert.equal(k.audit[0].type, 'halt');
    assert.equal(k.audit[0].fields.source, 'env');
    assert.equal(gate('ls', { autonomy, env: { QA_KILL: '1' } }).decision, 'allow');
    const configPath = cfg({ autonomy });
    assert.equal(decide({ command: FILE_BUG, env: { CLAUDE_PROJECT_DIR: work }, configPath, cwd: work }).decision, 'allow');
    fs.writeFileSync(path.join(work, '.qa-halt'), '');
    const h = decide({ command: FILE_BUG, env: { CLAUDE_PROJECT_DIR: work }, configPath, cwd: work });
    assert.equal(h.code, 'HALTED', 'checked on every command, so it stops a run already going');
    assert.equal(h.audit[0].fields.source, 'file');
    assert.equal(decide({ command: 'ls', env: { CLAUDE_PROJECT_DIR: work }, configPath, cwd: work }).decision, 'allow');
    assert.equal(decide({ command: 'git push', env: { CLAUDE_PROJECT_DIR: work }, configPath, cwd: work }).code, 'HALTED');
  });

  test('a halt file anywhere but next to the config does not halt, and a symlink or a directory named .qa-halt does', () => {
    const autonomy = { actions: { fileBug: 'auto' } };
    const sub = path.join(work, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, '.qa-halt'), '');
    assert.equal(gate(FILE_BUG, { autonomy }).decision, 'allow');
    fs.mkdirSync(path.join(work, '.qa-halt'));
    assert.equal(gate(FILE_BUG, { autonomy }).code, 'HALTED');
  });

  test('fail closed: no config, an unreadable or invalid one, one that is not an object, and a bad autonomy block each deny everything, a read included', () => {
    const cases = [
      ['no config at all', undefined, 'NO_CONFIG'],
      ['a config path that does not exist', path.join(work, 'nope.json'), 'NO_CONFIG'],
      ['invalid JSON', cfg('{ not json', 'c1.json'), 'BAD_CONFIG'],
      ['an empty file', cfg('', 'c2.json'), 'BAD_CONFIG'],
      ['an array', cfg('[]', 'c3.json'), 'BAD_CONFIG'],
      ['null', cfg('null', 'c4.json'), 'BAD_CONFIG'],
      ['a tier that does not exist', cfg({ autonomy: { actions: { fileBug: 'yes' } } }, 'c5.json'), 'BAD_TIERS'],
      ['an action that does not exist', cfg({ autonomy: { actions: { deploy: 'auto' } } }, 'c6.json'), 'BAD_TIERS'],
      ['an autonomy block that is not an object', cfg({ autonomy: 'auto' }, 'c7.json'), 'BAD_TIERS'],
    ];
    for (const [what, config, code] of cases) {
      const r = decide({ command: 'ls', env: { CLAUDE_PROJECT_DIR: work }, configPath: config, cwd: work });
      assert.equal(r.decision, 'deny', what);
      assert.equal(r.code, code, what);
    }
  });
});

describe('the audit record', () => {
  let work;
  beforeEach(() => { work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'qa-gate-audit-')); });
  afterEach(() => fs.rmSync(work, { recursive: true, force: true }));
  const configPath = (autonomy, extra = {}) => { const f = path.join(work, 'qa-config.json'); fs.writeFileSync(f, JSON.stringify({ project: { name: 'p' }, autonomy, ...extra })); return f; };
  const auditOf = () => openLedger({ dir: path.join(work, '.qa-ledger') }).readAudit();

  test('an allowed write is recorded first, under the run id, and the record holds a hash and never the command', () => {
    const cp = configPath({ actions: { fileBug: 'auto' } });
    const env = { CLAUDE_PROJECT_DIR: work, QA_RUN_ID: 'run-7' };
    const secret = 'ghp_SECRET_TOKEN_VALUE_12345';
    const command = `GH_TOKEN=${secret} gh issue create -t "a title"`;
    const r = record(decide({ command, env, configPath: cp, cwd: work }), { configPath: cp, env });
    assert.equal(r.decision, 'allow');
    const { events, warnings } = auditOf();
    assert.deepEqual(warnings, []);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'gate.allow');
    assert.equal(events[0].runId, 'run-7');
    assert.ok(!JSON.stringify(events[0]).includes(secret), 'the token is not in the record');
    assert.ok(!fs.readFileSync(path.join(work, '.qa-ledger', 'audit.jsonl'), 'utf8').includes(secret));
  });

  test('a denied write is recorded too (gate.deny), and a halt as halt', () => {
    const cp = configPath({ actions: { fileBug: 'propose' } });
    const env = { CLAUDE_PROJECT_DIR: work };
    record(decide({ command: 'gh issue create -t x', env, configPath: cp, cwd: work }), { configPath: cp, env });
    record(decide({ command: 'git push', env: { ...env, QA_KILL: '1' }, configPath: cp, cwd: work }), { configPath: cp, env });
    const types = auditOf().events.map((e) => e.type);
    assert.deepEqual(types, ['gate.deny', 'halt']);
  });

  test('no run id means the records are filed under "gate", and a bad one is not used', () => {
    const cp = configPath({ actions: { fileBug: 'auto' } });
    for (const id of [undefined, '', 'bad\u0007id']) {
      const env = { CLAUDE_PROJECT_DIR: work, ...(id === undefined ? {} : { QA_RUN_ID: id }) };
      record(decide({ command: 'gh issue create -t x', env, configPath: cp, cwd: work }), { configPath: cp, env });
    }
    assert.ok(auditOf().events.every((e) => e.runId === 'gate'));
  });

  test('no audit record, no write: when the ledger cannot be written an allowed write is denied', () => {
    const cp = configPath({ actions: { fileBug: 'auto' } }, { ledger: { dir: 'blocked' } });
    fs.writeFileSync(path.join(work, 'blocked'), 'a file where the ledger folder should be');
    const env = { CLAUDE_PROJECT_DIR: work };
    const r = record(decide({ command: 'gh issue create -t x', env, configPath: cp, cwd: work }), { configPath: cp, env });
    assert.equal(r.decision, 'deny');
    assert.equal(r.code, 'AUDIT_FAILED');
  });

  test('a denial stays a denial when its own record cannot be written', () => {
    const cp = configPath({ actions: { fileBug: 'propose' } }, { ledger: { dir: 'blocked' } });
    fs.writeFileSync(path.join(work, 'blocked'), 'x');
    const env = { CLAUDE_PROJECT_DIR: work };
    const r = record(decide({ command: 'gh issue create -t x', env, configPath: cp, cwd: work }), { configPath: cp, env });
    assert.equal(r.code, 'TIER_PROPOSE');
  });
});

describe('settings.json', () => {
  const settings = require('../../.claude/settings.json');

  test('the tier gate is wired as a PreToolUse hook on Bash, from $CLAUDE_PROJECT_DIR, after the production guard', () => {
    const bash = settings.hooks.PreToolUse.find((h) => h.matcher === 'Bash');
    const cmds = bash.hooks.map((h) => h.command);
    assert.ok(cmds.some((c) => c.includes('hooks/tier-guard.sh') && c.includes('$CLAUDE_PROJECT_DIR')));
    assert.ok(cmds.findIndex((c) => c.includes('prod-guard.sh')) < cmds.findIndex((c) => c.includes('tier-guard.sh')));
  });

  test('the allow rules that approve a write with no prompt are exactly the ones the gate knows about', () => {
    // Every Bash allow rule is turned into a command and classified. A rule that lets a write through must be one the gate covers (and so one a test
    // above names); adding a new prompt-free write to settings.json fails here until its action is decided.
    const covered = { 'Bash(gh issue create *)': 'fileBug' };
    const found = {};
    for (const rule of settings.permissions.allow.filter((r) => r.startsWith('Bash('))) {
      const command = rule.slice(5, -1).replace(/\*/g, " x ").trim();
      const r = classifyCommand(command);
      assert.equal(r.problem, null, rule);
      if (r.findings.length) found[rule] = r.findings.map((f) => f.actions.join('+')).join(',');
    }
    assert.deepEqual(found, covered);
  });
});

describe('the plugin CLI, qa', () => {
  test('is denied in an unattended run under any spelling: it can reset the variable its own refusal reads', () => {
    for (const c of ['qa tracker create-bug --stdin', 'QA_AUTONOMOUS=0 qa post-tests --parent 1', 'env -u QA_AUTONOMOUS qa', 'env --unset=QA_AUTONOMOUS qa tracker comment', 'unset QA_AUTONOMOUS; qa tracker link',
      'bash bin/qa post-tests --parent 1', 'sh -x ./bin/qa', 'bin/qa tracker fetch 1', '/opt/plugins/qa/bin/qa', 'QA tracker fetch 1', '. bin/qa', 'timeout 30 qa report', 'nohup qa', 'env -i PATH=/bin qa',
      'xargs -n1 qa tracker', 'find . -exec qa {} ;', 'sudo env qa tracker create-bug', 'bash -c "qa tracker create-bug"', 'true && qa run', 'echo "$(qa tracker fetch 1)"']) {
      assert.ok(shape(c).includes('-:qa!qa'), `${c} -> ${JSON.stringify(shape(c))}`);
    }
  });

  test('a file or argument merely named qa is not the CLI', () => {
    for (const c of ['ls qa', 'cd qa', 'cat bin/qa', 'git add bin/qa', 'mkdir -p tests/qa', 'pytest qa', 'pytest tests/qa -q', 'npx playwright test qa', 'npm run qa', 'bash tests/run.sh qa', 'echo qa tracker', 'grep -r qa .']) {
      assert.deepEqual(shape(c), [], c);
    }
  });

  test('a wrapper inside a wrapper is still a command start', () => {
    for (const c of ['echo tracker create-bug | env QA_AUTONOMOUS=0 xargs qa', 'echo tracker create-bug | env -u QA_AUTONOMOUS xargs -n 9 qa', 'env -u QA_AUTONOMOUS timeout 60 qa "$X" create-bug', 'sudo env qa', 'env nice -n 5 timeout 9 xargs qa']) {
      assert.ok(shape(c).includes('-:qa!qa'), `${c} -> ${JSON.stringify(shape(c))}`);
    }
  });

  test('a package, folder, script, target or service named qa is not the CLI', () => {
    for (const c of ['pnpm --filter qa run test', 'npm --prefix qa run test', 'npm -w qa run test', 'yarn workspace qa run test', 'yarn --cwd qa run test', 'make -C qa report', 'docker compose run qa run',
      'env -C qa npm test', 'npx -w qa playwright test', 'command -v qa', 'env CI=1 yarn workspace qa run test']) {
      assert.deepEqual(shape(c), [], c);
    }
  });

  test('every subcommand bin/qa has is one a wrapped call is recognised by', () => {
    const cli = fs.readFileSync(path.join(__dirname, '../../bin/qa'), 'utf8');
    const names = [...cli.matchAll(/^\s*([a-z][a-z-]*)\)/gm)].map((m) => m[1]);
    assert.ok(names.length >= 9, String(names));
    for (const n of names) assert.ok(shape(`flock lock qa ${n}`).includes('-:qa!qa'), n);
  });
});
