'use strict';
// Round 8 Part L (Dec 22, 2026): L-1 inbound-email removal
// confirmation, L-2 TOTP self-enrolment, L-3 legal rules,
// L-4 duplicate-score counting, L-5 hidden test profile gate.
// Pure-helper assertions and source checks; the live handler
// was exercised end to end on a hidden test profile that was
// deleted afterwards (see the Part L report).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const inbound = require('../lib/inbound-email');
const totp = require('../lib/totp');
const qr = require('../lib/qr');
const { selectCountedIds } = require('../lib/duplicate-counting');
let failures = 0;
function ok(cond, label) { if (!cond) { failures++; console.error('FAIL:', label); } }
function has(hay, needle, label) { ok(hay.includes(needle), label + ' (missing: ' + needle.slice(0, 90) + ')'); }
function lacks(hay, needle, label) { ok(!hay.includes(needle), label + ' (found: ' + needle.slice(0, 90) + ')'); }

// L-1 acceptance: all three conditions, forged and nonmatch refused.
const passSpf = 'mx.cloudflare.net; spf=pass smtp.mailfrom=office@stmary.example.org; dmarc=pass header.from=stmary.example.org';
const passDkim = 'mx.cloudflare.net; dkim=pass header.d=stmary.example.org; spf=neutral smtp.mailfrom=x@other.example.net';
let v = inbound.matchSender({ from: 'Father <pastor@stmary.example.org>', authHeader: passSpf, officialDomains: ['stmary.example.org'] });
ok(v.ok && v.reason === 'official-domain', 'L-1 official domain + SPF pass accepted');
v = inbound.matchSender({ from: 'pastor@mail.stmary.example.org', authHeader: 'dkim=pass header.d=stmary.example.org', officialDomains: ['stmary.example.org'] });
ok(v.ok, 'L-1 subdomain sender, parent DKIM accepted');
v = inbound.matchSender({ from: 'pastor@stmary.example.org', authHeader: 'spf=fail smtp.mailfrom=office@stmary.example.org; dkim=fail header.d=stmary.example.org', officialDomains: ['stmary.example.org'] });
ok(!v.ok && v.reason === 'forged', 'L-1 forged sender refused');
v = inbound.matchSender({ from: 'pastor@stmary.example.org', authHeader: 'spf=pass smtp.mailfrom=office@evil.example.net; dkim=pass header.d=evil.example.net', officialDomains: ['stmary.example.org'] });
ok(!v.ok && v.reason === 'forged', 'L-1 pass for unrelated domain is forged');
v = inbound.matchSender({ from: 'someone@otherparish.example.org', authHeader: 'spf=pass smtp.mailfrom=someone@otherparish.example.org', officialDomains: ['stmary.example.org'] });
ok(!v.ok && v.reason === 'nonmatch', 'L-1 authenticated non-matching address refused');
v = inbound.matchSender({ from: 'stmaryoffice@gmail.com', authHeader: 'dkim=pass header.d=gmail.com', officialDomains: ['stmary.example.org'], publishedEmails: [{ email: 'stmaryoffice@gmail.com', source_url: 'https://stmary.example.org/contact' }] });
ok(v.ok && v.reason === 'published-address' && v.sourceUrl.includes('/contact'), 'L-1 published free-mail address accepted with source');
v = inbound.matchSender({ from: 'pastor@stmary.example.org.evil.example.net', authHeader: 'spf=pass smtp.mailfrom=x@stmary.example.org.evil.example.net', officialDomains: ['stmary.example.org'] });
ok(!v.ok, 'L-1 lookalike domain refused');
ok(inbound.extractCodes('code: ABC234 please').join() === 'ABC234', 'L-1 code extraction');
ok(inbound.extractCodes('xABC2345').length === 0, 'L-1 code inside longer token ignored');
ok(inbound.NONMATCH_STATUS.startsWith('We received an email from an address we could not match'), 'L-1 nonmatch status wording');
ok(inbound.extractPublishedEmails('<a href="mailto:Office@StMary.org">mail</a> pic@x.png').join() === 'office@stmary.org', 'L-1 published email extraction');

// L-1 wiring and fallback shape.
has(server, "app.post('/api/inbound-email'", 'L-1 handler route');
has(server, "INBOUND_EMAIL_LIVE", 'L-1 live flag');
has(server, "remove@ratemyfather.com</strong> from an address at your parish or diocese", 'L-1 status instruction');
has(server, "name=\"outcome\" value=\"ratings_off\"", 'L-1 outcome choice up front');
has(server, "applyRemovalOutcome(row, outcome, { sendMail: false })", 'L-1 no outgoing mail');
has(server, "status IN ('approved','hidden_test')", 'L-5 hidden test gate');
lacks(server, '[requests@ratemyfather.com]', 'L-3 owner placeholder gone');

