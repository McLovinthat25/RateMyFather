'use strict';
// Inbound removal-confirmation email (Round 8 L-1). Pure
// decision helpers; the HTTP handler and storage live in
// server.js, and the Cloudflare Email Worker that forwards
// mail to the handler is docs/cloudflare-email-worker.js.
//
// Acceptance needs all three, per the brief:
//   1. the message passes SPF or DKIM for the sender's domain
//      (aligned: the authenticated domain is the From domain
//      or a subdomain/parent of it, never an unrelated domain);
//   2. the body carries the six-character code of an open
//      request (checked by the handler against the store);
//   3. the sender's domain is the website domain stored for
//      that priest's parish or diocese, or the sender's full
//      address is one published on that parish's or diocese's
//      website (the published_contact_emails registry).
// A forged sender (authentication fails, or passes only for an
// unrelated domain) and a non-matching address both change
// nothing; the status page wording is the same either way.
const crypto = require('crypto');

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0, 1
function generateCode() {
  let out = '';
  const bytes = crypto.randomBytes(6);
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}
function codeHash(code) {
  return crypto.createHash('sha256').update('rmf-removal-code:' + String(code || '').trim().toUpperCase()).digest('hex');
}
// Codes are matched as standalone tokens so a code quoted inside
// a longer word or a forwarded thread header does not count.
function extractCodes(text) {
  const found = new Set();
  const re = new RegExp(`(?<![A-Za-z0-9])[${CODE_ALPHABET}]{6}(?![A-Za-z0-9])`, 'g');
  for (const m of String(text || '').toUpperCase().matchAll(re)) found.add(m[0]);
  return [...found];
}

function parseAddress(raw) {
  const s = String(raw || '').trim();
  const angled = s.match(/<([^<>\s]+@[^<>\s]+)>/);
  const addr = (angled ? angled[1] : s).trim().toLowerCase();
  const m = addr.match(/^[^@\s]+@([a-z0-9.-]+\.[a-z]{2,})$/);
  if (!m) return null;
  return { address: addr, domain: m[1].replace(/^www\./, '') };
}
function domainOfUrl(u) {
  try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch (e) { return ''; }
}
// Aligned when equal, or one is a subdomain of the other
// (mail.parish.org authenticating for parish.org and the
// reverse both count; parish.org.evil.com never does).
function domainsAligned(a, b) {
  if (!a || !b) return false;
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}

// Parse an Authentication-Results header value as set by the
// receiving provider (Cloudflare). Returns the mechanisms that
// passed and the domain each pass was for.
function parseAuthResults(header) {
  const out = { spf: null, dkim: null, dmarc: null };
  const s = String(header || '');
  for (const mech of ['spf', 'dkim', 'dmarc']) {
    const m = s.match(new RegExp(`\\b${mech}\\s*=\\s*(pass|fail|softfail|neutral|none|temperror|permerror)`, 'i'));
    if (m) out[mech] = m[1].toLowerCase();
  }
  const domains = [];
  const dkimD = s.match(/header\.d\s*=\s*([a-z0-9.-]+\.[a-z]{2,})/i);
  if (dkimD) domains.push({ mech: 'dkim', domain: dkimD[1].toLowerCase() });
  const dkimI = s.match(/header\.i\s*=\s*@?([a-z0-9.-]+\.[a-z]{2,})/i);
  if (dkimI) domains.push({ mech: 'dkim', domain: dkimI[1].toLowerCase() });
  const mailfrom = s.match(/smtp\.mailfrom\s*=\s*"?([^";\s]+)"?/i);
  if (mailfrom) {
    const parsed = parseAddress(mailfrom[1].includes('@') ? mailfrom[1] : 'x@' + mailfrom[1]);
    if (parsed) domains.push({ mech: 'spf', domain: parsed.domain });
  }
  const helo = s.match(/smtp\.helo\s*=\s*([a-z0-9.-]+\.[a-z]{2,})/i);
  if (helo) domains.push({ mech: 'spf', domain: helo[1].toLowerCase() });
  out.passDomains = domains;
  return out;
}

// True only when SPF or DKIM passed AND the pass was for a
// domain aligned with the From domain. A pass with no domain
// named in the header is not trusted: the Worker forwards the
// provider's full Authentication-Results, which names it.
function authenticationOk(fromDomain, auth) {
  if (!fromDomain || !auth) return false;
  return (auth.passDomains || []).some(
    (d) => auth[d.mech] === 'pass' && domainsAligned(d.domain, fromDomain),
  );
}

// The sender-match decision, given the official website domains
// for the priest and the published contact addresses registry
// rows for him. Returns { ok, reason, matchedVia, sourceUrl }.
function matchSender({ from, authHeader, officialDomains = [], publishedEmails = [] }) {
  const parsed = parseAddress(from);
  if (!parsed) return { ok: false, reason: 'unparseable-from' };
  const auth = parseAuthResults(authHeader);
  if (!authenticationOk(parsed.domain, auth)) {
    return { ok: false, reason: 'forged', from: parsed, auth };
  }
  const published = publishedEmails.find(
    (r) => String(r.email || '').toLowerCase() === parsed.address,
  );
  if (published) {
    return { ok: true, reason: 'published-address', from: parsed, auth, sourceUrl: published.source_url || null };
  }
  const domainHit = officialDomains.find((d) => d && domainsAligned(parsed.domain, String(d).toLowerCase()));
  if (domainHit) {
    return { ok: true, reason: 'official-domain', from: parsed, auth, sourceUrl: `https://${domainHit}` };
  }
  return { ok: false, reason: 'nonmatch', from: parsed, auth };
}

// Published contact addresses found on a parish/diocese page,
// for the registry the next crawl fills (L-1 step 4). Only
// mailto links and plain addresses in the page text; free-mail
// addresses count here, because a small parish may publish one,
// and the match above is on the full address, not the domain.
function extractPublishedEmails(html) {
  const found = new Set();
  const re = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
  for (const m of String(html || '').matchAll(re)) {
    const addr = m[0].toLowerCase().replace(/[.,;:]+$/, '');
    if (!/\.(png|jpe?g|gif|webp|svg)$/.test(addr)) found.add(addr);
  }
  return [...found];
}

const NONMATCH_STATUS = 'We received an email from an address we could not match to the parish or diocese. Please send it from the address listed on the parish or diocesan website, or ask the diocesan office to send it.';

module.exports = {
  CODE_ALPHABET, generateCode, codeHash, extractCodes,
  parseAddress, domainOfUrl, domainsAligned, parseAuthResults,
  authenticationOk, matchSender, extractPublishedEmails,
  NONMATCH_STATUS,
};
