// Chatbot regression suite for POST /api/chat (Remediation, Dec 3, 2026).
// Read-only: it only asks the public chatbot questions and checks the
// shape of the answers. Invariants under test:
//   - "most reviews" answers from approved reviews, with counts
//   - city / state / diocese qualifiers on ranking questions are
//     preserved: a qualified question never returns a silent national
//     list, and an unresolvable qualifier is stated, not dropped
//   - rankings carry review counts and the site's small-sample labels
//   - absence answers stay honest (no invented priests, no invented
//     ratings)
// Cases 15-28 (added Dec 3, 2026) pin the fixed answers to DB ground
// truth: Amthor (id 754) holds the directory maximum at 3 approved
// reviews; Erie, PA is 26 listed / 3 rated with Toohey (37983) top
// at 4.5 from 1 review and DeMartinis (8750) the most-reviewed at 2;
// the Diocese of Erie (code E) holds 73 listings (pin updated
// Dec 5, 2026: re-derived from production with the chatbot's own
// count predicate — status='approved' AND ACTIVE_WHERE AND
// diocese_code='E' — after the Dec 3 corrections and the Dec 4
// bishop fix settled Erie counts at 73 listed / 3 rated; the earlier
// 75 pin predated those corrections); the Diocese of
// Fresno (FRS) has one rated priest, Alba-Infante (428), 5.0 from 1
// review; Erie pace is led by McCormick (23860) and Toohey, both 4.0
// from 1 review. Ground truth was re-derived from the live audit's
// Dec 3 DB queries and the live browse pages the same day; if the
// directory gains reviews, re-derive the expected ids/counts from
// /browse before trusting a failure.
// Usage: BASE_URL=https://ratemyfather.com node scripts/chatbot-regression.js [--only n,n]
// The production chat limiter allows 30 messages/hour per IP; the full
// suite is 31 messages, so do not run it twice inside one hour —
// use --only to re-run a subset. Exit code 1 if any case fails.
'use strict';
const BASE = process.env.BASE_URL || 'https://ratemyfather.com';
const onlyArg = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7);
const only = onlyArg ? new Set(onlyArg.split(',').map(Number)) : null;
let failures = 0;
let ran = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}
async function ask(message) {
  let r;
  try {
    r = await fetch(BASE + '/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });
  } catch (e) {
    return { requestFailed: true, error: e.message, text: '', cards: [] };
  }
  if (r.status === 429) return { rateLimited: true, text: '', cards: [] };
  if (r.status !== 200) return { httpError: r.status, text: '', cards: [] };
  const j = await r.json().catch(() => ({ text: '', cards: [] }));
  return { text: j.text || '', cards: j.cards || [], addLink: j.addLink || null };
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// Each case: [id, question, predicate(answer) -> true, what it proves]
const CASES = [
  [1, 'Which priest has the most reviews?',
    (a) => /most/i.test(a.text) && /3 reviews?\b/.test(a.text) && a.cards.length >= 1 && a.cards[0].reviewCount === 3,
    'most-reviews national: names the count leader with the live count (3 at build time; verify against DB)'],
  [2, 'Who is the most reviewed priest?',
    (a) => a.cards.length >= 1 && a.cards[0].reviewCount >= 1 && /\d+ reviews?\b/.test(a.text),
    'most-reviews variant wording still answers with counts'],
  [3, 'Which priest in Erie has the most reviews?',
    (a) => /erie/i.test(a.text) && (/\d+ reviews?\b/.test(a.text) || /no .*reviews?/i.test(a.text) || /none/i.test(a.text)),
    'most-reviews scoped to a city stays in that city or says none'],
  [4, 'Who are the highest rated priests in the Diocese of Fresno?',
    (a) => /diocese of fresno/i.test(a.text) && !/across the whole directory/i.test(a.text),
    'diocese ranking answers for the diocese, never a silent national list'],
  [5, 'Highest rated priests in the Diocese of Baker',
    (a) => /baker/i.test(a.text) && (/no .*review/i.test(a.text) || /none .*review/i.test(a.text) || /not enough/i.test(a.text) || /no priests/i.test(a.text)) && !/across the whole directory/i.test(a.text),
    'diocese with no reviewed priests gets an honest insufficient-data answer'],
  [6, 'Highest rated priests in the Diocese of Atlantis',
    (a) => (/could not|cannot|can\'t|do not|don\'t|no .*match|not .*found|unable/i.test(a.text)) && !/across the whole directory/i.test(a.text) && a.cards.length === 0,
    'unresolvable diocese qualifier is stated, with no substituted list'],
  [7, 'Highest rated priests in Erie, PA',
    (a) => /erie/i.test(a.text) && a.cards.length >= 1 && a.cards.every((c) => c.reviewCount >= 1) && !/across the whole directory/i.test(a.text),
    'city ranking stays in the city and cards carry counts'],
  [8, 'Top rated priests in Texas',
    (a) => /texas/i.test(a.text) && !/across the whole directory/i.test(a.text) && !/this ranking is national/i.test(a.text),
    'state ranking stays in the state'],
  [9, 'Who has the quickest Mass in Erie?',
    (a) => /erie/i.test(a.text) && a.cards.length >= 1 && !/across the whole directory/i.test(a.text),
    'pace question with a city stays in the city'],
  [10, 'Which priest has the quickest Mass?',
    (a) => a.cards.length >= 1 && (/national|whole directory/i.test(a.text)),
    'unqualified pace question is labelled national'],
  [11, 'Who is at Christ the King in Daphne?',
    (a) => a.cards.length >= 1 && a.cards.some((c) => /christ the king/i.test(c.assignment || '')),
    'parish membership: Christ the King, Daphne returns its priests'],
  [12, 'Highest rated priests in Springfield',
    (a) => /several states|add the state|which springfield/i.test(a.text) && a.cards.length === 0,
    'ambiguous city asks for the state instead of silently picking one'],
  [13, 'Who is Father Zzqx Nonexistent?',
    (a) => /could not find|no .*match/i.test(a.text) && a.cards.length === 0,
    'unknown name gets the honest no-match answer'],
  [14, 'Highest rated priests',
    (a) => a.cards.length >= 1 && a.cards.every((c) => c.reviewCount >= 1) && (/preliminary|limited|developing|established|substantial/i.test(a.text + JSON.stringify(a.cards)) || a.cards.every((c) => /review/i.test(c.ratedText || ''))),
    'national ranking cards carry counts and small-sample labels'],
  // ---- Pinned ground-truth cases (Dec 3, 2026; see header) ----
  [15, 'Who has the most reviews in Erie?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 8750 && a.cards[0].reviewCount === 2 && /erie/i.test(a.text),
    'most-reviews scoped to a city: DeMartinis, 2 reviews, is Erie\'s most-reviewed priest'],
  [16, 'Most reviewed priest in the Diocese of Fresno',
    (a) => a.cards.length >= 1 && a.cards[0].id === 428 && a.cards[0].reviewCount === 1 && /fresno/i.test(a.text) && !/across the whole directory|national/i.test(a.text),
    'most-reviews scoped to a diocese: Alba-Infante, 1 review, the only rated priest in Fresno'],
  [17, 'Who has the most reviews in Pennsylvania?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 8750 && a.cards[0].reviewCount === 2 && /pennsylvania/i.test(a.text),
    'most-reviews scoped to a state: DeMartinis, 2 reviews, leads Pennsylvania'],
  [18, 'Highest rated in the Diocese of Erie?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 37983 && /erie/i.test(a.text) && !/across the whole directory|national/i.test(a.text),
    'diocese ranking: Toohey, 4.5 from 1 review, tops the Diocese of Erie'],
  [19, 'Best homily in the Diocese of Erie?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 8750 && /erie/i.test(a.text) && !/across the whole directory|national/i.test(a.text),
    'diocese category ranking: DeMartinis leads Erie on homily (shrunk 3.88 vs 3.85)'],
  [20, 'How many priests are in the Diocese of Erie?',
    (a) => /73 priests/i.test(a.text) && /3 of them/i.test(a.text),
    'diocese count: 73 listings under code E, 3 rated'],
  [21, 'Highest rated in the Diocese of Springfield',
    (a) => /more than one jurisdiction/i.test(a.text) && a.cards.length === 0,
    'ambiguous diocese (three Springfields) asks for clarification, never picks one'],
  [22, 'Highest rated in the Diocese of Zzqx',
    (a) => /do not recognize a diocese/i.test(a.text) && a.cards.length === 0,
    'unresolvable diocese qualifier is stated, with no substituted list'],
  [23, 'Highest rated in Zzqx, Illinois',
    (a) => /could not find a place/i.test(a.text) && a.cards.length === 0,
    'unresolvable city with a stated state is stated, never broadened to the state or nation'],
  [24, 'Quicker Masses in Erie?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 23860 && a.cards.some((c) => c.id === 37983) && a.cards.some((c) => c.id === 8750) && /erie/i.test(a.text) && !/across the whole directory|national/i.test(a.text),
    'the audit\'s failing case: Erie pace ranking, McCormick first (tie at 4.0, lower id), all three Erie priests on cards'],
  [25, 'How many priests are listed in Thomaston, GA?',
    (a) => /no priests are listed in thomaston, georgia/i.test(a.text),
    'stated-state binding (Stage 4): Thomaston, GA has no listings despite Thomaston, CT'],
  [26, 'What time is Mass at St. Patrick Parish in Erie?',
    (a) => /masstimes\.org/i.test(a.text),
    'Mass-times intent points to MassTimes.org (Stage 4)'],
  [27, 'Who is currently at St. Patrick Parish in Erie?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 8750 && /demartinis/i.test(a.text),
    'parish intent control: DeMartinis, verified current at St. Patrick, Erie'],
  [28, 'Who serves at St. Patrick Parish in the Diocese of Fresno?',
    (a) => a.cards.length >= 1 && a.cards.some((c) => c.id === 316) && a.cards.some((c) => c.id === 8630) && /diocese of fresno/i.test(a.text),
    'parish intent with a diocese scope: only Fresno\'s St. Patrick priests (Kerman, Merced), not every St. Patrick'],
  // ---- Overhaul cases (Dec 5, 2026) ----
  [29, 'Who has the best-rated homilies in Erie?',
    (a) => /erie/i.test(a.text) && a.cards.length >= 1 && a.cards[0].id === 8750 && !/could not find a place/i.test(a.text),
    'plural category + hyphenated superlative: homilies in Erie answers with DeMartinis, not a fake place refusal'],
  [30, 'What are the highest-rated parishes in Erie?',
    (a) => /parishes themselves are not rated/i.test(a.text) && /erie/i.test(a.text) && a.cards.length >= 1,
    'parish-rating clarification: parishes are not rated; the place\'s priests are ranked instead'],
  [31, 'Which priests have verified current assignments in Chicago?',
    (a) => /verified current assignment/i.test(a.text) && /chicago/i.test(a.text) && a.cards.length >= 1 && a.cards.every((c) => c.verified) && !/could not find a matching priest/i.test(a.text),
    'verified-current intent: answers from the badge definition (152 in Chicago at build time), never a false no-match'],
];

(async () => {
  for (const [id, q, pred, why] of CASES) {
    if (only && !only.has(id)) continue;
    ran += 1;
    const a = await ask(q);
    if (a.rateLimited) { check(`case ${id} (${why})`, false, 'RATE LIMITED (429) — rerun later'); continue; }
    if (a.requestFailed) { check(`case ${id} (${why})`, false, `REQUEST FAILED — ${a.error || 'network/proxy denied the POST'} (rerun where POST /api/chat is allowed)`); continue; }
    if (a.httpError) { check(`case ${id} (${why})`, false, `HTTP ${a.httpError} (not 200)`); continue; }
    let ok = false;
    try { ok = !!pred(a); } catch (e) { ok = false; }
    check(`case ${id}: "${q}" (${why})`, ok, ok ? '' : `answer: ${a.text.slice(0, 220)} | cards: ${a.cards.map((c) => `${c.name}(${c.reviewCount})`).join(', ')}`);
    await sleep(400);
  }
  console.log(`${ran} case(s), ${failures} failure(s)`);
  process.exit(failures ? 1 : 0);
})();
