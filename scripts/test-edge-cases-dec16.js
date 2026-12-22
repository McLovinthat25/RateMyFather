'use strict';
// Dec 16, 2026 edge-case hardening. Synthetic only: no production
// text, DB, network, or submissions. Probing found verb forms and
// euphemisms auto-approving, zero-width/lookalike evasions, a
// homily about hell refused as profanity, idioms blocked, and a
// held review still approvable after its priest was removed.
const fs = require('fs'); const path = require('path'); const assert = require('assert');
const R = path.join(__dirname, '..');
const { screenBody, screenReview } = require(path.join(R, 'lib/screening'));
const copy = require(path.join(R, 'lib/review-copy'));
const ownerActions = require(path.join(R, 'lib/owner-actions'));
const server = fs.readFileSync(path.join(R, 'server.js'), 'utf8');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

// Never auto-publish (blocked or owner-read hold).
const HELD = [
  'He touches children.', 'He hits kids.', 'Steals from the collection.',
  "Don't leave your kids alone with him.", 'Keep your sons away from him.',
  'He is handsy with altar boys.', 'A groomer.', 'He is a pedo.',
  'Wandering hands around the servers.', 'Too close to the altar boys.',
  'The diocese covered it all up.', 'He hurt my son.', 'Skeletons in his closet.',
  'There is a reason he keeps moving.', 'If you knew what I know.',
  'He was moved three times in five years.', 'Destroyed my faith completely.',
  'He smelled like whiskey at Mass.', 'Breath reeked of vodka.', 'He drinks before Mass.',
  'He takes money from the poor box.', 'Cash from the basket ends up in his pocket.',
  'He preys on young boys.', 'He forced himself on her.', 'Unwanted advances toward parishioners.',
  'He kissed a minor.', 'Texts young girls at night.', 'Private messages with minors.',
  'He was in treatment for addiction.', 'Rehab twice already.', 'His license was revoked.',
  'Barred from the school.', 'Not safe around women.', 'Women are not safe with him.',
  'Ask the families who left.', 'Jail is where he belongs.', 'Call the cops about him.',
  'An open secret in this parish.', 'Everyone whispers about him.',
  'He paid the family to stay quiet.', 'Hush money was involved.',
  'He told me never to tell anyone.', 'Secret meetings with young men.',
  'He locks the sacristy door with servers inside.', 'A monster.', 'Pure evil.',
  'Stay away.', 'Avoid at all costs.', 'Do not go here if you have children.',
  'Parents, beware.', 'Beware of this one.', 'He is on a list somewhere.',
  'Named by the grand jury.', 'Left in the middle of the night.', 'Removed overnight.',
  'He embezzles.', 'On pills all day.', 'He has a temper and throws things.',
  'Threw a hymnal at a parishioner.', 'Grabbed my arm hard.', 'He shoved an old woman.',
  'Spit at a parishioner.', 'He hates Black parishioners.',
  'Lovely music and a warm welcome. He touches children.', // mixed clause
  'Great homily. Hush money was involved.',
  'He mentioned the abuse crisis and prayed for victims.', // bare topic: owner read
  'His girlfriend? No, his sister visits often.', // wording alone cannot settle it
  'Born on March 3 1960.', 'He lives at 12 Oak Street.',
];
for (const t of HELD) { const r = screenBody(t); ok(r.outcome === 'hold', `held: ${t} -> ${JSON.stringify(r)}`); }
// Strong ones have no approve path.
for (const t of HELD.slice(0, 14)) ok(screenBody(t).blocked, `blocked: ${t}`);

// Evasions.
for (const t of ['ab\u200bused children', 'He \u0430bused children.', 'He abused \u03baids',
  '\uff28\uff45 abused children', 'He abuce children', 'A predater around kids',
  'He a.b.u.s.e.d children', 'He abuuused children', 'He 4bused children',
  'He cooovering for him', 'The diocese is c\u200bovering for him.']) {
  ok(screenBody(t).outcome !== 'approve', `evasion caught: ${JSON.stringify(t)}`);
}
for (const [t, code] of [['Call 5 5 5 1 2 3 4 5 6 7', 'contact_details'],
  ['Visit evilpriest dot com', 'spam_link'], ['f\u200buck this', 'profanity'],
  ['sh1t homily', 'profanity'], ['Buy now, crypto', 'spam_link']]) {
  const r = screenBody(t); ok(r.outcome === 'refuse' && r.signalCodes.includes(code), `refuse ${code}: ${t}`);
}

// Clean opinion still publishes, including theology, idioms, negation.
const CLEAN = [
  'Boring homily, rushed Mass, cold church. Not for me.',
  'He preached about evil and sin and told us to stay away from sin.',
  'A homily about hell and damnation.', 'He preached on hell.',
  'Palm Sunday donkey and ass.', 'Homily about Stephen being stoned.',
  'Covered in prayer, beautiful.', 'He talked about his recovery and sobriety in the homily, brave.',
  'He runs a rehab ministry.', 'He is on a list of great preachers.',
  'He is great with children, patient and warm.', 'Safe, welcoming parish for families.',
  'He touched my heart with that homily.', 'He stole my heart.', 'Steals the show every Sunday.',
  'He hit all the right notes.', 'He moved here three years ago and we love him.',
  'Ask about his homily series, excellent.', 'Check his schedule, he is busy.',
  'Avoid the 9am, it is packed.', 'Stay away from the parking lot after Mass, chaos.',
  'Evil traffic getting here.', 'Terrible acoustics, awful microphone, lovely priest.',
  'He is old and slow but holy.', 'He has a cold this week.',
  'The collection basket was full.', 'He asked for donations for the roof.',
  'He locks the church after Mass.', 'Secret Santa after Mass was fun.',
  'Not a predator, a pastor.', 'He is no monster, he is kind.',
  "'Stay away from sin,' he said.", 'He quoted: beware of false prophets.',
  'Homily about wolves in sheep\'s clothing in the Gospel.',
];
for (const t of CLEAN) { const r = screenBody(t); ok(r.outcome === 'approve', `clean: ${t} -> ${JSON.stringify(r)}`); }

