// Priest-friendly pass Dec 21, 2026: respect-first copy/UX, honest
// ratings unchanged, removal easier, reply/prayer above reviews.
const fs = require('fs');
const assert = require('assert');
const s = fs.readFileSync(__dirname + '/../server.js', 'utf8');
const chat = fs.readFileSync(__dirname + '/../public/chat.js', 'utf8');
const saved = fs.readFileSync(__dirname + '/../public/saved.js', 'utf8');

// For-priests landing + nav/footer + sitemap
assert.ok(s.includes("app.get('/for-priests'"), 'for-priests route');
assert.ok(s.includes('Father, thank you for your ministry.'), 'thanks first');
assert.ok(s.includes('never measures your holiness'), 'not holiness/worth');
assert.ok(s.includes('no reason is needed, your profile and reviews are unpublished'), 'removal plain');
assert.ok(s.includes('href="/for-priests">For priests</a>'), 'nav/footer link');
assert.ok(s.includes("'/for-priests', '/contact'"), 'sitemap includes for-priests');

// Consumer framing out
for (const bad of ['Rate your Mass.', 'Rate your priest', '>Rate this priest</a>',
  'Who is rated for a quick Mass?', 'Shortest Sunday Masses', 'Highest homily averages',
  '<h2>Highest rated', 'Be the first to rate']) {
  assert.ok(!s.includes(bad), 'harsh copy removed: ' + bad);
}
assert.ok(!chat.includes('quick Mass') && !chat.includes('lovable priest'), 'chat greeting softened');
assert.ok(!saved.includes('Be the first to rate'), 'saved card softened');
assert.ok(s.includes('Share your Mass experience'), 'experience CTA');
assert.ok(s.includes('Warmest averages so far'), 'averages not crown');
assert.ok(s.includes('What visitors shared'), 'profile heading');

// Prayer + priest response above reviews, not buried
const prayAt = s.indexOf('${praySection}\n  ${responsesHtml}\n  <section class="reviews-section">');
assert.ok(prayAt > 0, 'prayer and response precede reviews');
assert.strictEqual((s.match(/\$\{praySection\}/g) || []).length, 1, 'prayer rendered once');
assert.strictEqual((s.match(/\$\{responsesHtml\}/g) || []).length, 1, 'response rendered once');

// Priest band with direct type links
assert.ok(s.includes('correct?type=reply') && s.includes('correct?type=removal'), 'direct reply/removal links');
assert.ok(s.includes('Thank you for your ministry. Your voice belongs here too'), 'priest band');

// Removal needs no details, warm confirmation
assert.ok(s.includes("req.body.type !== 'removal'"), 'removal details optional server-side');
assert.ok(s.includes('(removal requested, no reason given)'), 'removal stored without reason');
assert.ok(s.includes('thank you for your ministry. Your removal request needs no reason'), 'warm removal confirmation');
assert.ok(s.includes('optional for removal, no reason needed'), 'details optional label in form');

// Share card carries no score; meta is experience-framed
assert.ok(s.includes("const score = 'Mass and homily experiences from the pews';"), 'OG no score');
assert.ok(s.includes('Visitors shared ${st.n} Mass experience'), 'meta experience-framed');

// Gratitude prompt; rating math untouched
assert.ok(s.includes('Gratitude is part of an honest account'), 'gratitude prompt');
assert.ok(s.includes('return (Number(st.homily) + Number(st.likability)) / 2;'), 'overall math unchanged');
console.log('test-priest-friendly-dec21 ok');
