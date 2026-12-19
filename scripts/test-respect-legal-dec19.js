'use strict';
// Respect + legal protections pass (Dec 19, 2026), after Fr. Gill's
// email: respectful framing, softer anchors, stronger terms.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const copy = require(path.join(root, 'lib/review-copy.js'));
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.error('FAIL', m); } };

// Respect framing in the shared review copy.
ok(copy.MASS_HOMILY_INTRO_HTML.includes('not a judgment of a priest'), 'intro: not a judgment');
ok(copy.MASS_HOMILY_INTRO_HTML.includes('spoken of with respect'), 'intro: respect');
ok(copy.MASS_HOMILY_LEAVE_OUT_HTML.includes('mockery of appearance'), 'leave-out: mockery');
ok(!copy.MASS_HOMILY_GUIDE_HTML.includes('how likable he seemed'), 'intro: warmth not likable');

// Softer anchors, no demeaning labels.
for (const bad of ["'Off-putting'", "'Lost me'", "'Forgettable'", "'Run down'", 'Cold or off-putting']) {
  ok(!server.includes(bad), 'anchor removed: ' + bad);
}
for (const good of ['Hard to connect', 'Hard to follow', 'Reserved']) ok(server.includes(good), 'anchor: ' + good);
ok(!server.includes('1 is not likable'), 'how page likability softened');

// Reviewer commitment at the point of submission.
ok(server.includes('contains no false statement of fact'), 'attestation: no false fact');
ok(server.includes('agree to the Terms of Use'), 'attestation: terms agreement');
ok(server.includes('speak of the priest with respect'), 'form rules: respect');

// Terms: purpose, promises, prohibited, notices, copyright,
// disclaimer, indemnity, severability, voluntary removal.
for (const phrase of ['Purpose and respect', 'voluntary service', 'What you promise when you submit',
  'Prohibited content', 'paid, incentivized, or coordinated reviews',
  'Notices, corrections, and right of reply', 'within 2 business days and decide them within 10 days',
  'Copyright', 'provided as is', 'indemnify', 'severability', 'does not claim that the site or its owner is immune', 'temporarily hidden while it is reviewed', 'does not create, buy, sell, or incentivize reviews', 'Our own words and calculations', 'repeat infringers', 'valid legal process', 'not a promise of absolute anonymity', 'counter notice']) {
  ok(server.includes(phrase), 'terms: ' + phrase);
}
// Moderation page dignity lead.
ok(server.includes('Respect first.'), 'moderation: respect lead');
ok(server.includes('suppressed from being re-added'), 'moderation: voluntary removal');
// Updated date on info pages.
ok(server.includes('Last updated: December 19, 2026.'), 'status date updated');

if (fail) { console.error(fail + ' failures'); process.exit(1); }
console.log('test-respect-legal-dec19: all checks passed');
