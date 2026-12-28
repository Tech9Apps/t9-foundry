---
name: write-test-cases
description: "Expand a test plan into detailed, formatted test cases. Use when the user says: write test cases, create test cases, write BDD scenarios, expand the test plan."
---

# write-test-cases

> **Plugin paths.** This harness's own files are under `${CLAUDE_PLUGIN_ROOT}`; `qa-config.json` and everything you write belong in the engineer's project (the current directory). A plugin file you open with Read is not filled in for you: where it shows the CLAUDE_PLUGIN_ROOT variable, use the folder above.

> **Binding rules, read first:** `${CLAUDE_PLUGIN_ROOT}/.claude/memory/ai-usage-rules.md` and `${CLAUDE_PLUGIN_ROOT}/.claude/memory/manual-test-rules.md`.

Expand a test plan into individual, detailed test cases in the format appropriate for the upload target.

## When to invoke

Trigger phrases: "write test cases", "create test cases", "generate test cases for", "write BDD scenarios", "turn this test plan into test cases", "expand the test plan", "write detailed test cases"

## Arguments

- With ticket source configured: `TICKET-ID` (e.g., `/qa:write-test-cases JIRA-123`)
- Without ticket source (`ticketSource.type = "none"`): the feature name used in `/qa:create-test-plan` (e.g., `/qa:write-test-cases user-checkout`)

## Steps

1. **Load the test plan**
   Read `{testPlansDir}/{ticket-id}-test-plan.md`. If it doesn't exist, run `/qa:create-test-plan {ticket-id}` first.

2. **Determine format**
   Ask: "What format should I use for test cases?"
   1. **Jira-style** (Given/When/Then with numbered steps) — for upload to Jira
   2. **ClickUp tasks** (description with checklist steps) — for upload to ClickUp
   3. **BDD (Gherkin)** — plain Gherkin for documentation or automation
   4. **Robot Framework** — .robot file format
   5. **Plain Markdown** — human-readable table format

   Default to the format matching `ticketSource.type` in qa-config.json if not specified.

3. **Generate test cases by category**
   Process the test plan's test scenarios and expand each into a full test case.

   For each test case, generate:
   - **ID** — sequential (e.g., TC-001, TC-002)
   - **Title** — imperative, specific (e.g., "User can submit order with valid credit card")
   - **Type** — Happy Path / Negative / Boundary / Regression / Security
   - **Priority** — High / Medium / Low
   - **Preconditions** — system state and data that must exist before the test
   - **Test Steps** — numbered, specific, actionable
   - **Expected Result** — observable outcome at each step and overall
   - **Test Data** — specific values needed (use placeholders like `{valid_email}`, `{invalid_card_number}`)
   - **Automatable** — Yes / No / Partial (whether this case is a candidate for e2e automation)

4. **Coverage: ensure all test types are represented**
   Aim for at minimum:
   - 1+ happy path tests per acceptance criterion
   - 1+ negative tests per input field or validation rule
   - Boundary tests for any numeric limits, length limits, or date ranges
   - 1 regression test linking to any known prior bugs in this area

5. **Save outputs**
   - `{testCasesDir}/{ticket-id}-test-cases.md` — human-readable markdown
   - `{testCasesDir}/{ticket-id}-test-cases.json` — structured JSON for upload

   JSON structure per test case:
   ```json
   {
     "id": "TC-001",
     "title": "...",
     "type": "happy-path",
     "priority": "high",
     "preconditions": "...",
     "steps": [
       { "step": 1, "action": "...", "expectedResult": "..." }
     ],
     "testData": { "key": "placeholder_value" },
     "automatable": true,
     "ticketId": "JIRA-123"
   }
   ```

6. **Summary**
   Report: total test cases generated, breakdown by type, count marked automatable. Say: "Run `/qa:upload-tests {ticket-id}` to push these to {ticketSource.type}, or `/qa:write-e2e-tests {ticket-id}` to automate the marked cases."
