# The harness as a Claude Code plugin

**Status:** Designed; nothing is built. Written and [decided](#decisions) 2026-12-28.

## Why

Today a QA engineer works around this repository: they open it, or keep it beside their app repository, and configure it there. The goal
is that a few engineers on one team install it once, open **their own** app repository, and call a skill that sets it up for that project.

It also fixes a present defect. The fourteen files in `.claude/skills/` have no frontmatter, so Claude Code does not register them as
skills. They run only when the model matches a phrase from `CLAUDE.md`, and `/init` shares its name with a built-in command.

## Who it is for

A few QA engineers on one team, in Claude Code (terminal, desktop Code tab or IDE). Teams differ, so every tracker and framework stays a
choice at setup. Not in scope: ordinary Claude chat, clients, or a public release.

## Shape

This repository becomes both the marketplace and the plugin (`"source": "./"`), named `qa`. The scripts, hooks, templates and schemas the
skills call are already at the root, and an installed plugin only holds its own folder, so a subdirectory would mean moving or copying
them.

```
.claude-plugin/plugin.json, marketplace.json   new
skills/<name>/SKILL.md                         from .claude/skills and .claude/commands
agents/                                        from .claude/agents
rules/                                         from .claude/memory and .claude/guides
hooks/hooks.json                               new; the guard scripts stay where they are
bin/qa                                         new; one entry point to the scripts
scripts/  templates/  schemas/                 unchanged
```

`.claude/` keeps only what developing this repository needs. Developers run it with `claude --plugin-dir .`.

Install, once per engineer, with git read access to the repository:

```
/plugin marketplace add Tech9Apps/t9-foundry
/plugin install qa@t9-foundry
```

Each team commits `qa-config.json` to its app repository. It holds token variable **names**, never tokens. `projects/` and
`/switch-project` are then unnecessary for plugin users.

## What does not carry over, and what replaces it

| Today | In a plugin | Replacement |
|---|---|---|
| `CLAUDE.md` is always loaded | a plugin's `CLAUDE.md` is not loaded | each skill reads `rules/` first; the session-start hook states the production rule |
| `.claude/settings.json` allow and ask rules | shipping them is not documented | setup offers to write them into the project's settings, showing them first |
| Commands call `node scripts/...` | the working directory is the app repository | `bin/qa`, so a rule such as `Bash(qa tracker fetch *)` survives an update |
| Hooks apply in this repository | hooks fire wherever the plugin is enabled | see below |
| Agents name `mcp__claude_ai_Atlassian__*` | the name depends on how a person connected Jira | setup checks it; see [decision 4](#decisions) |

**Hooks.** `prod-guard.sh` blocks a command that sets `NODE_ENV`, or a similar variable, to production, with or without a
`qa-config.json`. Installed for all projects, it would block an ordinary production build in unrelated work. So setup asks how the guards
should behave (see [Guard settings](#guard-settings)). A malformed config still blocks.

The plugin's agents use no field that Claude Code ignores for plugin agents (`hooks`, `mcpServers`, `permissionMode`, `initialPrompt`).

## Setup

`/qa:init` reads the app repository, proposes what it finds (framework, remote, existing tests), and asks for the rest:

- **Tracker:** Jira, Azure DevOps, ClickUp, GitHub, GitLab, Bitbucket or none.
- **Framework:** Playwright, Cypress, Selenium, WebdriverIO, pytest or RSpec.
- **Test environment** and production URL patterns.

It checks only the tools and tokens those choices need, and says which of them are unproven: most tracker adapters are verified against
mocks only ([verification table](./tracker-adapters.md#verification-status)). The first team to use one runs `smoke.js` against a scratch
project.

### Guard settings

| Setting | Choices | Default | Stored in |
|---|---|---|---|
| Strictness | `warn` (heuristic matches warn) or `enforce` (they block) | `warn` | the project's `qa-config.json`, as `productionProtection.mode` today |
| Production URL patterns | the team's own | proposed from the repository | the project's `qa-config.json` |
| Where the guards run | configured projects only, or every project the plugin is enabled in | configured projects only | the engineer's plugin data folder |

There is no "off". Tests never run against production, so in a configured project the guards always run, and unattended mode stays on
`enforce`. The third setting is per engineer because a project with no config has nowhere else to keep it.

## First version

| Skill | Does |
|---|---|
| `/qa:init` | configure the project |
| `/qa:test-cases <ticket>` | fetch, analyze the code, write manual cases, post them after approval |
| `/qa:troubleshoot` | check config, tools, tokens and tracker access |

Plus the guard hooks. All trackers are offered. Framework choice is recorded but no tests are written yet.

Then, in order and each on evidence from use: automated test writing and running; failure triage and bug filing; installing CI.

**Done when** one engineer who did not build it installs it in their own repository and gets reviewed cases onto a real ticket without
help. That is the evidence more mock tests cannot give.

## Unattended mode

Unchanged. CI keeps checking out this repository at a pinned commit and running the launcher. Phase 7 Part B is paused, and `v2.0.0` stays
untagged. The launcher, its hooks and its tests must keep passing through the file moves.

## Risks

- Moving files breaks tests that name `.claude/` paths (wording lint, adapter drift, settings lint, demo, triage and both guard suites).
- A copy of the plugin stays on an engineer's machine after repository access is removed. Nothing secret belongs in it.
- Installs carry the whole repository, tests and demo included.
- The other way to distribute, through claude.ai organization settings, needs an admin and is left for later.

## Confirmed, and still to confirm

A throwaway plugin was run on 2026-12-28 with Claude Code 2.1.294 and `--plugin-dir`. It showed that commands Claude runs find `bin/` on
their path, that `${CLAUDE_PLUGIN_ROOT}` is substituted in skill content, and that plugin hooks fire with the project, plugin and data
folders in their environment.

Still untried, because each changes an engineer's own Claude Code setup:

- a project-scope install, and the guards' behaviour in a project with no config;
- installing the private marketplace with `gh` credentials.

## Delivery

One design PR (this), a trial of the points above, then one PR for the file moves with no behaviour change, then one for the first
version.

## Decisions

All decided 2026-12-28.

1. **Plugin name** `qa`, which gives `/qa:init`.
2. **Guards are set at `/qa:init`:** strictness, patterns and where they run, with no way to turn them off.
3. **The files move** into the plugin layout. Keeping `.claude/` and generating the plugin would leave two copies to keep in step.
4. **Jira:** the first version supports only the Atlassian connector under its usual name.
5. **Unattended mode** stays outside the plugin.
