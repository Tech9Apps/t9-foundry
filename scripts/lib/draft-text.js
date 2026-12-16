'use strict';

// What may not appear in words a model wrote that code will put in front of a person or a tracker. Shared by both kinds of model session (the draft session of Phase 4,
// scripts/autonomy/lib/headless.js, and the exploratory session of Phase 5, scripts/explore/findings.js), so there is one definition.

// A draft may not carry another failure's fingerprint token (plan.js decides a bug already exists by finding a token in its text), any harness marker (code adds the right one), an image or markup
// that fetches from a server, or a mention that pages a whole channel. `own` is the one token the text may carry ('' for none).
function unsafeDraft(text, own) {
  if ((text.match(/qafp[0-9a-f]{12}/g) || []).some((t) => t !== own)) return true;
  if (/qa-harness-/i.test(text)) return true;
  if (/!\[|<\s*\/?\s*(img|script|iframe|svg|a|link|style|object|embed|form|input|meta|video|audio|source|track|base|picture|button|textarea|select|math|frame|frameset|applet|body|html|head|template|noscript|details|dialog)\b/i.test(text)) return true;
  if (/^\s*\[[^\]\n]+\]:\s*\S/m.test(text)) return true; // a reference-style link target
  if (/(?:^|[^\w@])@[A-Za-z0-9][\w-]*(?:\/[\w-]+)?/.test(text)) return true; // a mention: a person, a team, or everyone (an address like a@b.co has a word before the at-sign and is left alone)
  return /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\s+#\d+/i.test(text); // a keyword that closes an issue when it is read by a tracker
}

// unsafeDraft does not block a plain link. This says whether there is one: a scheme (http://, ftp://, javascript://), a www host, a markdown link target `](` or a mailto.
const LINK = /[A-Za-z][A-Za-z0-9+.-]*:\/\/|\bwww\.|\]\(|\bmailto:/i;
function hasLink(text) {
  return LINK.test(String(text));
}

module.exports = { unsafeDraft, hasLink };
