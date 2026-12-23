'use strict';

// Phase 5, slice 6: what the exploratory session may hand back. The model's answer is untrusted text: code decides what survives. A finding is kept only if it has a kind from a
// closed list, a URL on the test environment's own origin, and words that could be pasted into a tracker (no token of another bug, no harness marker, no markup, no mention, no link).

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { unsafeDraft, hasLink } = require('../../scripts/lib/draft-text');
const headless = require('../../scripts/autonomy/lib/headless');
const { parseFindings, KINDS, LAUNCHER_KINDS, FINDINGS_SCHEMA } = require('../../scripts/explore/findings');

const ORIGIN = 'http://localhost:4173';
const good = (over = {}) => ({
  kind: 'console-error', title: 'Cart page throws on load', url: `${ORIGIN}/Closet/cart`, steps: [`navigate to ${ORIGIN}/Closet/cart`, 'read the console'],
  observed: 'The console shows a TypeError when the page loads.', expected: 'No errors in the console.',
  evidence: { consoleErrors: ['TypeError: cannot read properties of undefined'], failedRequests: [] }, ...over,
});
const parse = (findings, extra = {}) => parseFindings({ findings }, { origin: ORIGIN, ...extra });

describe('draft-text: the one check both kinds of model session use', () => {
  test('unsafeDraft is the function Phase 4 used, now in a shared module (the draft session still refuses what it refused)', () => {
    assert.equal(unsafeDraft('a qafp0123456789ab b', 'qafp0123456789ab'), false);
    assert.equal(unsafeDraft('a qafp1111111111aa b', 'qafp0123456789ab'), true, "another failure's token");
    assert.equal(unsafeDraft('see qa-harness-key: x', ''), true, 'a harness marker');
    assert.equal(unsafeDraft('![x](http://a/b.png)', ''), true, 'an image');
    assert.equal(unsafeDraft('<script>x</script>', ''), true, 'markup');
    assert.equal(unsafeDraft('hello @channel', ''), true, 'a mention that pages everyone');
    assert.equal(unsafeDraft('plain words', ''), false);
    assert.equal(unsafeDraft('email a@b.co or price 5 @ 3', ''), false, 'an address and a lone at-sign are not a mention');
    const parsed = headless.parseDrafts({ drafts: [{ token: 'qafp0123456789ab', title: 'ok', body: 'fine <img src=x>' }] }, new Set(['qafp0123456789ab']));
    assert.equal(parsed.dropped, 1, 'the draft session still drops markup');
  });

  test('hasLink sees a scheme, a www host, a markdown link target and a mailto, and leaves plain prose alone', () => {
    for (const t of ['go to http://x.test/a', 'https://x', 'ftp://x/y', 'see www.example.com now', '[here](x)', 'mail me: mailto:a@b.co', 'javascript://x']) assert.equal(hasLink(t), true, t);
    for (const t of ['the cart total is wrong', 'status 404 on /Closet/cart', 'a:b', 'e.g. 3.5 items']) assert.equal(hasLink(t), false, t);
  });
});

describe('draft-text: what a review found it let through', () => {
  test('more markup that fetches, a reference-style link, a mention of a person or a team, and a keyword that closes an issue', () => {
    for (const t of ['<video src=//evil.example/a.mp4>', '<base href=//evil.example/>', '<audio src=x>', '<source src=x>', '<picture>', '<button onclick=x>', '<textarea>', '<math>', 'text\n[1]: //evil.example/login', 'thanks @someuser', 'cc @org/team', '(@someuser)', 'fixes #12', 'Closes #3', 'resolved #44']) {
      assert.equal(unsafeDraft(t, ''), true, t);
    }
    for (const t of ['a < b and c > d', 'index [1] of the array', 'issue number 12', 'see item #12 in the list']) assert.equal(unsafeDraft(t, ''), false, t);
  });
});

