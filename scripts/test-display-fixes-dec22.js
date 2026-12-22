// Display fixes Dec 22, 2026: small samples never read as a verdict.
// Count inside the score box at <=2 reviews (card and profile), one
// visitor framing on single-review profiles, no average in the search
// snippet under 3 reviews, priest reply band present above reviews.
const fs = require('fs');
const assert = require('assert');
const s = fs.readFileSync(__dirname + '/../server.js', 'utf8');

// Count in score box, both surfaces, threshold exactly <=2
const countBits = s.match(/st && st\.n <= 2 \? `<span class="lbl score-count">/g) || [];
assert.strictEqual(countBits.length, 2, 'count in card + profile score boxes');

// One-visitor framing, single review only
assert.ok(s.includes("st && st.n === 1 ? '<p class=\"small\">This score reflects one visitor"),
  'single-review framing line');
assert.ok(s.includes('A single visit is a beginning, not a verdict'), 'framing wording');

// Snippet: average only at >=3; under 3 no average/category numbers
assert.ok(s.includes('const profileDesc = st && st.n >= 3'), 'snippet average gated at 3');
const under3 = s.slice(s.indexOf(': st && st.n\n    ? metaDescription('));
assert.ok(under3.slice(0, 400).includes('Mass experience${st.n === 1'),
  'under-3 snippet keeps count');
assert.ok(!under3.slice(0, 400).includes('averaging'), 'under-3 snippet has no average');
assert.ok(!under3.slice(0, 400).includes('Homily ${'), 'under-3 snippet has no category numbers');

// Reply band renders on profile, before reviews section
const bandAt = s.indexOf('Thank you for your ministry. Your voice belongs here too');
const reviewsAt = s.indexOf('<section class="reviews-section">', bandAt);
assert.ok(bandAt > 0 && reviewsAt > bandAt, 'reply band above reviews');
assert.ok(s.includes('correct?type=reply') && s.includes('correct?type=removal'),
  'reply/removal links in band');

// Rating math untouched
assert.ok(s.includes('return (Number(st.homily) + Number(st.likability)) / 2;'),
  'overall math unchanged');
console.log('test-display-fixes-dec22 ok');
