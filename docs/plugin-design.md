# The harness as a Claude Code plugin

**Status:** Built; not yet tried from a marketplace install. Written and [decided](#decisions) 2026-12-28.

## Why

Today a QA engineer works around this repository: they open it, or keep it beside their app repository, and configure it there. The goal
is that a few engineers on one team install it once, open **their own** app repository, and call a skill that sets it up for that project.

It also fixes a defect: the fourteen skill files had no frontmatter, so Claude Code did not register them as skills. They ran only
when the model matched a phrase from `CLAUDE.md`, and `/init` shared its name with a built-in command.

## Who it is for

A few QA engineers on one team, in Claude Code (terminal, desktop Code tab or IDE). Teams differ, so every tracker and framework stays a
choice at setup. Not in scope: ordinary Claude chat, clients, or a public release.

## Shape

This repository becomes both the marketplace and the plugin (`"source": "./"`), named `qa`. The scripts, hooks, templates and schemas the
skills call are already at the root, and an installed plugin only holds its own folder, so a subdirectory would mean moving or copying
them.

```
.claude-plugin/plugin.json, marketplace.json   new
skills/<name>/SKILL.md                         from .claude/skills
commands/  agents/                             from .claude/commands and .claude/agents
.claude/memory  .claude/guides                 unchanged; skills read them through the plugin root
hooks/hooks.json                               new; plugin-gate.sh decides where the guard scripts run
bin/qa                                         new; one entry point to the scripts
scripts/  templates/  schemas/                 unchanged
```

Developers run it with `claude --plugin-dir .`.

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
| `CLAUDE.md` is always loaded | a plugin's `CLAUDE.md` is not loaded | test-case skills read `.claude/memory` first; the session-start hook states the production rule |
| `.claude/settings.json` allow and ask rules | shipping them is not documented | setup offers to write them into the project's settings, showing them first |
| Commands call `node scripts/...` | the working directory is the app repository | `bin/qa`, so a rule such as `Bash(qa tracker fetch *)` survives an update |
| Hooks apply in this repository | hooks fire wherever the plugin is enabled | see below |
| Agents name `mcp__claude_ai_Atlassian__*` | the name depends on how a person connected Jira | setup checks it; see [decision 4](#decisions) |

**Hooks.** `prod-guard.sh` blocks a command that sets `NODE_ENV`, or a similar variable, to production, with or without a
`qa-config.json`. Installed for all projects, it would block an ordinary production build in unrelated work. So setup asks how the guards
should behave (see [Guard settings](#guard-settings)). A malformed config blocks when the run is unattended or the file asks for `enforce`;
in `warn` mode it only warns, and its production patterns are not applied.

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

## What ships

All skills, commands and agents, plus the three guard hooks and the tier gate (unattended runs only). There is no pilot gate and no staged rollout.

## Unattended mode

Unchanged. CI keeps checking out this repository at a pinned commit and running the launcher. Phase 7 Part B is paused, and `v2.0.0` stays
untagged. The launcher, its hooks and its tests must keep passing through the file moves.

## Risks

- A project with no config is unguarded unless the engineer chose every project; deleting `qa-config.json` has the same effect.
- The guided `/qa:demo` writes next to the demo, so it runs only in a checkout; the installed plugin offers the no-AI tour.
- A copy of the plugin stays on an engineer's machine after repository access is removed. Nothing secret belongs in it.
- Installs carry the whole repository, tests and demo included.
- The other way to distribute, through claude.ai organization settings, needs an admin and is left for later.

## Confirmed, and still to confirm

A throwaway plugin was run on 2026-12-28 with Claude Code 2.1.294 and `--plugin-dir`: commands Claude runs find `bin/` on their path,
`${CLAUDE_PLUGIN_ROOT}` is substituted in skill content, and plugin hooks get the project, plugin and data folders in their environment.

Still untried: a marketplace install of the private repository, and a session of the real plugin in another project.

## Decisions

All decided 2026-12-28.

1. **Plugin name** `qa`, which gives `/qa:init`.
2. **Guards are set at `/qa:init`:** strictness, patterns and where they run, with no way to turn them off.
3. **The files move** into the plugin layout. Keeping `.claude/` and generating the plugin would leave two copies to keep in step.
4. **Jira:** only the Atlassian connector under its usual name is supported.
5. **Unattended mode** stays outside the plugin.