describe('draft-text: links, mentions and cross-references in other spellings', () => {
  const check = (t) => unsafeDraft(t, '') || hasLink(t);
  test('an email address, a tag with a target, encoded characters and a cross-project reference are refused', () => {
    for (const t of ['write to a@evil.example', 'a@evil.co.', '<area href=//evil.example>', '<div style=x>', '<q/src=//evil.example>', 'https&#58;//evil.example', 'https&#x3a;//evil.example', 'https&colon;&sol;&sol;evil.example', '&#64;everyone', '&#x40;team', '&commat;channel', 'see group/proj#3', '(group/sub/proj!12)', 'a@example.com.evil.io',
      'a@evil\\.example', 'https\\://evil.example', 'www\\.evil.example', 'group/proj\\#3', 'fixes \\#3', '_@everyone_', '__@everyone__', '_group/proj#3_', '_fixes #3_',
      'a@x_y.evil.io', 'a@example.com@evil.io', '<table title=">" background=//evil.example/x.png>', '<div title=">" style="background:url(//evil.example/x)">',
      '<http:evil.example>', '<javascript:alert(1)>', '> [a]: //evil.example', '- [a]: //evil.example', '1. [a]: //evil.example', 'group/proj&excl;3', 'fixes&nbsp;#3',
      '<table background=//evil.example/x.png', '<div style="background:url(//evil.example/x)"', '<div>\n<image src=//evil.example/x.png', '<area href=//evil.example', '<table title="<" background=//evil.example/x.png>',
      '_www.evil.example_', '__www.evil.example__', 'see x://a,group/proj#3 now', '1. > [a]: //evil.example', '1. - [a]: //evil.example']) {
      assert.equal(check(t), true, t);
    }
  });

  test('ordinary test wording passes', () => {
    for (const t of ['user@example.com and qa+1@mail.example.org', 'load logo@2x.png', 'open /cart#2', 'edit src/cart.js and src/cart.js#L12', 'version 2.10.3 of pkg@1.2.3', 'the apostrophe shows as &#39; or &#60;script&#62;', 'shows &lt;script&gt; as text', 'issue #12', 'Salt &amp; pepper', 'if a<b then', 'if qty<min and action = remove, it throws', 'useState<Map>() and List<Area>', 'user@example.test', 'at fn@cart.js:12:5', 'Map<Image> is empty']) {
      assert.equal(check(t), false, t);
    }
  });

  test('a link a bug may carry is not taken for a cross-reference', () => {
    for (const t of ['open http://localhost:3000/shop/cart#2', 'open https://staging.shop.io:8443/a/b#1']) assert.equal(unsafeDraft(t, ''), false, t);
    // hasLink would refuse these anyway; bug drafts ask unsafeDraft alone
    for (const t of ['see x://a,group/proj#3 now', '<image src = //evil.example/x.png']) assert.equal(unsafeDraft(t, ''), true, t);
  });

  test('an address inside a secret does not end its redaction early', () => {
    const observed = 'password=P@ss.word!99x token=abc@de.fgh/SECRETTAIL api_key=k@ab.cd$TAIL';
    const f = parse([good({ observed, evidence: { consoleErrors: [observed] } })]).findings[0];
    assert.doesNotMatch(JSON.stringify(f), /99x|SECRETTAIL|TAIL|address/);
  });

  test('masking an address never files something the checks would refuse', () => {
    for (const observed of ['bob@shop.io: //evil.example/login\n\nask bob@shop.io', 'jane@shop.io@everyone', 'a@example.com@evil.io', `${ORIGIN}/a@b.io(https://evil.example/x)`]) {
      const r = parse([good({ observed, evidence: { consoleErrors: [observed] } })]);
      for (const text of [...r.findings.map((f) => f.observed), ...r.findings.flatMap((f) => f.evidence.consoleErrors)]) {
        assert.equal(unsafeDraft(text, ''), false, text);
        assert.equal(hasLink(text.split(ORIGIN).join('')), false, text);
        assert.doesNotMatch(text, /evil\.example\/x/);
      }
    }
  });

  test('a finding with a real email address keeps the finding and loses the address', () => {
    const r = parse([good({ observed: 'the page shows jane.doe@shop.io to anyone' })]);
    assert.equal(r.findings[0].observed, 'the page shows (email-address) to anyone');
  });
});