// L-2 TOTP: RFC 6238 vector, enrolment never required before confirm.
ok(totp.totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1) === '287082', 'L-2 RFC 6238 vector');
const secret = totp.generateSecret();
ok(secret.length === 32, 'L-2 secret is 32 base32 chars');
const now = 1700000000000;
const code = totp.totpCode(secret, Math.floor(now / 30000));
ok(totp.verifyTotp(secret, code, now) === Math.floor(now / 30000), 'L-2 verify returns counter');
ok(totp.verifyTotp(secret, '000000', now) === -1 || code === '000000', 'L-2 wrong code refused');
const enc = totp.encryptText(secret, 'base-secret');
ok(totp.decryptText(enc, 'base-secret') === secret, 'L-2 secret encryption round trip');
ok(totp.decryptText(enc, 'rotated-secret') === null, 'L-2 rotated key decrypts to null, not a crash');
const recovery = totp.generateRecoveryCodes(8);
ok(recovery.length === 8 && totp.recoveryCodeHash(recovery[0]) !== totp.recoveryCodeHash(recovery[1]), 'L-2 recovery codes distinct');
has(server, "app.post('/owner/totp/start'", 'L-2 enrolment start behind sign-in');
has(server, 'Add an authenticator app', 'L-2 enrolment offer wording');
has(server, 'required only from the moment you confirm', 'L-2 never locked out wording');
lacks(server, 'add OWNER_TOTP_SECRET with a base32 secret from your authenticator app', 'L-2 Render setup step retired');
// QR encoder pinned: validated module-for-module against the
// qrcode package during development (versions 1-6, mask 0).
const m = qr.buildMatrix('otpauth://totp/RateMyFather?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=RateMyFather');
const hash = crypto.createHash('sha256').update(m.modules.map((r) => r.join('')).join('\n')).digest('hex');
ok(m.version === 6 && hash === '06b3db3ce2b1a1720efd42063e8ef44b166bdb5f7e598cb6d8d952030ef5f129', 'L-2 QR modules pinned');
ok(qr.qrSvg('HELLO').includes('<svg'), 'L-2 QR svg renders');

// L-3 legal rules: exact F4/F11, withdrawn claims absent.
has(server, 'To confirm a request from a listed priest, we ask for an email carrying a one-time code, sent from an address at his parish or diocese or one published on its website. We do not treat any other address as proof, and we never ask for identity documents.', 'L-3 F4 exact');
has(server, 'Removal requests: we keep the request, the official address that confirmed it and the dates, for 3 years.', 'L-3 F11 exact');
has(server, 'No designated agent registration is claimed.', 'L-3 copyright honest sentence stays');
has(server, 'Operated by RateMyFather.', 'L-3 operator line stays');
lacks(server, '[legal name]', 'L-3 no legal-name placeholder');
lacks(server, 'New York County', 'L-3 F8 court clause withdrawn');
lacks(server, 'limited to 100 US', 'L-3 F8 liability cap withdrawn');
has(server, 'does not claim that the site or its owner is immune from suit', 'L-3 F9 untouched');

// L-4 duplicate counting chain.
const day = 86400000;
const rows = [
  { id: 1, priest_id: 9, pace: 5, homily: 5, likability: 5, created_at: new Date(0) },
  { id: 2, priest_id: 9, pace: 5, homily: 5, likability: 5, created_at: new Date(6 * day) },
  { id: 3, priest_id: 9, pace: 5, homily: 5, likability: 5, created_at: new Date(12 * day) },
  { id: 4, priest_id: 9, pace: 5, homily: 5, likability: 4, created_at: new Date(1 * day) },
  { id: 5, priest_id: 10, pace: 5, homily: 5, likability: 5, created_at: new Date(1 * day) },
];
const counted = selectCountedIds(rows);
ok(counted.has(1) && !counted.has(2) && counted.has(3) && counted.has(4) && counted.has(5), 'L-4 chain: day0 counts, day6 not, day12 counts');
const burst = Array.from({ length: 6 }, (_, i) => ({ id: 20 + i, priest_id: 7, pace: 3, homily: 5, likability: 5, created_at: new Date(i * 3600000) }));
ok(selectCountedIds(burst).size === 1, 'L-4 same-day burst counts once');
has(server, 'countedReviewSql', 'L-4 counted predicate wired');
has(server, 'recomputeDuplicateCounting(pid)', 'L-4 recompute on review insert');

// Preserve prior steers in touched surfaces.
has(server, 'vault--unlocked', 'vault swing preserved');
has(server, 'Buy the creator a coffee', 'coffee support preserved');
has(server, 'Invite your parish', 'share block preserved');

if (failures) { console.error(failures + ' Round 8 Part L failures'); process.exit(1); }
console.log('test-round8-l: all assertions passed');
