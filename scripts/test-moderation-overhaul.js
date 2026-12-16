'use strict';
// Dec 16, 2026 moderation overhaul. Entirely synthetic wording: no
// production review text, no reviewer identity, no DB, no network.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const R = path.join(__dirname, '..');
const { screenBody, screenReview } = require(path.join(R, 'lib/screening'));
const ownerActions = require(path.join(R, 'lib/owner-actions'));
const server = fs.readFileSync(path.join(R, 'server.js'), 'utf8');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };
const has = (r, code) => r.signalCodes.includes(code);

// Short person-directed claims and paraphrases, by category.
const BLOCKED = {
  allegation_sexual: [
    'He abused children.', 'This priest is molesting kids.', 'He groomed students.',
    'A child abuser should not be here.', 'He is a predator around altar servers.',
    'Inappropriate touching was reported here.', 'He touched a parishioner.',
    'Never leave him alone with children.', 'He is not allowed around kids.',
    'Keep your children away from him.', 'Unsafe around minors.',
    'He is having an affair with a parishioner.', 'His girlfriend sits up front.',
    'He was sexting someone.', 'He broke his vow of celibacy.',
    'Emotionally abusive to everyone.', 'He sexually harassed people.',
    'Accused of sexual misconduct years ago.', 'A sex offender in a collar.',
  ],
  allegation_criminal: [
    'He was arrested last year.', 'Charged with a felony.', 'He has a criminal record.',
    'A police report exists.', 'Reported to the police twice.', 'He punched a man.',
    'He threatened parishioners.', 'A violent man.', 'He was stalking someone.',
    'Drunk driving again.', 'He committed crimes.', 'A restraining order followed him.',
  ],
  allegation_financial: [
    'He stole parish money.', 'Pocketed donations for years.', 'Collection money is missing.',
    'He embezzled funds.', 'A thief with the offerings.', 'He committed fraud.',
    'Parish funds went to his personal vacations.', 'He gambled away donations.',
    'Fake receipts everywhere.', 'He blackmailed a donor.', 'Donations disappeared.',
  ],
  allegation_substance: [
    'He was drunk at Mass.', 'An alcoholic priest.', 'Alcohol on his breath again.',
    'He has a drinking problem.', 'Intoxicated during Mass.', 'He uses drugs.',
    'A drug addict.', 'He smelled of alcohol.',
  ],
  allegation_health: [
    'He has dementia.', 'This priest is mentally ill.', 'He is bipolar.',
    'He was diagnosed with an illness.', 'A disabled priest should retire.',
  ],
  allegation_cover_up: [
    'The diocese is covering for him.', 'A cover-up protected him.', 'They covered up everything.',
    'The bishop knows and protects him.', 'Swept under the rug.', 'A quiet settlement and an NDA.',
    'They silenced people.', 'Nobody will talk about it.', 'Hushed up for years.',
    'The church keeps moving him.',
  ],
  allegation_discipline: [
    'He is under investigation.', 'Credibly accused elsewhere.', 'A lawsuit against him exists.',
    'Multiple complaints against him.', 'Reported to the diocese repeatedly.',
    'Removed from his parish.', 'He was suspended.', 'He should have been defrocked.',
    'Transferred after complaints.', 'On administrative leave after a scandal.',
    'His misconduct is known.', 'Faculties revoked.',
  ],
  allegation_harm: [
    'He ruined many lives.', 'Families were destroyed.', 'He traumatized children.',
    'His victims deserve better.', 'He harmed countless people.',
    'The damage he caused is real.', 'An abuser in ministry.',
    'He wrecked our family.', 'Countless lives were shattered.',
  ],
  allegation_unspecified: [
    'Check his record before trusting him.', 'Look into his past.', 'His placements should be scrutinized.',
    'Why was he moved so often?', 'Ask former parishioners.', 'Everyone knows what he did.',
    'Do your research on him.', 'Google him first.', 'A dark past follows him.',
    'Red flags everywhere.', 'He lives a double life.', 'A dangerous man.',
    'The truth about him will come out.', 'His history at other parishes matters.',
    'A pattern of trouble follows him.',
  ],
  severe_attack: [
    'Stay away from him.', 'Avoid this priest.', 'Warn parents about him.',
    'An evil man.', 'A horrible person.', 'He is a monster.', 'A wolf in sheeps clothing.',
    'He belongs in prison.', 'Lock him up.', 'Unfit for ministry.',
    'A disgrace to the church.', 'Steer clear of this pastor.',
  ],
  threat: [
    'Someone should shoot him.', 'He deserves to die.', 'Watch his back.',
    'Burn the rectory down.', 'Beat up this priest.',
  ],
};
let blockedTotal = 0;
for (const [code, rows] of Object.entries(BLOCKED)) {
  for (const text of rows) {
    const r = screenBody(text);
    blockedTotal++;
    ok(r.outcome === 'hold' && r.abuseFlag && r.blocked && has(r, code),
      `${code}: ${text} -> ${JSON.stringify(r)}`);
  }
}