describe('parseFindings: a well-formed finding', () => {
  test('is kept, with a path for the fingerprint (query and fragment dropped, ids masked) and only the fields a finding may carry', () => {
    const r = parse([good({ url: `${ORIGIN}/Closet/items/12345?utm=abc#top`, extra: 'ignored' })]);
    assert.equal(r.findings.length, 1);
    const f = r.findings[0];
    assert.equal(f.kind, 'console-error');
    assert.equal(f.url, `${ORIGIN}/Closet/items/12345`);
    assert.equal(f.path, '/Closet/items/:id');
    assert.deepEqual(Object.keys(f).sort(), ['evidence', 'expected', 'kind', 'observed', 'path', 'steps', 'title', 'url']);
    assert.equal(r.dropped, 0);
  });

  test('the model may not produce the launcher\'s own kind, and the closed list is the design\'s five', () => {
    assert.deepEqual(KINDS, ['console-error', 'failed-request', 'dead-link', 'error-state', 'broken-render']);
    assert.ok(LAUNCHER_KINDS.includes('off-origin-request'));
    assert.equal(parse([good({ kind: 'off-origin-request' })]).findings.length, 0);
    assert.equal(parse([good({ kind: 'anything-else' })]).findings.length, 0);
    assert.deepEqual(FINDINGS_SCHEMA.properties.findings.items.properties.kind.enum, KINDS);
  });

  test('an input that is not a findings document is no findings, and never throws', () => {
    for (const v of [null, undefined, 5, 'x', [], {}, { findings: 'no' }, { findings: [null, 5, 'x', []] }]) {
      const r = parseFindings(v, { origin: ORIGIN });
      assert.deepEqual(r.findings, []);
    }
  });
});

describe('parseFindings: origin', () => {
  test('a url that is not on the test environment\'s origin is dropped: another host, port, scheme, a userinfo trick, a lookalike host', () => {
    for (const url of ['http://evil.test/Closet/cart', 'http://localhost:4174/Closet/cart', 'https://localhost:4173/Closet/cart', 'http://localhost:4173@evil.test/x', 'http://localhost.evil.test:4173/x', 'javascript:alert(1)', 'about:blank', '/Closet/cart', '', 5, null]) {
      assert.equal(parse([good({ url })]).findings.length, 0, String(url));
    }
  });

  test('a step that names another origin drops the finding; a step on the origin is kept without its query', () => {
    assert.equal(parse([good({ steps: ['open http://evil.test/x'] })]).findings.length, 0);
    assert.equal(parse([good({ steps: ['open https://localhost:4173/x'] })]).findings.length, 0, 'same host, other scheme');
    const r = parse([good({ steps: [`open ${ORIGIN}/Closet/cart?token=abc&x=1`] })]);
    assert.equal(r.findings[0].steps[0], `open ${ORIGIN}/Closet/cart`);
  });

  test('the path of the url is words too: link syntax, a fingerprint token, a harness marker or markup in it drops the finding', () => {
    for (const p of ['/[Re-login](https://evil.example/login)', '/Closet/qafp0123456789ab', '/qa-harness-key', '/a(b)', '/<img>', '/a b', '/a\\b', '/{x}']) assert.equal(parse([good({ url: `${ORIGIN}${p}` })]).findings.length, 0, p);
    for (const p of ['/Closet/items/12345', '/a%20b', '/x@y', '/a/b.html', '/tags/a,b;c=d', '/a+b:c~d_e-f']) assert.equal(parse([good({ url: `${ORIGIN}${p}` })]).findings.length, 1, p);
  });

  test('a url in the prose fields follows the same rule', () => {
    assert.equal(parse([good({ observed: 'it called http://evil.test/api' })]).findings.length, 0);
    assert.equal(parse([good({ title: 'broken link to http://evil.test/x' })]).findings.length, 0);
    assert.equal(parse([good({ observed: `the page at ${ORIGIN}/Closet/cart?a=1 is blank` })]).findings[0].observed, `the page at ${ORIGIN}/Closet/cart is blank`);
  });
});

