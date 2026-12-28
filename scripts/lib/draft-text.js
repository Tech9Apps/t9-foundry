'use strict';

// What may not appear in words a model wrote that code will put in front of a person or a tracker. Shared by both kinds of model session (the draft session of Phase 4,
// scripts/autonomy/lib/headless.js, and the exploratory session of Phase 5, scripts/explore/findings.js), so there is one definition.

// A tracker renders HTML and Markdown: "&#64;" shows as "@" and "\." as ".". So both checks read the text as written, with character references decoded, and
// with Markdown's backslash escapes removed. "<" and ">" are never decoded: a bug about "&lt;script&gt;" shown on a page is ordinary wording.
const NAMED = { commat: '@', colon: ':', sol: '/', period: '.', num: '#', excl: '!', lowbar: '_', bsol: '\\', nbsp: ' ', Tab: ' ', NewLine: ' ' };
function decoded(text) {
  return text.replace(/&(?:#[xX]([0-9A-Fa-f]+)|#(\d+)|(commat|colon|sol|period|num|excl|lowbar|bsol|nbsp|Tab|NewLine));?/g, (all, hex, dec, name) => {
    if (name) return NAMED[name];
    const code = parseInt(hex || dec, hex ? 16 : 10);
    return code === 60 || code === 62 || code > 0x10ffff ? all : String.fromCodePoint(code);
  });
}
function readings(text) {
  const d = decoded(String(text));
  return [...new Set([String(text), d, d.replace(/\\([!-/:-@[-`{-~])/g, '$1')])];
}

// A tag that points somewhere. Also read with quoted values emptied, so that a ">" or "<" inside one does not end the tag early. Before the last ">" any spacing
// counts; after it (a tag left open, which the HTML that follows can close) only an attribute written without spaces, or "qty<min and action = remove" would count.
const ATTRIBUTE = '<[a-z][^<>]*[\\s/"\'](?:href|src|srcset|action|formaction|poster|background|style)';
const CLOSED = new RegExp(`${ATTRIBUTE}\\s*=`, 'i');
const OPEN = new RegExp(`${ATTRIBUTE}=\\S`, 'i');
function pointingTag(text) {
  return [text, text.replace(/"[^"]*"|'[^']*'/g, '""')].some((t) => {
    const end = t.lastIndexOf('>') + 1;
    return CLOSED.test(t.slice(0, end)) || OPEN.test(t.slice(end));
  });
}

// A draft may not carry another failure's fingerprint token (plan.js decides a bug already exists by finding a token in its text), any harness marker (code adds the right one), an image or markup
// that fetches from a server, or a mention that pages a whole channel. `own` is the one token the text may carry ('' for none).
function unsafeDraft(text, own) {
  return readings(text).some((t) => unsafeReading(t, own));
}

function unsafeReading(text, own) {
  if ((text.match(/qafp[0-9a-f]{12}/g) || []).some((t) => t !== own)) return true;
  if (/qa-harness-/i.test(text)) return true;
  if (/!\[|<\s*\/?\s*(img|script|iframe|svg|a|link|style|object|embed|form|input|meta|video|audio|source|track|base|picture|button|textarea|select|math|frame|frameset|applet|body|html|head|template|noscript|details|dialog)\b/i.test(text)) return true;
  if (/<image[\s/]/i.test(text) || pointingTag(text)) return true; // HTML reads <image> as <img>
  // "group/project#3" writes a cross-reference on another project's item. Not inside a URL, which is a link and judged as one.
  if (/(?:^|[^\w./-])\w[\w.-]*(?:\/[\w.-]+)+[#!]\d+(?![A-Za-z0-9])/.test(text.replace(/https?:\/\/[^\s<>"')\]]*/gi, ' '))) return true;
  if (/^(?:[^\S\n]|[>*+-]|\d+[.)])*\[[^\]\n]+\]:\s*\S/m.test(text)) return true; // a reference-style link target, also in a quote or a list
  if (/(?:^|[^A-Za-z0-9@])@[A-Za-z0-9][\w-]*(?:\/[\w-]+)?/.test(text)) return true; // a mention: a person, a team, or everyone (an address like a@b.co has a word before the at-sign and is left alone)
  return /(?<![A-Za-z0-9])(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\s+#\d+/i.test(text); // a keyword that closes an issue when it is read by a tracker
}

// unsafeDraft does not block a plain link. This says whether there is one: a scheme (http://, ftp://, javascript://), a "<scheme:...>" autolink, a www host, a
// markdown link target `](`, a mailto or an email address.
const LINK = /[A-Za-z][A-Za-z0-9+.-]*:\/\/|<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>|(?<![A-Za-z0-9])www\.|\]\(|\bmailto:/i;

// A tracker makes an email address a mailto link. The reserved names are what made-up test data uses; "logo@2x.png" and a stack frame's "fn@cart.js" are files.
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@((?:[A-Za-z0-9_-]+\.)+[A-Za-z]{2,})/g;
const harmlessDomain = (d) => /(^|\.)example\.(com|net|org)$|\.(test|invalid|png|jpe?g|gif|svg|webp|[cm]?js|jsx|tsx?)$/i.test(d);
// ("a@example.com@evil.io": a harmless first half does not cover what follows it)
const maskEmails = (text) => String(text).replace(EMAIL, (all, domain, at, whole) => (harmlessDomain(domain) && whole[at + all.length] !== '@' ? all : '(email-address)'));

function hasLink(text) {
  return readings(text).some((t) => LINK.test(t) || maskEmails(t) !== t);
}

module.exports = { unsafeDraft, hasLink, maskEmails };
