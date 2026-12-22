# Running the model stage on a signed-in machine: design note and what the first real Actions runs showed

**Status:** decided 2026-12-21 and proven on one workflow (`qa-explore.yml`); the exploratory template now has a derived local-runner variant (see [What would be built](#what-would-be-built)). This amends decision 3 of [v2-plan.md](./v2-plan.md) ("GitHub Actions only") for the model stage only. The operator's view is in [autonomy.md](./autonomy.md#the-model-on-your-own-machine-a-self-hosted-runner).

## The gap

The four CI templates pass `ANTHROPIC_API_KEY` to the run step. No design doc had decided how a CI runner signs in to the model: the key appeared when the templates were written (Phase 4, slice 6) and the plan's decisions never covered it. When the first real run was being set up, the owner said they had not planned on any model access outside their own Claude account. A pay-per-token key from a separate console account is a second billing relationship and a second credential to guard; it was never agreed.

## Options considered

| # | Option | For | Against |
|---|--------|-----|---------|
| 1 | A console API key in repository secrets (what the templates assumed) | Cleanest on a hosted runner; the key can sit in a workspace with a low spend cap | A separate account and billing the owner had not chosen |
| 2 | A long-lived subscription token for CI (`claude setup-token`, read from `CLAUDE_CODE_OAUTH_TOKEN`) | No extra billing | Reaches the whole account, no separate spend cap, counts against the owner's interactive limits; whether a plan's terms allow unattended use was not checked |
| 3 | **Run the model stage on a machine where the owner is already signed in** (a self-hosted runner, or the launcher by hand) | No model credential leaves the owner's account or machine | The machine must be on; a runner runs workflow code as its user |
| 4 | Run tests, triage and report on Actions, and the model stage locally with drafts handed back as a file | Smallest trust surface | More moving parts; the launcher keeps the stages in one process today |

**Decision (owner, 2026-12-21): option 3**, in the form of a self-hosted runner on the owner's Mac.

## What was proven

Three real runs of `qa-explore.yml` against a private copy of the pilot app (a Vite app), on a self-hosted macOS runner. The two that got as far as the model used the machine's own signed-in `claude`, and none had a model key in GitHub:

1. **Run 1 failed in the `Run` step, before any browser or model started** (a defect, below).
2. **Run 2** (harness pinned to the fixed commit): all 19 steps passed. The launcher ran preflight, budget-check, explore (5 tool calls, 0 findings), report and budget-record, all exit 0; the proof that the session reached a page on the test origin held; the ledger cache saved; `plan.json` and `findings.json` were uploaded. Chromium's own background hosts were reported as a warning and not as the app's.
3. **Run 3**, on a branch of the copy with two requests to other hosts added to the page: exit 1 on purpose (the job is red when something is found), both hosts in `findings.json` under `refused`, two **pending** proposals (`create-bug`, origin `exploratory`, expiring in seven days), and `audit.jsonl` plus `proposals/` in the artifact. Nothing was filed. One finding the model wrote itself was dropped by the filter that refuses unsafe words (a token, markup, a link, another origin); the launcher reports a count, and the dropped text is not kept anywhere a person can read it.

### The defect run 1 found

Every template checks the harness out into `.qa-harness/` **inside** the project, and Node takes a `.js` file's module type from the nearest `package.json` above it. The harness is CommonJS and had none of its own, so inside a project with `"type": "module"` (most Vite and modern React apps) every script was read as an ES module and `launch.js` stopped at its first `require` with "require is not defined in ES module scope". The templates had only been tested as text and as shell steps, and every earlier live run kept the harness outside the project. Fixed in PR #33: `scripts/package.json` and `hooks/package.json`, each `"type": "commonjs"`, with `tests/autonomy/esm-host.test.js`. The marker is **not** at the repository root: an independent review found that an explicit root type stops Node detecting the ESM syntax of the TypeScript templates, which the guard tests load with `--experimental-strip-types`.

## What this workflow changes from the shipped template

Edits the owner's copy made (they are the whole difference, and each is marked in the file):

- `runs-on: [self-hosted, macOS, qa-local]` instead of `ubuntu-latest`.
- No `npm install --global @anthropic-ai/claude-code@…`: a step checks that the signed-in `claude` reports the pinned version instead, so the owner's own CLI is not replaced.
- No `ANTHROPIC_API_KEY`: the run step has no model secret.
- `playwright install` without `--with-deps` (Linux packages).
- Steps that build and serve the app on the runner before the run, and stop the server afterwards (the machine persists between runs).
- No schedule: a person dispatches it.

## Risks

- **A self-hosted runner runs any workflow in the repository it is registered to, as the person who started it, with that person's login.** Register it to one private repository with no other collaborators, give the workflow only `workflow_dispatch`, and never register it to a public repository (a pull request from a stranger would run on the owner's machine).
- **Start it by hand in a normal terminal, not as a background service.** The login lives in the user's keychain, which a service may not be able to read. This was not tried as a service.
- **It draws on the owner's plan limits.** The configured cost cap is a cap on one session, not a bill.
- Anyone who can push a branch to the repository can edit the workflow and run it on the machine, even if the workflow only allows manual dispatch: keep write access to the owner. The project's install and build steps run its install scripts as the user. If `ANTHROPIC_API_KEY` is set in the shell that starts the runner, `claude` may use it in place of the login.
- The runner takes jobs only while it is running and the machine is awake.
- A runner's `PATH` is recorded when it is configured: `claude` must resolve in that shell.

## What would be built

Item 1 is built; the others each need their own go:

1. **Built** (`scripts/autonomy/localize-workflow.js`, checked by `tests/autonomy/local-runner.test.js`): the variant is derived from the shipped template rather than kept as a second copy, so it cannot drift, and the tests check line for line that the only differences are the listed ones; the finished text is checked too (only `workflow_dispatch`, every job self-hosted, no model key). It is offered for **`qa-explore.yml` only**, narrower than first proposed. The pull-request and ticket workflows (`qa-on-pr.yml`, `qa-on-ticket.yml`) start on events other people can cause, which on a self-hosted runner means running their text on the owner's machine. The nightly workflow's (`qa-nightly.yml`) git step writes the runner's global git config (the owner's git identity and an auth header, left in `~/.gitconfig`), which a hosted runner throws away and a personal machine keeps (an independent review found this). It adds no steps that build and start the app; that stays the project's own.
2. Whether to keep the dropped finding's text, redacted, in the audit log (open question 1).
3. The nightly, ticket and PR workflows on a runner: they need a tracker token scoped to the sandbox and push rights, and the nightly one also needs its git step to use a per-job config before the variant can offer it. Whether the `v2.0.0` tag waits for a live run of them is not decided (the plan says to tag when the acceptance scenario is green, which it is against mocks).

## Open questions

1. **Dropped findings are invisible.** Run 3 dropped one finding for unsafe words and kept nothing a person can read. Keep the text, redacted, in `audit.jsonl`? (Proposed: yes; not built.)
2. **`--max-turns`** is still not shown to be enforced; the cost cap and wall clock hold.
3. **The WebRTC switch** is still not shown to hold, and the first runs did not show `localhost` itself going through the proxy (a page on the test origin loaded and the injected requests to other hosts were found, which is evidence but not the direct check in [autonomy.md](./autonomy.md#before-you-turn-anything-to-auto)).
4. Does a runner started as a service reach the login? (Untried; the by-hand route is documented.)
5. Is a hosted runner with a console key still wanted for teams that have no always-on machine? Nothing here removes that option.

## Verification

`tests/autonomy/esm-host.test.js` guards the defect found. The runs themselves are the evidence for the rest; there is no mock of GitHub Actions, so each claim above names the run that showed it.