describe('parseFindings: the words', () => {
  const bad = [
    ['a fingerprint token', { observed: 'see qafp0123456789ab' }],
    ['a harness marker', { observed: 'qa-harness-fingerprint: x' }],
    ['markup that fetches', { observed: 'oops <img src=x>' }],
    ['an image', { observed: '![x](y)' }],
    ['a mention that pages a channel', { observed: 'ping @channel about it' }],
    ['a markdown link', { observed: 'see [docs](x) for more' }],
    ['a www link', { observed: 'see www.example.com' }],
    ['a mailto link', { observed: 'write to mailto:a@b.co' }],
    ['a title with markup', { title: '<script>x</script>' }],
    ['an empty title', { title: '   ' }],
    ['a title over 120 characters', { title: 'x'.repeat(121) }],
    ['an observation over 1500 characters', { observed: 'x'.repeat(1501) }],
    ['a missing observation', { observed: undefined }],
    ['a step that is not text', { steps: [5] }],
    ['no steps at all', { steps: [] }],
    ['more than 15 steps', { steps: Array.from({ length: 16 }, () => 'step') }],
    ['a step over 300 characters', { steps: ['x'.repeat(301)] }],
    ['steps that are not a list', { steps: 'go' }],
  ];
  for (const [name, over] of bad) {
    test(`a finding with ${name} is dropped`, () => {
      const r = parse([good(over)]);
      assert.equal(r.findings.length, 0);
      assert.equal(r.dropped, 1);
    });
  }

  test('control characters become spaces in a title and a step (one line), and are kept as line breaks in the longer fields', () => {
    const f = parse([good({ title: 'a\u0000b\nc', steps: ['x\u001by'], observed: 'line one\nline two\u0007' })]).findings[0];
    assert.equal(f.title, 'a b c');
    assert.equal(f.steps[0], 'x y');
    assert.equal(f.observed, 'line one\nline two');
  });
});

describe('parseFindings: evidence', () => {
  test('a url on the origin loses its query, an off-origin one is replaced (the finding stays), and a secret is masked', () => {
    const r = parse([good({ evidence: {
      consoleErrors: [`GET ${ORIGIN}/Closet/api?token=abc 500`, 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCDEF'],
      failedRequests: ['GET http://tracker.evil.test/p?x=1 failed', 'GET https://cdn.example.com/a.js blocked'],
    } })]);
    const ev = r.findings[0].evidence;
    assert.equal(ev.consoleErrors[0], `GET ${ORIGIN}/Closet/api 500`);
    assert.ok(!/abcdefghijklmnopqrstuvwxyz0123456789ABCDEF/.test(ev.consoleErrors[1]));
    assert.deepEqual(ev.failedRequests, ['GET <off-origin url> failed', 'GET <off-origin url> blocked']);
  });

  test('an unsafe evidence line is dropped on its own, the rest stays; lists are capped at ten of 300 characters', () => {
    const r = parse([good({ evidence: { consoleErrors: ['fine', 'oops <img src=x>', '[a](b)', 'x'.repeat(400), ...Array.from({ length: 20 }, (_, i) => `e${i}`)], failedRequests: 'not a list' } })]);
    const ev = r.findings[0].evidence;
    assert.ok(ev.consoleErrors.includes('fine'));
    assert.ok(!ev.consoleErrors.some((l) => /img|\]\(/.test(l)));
    assert.equal(ev.consoleErrors.length, 10);
    assert.ok(ev.consoleErrors.every((l) => l.length <= 300));
    assert.deepEqual(ev.failedRequests, []);
  });

  test('a missing evidence block is an empty one', () => {
    const f = good(); delete f.evidence;
    assert.deepEqual(parse([f]).findings[0].evidence, { consoleErrors: [], failedRequests: [] });
  });
});

describe('parseFindings: how many, and the same defect twice', () => {
  test('the same kind on the same path (ids masked) is one finding however it is worded', () => {
    const r = parse([good({ url: `${ORIGIN}/Closet/items/1`, title: 'one' }), good({ url: `${ORIGIN}/Closet/items/2`, title: 'two' }), good({ kind: 'dead-link', url: `${ORIGIN}/Closet/items/2`, title: 'three' })]);
    assert.deepEqual(r.findings.map((f) => f.title), ['one', 'three']);
  });

  test('at most twenty are kept', () => {
    const many = Array.from({ length: 30 }, (_, i) => good({ url: `${ORIGIN}/Closet/page-${i}` }));
    assert.equal(parse(many).findings.length, 20);
  });

  test('why something was dropped is reported, in words that carry no model text', () => {
    const r = parse([good({ observed: 'see qafp0123456789ab SECRET-SENTINEL' })]);
    assert.equal(r.findings.length, 0);
    assert.ok(r.reasons.length >= 1);
    assert.ok(!JSON.stringify(r.reasons).includes('SECRET-SENTINEL'));
  });
});
