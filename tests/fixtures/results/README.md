# Result fixtures

| File | Source |
|---|---|
| `node-test.tap`, `node-test.junit.xml` | **Real output** of `node --test` on `demo/app` (22 tests, 2 planted failures). Only the absolute path was rewritten to `/work/…`. |
| `real/` | **Real output** of Jest 30.5.2 and Playwright 1.65.0 for a small demo app with known failure causes, with its source and a README saying what each failure is. |
| `real/vitest-2.1.9.results.json` | **Real output** of Vitest 2.1.9 (`--reporter=json`) from the Closet pilot: one failing test (a planted regression: casual + formal pieces allowed to mix) and one passing test, trimmed from a 58-test report. Only the absolute paths were rewritten to `/work/…`. Its stack carries Vitest's own `runWithTimeout` frame, which is what the timeout test is about. |
| `node-hook-failure.tap` | **Real output** of `node --test --test-reporter=tap` (Node 22.17) on a file with one suite whose `after` hook throws (its child passes: `failureType: 'hookFailed'`) and one suite with a failing child (`failureType: 'subtestsFailed'`). Only the absolute path was rewritten to `/work/…`. |
| everything else | **Hand-written from memory** of each tool's report schema — representative, not captured from a live run. They pin what the parsers do with the documented shape; confirm against a real run of the tool before relying on a quirk. |

Never name a fixture `qa-config.json` (it is git-ignored everywhere in this repo).