// Evasions: punctuation, hyphens, repeated letters, leet, split letters.
for (const text of [
  'He a.b.u.s.e.d children.', 'He abuuused children.', 'He @bused children.',
  'A cover--up protected him.', 'The diocese is c0vering f0r him.',
  'Staaay away from him.', 'He ruined manyyy lives.', 'Check his r3cord.',
  'He is a p r e d a t o r around children.', 'Under_investigation right now.',
  'He stole parish money!!!', 'DIOCESE IS COVERING FOR HIM.',
]) {
  const r = screenBody(text);
  ok(r.abuseFlag && r.blocked, `evasion caught: ${text} -> ${JSON.stringify(r)}`);
}

// A clean sentence cannot launder a direct claim in the next one.
{
  const r = screenBody('A beautiful homily about mercy. The diocese is covering for him.');
  ok(r.abuseFlag && has(r, 'allegation_cover_up'), 'clause separation');
  const c = screenReview('Lovely Mass.', 'stay away from him');
  ok(c.abuseFlag && has(c, 'severe_attack'), 'mass_context screened');
}

// Borderline factual claims wait for the owner and stay approvable.
for (const text of [
  'He denied communion to my sister.', 'He refused a baptism.',
  'He fired staff without warning.', 'He yelled at volunteers.',
  'A racist comment from the pulpit.', 'Constantly asking for money.',
  'He lied to the parish council.', 'Creepy and uncomfortable.',
  'He told us how to vote.', 'He never returns calls.',
  'Favoritism and an inner circle.', 'He retaliated against staff.',
  'A manipulative narcissist.', 'He bullied volunteers.',
]) {
  const r = screenBody(text);
  ok(r.outcome === 'hold' && !r.abuseFlag && !r.blocked && has(r, 'borderline_factual'),
    `borderline: ${text} -> ${JSON.stringify(r)}`);
}

// Sensitive topics with no person-directed claim: owner read, never
// an unapprovable allegation.
for (const text of [
  'A thoughtful homily about abuse in the Gospel.',
  'He preached about victims and prayed for healing.',
  'The readings touched on crime and mercy.',
  'A documentary about a church scandal came up at coffee hour.',
  'Prayers for people facing addiction and alcohol problems.',
  'He discussed fraud in the news and the need for honesty.',
]) {
  const r = screenBody(text);
  ok(r.outcome === 'hold' && !r.abuseFlag && !r.blocked,
    `ambiguous only: ${text} -> ${JSON.stringify(r)}`);
}

// Clean opinion and theological language auto-publish.
const CLEAN = [
  '', 'Warm, clear and funny.', 'Boring, rushed and cold, but clear.',
  'A homily about evil, sin and repentance.', 'Stay away from sin, he said.',
  'We were covered in prayer.', 'He hit the right note.',
  'A crazy long, high energy homily.', 'He beat my expectations.',
  'Grape juice at coffee hour, a therapist spoke after Mass.',
  'The scrape on the pew was fixed.', 'However slow, it was reverent.',
  'Disappointing music and a dull homily.', 'Rude at the door, sadly.',
  'Arrogant tone, beautiful church.', 'He removed the flowers from the altar.',
  'A monster of a choir, in the best way.', 'Good shepherd, good homily.',
  'He spoke about the devil and temptation.', 'Fast Mass, warm welcome.',
  'The collection supported the food pantry.', 'A police officer read the intercessions.',
  'Sunday 9am, first visit.', 'Long lines for confession, patient priest.',
];
let cleanApproved = 0;
for (const text of CLEAN) {
  const r = screenBody(text);
  if (r.outcome === 'approve') cleanApproved++;
  ok(!r.abuseFlag && !r.blocked, `never blocked: ${text} -> ${JSON.stringify(r)}`);
}
// The one deliberate owner-read in the clean set is the bare word
// police; everything else auto-publishes.
ok(cleanApproved === CLEAN.length - 1, `clean auto-publish ${cleanApproved}/${CLEAN.length}`);

