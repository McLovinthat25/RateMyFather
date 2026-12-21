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
for (const good of ['Hard to connect', 'Hard to follow', 'Hard to approach', 'Deeply welcoming', 'Warmth']) ok(server.includes(good), 'anchor: ' + good);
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
ok(server.includes('not re-added unless he asks to return'), 'moderation: voluntary removal');
// Updated date on info pages.
ok(server.includes('Last updated: December 21, 2026.'), 'status date updated');


// Iteration edge cases: prohibited categories must not auto-approve.
const { screenReview } = require(path.join(root, 'lib/screening.js'));
for (const text of [
  'He is homosexual', 'He has early Parkinson disease', 'He broke the seal of confession',
  'He charges $500 for a baptism', 'He plagiarized his homily',
  'The parish paid me for a five star review', 'Our pastor asked us all to give him five stars',
  'He is a fake priest', 'His accent is so thick nobody could follow',
  'Walking fossil, comb-over deserves its own pew', 'I am Father John, thank you',
  'There will be a bomb at Sunday Mass tomorrow', 'I will kill myself after Mass',
  'Wrong Father Smith, this is a different man with the same name'
]) ok(screenReview(text, '').outcome !== 'approve', 'screening holds: ' + text);
ok(screenReview('Warm homily, I felt welcomed and could follow it.', '').outcome === 'approve', 'clean respectful review approves');
for (const phrase of ['Identity, mistaken listings, and notice integrity', 'knowingly false, duplicate, or coercive notice',
  'minimal suppression record', 'Category:', 'Exact words or listing at issue', 'good faith',
  'Your reference is', 'Wrong priest or mistaken identity', 'You are acting on', 'If this is not the priest you mean']) {
  ok(server.includes(phrase), 'iteration: ' + phrase);
}
const reviewCopy = fs.readFileSync(path.join(root, 'lib/review-copy.js'), 'utf8');
ok(reviewCopy.includes('988'), 'crisis signposting');
ok(!server.includes('A real shepherd'), 'vocation judgment anchor removed');
// Formal removal path is explicit on the profile and the form (Dec 20).
for (const phrase of ['Your voice belongs here too', 'correct?type=removal',
  'If you are this priest and want your profile removed',
  'No reason is needed', 'not re-added unless he asks to return',
  "['correction', 'reply', 'removal'].includes(req.query.type)"]) {
  ok(server.includes(phrase), 'removal path: ' + phrase);
}

if (fail) { console.error(fail + ' failures'); process.exit(1); }
console.log('test-respect-legal-dec19: all checks passed');