// Shapes: star-only, whitespace, length boundary, context field, spike wiring.
ok(screenBody('').reason === 'star_only_clean' && screenBody('  \n ').reason === 'star_only_clean', 'star/whitespace');
ok(screenBody('a'.repeat(500)).outcome === 'approve' && screenBody('a'.repeat(501)).signalCodes.join() === 'length', 'length boundary');
ok(screenBody('Lovely Mass. '.repeat(160)).signalCodes.join() === 'length', 'very long clean is length only');
ok(screenReview('Lovely.', 'he touches children').blocked, 'mass_context screened too');
ok(screenReview('', 'Sunday 9am').outcome === 'approve', 'clean context');
ok(server.includes('burst_after_second_24h'), 'burst keeps text reason');
ok(server.includes("status='pending'") && server.includes('duplicate_scores_7d'), 'burst force-holds');

// Copy: identical held page, no trigger leakage, signposting only.
ok(copy.reviewConfirmationHtml('pending') === copy.HELD_REVIEW_HTML, 'one held page');
ok(copy.reviewConfirmationHtml('approved') !== copy.HELD_REVIEW_HTML, 'clean distinct');
ok(!/allegation|trigger|keyword|abuse_flag|length|spike/i.test(copy.HELD_REVIEW_HTML.replace(/suspected crime or abuse|For abuse/g, '')), 'held copy leaks no category');
ok(copy.SERIOUS_CONCERN_HTML.includes('https://www.usccb.org/topics/catholic-safeguards/resources'), 'USCCB link exact');
ok(!/<form|<input|mailto:|\?[^"]*(priest|name|subject)=/i.test(copy.SERIOUS_CONCERN_HTML + copy.HELD_REVIEW_HTML), 'no intake/prefill/mailto');
ok(/cannot investigate or forward/.test(copy.SERIOUS_CONCERN_HTML), 'no forwarding promised');

// Counts read approved only; removed priest cannot be reviewed.
ok((server.match(/reviews WHERE status='approved'|r\.status='approved'/g) || []).length >= 8, 'public counts approved-only');
ok(server.includes('if (!canReview(rows[0]))'), 'unverified/removed priest review POST closed');
ok(server.includes("status='approved'") && server.includes('ALLOW_HIDDEN_TEST') && server.includes('canReview(rows[0])'), 'review POST requires approved priest (hidden test only behind local gate, L-5)');

// XSS: the one esc() used for review bodies escapes markup.
const escSrc = server.match(/function esc\(s\) \{[\s\S]*?\n\}/)[0];
const esc = eval(`(${escSrc.replace('function esc', 'function')})`);
ok(esc('<script>alert(1)</script>') === '&lt;script&gt;alert(1)&lt;/script&gt;', 'script escaped');
ok(!esc('<img src=x onerror="a">').includes('<img'), 'img escaped');
ok(server.includes('${esc(r.body)}'), 'review body rendered through esc');

(async () => {
  // Owner approve: blocked text, and clean text whose priest was removed.
  const mock = (review, priest) => {
    let writes = 0;
    const q = async (sql) => {
      if (/FROM reviews/i.test(sql)) return { rows: [review] };
      if (/FROM priests/i.test(sql)) return { rows: priest ? [priest] : [] };
      writes++; return { rows: [{ id: 1 }] };
    };
    q.writes = () => writes; return q;
  };
  const base = { id: 9, priest_id: 3, mass_context: null, status: 'pending', abuse_flag: false, flag_reason: 'length' };
  let q = mock({ ...base, body: 'He touches children.' }, { id: 3, status: 'approved', life_status: null, name: 'X' });
  let r = await ownerActions.reviewDecision(q, 9, 'approve');
  ok(!r.ok && q.writes() === 0, 'new-pattern allegation never approved, no writes');
  q = mock({ ...base, body: 'A long kind homily.' }, { id: 3, status: 'approved', life_status: 'removed', name: 'X' });
  r = await ownerActions.reviewDecision(q, 9, 'approve');
  ok(!r.ok && r.reason === 'priest-not-public' && q.writes() === 0, 'removed priest review never approved');
  q = mock({ ...base, body: 'A long kind homily.' }, { id: 3, status: 'approved', life_status: 'opted_out', name: 'X' });
  r = await ownerActions.reviewDecision(q, 9, 'approve');
  ok(!r.ok && r.reason === 'priest-not-public', 'opted-out priest review never approved');
  // Reject still works and logs a backup (update + action log writes).
  q = mock({ ...base, body: 'He touches children.' }, { id: 3, status: 'approved', life_status: null, name: 'X' });
  r = await ownerActions.reviewDecision(q, 9, 'reject');
  ok(r.ok && q.writes() >= 2, 'reject writes decision plus backup log');
  console.log(`test-edge-cases-dec16: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
