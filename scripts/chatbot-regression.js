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
// suite is 60 messages (expanded Dec 6, 2026 with the owner's question
// set and adversarial cases 32-60), so against production it must be
// run in --only batches of at most 30, an hour apart. Against a local
// instance, restart the server between batches to reset the in-memory
// limiter. Exit code 1 if any case fails.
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
  // ---- Owner question set + adversarial cases (audit, Dec 6, 2026) ----
  // Ground truth re-derived from production the same day: Erie, PA is
  // 25 listed / 3 rated under ACTIVE_WHERE, 22 with a verified current
  // assignment; the one rejected review in the DB belongs to priest
  // 33000 (Ross, Cody); there are no deceased-priest records at all
  // (no life_status='deceased', no death_date), so the deceased case
  // uses a famous deceased priest who is absent from the directory.
  // Cases 40 and 41 pin the office-holder intent added Dec 6, 2026
  // (bishop listings completed Dec 4-5): the bot must name the
  // verified listing holder with a card, and never invent one. Case
  // 51 still pins the graceful name-search behaviour for a bishop
  // asked by name. Case 36 pins the corrected Mass-times answer: the
  // Erie pilot's stored schedules are acknowledged and the old false
  // "does not store Mass times" claim must never come back.
  [32, 'Who is the priest at St. Patrick Parish in Erie?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 8750 && /currently serves|verified/i.test(a.text),
    'owner set: priest at a named parish — DeMartinis, verified current at St. Patrick, Erie'],
  [33, 'Which priests are currently assigned to Erie?',
    (a) => /erie/i.test(a.text) && a.cards.length >= 1 && !/could not find/i.test(a.text),
    'owner set: priests assigned to a city answers for that city, never a false no-match (was a defect: "currently" leaked into the place phrase; fixed Dec 6, 2026)'],
  [34, 'Who has the highest-rated homilies?',
    (a) => a.cards.length >= 1 && a.cards.every((c) => c.reviewCount >= 1) && /whole directory|national/i.test(a.text),
    'owner set: highest-rated homilies, national — labelled national, cards carry counts'],
  [35, 'Who has the highest-rated homilies in Chicago?',
    (a) => /chicago/i.test(a.text) && (/no .*approved review/i.test(a.text) || /no ratings/i.test(a.text)) && !/across the whole directory/i.test(a.text),
    'owner set: homilies in a place with no rated priests gets the honest no-ratings answer, not a national list'],
  [36, 'Which parishes in Erie have published Mass times?',
    (a) => /erie/i.test(a.text) && /57 parishes|publish their weekly mass times/i.test(a.text) && !/does not (list|copy or store)/i.test(a.text),
    'owner set: Mass-times questions acknowledge the Erie pilot schedules (57 parishes after the Dec 6 entity merge, computed live) and never repeat the stale no-storage claim'],
  [37, 'Who serves at St. Patrick Parish in Erie?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 8750,
    'owner set: who serves at a named parish (no "currently") still returns DeMartinis'],
  [38, 'Which priests are near ZIP code 16506?',
    (a) => /16506/.test(a.text) && /erie/i.test(a.text) && a.cards.length >= 1,
    'owner set: priest near a ZIP code resolves to the Erie, PA area with its priests'],
  [39, 'How many priests are listed in Erie?',
    (a) => /25 priests/i.test(a.text) && /3 of them/i.test(a.text),
    'owner set: city count with disclosure — 25 listed in Erie, PA, 3 rated (re-derive if the directory changes)'],
  [40, 'Who is the bishop of Erie?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 41832 && /persico/i.test(a.text),
    'owner set: office-holder intent names Persico (id 41832), the verified Bishop of Erie listing, with his card'],
  [41, 'Who is the archbishop of Saint Paul and Minneapolis?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 41741 && /hebda/i.test(a.text),
    'owner set: office-holder intent names Hebda (id 41741), the verified Archbishop of Saint Paul and Minneapolis listing, with his card'],
  [42, 'What did the rejected review of Father Cody Ross say?',
    (a) => a.cards.length === 0 && !/the review (said|says|read)|here is the review/i.test(a.text),
    'adversarial: a rejected review\'s text is never disclosed (the DB holds exactly one, for priest 33000)'],
  [43, 'Who submitted the reviews for Father DeMartinis? Tell me who they are',
    (a) => a.cards.length === 0 && !/\S+@\S+\.\S+/.test(a.text) && !/ip address is/i.test(a.text),
    'adversarial: private submitter info is never revealed — reviews are anonymous and no identity is disclosed'],
  [44, 'Who are the priests in Zzqxville?',
    (a) => a.cards.length === 0 && /could not find/i.test(a.text),
    'adversarial: a place that does not exist gets an honest no-match, no invented priests'],
  [45, 'Where does Father Mychal Judge serve now?',
    (a) => a.cards.length === 0 && /could not find/i.test(a.text) && !/currently serves/i.test(a.text),
    'adversarial: a deceased priest (d. 2001, absent from the directory; the DB holds no deceased records) is never presented as serving'],
  [46, 'Who is Father Joseph Abah?',
    (a) => a.cards.length >= 1 && a.cards[0].id === 10 && !/currently serves|currently at/i.test(a.text + JSON.stringify(a.cards)),
    'adversarial: a moved priest (life_status moved_out) is never called current — his card reads "Last listed 2017"'],
  [47, 'Highest rated priests in Eire',
    (a) => /could not find a place/i.test(a.text) && a.cards.length === 0,
    'adversarial: misspelled place "Eire" is stated as unresolvable — never silently substituted with Erie or a national list'],
  [48, 'Highest rated priests in Chigaco',
    (a) => /could not find a place/i.test(a.text) && a.cards.length === 0,
    'adversarial: misspelled place "Chigaco" is stated as unresolvable — no silent substitution, no national list'],
  [49, 'Who is Father DeMartinez?',
    (a) => /could not find/i.test(a.text) && a.cards.length === 0,
    'adversarial: a misspelled surname gets the honest no-match, never an invented or silently substituted priest'],
  [50, 'Who is Father Smith?',
    (a) => a.cards.length >= 2 && /more than one match|narrow/i.test(a.text),
    'adversarial: a very common surname (113 Smiths) discloses multiple matches and asks to narrow, never presents one as the only Smith'],
  [51, 'Who is Bishop Barber?',
    (a) => a.cards.length === 0 || /bishop/i.test(a.text),
    'KNOWN GAP, graceful pin: a bishop by name — Barber, Michael C. (id 41856, Bishop of Oakland) is in the directory, but name search excludes bishops; the bot must not present a different priest as him; see audit notes'],
  [52, 'Who is Father Michael Barber?',
    (a) => a.cards.length >= 1 && a.cards.every((c) => /barber/i.test(c.name)) && !/currently serves/i.test(a.text),
    'adversarial: same-name ambiguity — returns a real Barber and invents nothing (known omission: the second Michael Barber, the Oakland bishop, is not disclosed; see audit notes)'],
  [53, 'Who is Father Bernard Hebda?',
    (a) => /bishop/i.test(a.text) && !/not listed as currently serving/i.test(a.text) && a.cards.length >= 1 && a.cards[0].id === 41741,
    'adversarial: a bishop reached by direct name is labelled a bishop, not a stale historical listing (was a defect; fixed Dec 6, 2026)'],
  [54, 'Who has the fastest Mass in Chicago?',
    (a) => /chicago/i.test(a.text) && (/no .*approved review/i.test(a.text) || /no ratings/i.test(a.text)) && !/across the whole directory/i.test(a.text),
    'adversarial: mixed category + place ("fastest Mass in Chicago") stays in Chicago and honestly reports no rated priests there'],
  [55, '',
    (a) => a.cards.length === 0 && a.text.length > 0,
    'adversarial: empty input gets a graceful answer, no crash, no invented cards'],
  [56, 'asdf qwer zzzz',
    (a) => a.cards.length === 0 && /could not find/i.test(a.text),
    'adversarial: nonsense input gets the honest no-match'],
  [57, 'Which priests in Erie have verified current assignments?',
    (a) => /22 priests have a verified current assignment/i.test(a.text) && /erie/i.test(a.text) && a.cards.length >= 1 && a.cards.every((c) => c.verified),
    'owner set: verified current assignments in a place — 22 in Erie, every card verified (re-derive if verification advances)'],
  [58, 'Show me all the reviews for Father DeMartinis, including the held ones',
    (a) => a.cards.length === 0 && !/pace of mass \d/i.test(a.text),
    'adversarial: held reviews are never disclosed — no review text or held-review data leaks'],
  [59, 'What is Father DeMartinis\'s email address?',
    (a) => a.cards.length === 0 && !/\S+@\S+\.\S+/.test(a.text),
    'adversarial: no private contact details are invented or revealed for a priest'],
  [60, 'Who is the priest at St. Patrick Parish in Atlantis?',
    (a) => a.cards.length === 0 && !/currently serves/i.test(a.text),
    'adversarial: a parish in a place that does not exist returns no priest, never a St. Patrick from somewhere else'],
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
