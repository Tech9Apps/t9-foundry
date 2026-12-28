---
description: "Run the whole ticket pipeline: fetch, analyze, write, post after approval, execute."
---

# Generate Tests — Orchestrator

You are given a ticket ID: **$ARGUMENTS**

**If `$ARGUMENTS` is empty, blank, or not provided, stop immediately and tell the user:**
> "A ticket ID is required. Usage: `/qa:generate-tests <TICKET-ID>` (e.g. `/qa:generate-tests ABCD-12345`)"
**Do not proceed with any further steps.**

This command is a thin wrapper: it delegates the full fetch → analyze → generate → review-gate → post → execute → report-results pipeline to the `qa:Manual-Automation-test-generator` agent, rather than reimplementing it here. This keeps there being exactly one implementation of the pipeline (the agent's), so its human-review gate, checkpoint reporting, and not-found handling apply here too instead of being duplicated and potentially drifting out of sync.

Supports Jira, Azure DevOps, ClickUp, GitHub Issues, GitLab, Bitbucket, and `none` (per `ticketSource.type`). Automated test generation here is Playwright-only; for other e2e frameworks use the step-by-step skills (`/qa:create-test-plan`, `/qa:write-test-cases`, `/qa:upload-tests`, `/qa:write-e2e-tests`).

## Steps

1. Use the **Agent tool** to invoke the `qa:Manual-Automation-test-generator` agent, passing `$ARGUMENTS` (the ticket ID) as its prompt.
2. Return the agent's full response verbatim as your own — including its checkpoint lines, any review-gate pause/approval exchange, and its Final Output summary. Do not summarize or truncate it.
3. If the agent pauses to ask for human review-gate approval (per its Step 5, Post Tests), relay that request to the user and wait for their reply, then continue the agent conversation with their response.
