---
description: "Analyze the project source for a fetched ticket."
---

# Analyze Project Source Code for Ticket

> **Plugin paths.** This harness's own files are under `${CLAUDE_PLUGIN_ROOT}`; `qa-config.json` and everything you write belong in the engineer's project (the current directory). A plugin file you open with Read is not filled in for you: where it shows the CLAUDE_PLUGIN_ROOT variable, use the folder above.

You are given a ticket/work item ID: **$ARGUMENTS**

**If `$ARGUMENTS` is empty, stop immediately and tell the user:**
> "A ticket ID is required. Usage: `/qa:analyze-code <TICKET-ID>`"
**Do not proceed.**

## Prerequisites

The ticket context file must exist at `tests/cases/.ticket-context/$ARGUMENTS.json`. If it doesn't exist, tell the user to run `/qa:fetch-ticket $ARGUMENTS` first.

## Read Ticket Context

Read `tests/cases/.ticket-context/$ARGUMENTS.json` to understand what the ticket is about.

## Analyze Project Source Code

Read `qa-config.json` first:
- **Project name**: `project.name`
- **Source code location**: `codeRepository.localPath` — if unset or the path doesn't exist, stop and tell the user to run `/qa:init` or `/qa:switch-project <profile>` first.

**Inline context override.** If the invoking agent supplied a `codebasePath` and project name inline (see Step 0 of `${CLAUDE_PLUGIN_ROOT}/agents/Manual-test-generator.md`), use those in place of `project.name` / `codeRepository.localPath` and skip the missing-config stop above. Confirm the supplied path exists before reading from it; if it does not, stop and ask the user for the correct path rather than falling back to the config value. When nothing is supplied inline, `qa-config.json` is required exactly as stated.

Based on the ticket content, identify which part of the application is affected.

Search the locations listed in `codeRepository.sourceDirs` (paths relative to `localPath`):
- **Frontend routes**: `sourceDirs.frontendRoutes` — find the relevant route/page
- **Frontend components**: `sourceDirs.components` — find the relevant UI components
- **Frontend services/API calls**: `sourceDirs.services` — find API/data-layer endpoints
- **Backend handlers**: `sourceDirs.backendHandlers` — find relevant backend handlers
- **Constants/roles**: `sourceDirs.constants`

**If `sourceDirs` is unset**, discover the structure yourself: inspect the repo layout (`ls`, framework config files, `package.json` workspaces) to locate routes, components, services, and backend handlers, then proceed with the same analysis.

Read the relevant source files to understand:
- What UI elements exist (buttons, forms, tables, modals, dropdowns)
- What user interactions are possible
- What API calls are triggered
- What validations exist (Zod schemas, form validations)
- What role-based access controls apply
- What success/error states are handled
- What selectors/locators can be used for Playwright (element roles, text, attributes)

## Save Analysis

Save the analysis to `tests/cases/.ticket-context/$ARGUMENTS-analysis.md` with:
- List of relevant source files read
- URL path(s) to reach the feature
- Key UI elements and their selectors
- Validation rules found
- API endpoints involved

## Output

Print a summary of:
- Which module/feature this ticket affects
- Key source files analyzed
- URL path to the feature
- Confirm analysis saved