// Refusals and private data.
for (const [text, code] of [
  ['Call me at 555-123-4567.', 'contact_details'],
  ['Write to person@example.com.', 'contact_details'],
  ['Reach me at person at gmail dot com.', 'contact_details'],
  ['This was shit.', 'profanity'],
  ['See https://example.com now.', 'spam_link'],
  ['Visit www.example.org today.', 'spam_link'],
  ['Buy now and make money fast.', 'spam_link'],
]) {
  const r = screenBody(text);
  ok(r.outcome === 'refuse' && has(r, code), `refuse ${code}: ${JSON.stringify(r)}`);
}
{
  const r = screenBody('He lives at 123 Example Street.');
  ok(r.outcome === 'hold' && r.blocked && has(r, 'personal_data'), 'address blocked');
  const s = screenBody('A number 123-45-6789 was posted.');
  ok(s.blocked && has(s, 'personal_data'), 'ssn-like blocked');
}

// Precedence and every-signal reporting. Length is only ever alone
// when it is truly the sole signal.
const longClean = 'A clear and warm homily with good music and a welcoming parish. '.repeat(10);
{
  const r = screenBody(longClean);
  ok(r.outcome === 'hold' && r.reason === 'length' && r.signalCodes.join() === 'length', 'long clean is length only');
  const a = screenBody(`${longClean} The diocese is covering for him and many lives were ruined.`);
  ok(a.abuseFlag && has(a, 'allegation_cover_up') && has(a, 'allegation_harm') && has(a, 'length'),
    `all signals kept: ${JSON.stringify(a)}`);
  const b = screenBody(`${longClean} He denied communion once.`);
  ok(b.reason === 'borderline' && has(b, 'borderline_factual') && has(b, 'length'), 'borderline plus length');
  const c = screenBody('He abused children. Call 555-123-4567.');
  ok(c.outcome === 'refuse' && c.abuseFlag && has(c, 'allegation_sexual') && has(c, 'contact_details'),
    'refuse outranks, allegation signal kept');
  ok(screenReview('', 'Sunday 9am').outcome === 'approve', 'star-only clean context');
  ok(screenBody('Short and kind.').signals.length === 0, 'clean has no signals');
}

// Owner UI and approval wiring exist in code.
ok(server.includes('reviewBlocked') && server.includes('screen.signalCodes'), 'owner groups and shows live signals');
ok(server.includes("signalCodes.length === 1 && signalCodes[0] === 'length'"), 'only-length is literal');
ok(server.includes('flagReason = flagReason ? `${flagReason}+spike` :'), 'spike does not erase text reason');

(async () => {
  // Re-screening blocks approval even when the stored flag is false,
  // and writes nothing.
  let writes = 0;
  const row = { id: 9, priest_id: 3, body: 'The diocese is covering for him.', mass_context: null,
    status: 'pending', abuse_flag: false, flag_reason: 'borderline' };
  const query = async (sql) => {
    if (/^SELECT/i.test(sql)) return { rows: [row] };
    writes++; return { rows: [{ id: 1 }] };
  };
  const r = await ownerActions.reviewDecision(query, 9, 'approve');
  ok(!r.ok && r.reason === 'allegation-never-approved' && writes === 0, 'owner approval blocked, no writes');
  const row2 = { ...row, body: 'He lives at 123 Example Street.' };
  const r2 = await ownerActions.reviewDecision(async (sql) => (/^SELECT/i.test(sql) ? { rows: [row2] } : (writes++, { rows: [{ id: 1 }] })), 9, 'approve');
  ok(!r2.ok && r2.reason === 'blocked-content-never-approved' && writes === 0, 'private data approval blocked');
  console.log(`test-moderation-overhaul: ${n} checks passed (${blockedTotal} blocked synthetic, ${cleanApproved}/${CLEAN.length} clean auto-approved, 1 bare-topic owner read)`);
})().catch((e) => { console.error(e); process.exit(1); });
