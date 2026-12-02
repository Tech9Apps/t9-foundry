'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { locatorTargets, analyzeSnapshot, EXCERPT_MAX } = require('../../scripts/triage/lib/snapshot');

// A real Playwright 1.65.2 error-context.md from the Closet pilot: the "I wore this" test failed because the item editor said "Not worn yet".
const REAL = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'results', 'real', 'playwright-1.65.2-closet.error-context.md'), 'utf8');
const REAL_ERROR = `Error: expect(locator).toBeVisible() failed

Locator: locator('.sheet').getByText('Last worn today')
Expected: visible
Timeout: 7500ms
Error: element(s) not found

Call log:
  - waiting for locator('.sheet').getByText('Last worn today')`;

// A small page of our own, for the cases the real one does not cover. The yaml block is what Playwright writes.
const page = (...nodes) => `# Error details\n\n\`\`\`\nboom\n\`\`\`\n\n\`\`\`yaml\n- main:\n${nodes.map((n) => `  - ${n}`).join('\n')}\n\`\`\`\n\n# Test source\n\n\`\`\`ts\nconst secret = 1;\n\`\`\`\n`;

describe('locatorTargets: what the failing locator was looking for', () => {
  test('takes the LAST text-like call of a chained locator: that is the thing being waited for', () => {
    assert.deepEqual(locatorTargets(REAL_ERROR), { kind: 'text', value: 'Last worn today' });
  });

  test('reads getByRole by its accessible name', () => {
    assert.deepEqual(locatorTargets("Locator: getByRole('button', { name: 'Logged ✓', exact: true })\nError: element(s) not found"), { kind: 'role', value: 'Logged ✓', role: 'button' });
  });

  test('reads getByLabel and getByPlaceholder', () => {
    assert.equal(locatorTargets("Locator: getByLabel(\"Email address\")\nError: element(s) not found").value, 'Email address');
    assert.equal(locatorTargets("Locator: getByPlaceholder('Search by name')\nError: element(s) not found").value, 'Search by name');
  });

  test('a test id is not ours to read: the snapshot has no test ids and locators.js owns them', () => {
    assert.equal(locatorTargets("Locator: getByTestId('add-to-cart')\nError: element(s) not found"), null);
  });

  test('a regular expression or a css-only locator is not a claim we can check', () => {
    assert.equal(locatorTargets("Locator: getByText(/last worn/i)\nError: element(s) not found"), null);
    assert.equal(locatorTargets("Locator: locator('.sheet')\nError: element(s) not found"), null);
  });

  test('only a DOM-level miss counts: "not visible" or a timeout on a click says nothing about absence', () => {
    assert.equal(locatorTargets("Locator: getByText('Hi')\nExpected: visible\nReceived: hidden"), null);
    assert.equal(locatorTargets("locator.click: Timeout 2000ms exceeded.\n  - waiting for getByText('Hi')"), null);
  });
});

describe('analyzeSnapshot: is it absent from a page that rendered, and what is there instead', () => {
  test('the real Closet failure: absent, the page rendered, the closest text is "Not worn yet"', () => {
    const r = analyzeSnapshot(REAL, REAL_ERROR);
    assert.equal(r.present, false);
    assert.equal(r.target, 'Last worn today');
    assert.equal(r.nearest.text, 'Not worn yet');
    assert.match(r.summary, /"Last worn today" is not in the page's accessibility snapshot/);
    assert.match(r.summary, /closest text on it is "Not worn yet"/);
  });

  test('the excerpt is centred on the closest text, capped, and leaves out the test source', () => {
    const r = analyzeSnapshot(REAL, REAL_ERROR);
    assert.match(r.excerpt, /paragraph: Not worn yet/);
    assert.ok(r.excerpt.length <= EXCERPT_MAX, `excerpt is ${r.excerpt.length} characters`);
    assert.doesNotMatch(r.excerpt, /Test source|expect\(/);
  });

  test('with nothing close, the excerpt is the top of the page and no closest text is claimed', () => {
    const r = analyzeSnapshot(page('heading "Closet" [level=1]', 'button "Outfits"', 'button "Backup"'), "Locator: getByText('Zebra crossing')\nError: element(s) not found");
    assert.equal(r.present, false);
    assert.equal(r.nearest, undefined);
    assert.match(r.excerpt, /heading "Closet"/);
  });

  test('two texts equally close: both are named, not the first one by accident (found on the Closet pilot: "Outfits" vs "Saved (1)")', () => {
    const r = analyzeSnapshot(page('button "Outfits"', 'button "Saved (1)"', 'button "Backup"'), "Locator: getByText('No saved outfits yet.')\nError: element(s) not found");
    assert.match(r.summary, /the closest texts on it are "Outfits", "Saved \(1\)"/);
    assert.match(r.excerpt, /Saved \(1\)/);
  });

  test('the text IS on the page: no claim of absence (a visibility or timing problem, not ours to name)', () => {
    assert.equal(analyzeSnapshot(page('paragraph: Last worn today', 'button "A"', 'button "B"'), REAL_ERROR), null);
  });

  test('matches the way getByText does: a substring, whatever the case or spacing', () => {
    assert.equal(analyzeSnapshot(page('paragraph: LAST   worn  TODAY at noon', 'button "A"', 'button "B"'), REAL_ERROR), null);
  });

  test('a getByRole target is checked against the role too: a link with that name is not the button', () => {
    const err = "Locator: getByRole('button', { name: 'Logged' })\nError: element(s) not found";
    assert.equal(analyzeSnapshot(page('button "Logged"', 'link "x"', 'link "y"'), err), null, 'the button is there');
    assert.equal(analyzeSnapshot(page('link "Logged"', 'link "x"', 'link "y"'), err).present, false, 'a link of that name is not a button');
  });

  test('no claim when the page did not render (nothing, or too little, in the snapshot)', () => {
    assert.equal(analyzeSnapshot(page(), REAL_ERROR), null);
    assert.equal(analyzeSnapshot(page('heading "Hi"'), REAL_ERROR), null);
    assert.equal(analyzeSnapshot('# Error details\n\nno yaml here', REAL_ERROR), null);
  });

  test('no claim when the page is an error page: that is a different reason, and "absent" would mislead', () => {
    assert.equal(analyzeSnapshot(page('heading "404 Not Found"', 'paragraph: nope', 'link "home"'), REAL_ERROR), null);
    assert.equal(analyzeSnapshot(page('heading "Something went wrong"', 'button "Retry"', 'link "home"'), REAL_ERROR), null);
  });

  test('secrets that are on the page are masked in what is kept', () => {
    const r = analyzeSnapshot(page('paragraph: token=ghp_abcdefghijklmnopqrstuvwxyz0123456789ab', 'button "A"', 'button "B"'), REAL_ERROR);
    assert.doesNotMatch(r.excerpt, /ghp_abcdefghijklmnopqrstuvwxyz0123456789ab/);
  });

  test('a snapshot that is not text is not a claim', () => {
    assert.equal(analyzeSnapshot(undefined, REAL_ERROR), null);
    assert.equal(analyzeSnapshot(null, REAL_ERROR), null);
  });
});
