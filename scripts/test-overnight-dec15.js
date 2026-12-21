'use strict';
// Dec 15, 2026 overnight site-fix regressions. No DB, no network.
// Pure-function tests where logic is exported; static guards where
// the handler is not exported (they prove the guard exists in code,
// not live behaviour — live poke after deploy is still required).
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const R = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(R, 'server.js'), 'utf8');
const actions = fs.readFileSync(path.join(R, 'lib/owner-actions.js'), 'utf8');
const saved = fs.readFileSync(path.join(R, 'public/saved.js'), 'utf8');
const { screenBody, screenReview } = require(path.join(R, 'lib/screening'));
const rules = require(path.join(R, 'lib/site-rules'));
const vf = require(path.join(R, 'lib/verification-facts'));
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };

// Screening: whole record, morphology, innocent substrings.
for (const w of ['abusing', 'molesting', 'assaulting', 'raping', 'harassing', 'stealing', 'embezzling', 'defrauding', 'threatens', 'child abuse', 'sexual abuse']) {
  ok(screenBody(`He is ${w} people.`).abuseFlag, `allegation form held: ${w}`);
}
for (const w of ['grape', 'scrape', 'drape', 'therapist']) {
  ok(!screenBody(`The ${w} was mentioned at coffee hour.`).abuseFlag, `innocent substring clean: ${w}`);
}
ok(screenReview('Lovely homily.', 'he is abusing children').abuseFlag, 'mass_context allegation held');
ok(screenReview('Lovely homily.', 'call me at 555-123-4567').outcome === 'refuse', 'mass_context contact refused');
ok(screenReview('', 'Sunday 9am').outcome === 'approve', 'clean star-only plus context approves');
ok(screenReview('He is abusing people.', 'call 555-123-4567').outcome === 'refuse', 'refuse outranks hold');

// Site rules.
ok(rules.strField(['x']) === '' && rules.strField({ a: 1 }) === '' && rules.strField(' hi ') === 'hi', 'strField types');
ok(rules.siteDate(new Date('2026-12-15T03:48:00Z')) === 'Dec 14, 2026', 'review date is Eastern, not UTC');
ok(rules.safeHttpUrl('javascript:alert(1)') === null && rules.safeHttpUrl('https://example.org/x'), 'safe hrefs only');
{
  const req = { query: { q: ['a', 'b'], s: 'x' }, body: { a: { b: 1 }, rmf_hp_field: ['x'], n: 3 } };
  rules.normalizeRequestInput(req, {}, () => {});
  ok(req.query.q === '' && req.query.s === 'x' && req.body.a === '' && req.body.rmf_hp_field === 'filled' && req.body.n === 3, 'request input normalized');
}
(async () => {
  const handlers = {};
  const app = rules.wrapAsyncRoutes({ get: (p, ...h) => { if (!h.length) return 'setting'; handlers[p] = h[0]; }, post: () => {}, put: () => {}, patch: () => {}, delete: () => {} });
  ok(app.get('x') === 'setting', 'app.get(name) preserved');
  app.get('/boom', async () => { throw new Error('boom'); });
  const err = await new Promise((res) => handlers['/boom']({}, {}, res));
  ok(err && err.message === 'boom', 'async rejection reaches error middleware');

  // Classifier artifacts.
  ok(vf.locationTypeOf('Diocese of Phoenix') === 'office', 'bare diocese is office, not parish');
  ok(!vf.locationTypeOf('Lists of Deans'), 'Lists of Deans not a workplace');

  // Static guards.
  const has = (s, m) => ok(server.includes(s), m);
  has("hasOwnProperty.call(FILTERS, rawFilter)", 'browse filter allowlist');
  has('screenReview(body, massContext, {homily, likability})', 'review POST screens whole record');
  has('function canReview(p)', 'one ratability predicate');
  ok((server.match(/canReview\(/g) || []).length >= 8, 'canReview shared across surfaces');
  has("'human_review', 'not_found']", 'staging select represents stored state');
  has('chatResolveCity(phrase, stateCode)', 'stated state binds chat city');
  has('fast|fastest|faster|quick', 'fast Mass category');
  has('tieTotalFor', 'true tie counts');
  has('nameMatchTotal', 'true name-match count');
  has('bishopBrowseInclude ?', 'bishop copy follows setting');
  has('data-confirm=', 'CSP-safe confirms');
  ok(!/onsubmit="return confirm/.test(server), 'no inline confirm handlers');
  ok(!/UPDATE reviews SET status='approved' WHERE id=\$1`/.test(server), 'no bare legacy review approve');
  ok(!server.includes("DELETE FROM priests WHERE id=$1"), 'no hard priest delete route');
  has('legacyOwner', 'legacy routes alias guarded actions');
  has('numberOfItems: list.length', 'true ItemList total');
  has('assign=all', 'landing browse population matches');
  has('contactLine(r)', 'owner contact shown');
  has('unparked(allReviews', 'owner totals from queues, not cards');
  ok(actions.includes("corr.type !== 'reply'"), 'reply type guard');
  ok(actions.includes('screenReview(review.body'), 'owner approve screens whole record');
  ok(actions.includes('both-have-current-assignment'), 'merge current-assignment guard');
  ok(actions.includes('withTransaction'), 'merge transaction');
  ok(actions.includes('vf_current_as_of ='), 'recompute clears dates');
  ok(saved.includes('esc(p.assignment') || saved.includes('escapeHtml(p.assignment') || /esc\w*\(p\.assignment/.test(saved), 'saved assignment escaped');
  console.log(`test-overnight-dec15: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
