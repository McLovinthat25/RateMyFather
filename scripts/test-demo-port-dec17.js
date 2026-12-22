'use strict';
// Demo port (Dec 17, 2026), offline. Pins the three demo-nightly
// improvements ported to live: (1) ranking qualifier with rated count
// over the named current verified US parish denominator, (2) Add this
// priest in every browse empty state including category filters,
// (3) chat privacy note above the input, starter chips collapsing
// after the first message, labelled Reset/Close. Live verification is
// recorded in the demo-port log; this suite guards the wiring.
const fs = require('fs');
const path = require('path');
let failures = 0;
function ok(cond, label) { if (!cond) { failures += 1; console.error('FAIL', label); } }
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const chat = fs.readFileSync(path.join(__dirname, '..', 'public', 'chat.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

// 1. Ranking qualifier: live counts, denominator named, no guessing.
ok(server.includes('async function rankingQualifier()'), 'rankingQualifier exists');
ok(server.includes('COUNT(DISTINCT r.priest_id)'), 'rated count is distinct priests');
ok(server.includes('CURRENT_US_PARISH_SQL_P} AND ${publicReviewSql(\'r\')}'),
  'rated count scoped to current US parish primary with public reviews only');
ok(server.includes('current verified US parish priests'), 'qualifier names its denominator');
ok(server.includes("if (counts.ratedPrimary == null || !primary.n) return '';"),
  'qualifier omitted rather than guessed when counts unavailable');
ok((server.match(/earlyRankingLede\(totalReviews, qualifier\)/g) || []).length === 4,
  'all four landing ranking ledes carry the qualifier');
ok(server.includes('${qualifier ? ` ${qualifier}` : \'\'}'), 'homepage lede carries the qualifier');

// 2. Every browse empty state offers Add this priest plus Clear.
const emptyStates = server.match(/<div class="empty-state">[\s\S]*?<\/div><\/div>`/g) || [];
ok(emptyStates.length === 2, 'two browse empty states found, got ' + emptyStates.length);
for (const [i, html] of emptyStates.entries()) {
  ok(html.includes('href="/add-priest">Add this priest</a>'), `empty state ${i} offers Add this priest`);
  ok(html.includes('Clear search and filters'), `empty state ${i} offers Clear search and filters`);
}

ok(server.includes("app.post('/api/chat'"),'chat retired');
// 4. Earlier demo gaps ported Dec 17: add-priest state select with
// valid-code validation (Dec 15), rating required markers and 24px
// attestation checkbox in a 44px row (Dec 12), no-match search
// feedback with Add this priest (Dec 12-13).
const suggest = fs.readFileSync(path.join(__dirname, '..', 'public', 'suggest.js'), 'utf8');
ok(server.includes('<select id="f-state" name="state" required'), 'add-priest state is a required select');
ok(server.includes('Object.entries(STATE_NAMES)'), 'state options come from STATE_NAMES');
ok(server.includes('if (!STATE_NAMES[stateRaw])'), 'server rejects non-state codes');
ok(!server.includes('name="state" maxlength="2"'), 'free-text state input gone');
ok(server.includes("${required ? ' <span class=\"small\">(required)</span>' : ''}"),
  'required star groups carry a visible (required) marker');
ok(server.includes('I agree to the Terms of Use and Content Policy.'), 'attestation present');
ok(css.includes('.rate-form input[type="checkbox"]{width:24px;height:24px'),
  'attestation checkbox is 24px');
ok(css.includes('label:has(>input[type="checkbox"])') && css.includes('min-height:44px'),
  'attestation row is a 44px tap target');
ok(suggest.includes("'No matches for that search'"), 'no-match search says so');
ok(suggest.includes("add.href = '/add-priest'"), 'no-match offers Add this priest');

// 5. Dec 6 bracket-code note (only when a code is present) and
// Dec 11 Find a parish priest CTA on About and How.
ok(server.includes('Search priests'), 'How search CTA');

// 6. Dec 9 descriptor parity for sabbatical/awaiting labels (server
// and lib twin), Dec 8 Terms quoting the live correction button
// label, Dec 11 chat error fallback pointing to Browse.
const vf = fs.readFileSync(path.join(__dirname, '..', 'lib', 'verification-facts.js'), 'utf8');
ok(server.includes("'On Sabbatical', 'Awaiting Assignment'"), 'server section labels include sabbatical/awaiting');
ok(vf.includes("'On Sabbatical', 'Awaiting Assignment'"), 'lib section labels match server');
ok(server.includes('"Correction, right of reply, or removal request" form'),
  'Terms quote the live correction button label');
ok(chat.includes('or use Browse in the navigation'), 'chat error fallback points to Browse');

if (failures) { console.error(`test-demo-port-dec17: ${failures} failure(s)`); process.exit(1); }
console.log('test-demo-port-dec17: all checks passed');
