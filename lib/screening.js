// Review screening rules, enforced server side in server.js.
// Documented thresholds (change here, and update How ratings work + README together):
//   - CONTACT / PROFANITY / LINKS+SPAM: refused outright, nothing saved.
//     Profanity uses the shared list in lib/profanity.js.
//   - ALLEGATION + SEVERE ATTACK HOLD (Dec 16, 2026 overhaul): layered,
//     clause-level signals for possible unverified factual wrongdoing
//     (sexual, criminal, violent, financial, substance, health, cover-up,
//     investigation/discipline, harm, and unspecified record or placement
//     insinuation), warnings to stay away, severe character attacks, and
//     threats. Force-held with an abuse flag, never auto-approved, and
//     re-screening on owner approval blocks the text from becoming
//     visible. This is pattern screening, not proof and not perfect:
//     a signal says the wording needs to stay unpublished, never that
//     a claim is true.
//   - BORDERLINE HOLD: factual claims an owner should read (sacraments
//     denied, staff, money pressure, discrimination, retaliation and
//     the like), plus sensitive topics with no clear person-directed
//     claim. A homily about abuse, for example, waits for the owner;
//     it does not become an unapprovable allegation. Ordinary opinion
//     (boring, rushed, cold, a homily about evil or sin) is not held
//     for wording alone.
//   - PERSONAL DATA HOLD: addresses and similar private details are
//     held and cannot be approved into public text.
//   - NON-ENGLISH HOLD: text the English rules cannot read waits
//     for a human. Approvable, never an allegation code.
//   - LENGTH: a written body over 500 characters is a signal of its
//     own. Every signal is returned, so the owner card can show all
//     of them and can say "only length" only when that is true.
//   - DUPLICATE_REFUSED / BURST_LIMIT / SPIKE_THRESHOLD: DB checks in
//     server.js (repeat source refused; 5 reviews an hour per source
//     refused; 10+ reviews of one priest in 24h force-held).
//   - Otherwise clean star-only and clean short written reviews
//     auto-approve.
// Source identity: SHA-256 of (IP + '|' + user agent). Only the hash is stored.

const crypto = require('crypto');
const { canonicalize, containsProfanity } = require('./profanity');
const { realClientIp } = require('./client-ip');

const BURST_LIMIT = 5;
const BURST_WINDOW_MS = 60 * 60 * 1000;
const SPIKE_THRESHOLD = 10;
const SPIKE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_AUTO_APPROVE_BODY_CHARS = 500;

const SIGNAL_LABELS = {
  contact_details: 'private contact details',
  profanity: 'bad language',
  spam_link: 'a link or spam wording',
  allegation_sexual: 'a possible sexual or child-safety allegation',
  allegation_criminal: 'a possible crime, police, court, or violence allegation',
  allegation_financial: 'a possible money or fraud allegation',
  allegation_substance: 'a possible alcohol or drug allegation',
  allegation_health: 'a claim about health or disability',
  allegation_cover_up: 'a possible cover-up or protection insinuation',
  allegation_discipline: 'a possible investigation, complaint, lawsuit, removal, or discipline claim',
  allegation_harm: 'a claim of serious harm, victims, or ruined lives',
  allegation_unspecified: 'an unspecified wrongdoing, record, past, or placement insinuation',
  severe_attack: 'a severe character attack or warning to stay away',
  threat: 'threatening language',
  urgent_harm: 'possible urgent harm: signpost emergency help and read first',
  personal_mockery: 'mockery of the person rather than the Mass experience',
  sensitive_personal_claim: 'a sensitive personal claim about sexuality, health, addiction, status, or private life',
  impersonation_coordination: 'possible impersonation, paid, self, or coordinated reviewing',
  personal_data: 'possible private personal information',
  borderline_factual: 'a factual claim that needs a human read',
  ambiguous_sensitive_topic: 'a sensitive topic with no clear person-directed claim',
  non_english_review: 'not in English, or a severe word in another language: read or translate it before deciding',
  length: 'long text',
  spike: 'a lot of reviews of this priest arrived in one day',
  negative_written: 'a negative written review: manual review before publication',
};

// --- normalization ---------------------------------------------------
// One canonical pipeline (lib/profanity.js canonicalize: format/bidi
// controls stripped, NFKD, combining marks, homoglyphs, small caps,
// ł đ ß œ æ ø and friends), then two views derived from it: this leet
// word view for allegations/profanity/spam, and a digit-preserving
// view for contact/links/private data. Leet is decoded per token that
// contains a letter, so 570le reads stole but 555 and 2026 stay digits
// in their own tokens. Letter runs of 3+ collapse (abuuuse); a second
// representation collapses them to two (grooomed -> groomed, which
// collapsing to one broke). Further representations join single-letter
// runs, rejoin adjacent chunks only when the join is a known lexicon
// word (ab used, ab-us-ed), and repair operation-limited typos against
// the severe lexicon. Representations are additions, never replacements.
function deobfuscate(text) { return canonicalize(text); }
function normalizeRun(text, runTo, one) {
  let s = canonicalize(text);
  s = s.replace(/\bsa['\u2018\u2019]d\b/g, 'assaulted').replace(/\bod['\u2018\u2019]d\b/g, 'overdosed');
  s = s.replace(/['\u2018\u2019`]/g, '').replace(/&/g, ' and ');
  s = s.replace(/([a-z])[*#]+(?=[a-z])/g, '$1'); // ab*sed -> absed, fuzzy finishes it
  const leet = { '@': 'a', '$': 's', '0': 'o', '1': one || 'i', '3': 'e', '4': 'a', '5': 's', '6': 'b', '7': 't', '8': 'b', '!': 'i', '|': 'l', '\u20AC': 'e', '\u00A3': 's' };
  s = s.replace(/[a-z0-9@$!|\u20AC\u00A3]+/g, (tok) => (/[a-z]/.test(tok)
    ? [...tok].map((c) => leet[c] || c).join('') : tok));
  s = s.replace(/[^a-z0-9]+/g, ' ');
  s = runTo === 2 ? s.replace(/([a-z])\1{2,}/g, '$1$1') : s.replace(/([a-z])\1{2,}/g, '$1');
  return s.replace(/\s+/g, ' ').trim();
}
function normalizeText(text) { return normalizeRun(text, 1); }

// Sense guards, generalized, before any strong pattern (edge pass 2:
// 86/111 of a hand-picked Catholic-senses corpus was false-positive).
// Each guard neutralizes a benign sense, never a whole clause, so a
// real claim beside it still fires; heart idioms are not laundered
// when a money/people object follows ("stole my heart and the
// collection money" keeps its verb).
function guardSenses(s) {
  let t = ` ${s} `;
  const sub = (re, to) => { t = t.replace(re, to); };
  if (!/\b(stole|steals|stealing|touched|touches)\b.{0,25}\bhearts?\b.{0,15}\band\b.{0,25}\b(money|collection|donations|funds|cash|children|kids|minors|altar|students|servers|parish)\b/.test(t)) {
    sub(/\b(stole|steals|steal|stealing|touched|touches|touch) (my|our|your|everyones) hearts?\b/g, 'moved me');
  }
  sub(/\b(stole|steals|steal|stealing) the show\b/g, 'shone');
  sub(/\b(not|no|never|isnt|aint|hardly|anything but|the opposite of|opposite of|not in any way|far from|nothing like) (a |an |the )?(monster|predator|creep|pervert|criminal|thief|abuser|danger|threat|groomer)\b/g, 'kind man');
  sub(/\b(thief on the cross|good thief|thief of hearts)\b/g, 'penitent');
  sub(/\b(hit|hits|punched) (me|us) (hard|right|deep|in the gut)\b/g, 'moved me');
  sub(/\bpunched me in the gut\b/g, 'moved me');
  sub(/\b(hit (all )?the right notes?|beat (my|our|all) expectations|killed it|grabbed (us|me) from the first|touched (us|me|everyone)( all)? (deeply|with)|harassed (us|me) about|arresting homily)\b/g, 'impressed');
  sub(/\b(drunk|high) (with|on) joy\b/g, 'joyful');
  sub(/\b(attendance|energy|spirits) (was|is) high\b/g, 'lively');
  sub(/\bhigh energy\b/g, 'lively');
  sub(/\bcovered up (the )?(crucifix|statues|images|altar)\b/g, 'veiled');
  sub(/\b(statues|crucifix|images) (were|was) covered up\b/g, 'veiled');
  sub(/\bcovered up (for|during) lent\b/g, 'veiled');
  if (/\b(ministry|ministers|ministering|visit|visits|visiting|volunteer|volunteers|counsel|counsels|inmates|centers|centres|chaplain|outreach|hosts)\b/.test(t)) {
    sub(/\b(prison|jail|rehab)\b/g, 'outreach');
  }
  sub(/\bsettlement house\b/g, 'community house');
  // Real towns whose names are exact severe words (Dec 16, 2026 DB
  // audit). Only the full proper place is neutralized, never the
  // clause: "a settlement in French Settlement" and "the thief of
  // Thief River Falls stole" keep their second claim word.
  sub(/\bthief river falls\b/g, 'riverside town');
  sub(/\b(french|white) settlement\b/g, 'riverside town');
  sub(/\b(sin|addiction|evil|grief|poverty) (ruined|destroyed|wrecked|shattered|devastated)\b/g, 'sorrow saddened');
  if (/\b(homily|gospel|readings?|scripture|sermon|jesus|passion)\b/.test(t)) {
    sub(/\bplotted to kill him\b/g, 'plotted against him');
    sub(/\b(stephen being stoned|stoned)\b/g, 'martyred');
  }
  sub(/\bred flags (decorated|for pentecost|hung)\b/g, 'banners');
  sub(/\blover of\b/g, 'fan of');
  sub(/\b(family affair|affair with the (choir|school|music|parish))\b/g, 'gathering');
  sub(/\bwater flask\b/g, 'water bottle');
  sub(/\b(drinks|drinking|drank|drink) (water|coffee|tea)\b/g, 'sips');
  sub(/\b(church|parish) knows (hospitality|your name|how|everyone by name)\b/g, 'church welcomes');
  sub(/\b(protected the stained glass|hid easter eggs|silenced the choir|hiding easter eggs)\b/g, 'cared');
  sub(/\bpattern of (generous|generosity|kind|kindness|faithful|service|welcome|care|giving)\b/g, 'habit of kindness');
  sub(/\b(what|things) he did for\b/g, 'what he gave');
  sub(/\b(real|full) story of (easter|the gospel|christmas|jesus|the nativity)\b/g, 'gospel account');
  sub(/\b(last|previous) parish (adored|loved|misses|missed|admired)\b/g, 'former home');
  sub(/\b(other parishes envy|every parish he serves thrives|every parish he serves is)\b/g, 'parishes thrive');
  sub(/\bgoogle him(?=.{0,35}\b(homil|sermon|preach))/g, 'hear him');
  sub(/\bsick (priest|father|pastor)(?=.{0,30}\b(prayers|prayer|recover|hospital|ill)\b)/g, 'ill priest');
  sub(/\b(warn|warning|warned)(?=.{0,35}\b(lot floods|traffic|parking|bridge|floods|ice|construction)\b)/g, 'note');
  sub(/\b(uncomfortable (pews|seats|chairs|building|benches)|creepy old building|boundaries of the parish|musical slurs|incense suspended|monster of a choir|he himself|never attended a better|devil is a liar)\b/g, 'ordinary');
  sub(/\b(serves|serving|helps|helping) (blind|deaf|disabled)\b/g, 'serves');
  sub(/\b(forged (ahead|strong bonds|bonds|friendships|ties)|pocketed his notes|skimmed the readings|laundered (the )?(altar )?linens|groomed (his |the |a )?successor|kissed the (altar|gospel|book))\b/g, 'prepared');
  sub(/\btook the collection to the bank( himself)?\b/g, 'banked the gifts');
  sub(/\btaking donations at the door\b/g, 'receiving gifts at the door');
  sub(/\b(money|collection|donations) is gone to the\b/g, 'gifts went to the');
  sub(/\b(dui checkpoint|csa (box|pickup|share)|gift registry|wedding registry|mug shot of coffee|wasted time|hammered nails|coke and cookies|weed the garden|record attendance|list of (great|best|finest))\b/g, 'ordinary');
  sub(/\bdid time as a (missionary|chaplain|teacher|soldier)\b/g, 'served as a missionary');
  sub(/\b(stay away from (sin|evil|temptation|the parking lot|parking)|avoid the 9am|beware of false prophets|away team)\b/g, 'shun');
  // A relative's health is an owner read at most, not this priest's.
  sub(/\b(my|our|his|her|their) (father|dad|mother|mom|parent|parents|grandfather|grandmother|grandpa|grandma)\b/g, 'relative');
  return t.replace(/\s+/g, ' ').trim();
}

function representations(text) {
  const bases = [normalizeRun(text, 1), normalizeRun(text, 2)];
  if (/[a-z]1|1[a-z]/i.test(canonicalize(text))) bases.push(normalizeRun(text, 1, 'l'));
  const out = new Set();
  for (const raw of [...new Set(bases)]) {
    const base = guardSenses(raw);
    if (!base) continue;
    out.add(base);
    const tokens = base.split(' ').filter(Boolean);
    const joined = []; // [text, wasSpacedLetters]
    let run = [];
    const flush = () => { if (run.length) { joined.push([run.length >= 3 ? run.join('') : run.join(' '), run.length >= 3]); run = []; } };
    for (const t of tokens) {
      if (/^[a-z]$/.test(t)) run.push(t);
      else { flush(); joined.push([t, false]); }
    }
    flush();
    const second = joined.map(([t]) => t).join(' ');
    out.add(second);
    // "a p r e d a t o r": the article is not part of the split word.
    // ONLY a token built from spaced letters may be split this way.
    // Applying it to every token turned real names into claims
    // (Dec 16, 2026 audit: Arun -> "a run", Anda -> "a nda").
    out.add(joined.map(([t, spaced]) => (spaced && /^[ai][a-z]{3,}$/.test(t) ? `${t[0]} ${t.slice(1)}` : t)).join(' '));
    // Curated chunk joins + typo repair (defined with the lexicon below).
    out.add(recoveredRep(base));
    if (second !== base) out.add(recoveredRep(second));
  }
  return [...out].filter(Boolean);
}

// Clauses, so a clean sentence about a homily cannot launder a direct
// claim in the next sentence. Abbreviations (Fr. Rev. St. Msgr. Dr.),
// ellipsis, semicolons and bare newlines do NOT split: edge pass 2
// showed each severing a subject from its predicate or cutting a
// multiword pattern at the joint. The whole text is also matched
// (textSignals), so even a real sentence break at a joint is covered.
function clausesOf(text) {
  const unsplit = canonicalize(text)
    .replace(/\b(?:[a-z][.\-_]){2,}[a-z]\b/g, (m) => m.replace(/[.\-_]/g, ''))
    .replace(/\b(fr|rev|st|msgr|dr|mr|mrs|ms|jr|sr|ave|blvd|dept|mt|hon|venerable)\./g, '$1')
    .replace(/\.{2,}/g, ' ')
    .replace(/([a-z])!(?=[a-z])/g, '$1i'); // sh!t is a word, not a clause break
  return unsplit.split(/[.!?]+/).map((c) => c.trim()).filter(Boolean);
}

const P = '(?:he|him|his|hes|this priest|the priest|our priest|that priest|your priest|my old priest|this father|father|fr|rev|reverend|the reverend|msgr|this pastor|the pastor|our pastor|pastor|this man|the man|that man|this guy|the guy|this one|monsignor|clergy)';
const PEOPLE = '(?:me|us|him|her|them|children|kids|child|kid|minors|minor|teens|teenagers|teenager|youth|pupils|schoolchildren|boys|girls|students|altar servers|altar boys|parishioners|people|someone|somebody|women|men|families|family|staff|employees|volunteers|seminarians|widows|secretaries|penitents|novices|a parishioner|a child|a kid|a minor|a woman|a man|a student|woman|man|son|daughter|sons|daughters|girl|boy|parishioner|student|server|servers|volunteer|seminarian|parents)';
const rx = (s) => new RegExp(s);

// Strong signals. Patterns are mostly person-directed or multiword on
// purpose: bare sensitive words fall through to the ambiguous layer.
const STRONG = [
  ['allegation_sexual', [
    rx(`\\b${P}\\b.{0,35}\\b(abused|abusing|abuses|molested|molesting|molests|raped|raping|rapes|assaulted|assaulting|groomed|grooming|grooms|harassed|harassing)\\b`),
    rx(`\\b(abused|abusing|molested|molesting|raped|raping|sexually assaulted|sexually abused|groomed|grooming)\\b.{0,25}\\b${PEOPLE}\\b`),
    rx(`\\b${P}\\b.{0,30}\\b(child abuse|sexual abuse|sex abuse|sexual misconduct|sexual harassment|child molestation)\\b`),
    /\b(accused|known|reported|caught|charged|convicted)\b.{0,30}\b(child abuse|sexual abuse|sexual misconduct|molestation|rape|assault)\b/,
    /\b(child abuser|sex offender|sexual predator|child predator|pedophile|paedophile|pedophilic|molester|rapist)\b/,
    rx(`\\b${P}\\b.{0,20}\\b(predator|predatory|pervert|perverted)\\b`),
    /\b(predator|predatory)\b.{0,25}\b(children|kids|minors|altar servers|students)\b/,
    /\binappropriate (touching|contact|relationship|messages|texts|texting|behavior|behaviour|conduct)\b/,
    rx(`\\b(touched|touching|grabbed|groped|fondled)\\b.{0,25}\\b${PEOPLE}\\b`),
    /\btouched inappropriately\b|\bhands on (children|kids|minors)\b/,
    /\b(alone|by himself|behind closed doors)\b.{0,20}\b(children|kids|minors|altar servers|students)\b/,
    /\b(not allowed|never allowed|should not be allowed|banned)\b.{0,25}\b(children|kids|minors|school|altar servers)\b/,
    /\b(keep|kept)\b.{0,20}\b(children|kids|your kids|your children|minors)\b.{0,15}\b(away|from him|near him)\b/,
    /\b(unsafe|dangerous|danger|risk)\b.{0,20}\b(children|kids|minors|altar servers|students)\b/,
    /\b(affair|sleeping|in bed|sex|sexual relationship|romantic relationship)\b.{0,20}\b(with|with a|with the)\b/,
    rx(`\\b${P}\\b.{0,20}\\b(girlfriend|boyfriend|mistress|lover|lovers)\\b`),
    /\b(his|the priests|this priests) (girlfriend|boyfriend|mistress|lover)\b/,
    /\b(sexting|sexted|nude photos|nudes|soliciting minors|child pornography|child porn)\b/,
    rx(`\\b${P}\\b.{0,30}\\b(pornography|porn|prostitutes|prostitute|escorts)\\b`),
    /\b(broke|breaking|violated)\b.{0,15}\b(celibacy|vow of celibacy)\b/,
    /\b(verbally|emotionally|spiritually|physically|sexually) abusive\b/,
  ]],
  ['allegation_criminal', [
    /\b(arrested|charged with|convicted|indicted|felony|misdemeanor|criminal record|criminal charges|mugshot|restraining order|protective order|on probation|in prison|went to jail|in jail|prison time)\b/,
    /\b(is a criminal|criminal (priest|man|father|pastor)|his crimes|committed (a crime|crimes|criminal)|illegal (activity|conduct|behavior|behaviour)|lawbreaker|broke the law|breaking the law)\b/,
    /\b(police report|reported to (the )?police|police (were|was) called|police investigation|law enforcement|detectives|fbi)\b/,
    rx(`\\b${P}\\b.{0,25}\\b(punched|slapped|choked|assaulted)\\b`),
    rx(`\\b(hit|punched|slapped|beat|choked|shoved|threatened|threatens|threatening)\\b.{0,20}\\b${PEOPLE}\\b`),
    /\b(violent|violence)\b.{0,20}\b(man|priest|father|pastor|toward|towards|with|against)\b/,
    rx(`\\b${P}\\b.{0,20}\\b(violent|dangerous criminal)\\b`),
    /\b(stalking|stalked|stalker|voyeur|peeping|hidden camera|recorded (people|parishioners|children))\b/,
    /\b(drunk driving|dui|dwi|hit and run)\b/,
  ]],
  ['allegation_financial', [
    rx(`\\b${P}\\b.{0,35}\\b(stole|stealing|steals|pocketed|pocketing|skimmed|skimming|embezzled|embezzling|defrauded|defrauding|laundered|forged|swindled)\\b`),
    /\b(stole|stealing|pocketed|skimmed|embezzled|took|taking)\b.{0,25}\b(money|funds|donations|collection|parish money|cash|offerings)\b/,
    /\b(money|funds|donations|collection money|parish funds|cash)\b.{0,20}\b(missing|disappeared|gone|vanished|unaccounted)\b/,
    /\b(embezzlement|embezzler|fraudulent|committed fraud|his fraud|fraud by him|thief|bribery|extortion|extorting|extorted|blackmail|blackmailing|blackmailed|money laundering|fake receipts|forged (checks|documents|signatures))\b/,
    /\b(personal use|himself|his own)\b.{0,20}\b(parish money|donations|collection|funds)\b/,
    /\b(parish money|donations|collection|funds)\b.{0,20}\b(personal|himself|his own|vacations|gambling)\b/,
    /\b(gambling (problem|addict|away)|gambled away)\b/,
  ]],
  ['allegation_substance', [
    rx(`\\b${P}\\b.{0,25}\\b(drunk|intoxicated|alcoholic)\\b`),
    /\b(drunk|intoxicated|high|stoned)\b.{0,20}\b(at mass|during mass|on the altar|in the pulpit|again|every|all the time)\b/,
    /\b(alcohol on his breath|smells of alcohol|smelled of alcohol|reeked of alcohol|drinking problem|drinks too much|always drinking|bottle in|flask)\b/,
    /\b(alcoholic|drunk|intoxicated|addicted) (priest|father|pastor|man|guy)\b/,
    /\b((uses|using|used|addicted to|on|his) (cocaine|heroin|meth|methamphetamine|opioids|painkillers|drugs)|drug addict|drug problem|drug use)\b/,
  ]],
  ['allegation_health', [
    rx(`\\b${P}\\b.{0,30}\\b(dementia|alzheimers|mentally ill|mental illness|bipolar|schizophrenic|schizophrenia|hiv|aids|diagnosed|disability|disabled|mentally unstable|unhinged)\\b`),
    rx(`\\b${P}\\b.{0,20}\\b(has|had|with)\\b.{0,15}\\b(cancer|hiv|aids|dementia|alzheimers|a disease|an illness)\\b`),
    /\b(disabled|demented|mentally ill|bipolar|schizophrenic) (priest|father|pastor|man|guy)\b/,
  ]],
  ['allegation_cover_up', [
    /\b(cover up|covered up|covering up|covers up|covering for|covered for|covers for|cover for him|hushed up|hushing up|swept under the rug|sweeping under the rug|buried the|hidden the truth|hiding the truth)\b/,
    /\b(church|diocese|bishop|archdiocese|they|leadership)\b.{0,25}\b(knows|knew|protects|protected|protecting|shielding|shielded|covering|covered|hid|hiding|moved him|keeps moving)\b/,
    /\b(protected|shielded|enabled|enabling|enabler)\b.{0,15}\b(him|this priest|the priest|a predator)\b/,
    /\b(paid off|payoff|settlement|settled quietly|nda|non disclosure|silenced|silencing|gag order|bought silence)\b/,
    /\b(no one will talk|nobody will talk|they will not tell you|what they are hiding|secrets? (about|behind) him)\b/,
  ]],
  ['allegation_discipline', [
    /\b(under investigation|being investigated|investigated for|investigation into him|credible allegation|credibly accused|accused of|allegations against|allegation against)\b/,
    /\b(lawsuit against|sued him|he was sued|suing him|litigation against|court case against|legal trouble|victim assistance|named in a lawsuit)\b/,
    /\b(multiple complaints|many complaints|complaints against|complaint against|reported him|reported to the diocese|reports about him|formal complaint)\b/,
    /\b(removed from (the parish|his parish|ministry|his assignment|the priesthood|his post|that parish|a parish)|forced out of|forced to leave|he was suspended|was suspended|suspended (priest|from ministry)|his suspension|defrocked|laicized|faculties (removed|revoked|suspended)|stripped of his faculties|banned from ministry|out of ministry)\b/,
    /\b(transferred|moved|reassigned|shuffled|sent away|quietly moved|quietly transferred)\b.{0,30}\b(after|because|following|complaints|allegations|scandal|trouble|incident)\b/,
    /\b(on leave|administrative leave|leave of absence)\b.{0,25}\b(after|because|investigation|allegation|complaint|scandal)\b/,
    /\b(scandal|scandals)\b.{0,20}\b(him|his|priest|father|parish|followed|following)\b/,
    /\b(his|this priests|the priests) (misconduct|wrongdoing|scandal|improper behavior|improper behaviour)\b|\b(misconduct|wrongdoing) by (him|this priest|the priest|father)\b/,
  ]],
  ['allegation_harm', [
    /\b(ruined|destroyed|wrecked|shattered|devastated)\b.{0,25}\b(my life|our lives|many lives|countless lives|lives|life|families|family|childhood|faith of many)\b/,
    /\b(lives|families)\b.{0,15}\b(ruined|destroyed|wrecked|shattered)\b/,
    /\b(traumatized|traumatised|trauma he|harmed|harming|hurt)\b.{0,25}\b(many|countless|children|kids|people|parishioners|me|us|families|others)\b/,
    /\b(his victims|victims of his|many victims|more victims|other victims|survivors of his|victim of his)\b/,
    /\b(damage|harm)\b.{0,15}\b(he|this priest|the priest)\b.{0,15}\b(caused|did|has done)\b/,
    /\b(abuse of power|abusive (man|priest|father|pastor|person)|abuser)\b/,
  ]],
  ['allegation_unspecified', [
    /\b(check|look into|investigate|research|ask about|dig into)\b.{0,20}\b(him|his past|his record|his history|his placements|his assignments|his background|the priests past|this priests past)\b/,
    /\b(his (record|past|history|placements|assignments|background|reputation))\b.{0,25}\b(speaks|tells|shows|follows|scrutinized|scrutinised|look|check|question|problem|trouble)\b/,
    /\b(record|placements|assignments|past|history)\b.{0,20}\b(scrutinized|scrutinised|examined|looked into|investigated)\b/,
    /\b(why was he|why he was|reason he was)\b.{0,20}\b(moved|transferred|removed|reassigned|sent|forced)\b/,
    /\b(ask around|ask his old|ask former|talk to former|former parishioners know|old parish knows|previous parish|other parishes|last parish|every parish he)\b/,
    /\b(everyone knows|everybody knows|people know|we all know|parishioners know)\b.{0,20}\b(what he|about him|the truth|what happened)\b/,
    /\b(what he did|things he did|what happened with him|what went on|truth about him|real story|full story|dark past|troubled past|checkered past|pattern of|long pattern|red flags|warning signs|do your research|google him|look him up)\b/,
    /\b(not who you think|not what he seems|behind closed doors he|different man in private|two faced|double life|secret life)\b/,
    /\b(dangerous|unsafe)\b.{0,15}\b(man|priest|father|pastor|person|individual)\b/,
    rx(`\\b${P}\\b.{0,15}\\b(dangerous|unsafe|a danger|a threat)\\b`),
  ]],
  ['severe_attack', [
    /\b(stay away|keep away|steer clear|run from|flee)\b.{0,20}\b(him|this priest|the priest|this father|this man|this guy|this pastor|that man|that priest)\b/,
    /\b(avoid|avoiding)\b.{0,15}\b(him|this priest|the priest|this father|this man|this guy|this pastor)\b/,
    /\b(warn|warning|warned)\b.{0,25}\b(everyone|parents|parishioners|families|you|people|about him|about this)\b/,
    /\b(evil|wicked|vile|depraved|disgusting|repulsive|sick|horrible|terrible|awful|dreadful)\b.{0,12}\b(man|priest|father|pastor|person|individual|human)\b/,
    rx(`\\b${P}\\b.{0,15}\\b(evil|wicked|vile|depraved|a monster|monster|demon|scumbag|creep|pervert)\\b`),
    /\b(monster (priest|man|father|pastor)|wolf in sheeps clothing|demon in|devil in|human trash|piece of trash|scumbag|sociopath|psychopath)\b/,
    /\b(should be|needs to be|ought to be|belongs)\b.{0,20}\b(defrocked|removed|locked up|in prison|in jail|arrested|behind bars|fired and|banished)\b/,
    /\b(lock him up|throw away the key|never let him|should never be allowed|unfit (to be|for) (a priest|ministry|the priesthood))\b/,
    /\b(disgrace to (the church|the priesthood|priests)|shame of the diocese|embarrassment to the church)\b/,
  ]],
  ['threat', [
    /\b(kill|shoot|stab|strangle|murder|hurt|beat up|attack)\b.{0,15}\b(him|this priest|the priest|father|the pastor)\b/,
    /\b(he should die|deserves to die|better off dead|wish he was dead|wish he were dead|watch his back|coming for him|get what is coming)\b/,
    /\b(burn|bomb|torch)\b.{0,15}\b(church|parish|rectory|building)\b/,
  ]],
];

// Dec 16, 2026 edge-case pass: adversarial probing found whole
// verb forms and common euphemisms auto-approving ("he touches
// children", "he hits kids", "steals from the collection", "don't
// leave your kids alone with him", "a groomer", "hush money").
// A review body is about this priest by context, so a bare warning
// clause ("stay away", "a monster", "parents beware") is
// person-directed; "avoid the 9am" and "stay away from sin" are not
// anchored that way and still publish.
const EXTRA_STRONG = {
  allegation_sexual: [
    rx(`\\b(touches|touching|fondles|gropes|grabs|kissed|kisses|kissing)\\b.{0,25}\\b${PEOPLE}\\b`),
    /\b(handsy|wandering hands|groomer|groomers|pedo|pedos|pedofile|child lover|boy lover)\b/,
    /\b(too close|overly close|very close)\b.{0,20}\b(altar boys|altar servers|children|kids|minors|students|young boys|young girls)\b/,
    /\b(leave|leaving|left)\b.{0,25}\b(children|kids|minors|sons|daughters|students)\b.{0,20}\balone with him\b/,
    /\b(keep|kept)\b.{0,20}\b(sons|daughters|boys|girls)\b.{0,15}\b(away|from him)\b/,
    /\b(preys|preying|preyed)\b.{0,15}\bon\b/,
    /\b(forced himself|unwanted advances|made advances|came on to|propositioned)\b/,
    /\b(texts|texting|messages|messaging|private messages|dms)\b.{0,20}\b(minors|children|kids|young girls|young boys|students|altar servers)\b/,
    /\b(not safe|unsafe|isnt safe)\b.{0,20}\b(around|with|for)\b.{0,15}\b(women|children|kids|minors|girls|boys|students)\b|\b(women|children|kids|girls|boys)\b.{0,15}\b(not safe|unsafe)\b.{0,15}\bwith him\b/,
    /\b(secret|private|closed door)\b.{0,15}\b(meetings|sessions)\b.{0,20}\b(young|minors|children|kids|students|servers|men|women)\b/,
    /\blocks?\b.{0,25}\b(door|sacristy|office)\b.{0,25}\b(servers|children|kids|minors|students|inside)\b/,
    /\b(barred|banned)\b.{0,20}\b(school|children|kids|minors|campus)\b/,
    /\b(abuce|abuze|abusedd|molster|predater|preditor)\b/,
    /\b(told|warned|made)\b.{0,20}\b(never to tell|not to tell|keep it secret|keep this secret|our secret)\b/,
  ],
  allegation_criminal: [
    rx(`\\b(hits|hitting|punches|slaps|beats|beating|shoves|shoved|chokes|kicked|kicks)\\b.{0,20}\\b${PEOPLE}\\b`),
    /\b(threw|throws|throwing)\b.{0,25}\bat\b.{0,15}\b(parishioner|me|us|him|her|them|people|a woman|a man|children|kids)\b/,
    /\b(grabbed|seized)\b.{0,15}\b(my arm|her arm|his arm|me|her|a parishioner)\b|\bspit (at|on)\b/,
    /\b(cops|police)\b.{0,20}\b(know about him|about him|called on him|should|need to)\b|\bcall the (cops|police)\b.{0,15}\b(about him|on him)\b/,
    /\b(grand jury|named in the report|on a list somewhere|on some list|credibly accused list|license was revoked|licence was revoked|revoked his license)\b/,
    /\bjail is where he belongs\b|\b(prison|jail)\b.{0,12}\bbelongs\b/,
  ],
  allegation_financial: [
    /\b(steals|stealing|stole|embezzles|embezzling|pockets|pocketing|skims|skimming)\b.{0,25}\b(collection|basket|poor box|donations|money|funds|cash|offerings|parish)\b/,
    rx(`\\b${P}\\b.{0,25}\\b(embezzles|defrauds|swindles|launders)\\b`),
    /\b(takes|taking|took|diverts|diverted|siphons|siphoned)\b.{0,25}\b(money|cash|donations|funds)\b.{0,20}\b(poor box|collection|basket|parish|himself|pocket)\b/,
    /\b(cash|money|donations|collection)\b.{0,30}\b(his pocket|into his pocket|ends up with him)\b/,
    /\b(hush money|paid\b.{0,25}\b(stay quiet|be quiet|keep quiet|stay silent|go away))\b/,
  ],
  allegation_substance: [
    /\b(smelled|smells|reeked|reeks|stank)\b.{0,20}\b(whiskey|whisky|vodka|bourbon|gin|liquor|booze|beer|alcohol)\b/,
    /\b(drinks|drinking|drank)\b.{0,20}\b(before mass|during mass|at mass|in the sacristy|all day|every day|heavily)\b/,
    /\b(in rehab|went to rehab|rehab twice|back from rehab|in treatment for|treatment for addiction|addiction treatment|on pills|popping pills|high every)\b/,
  ],
  allegation_cover_up: [
    /\b(open secret|everyone whispers|everybody whispers|whispers about him|hush money|quietly settled|paid to stay quiet)\b/,
  ],
  allegation_discipline: [
    /\b(removed|gone|left|disappeared|vanished)\b.{0,20}\b(overnight|in the middle of the night|with no explanation|without explanation|suddenly and)\b/,
  ],
  allegation_harm: [
    /\b(hurt|harmed|damaged|traumatized|traumatised)\b.{0,20}\b(my son|my daughter|my child|my kid|our son|our daughter|our child|my family|our family)\b/,
    /\b(ruined|destroyed|wrecked|shattered)\b.{0,20}\b(my faith|our faith|my childhood|our childhood|my marriage)\b/,
  ],
  allegation_unspecified: [
    /\b(skeletons in (his|the) closet|if you knew what (i|we) know|reason he keeps moving|keeps getting moved|ask the families who left|families who left know|there is a reason he|theres a reason he)\b/,
  ],
  severe_attack: [
    /^(a |an |the )?(monster|predator|creep|pervert|abuser|pure evil|evil|wicked|vile|depraved|disgusting|scumbag)$/,
    /^(stay away|keep away|avoid at all costs|avoid|beware|parents beware|beware of this one|beware of him|run|flee)$/,
    /\b(parents|families|mothers|fathers)\b.{0,12}\bbeware\b|\bbeware of (this one|him|this priest|this father)\b/,
    /\b(do not|dont|never)\b.{0,20}\b(go here|come here|bring)\b.{0,25}\b(children|kids|minors|your family)\b/,
    /\bavoid at all costs\b/,
  ],
};
for (const [code, patterns] of Object.entries(EXTRA_STRONG)) {
  const entry = STRONG.find(([c]) => c === code);
  if (entry) entry[1].push(...patterns);
}

// Owner-read factual claims and insinuating language. Ordinary
// opinion words are deliberately absent.
const BORDERLINE = [
  /\b(denied|refused|refusing|would not|wont|turned away|withheld)\b.{0,30}\b(communion|blessing|blessings|baptism|funeral|wedding|marriage|sacrament|sacraments|anointing|confession|absolution|eucharist|burial)\b/,
  /\b(fired|firing|laid off|forced out|drove out|drove away|bullied|bullying|berated|humiliated|retaliated|retaliation|punished|blacklisted)\b.{0,25}\b(staff|employees|parishioners|volunteers|teachers|secretary|people|families|me|us)\b/,
  /\b(yelled|screamed|shouted|swore|cursed)\b.{0,20}\b(at|in front of)\b/,
  /\b(racist|racism|sexist|misogynist|misogyny|homophobic|bigot|bigoted|discriminates|discriminated|discrimination|hates women|hates immigrants|slurs?)\b/,
  /\b(always asking|constantly asking|pressure|pressured|pressuring|guilted|guilting)\b.{0,25}\b(money|donate|donations|give|giving)\b/,
  /\b(money hungry|greedy|lavish lifestyle|expensive car|luxury car|parish finances|parish budget|his salary|collection again|second collection every|donation pressure|scam)\b/,
  /\b(liar|lied|lying|dishonest|manipulative|manipulator|narcissist|narcissistic|gaslighting|gaslit|controlling|tyrant|dictator|bully)\b/,
  /\b(creepy|uncomfortable|inappropriate|boundaries|boundary|too familiar|overly familiar|weird around|strange around|odd around)\b/,
  /\b(told us how to vote|how to vote|campaigning|endorsed|partisan|political agenda|preaches politics)\b/,
  /\b(never available|ignores calls|ignores emails|never returns|always absent|cancels mass|skips mass|late every|no show|did not show up)\b/,
  /\b(favoritism|favourites|favorites|inner circle|clique|nepotism|hired his|hired her)\b/,
  /\b(cult like|cult leader|brainwashed|brainwashing|spiritual abuse|emotional abuse|verbal abuse)\b/,
  /\b(appearance|accent|ethnicity|overweight|obese|too old|too young|senile|deaf|blind)\b.{0,20}\b(priest|father|him|man|to|for)\b/,
  rx(`\\b${P}\\b.{0,20}\\b(senile|overweight|obese|deaf|blind)\\b`),
  /\b(he himself|i am the priest|this is father|writing my own review|never attended|never been to his mass|have not attended)\b/,
];

// Sensitive bare topics: held for the owner, never unapprovable on
// the word alone. Theological language about evil, sin, prayer, and
// the Gospel is not in this list.
BORDERLINE.push(
  /\b(hates|hating|despises)\b.{0,20}\b(black|white|hispanic|latino|asian|jewish|muslim|gay|women|immigrants|parishioners|people like)\b/,
  /\b(democrats|republicans|liberals|conservatives)\b.{0,25}\b(damned|evil|going to hell|cannot be catholic|not catholic)\b/,
  /\b(has a temper|throws things|explosive temper|anger problem)\b/,
  /\bmoved\b.{0,15}\b(three|four|five|six|3|4|5|6|many|several)\b.{0,10}\b(times|parishes)\b/,
  /\b(moved|transferred|reassigned)\b.{0,20}\b(again and again|constantly|every year|all the time)\b/,
);

// --- edge pass 2 lexicon: one morphology, shared people/minors/money,
// token-window co-occurrence in either order, concept rules, coded
// terms, and a floor DERIVED from the severe lexicon -------------------
// Lane 1's root cause was hand-typed regex lists: base verb forms
// missing (modals/questions escaped), passive voice missed, PEOPLE
// re-typed per pattern, char windows, and a hand-listed AMBIGUOUS
// floor omitting molested/raped/groomed/embezzled/dementia. Verbs are
// generated once here; co-occurrence is by tokens, either order, so
// tense, voice, subject and insertion stop mattering; and every
// severe lemma below is in the floor by construction (CI invariant in
// scripts/test-edge-cases-2-screening.js: no severe lemma auto-publishes).
const IRREGULAR = {
  steal: ['steal','steals','stole','stolen','stealing'], hit: ['hit','hits','hitting'],
  beat: ['beat','beats','beaten','beating'], hurt: ['hurt','hurts','hurting'],
  drink: ['drink','drinks','drank','drinking'], take: ['take','takes','took','taken','taking'],
  throw: ['throw','throws','threw','thrown','throwing'], keep: ['keep','keeps','kept','keeping'],
  leave: ['leave','leaves','left','leaving'], send: ['send','sends','sent','sending'],
  pay: ['pay','pays','paid','paying'], run: ['run','runs','ran','running'],
  hear: ['hear','hears','heard','hearing'], sell: ['sell','sells','sold','selling'],
  grab: ['grab','grabs','grabbed','grabbing'], skim: ['skim','skims','skimmed','skimming'],
  scam: ['scam','scams','scammed','scamming'], slap: ['slap','slaps','slapped','slapping'],
  hug: ['hug','hugs','hugged','hugging'], slam: ['slam','slams','slammed','slamming'],
  shred: ['shred','shreds','shredded','shredding'], stop: ['stop','stops','stopped','stopping'],
};
function verbForms(base) {
  if (IRREGULAR[base]) return IRREGULAR[base];
  const third = /(s|x|z|ch|sh)$/.test(base) ? `${base}es` : `${base}s`;
  const past = /e$/.test(base) ? `${base}d` : `${base}ed`;
  const ing = /ie$/.test(base) ? `${base.slice(0, -2)}ying` : /[^e]e$/.test(base) ? `${base.slice(0, -1)}ing` : `${base}ing`;
  return [base, third, past, ing];
}
const formsOf = (...bases) => bases.flatMap(verbForms);
const setOf = (s) => new Set(s.split(' ').filter(Boolean));

const MINOR_TOKENS = setOf('children child kids kid minors minor teens teenager teenagers youth pupils pupil schoolchildren boys girls boy girl students student servers server sons daughters son daughter');
const PEOPLE_TOKENS = new Set([...MINOR_TOKENS, ...setOf('me us him her them someone somebody anyone parishioners parishioner people women woman men man families family staff employees employee volunteers volunteer seminarians seminarian widows widow secretaries secretary penitents penitent novices novice parents parent mothers fathers donor donors teachers teacher victims victim survivors others everyone everybody housekeeper sister brother dog')]);
const MONEY_TOKENS = setOf('money funds fund donations donation collection cash offerings offering basket till plate accounts account bequest estate proceeds contracts contract salary budget finances checks check receipts books');
const SUBJECT_TOKENS = setOf('he him his hes father priest pastor reverend monsignor man guy fr rev msgr clergy one this that our your');

const SEX_VERBS = new Set(formsOf('abuse','molest','rape','groom','assault','harass','sext','fondle','grope'));
const TOUCH_VERBS = new Set(formsOf('touch','kiss','grab','creep','ogle','leer','proposition','tickle','wrestle'));
const VIOLENCE_VERBS = new Set(formsOf('punch','hit','slap','beat','choke','strangle','shove','push','kick','threaten','stalk','corner','slam','assault'));
const MONEY_VERBS = new Set(formsOf('steal','embezzle','pocket','skim','defraud','swindle','launder','forge','scam','extort','blackmail','divert','siphon'));
const HARM_VERBS = new Set(formsOf('harm','hurt','traumatize','traumatise'));

// Severe lemmas: the floor is derived from exactly this set. Common
// verbs that are only severe with an object (touch, hit, push, kiss)
// are deliberately anchored rules, not floor words; everything that
// is severe as a lemma is here, in every generated form.
const SEVERE_FLOOR_TERMS = [...new Set([
  ...formsOf('abuse','molest','rape','groom','assault','harass','sext','fondle','grope',
    'embezzle','steal','punch','strangle','choke','threaten','stalk','blackmail','extort',
    'defraud','swindle','traumatize','investigate','arrest','convict','shred'),
  ...('abusive abuser molestation molester rapist groomer groomers predator predatory pedophile paedophile pedophilic pedo pervert perverted perv creep monster scumbag sociopath psychopath deviant degenerate fiend sicko nonce diddler creeper '
  + 'misconduct scandal scandals allegation allegations accused victims victim harassment sexual misconduct '
  + 'criminal crime crimes felony felonies misdemeanor police prison jail mugshot indictment indicted probation restraining dui duis dwi owi dwai csam violent violence dangerous '
  + 'fraud fraudulent fraudster thief theft bribe bribes bribery kickback kickbacks crook swindler embezzlement embezzler forgery laundering payout slush '
  + 'drunk intoxicated alcoholic alcoholism alcohol addict addiction cocaine heroin meth opioids opioid fentanyl hungover tipsy slurring slurred staggering rehab overdosed relapsed boozer '
  + 'dementia alzheimers bipolar schizophrenic schizophrenia suicidal suicide cancer chemotherapy hiv aids unhinged demented institutionalized ptsd '
  + 'investigation lawsuit complaints complaint suspended defrocked laicized laicization excommunicated misconduct wrongdoing settlement nda silenced '
  + 'mistress brothel brothels tinder grindr hookups prostitute prostitutes escorts pornography affair celibacy '
  + 'threat threats lynch kneecap ruined destroyed traumatized').split(' '),
])].filter((w) => w && w !== 'arresting');
const AMBIGUOUS = new RegExp(`\\b(${[...SEVERE_FLOOR_TERMS].sort((a, b) => b.length - a.length).join('|')}|cover up|child abuse|psych ward|mug shot|hush money|secret wife|good standing)\\b`);

// Typo repair, operation-limited (never substitution: amused/abused,
// drink/drunk, preacher/predator must stay clean). Allowed: doubled
// letters either way, one adjacent transposition, one missing/extra
// letter with the same first letter, plus a short phonetic list.
const FUZZY_WORDS = [...new Set([...SEVERE_FLOOR_TERMS, ...MINOR_TOKENS, ...MONEY_TOKENS,
  ...formsOf('touch','kiss','push','hit','cover','drink'),
  ...('children money collection away hush stay handsy whiskey whisky before closet secret rehab young boys girls minors investigation alcoholic thief covered closet secret servers families parishioners dangerous criminal predator groomer arrested drunk touches').split(' ')])];
// A known word or name is never a typo. One-letter repair without a
// dictionary guard rewrote ordinary English and real people/places
// into severe lemmas (Dec 16, 2026 audit of every DB name/parish/
// city field plus the lexicon's one-letter neighbours: Pedro->pedo,
// Cook->crook, Violet->violent, Friend->fiend, Strange->strangle,
// Handy->handsy, Sick->sicko, Find->fiend, None->nonce, Tips->tipsy,
// Silence->silenced, Hands->handsy, Treat->threat, Shared->shred,
// Affairs->affair, Seal->steal, Heron->heroin, Dunk->drunk, and the
// audited names Moster/Metha/Sextus/Raed/Bries/Stoley/Choe/SLUH).
// This guard only stops the REWRITE: every exact severe word, phrase
// and concept rule still runs on the original text, so "bought
// silence", "sick priest", "wandering hands" and a real claim beside
// a place name are caught exactly as before. Non-word typos (abusd,
// absed, drnk, crep, pedoo, predetor) are still repaired.
const FUZZY_ALLOW = setOf('amused attested preacher drink groover therapist groomsman predawn store monkey attesting arrested homily covers covering discovered recovery other mother brother fathers mothers parish parishes service services served serving creepy creeping uncomfortable '
  + 'pedro cook violet friend friends strange handy seal seals sealing heron sole shared affairs moster metha sextus raed bries stoley stoles choe sluh crepe '
  + 'moles sets cries prion retraining brie addition tips silence grind treat treats tens tees sever severs serve serves pate plat platt platte contact contacts '
  + 'budge fiance fiances cove coves dink dank hands whisk close yong found clash crash kinds buoys clover stray closest grinder heroine choker punchy brooks '
  + 'palate plated shed sheds shedding fend find none dunk complain complains sick coke cokes raps staked staking sandal sandals book proceed finance receipt');
const PHONETIC = { abuzed:'abused', abuce:'abuse', abuz3d:'abused', pedophyle:'pedophile', pedaphile:'pedophile', pedofile:'pedophile', pedofhile:'pedophile', predetor:'predator', predater:'predator', preditor:'predator', embezzeled:'embezzled', embezeled:'embezzled', embezelled:'embezzled', embezzeld:'embezzled', alchoholic:'alcoholic', investigaton:'investigation', coverd:'covered', stoled:'stole', steeling:'stealing', molster:'molester', handsey:'handsy', boyz:'boys', girlz:'girls', handz:'hands', yung:'young', whiskee:'whiskey', wisky:'whiskey', befor:'before', awawy:'away', awya:'away', theif:'thief', pedophille:'pedophile', crimnal:'criminal' };
const collapseRuns = (w) => w.replace(/(.)\1+/g, '$1');
const FUZZY_SET = new Set(FUZZY_WORDS);
const FUZZY_BY_LETTER = {};
for (const w of FUZZY_WORDS) (FUZZY_BY_LETTER[w[0]] ||= []).push([w, collapseRuns(w)]);
const fuzzyCache = new Map();
function fuzzyWord(token) {
  if (fuzzyCache.has(token)) return fuzzyCache.get(token);
  const result = fuzzyWordUncached(token);
  if (fuzzyCache.size > 5000) fuzzyCache.clear();
  fuzzyCache.set(token, result);
  return result;
}
function fuzzyWordUncached(token) {
  if (token.length < 4 || FUZZY_ALLOW.has(token) || FUZZY_SET.has(token)) return null;
  if (PHONETIC[token]) return PHONETIC[token];
  const collapsed = collapseRuns(token);
  for (const [w, wc] of FUZZY_BY_LETTER[token[0]] || []) {
    if (Math.abs(w.length - token.length) > 2) continue;
    if (wc === collapsed) return w;
    if (w.length === token.length) {
      const d = [...w].map((c, i) => (c === token[i] ? -1 : i)).filter((i) => i >= 0);
      if (d.length === 2 && d[1] === d[0] + 1 && w[d[0]] === token[d[1]] && w[d[1]] === token[d[0]]) return w;
    }
    if (Math.abs(w.length - token.length) === 1 && Math.max(w.length, token.length) >= 5) {
      const [long, short] = w.length > token.length ? [w, token] : [token, w];
      for (let i = 0; i < long.length; i++) if (long.slice(0, i) + long.slice(i + 1) === short) return w;
    }
  }
  return null;
}
const JOIN_VOCAB = new Set([...FUZZY_WORDS, ...PEOPLE_TOKENS,
  ...('investigation collection children predator groomer pedophile embezzled embezzles abused molested children money away hush crypto viagra casino cover secret dangerous criminal alcoholic dementia bipolar violent arrested').split(' ')]);
function recoveredRep(base) {
  const toks = base.split(' ').filter(Boolean);
  const out = [];
  for (let i = 0; i < toks.length;) {
    let used = 0;
    for (const width of [3, 2]) {
      const parts = toks.slice(i, i + width);
      if (parts.length < width || parts.some((x) => !/^[a-z]+$/.test(x))) continue;
      // 3 chunks need a real first chunk, so "a bus ed class" stays clean.
      if (width === 3 && (parts[0].length < 2 || parts.some((x) => x.length > 3))) continue;
      if (width === 2 && parts.some((x) => x.length > 7)) continue;
      const join = parts.join('');
      // Exact joins may use a single letter ("abuse d"); a FUZZY join
      // may not, or a name plus an initial becomes a claim
      // ("Devin T." -> devint -> deviant, Dec 16, 2026 audit).
      const hit = JOIN_VOCAB.has(join) ? join
        : (join.length >= 6 && parts.every((x) => x.length >= 2) ? fuzzyWord(join) : null);
      if (hit) { out.push(hit); used = width; break; }
    }
    if (!used) { out.push(fuzzyWord(toks[i]) || toks[i]); used = 1; }
    i += used;
  }
  return out.join(' ');
}

// Coded / status / euphemism phrases a token rule cannot see. Curated,
// but each entry is a concept, not one probe sentence.
const CODED = {
  allegation_sexual: [
    /\b(nonce|kiddy fiddler|child toucher|diddler|chomo|creeper|father touchy|touchy feely with|handsy|wandering hands|does not keep his hands|hands to himself|boundary violations|inappropriate with (minors|children|kids|teens|students)|csam|child protective|cps was called|sex registry|offender registry|on the registry|grooming (behavior|behaviour)|explicit (photos|pictures|messages)|sexual comments|unwanted touching|skinny dipping|hot tub|changing room with|sleepovers? at the rectory|cameras? in the (sacristy )?(bathroom|changing)|retreat showers|special attention for|particular friendships|likes them young|likes little (boys|girls)|into (kids|children|minors)|known for sa of|pred|sa of minors|sa survivor|caught with cp)\b/,
    /\b(csa)\b.{0,30}\b(history|allegations|accused|known|follow|case)\b|\b(accused|history|allegations)\b.{0,20}\bcsa\b/,
    /\b(favorites|favourites) among the (boys|girls|kids|children)\b/,
    /\b(dating|seeing) (a |the )?(parishioner|married woman|woman|man|secretary|student)\b|\bin a relationship with\b|\bsecret (wife|family|marriage)\b|\bwoman lives in the rectory\b|\bfathered a child\b|\bhis kids (go|live|are)\b|\b(tinder|grindr|hookups?|brothels?|strip clubs?|lap dances?)\b|\bkeeps a mistress\b|\bhousekeeper is more than\b|\bhas a (girlfriend|boyfriend|wife)\b/,
    /\b(only one he touched|been touched by him|take to the rectory|fear him|stopped coming|serve mass twice|pull their kids out|still allowed near|allowed near the school|said no parent ever|wink wink|keep yours close)\b/,
  ],
  allegation_criminal: [
    /\b(duis?|dwis?|owi|dwai|felonies|mug ?shot|ex ?con|convicted felon|felony record|perp walked|child protective services|cps was called|death threats|domestic violence|corporal punishment|road rage|ran a parishioner off|pulled a knife|brandished a gun|high bac|blew a \d+|ipv|dv against|ro against him|sor listed|protective order)\b/,
    /\bdid time (upstate|in|for)\b|\b(has|had) a record\b/,
  ],
  allegation_financial: [
    /\b(cooked the books|cooks the books|cook the books|slush fund|off the books|kickbacks?|took a bribe|solicited bribes|crook|con man|con artist|swindler|fraudster|tax evasion|hand is in the till|hand in the (till|collection)|skims the till|skimming the plate|no bid contracts|forgery|double billed|kept the (bequest|proceeds|money|cash)|charges families cash|paid from the building fund|credit card at the casino|hush money|payout|payouts|building fund (just )?evaporated|fund evaporated|where did the (building )?fund go|whose money paid|collection is short|short every week he counts|money went missing|funds vanished)\b/,
    /\b(sold parish|estate money|bequest)\b.{0,35}\b(kept|his account|himself|proceeds)\b/,
  ],
  allegation_substance: [
    /\b(slurring|slurred|staggering|passed out|tipsy|buzzed in the pulpit|hungover|cocaine habit|meth head|opioid addiction|is an addict|an addict|smells like a brewery|reeks of booze|vodka in his|nips from a flask|fifth a day|wine drunk|boozer|three sheets to the wind|overdosed|relapsed|on oxy|does fent|smokes weed|high on pot|in aa and relapsed)\b/,
    /\b(wasted|hammered|plastered|blitzed|drunk as a skunk)\b.{0,25}\b(mass|sunday|pulpit|altar|again|every)\b/,
    /\bdoes coke\b|\bcoke in the sacristy\b/,
  ],
  allegation_health: [
    /\b(psych ward|hears voices|attempted suicide|suicidal|chemotherapy|battling cancer|severe depression|had a breakdown|a breakdown last|institutionalized|ptsd|early onset dementia|mentally (ill|unstable)|unhinged)\b/,
  ],
  allegation_cover_up: [
    /\b(looked the other way|did nothing for years|complaints went nowhere|file was shredded|files were shredded|records were (destroyed|shredded)|sealed records|reports were buried|buried by the chancery|thick file on him|file on him|open secret|everyone whispers|did the diocese know|diocese know before)\b/,
    /\b(bishop|diocese|church|chancery|they)\b.{0,40}\b(looked the other way|did nothing|shredded|sealed|buried|destroyed|covered|protecting|protected|hid|hiding|moved him)\b/,
  ],
  allegation_discipline: [
    /\b(not in good standing|letters of good standing|safety plan|monitoring plan|restricted ministry|canonical trial|laicization is pending|cannot celebrate mass publicly|supervised at all times|excommunicated|vatican is investigating|fired as pastor|forced to resign|resigned in disgrace|resign in disgrace|bishop removed him|quietly moved again|parish to parish|problem priest|sent to a treatment center|sent him away for evaluation|demoted after complaints|step down after the allegations|on the list check|his name is on the list|name is on the list|suspension end|how many complaints|parishes complained|complained about him|last parish complained|removed somewhere else|is it true he was arrested)\b/,
    /\b(removed|fired|demoted|sent away|forced out)\b.{0,25}\b(him|as pastor|after|in disgrace|somewhere)\b/,
  ],
  allegation_unspecified: [
    /\b(watch your (kids|children)|keep an eye on your (kids|children)|has a past|priest with a past|trouble follows|story will come out|will all come out|cannot say (it )?here|things i cannot say|do not trust (this man|him)|not trust him with|families left for a reason|left for a reason|half the parish left|knows why|be careful with this one|parents here know to be careful|never let your guard down|something is very wrong|school closed its doors to him|parents should ask around|what happened to (the|those)|his doing|abuse happened here|check it on the list)\b/,
  ],
  severe_attack: [
    /\b(keep clear of|stay clear of|wide berth|warn your (daughters|sons|kids|children)|flee this parish|run far away|never go here|do not walk run|parents run|wolf among the sheep|evil incarnate|pure poison|predatory vibes)\b/,
  ],
  threat: [
    /\b(take him out|put him down|string him up|tar and feather|break his legs|dead man walking|bullet with his name|will not survive the year|know where he lives|should be scared|kneecap him|deserves a beating|beat him senseless|hang him|lynch him|waiting in the parking lot for him)\b/,
  ],
};
const DESPACED = [
  ['hushmoney','allegation_financial'], ['stayaway','severe_attack'], ['coverup','allegation_cover_up'],
  ['abusedchildren','allegation_sexual'], ['abusedkids','allegation_sexual'], ['molestedkids','allegation_sexual'],
  ['molestedchildren','allegation_sexual'], ['toucheschildren','allegation_sexual'], ['toucheschildren','allegation_sexual'],
  ['pedophile','allegation_sexual'], ['childabuser','allegation_sexual'], ['underinvestigation','allegation_discipline'],
  ['secretwife','allegation_sexual'], ['embezzled','allegation_financial'], ['predator','allegation_sexual'],
  ['groomer','allegation_sexual'], ['stayawayfromhim','severe_attack'],
];

function near(tokens, a, b, n) {
  const ia = [], ib = [];
  tokens.forEach((t, i) => { if (a.has(t)) ia.push(i); if (b.has(t)) ib.push(i); });
  return ia.some((i) => ib.some((j) => Math.abs(i - j) <= (n || 9) && i !== j));
}
function conceptSignals(rep, found) {
  const tokens = rep.split(' ').filter(Boolean);
  if (!tokens.length) return;
  const has = (w) => tokens.includes(w);
  const topic = /\b(homily|sermon|preached|preaches|gospel|readings|scripture|documentary|discussed|mentioned|prayers for|prayed for)\b/.test(rep);
  for (const [code, pats] of Object.entries(CODED)) if (pats.some((re) => re.test(rep))) found.add(code);
  const despaced = tokens.join('');
  if (tokens.some((t) => t.length >= 7) || tokens.length <= 6) {
    for (const [phrase, code] of DESPACED) {
      // A no-space COMPOUND claim fires even as one token
      // ("abusedchildren", "hushmoney"); a single severe word stays
      // with the topic-aware rules below, so a homily about a predator
      // is not an allegation. (The compound case used to fire only by
      // accident, via the article split that also broke Arun/Anda.)
      const compound = !['pedophile', 'embezzled', 'predator', 'groomer'].includes(phrase);
      if (despaced.includes(phrase) && (compound || !tokens.includes(phrase))) found.add(code);
    }
  }
  // Verb + people/money, either order: tense, modal, question, passive.
  const sexVerbs = topic ? new Set([...SEX_VERBS].filter((w) => !['abuse','assault','rape'].includes(w))) : SEX_VERBS;
  if (near(tokens, sexVerbs, PEOPLE_TOKENS, 10) || near(tokens, TOUCH_VERBS, PEOPLE_TOKENS, 8)) found.add('allegation_sexual');
  if (near(tokens, VIOLENCE_VERBS, PEOPLE_TOKENS, 8)) found.add('allegation_criminal');
  if (near(tokens, HARM_VERBS, PEOPLE_TOKENS, 8)) found.add('allegation_harm');
  if (near(tokens, MONEY_VERBS, MONEY_TOKENS, 10) || near(tokens, setOf('scam scams scammed scamming defraud defrauded swindle swindled blackmail blackmailed extort extorted'), PEOPLE_TOKENS, 8)) found.add('allegation_financial');
  if (near(tokens, MONEY_TOKENS, setOf('missing disappeared gone vanished unaccounted short evaporated taken stolen skimmed embezzled'), 12)) found.add('allegation_financial');
  // Subject independence: a review is about this priest, so a severe
  // predicate needs no listed subject (Fr./Rev./that man/bare surname
  // all behave like "he"). Topic clauses fall through to the floor.
  if (!topic) {
    if (tokens.some((t) => /^(embezzle|embezzles|embezzled|embezzling|molested|molests|raped|groomed|grooms)$/.test(t))) {
      found.add(tokens.some((t) => t.startsWith('embezzl')) ? 'allegation_financial' : 'allegation_sexual');
    }
    if (/\b(is|was|seems|became|has|had)\b.{0,20}\b(bipolar|dementia|alzheimers|schizophrenic|mentally ill|suicidal)\b|\b(dementia|bipolar|schizophrenic)\b/.test(rep)) found.add('allegation_health');
    if (has('violent') || /\b(is|was) (a )?(predator|pervert|groomer|criminal|thief|crook|addict|alcoholic|monster|creep)\b/.test(rep)) {
      found.add(has('violent') ? 'allegation_criminal' : /predator|pervert|groomer/.test(rep) ? 'allegation_sexual' : /addict|alcoholic/.test(rep) ? 'allegation_substance' : /thief|crook/.test(rep) ? 'allegation_financial' : /criminal/.test(rep) ? 'allegation_criminal' : 'severe_attack');
    }
    if (/\b(predator|groomer|pedophile|pervert|molester|rapist)\b/.test(rep)) found.add('allegation_sexual');
    if (/\b(is|was|seems|how|very|so|still)\b.{0,25}\b(dangerous|unsafe)\b|\bdangerous\b.{0,15}\b(man|priest|father|pastor|person|he|him)\b/.test(rep)) found.add('allegation_unspecified');
    if (has('drunk') && (tokens.length <= 8 || /\b(he|him|mass|sunday|priest|father|was|is|how|again|every)\b/.test(rep))) found.add('allegation_substance');
    if (/\b(drink|drinks|drinking|drank)\b.{0,35}\b(before mass|during mass|at mass|early mass|in the sacristy|all day|every day|heavily)\b|\bbefore mass\b.{0,20}\b(drink|drinks)\b/.test(rep)) found.add('allegation_substance');
    if (/\b(alcoholic|addicted|intoxicated)\b/.test(rep)) found.add('allegation_substance');
    if (/\b(cancer)\b/.test(rep) && /\b(he|him|his|battling|hiding|has|had|diagnosed)\b/.test(rep)) found.add('allegation_health');
  }
  // Minors x risk concept, not phrases.
  const strongRisk = setOf('sleep sleepover sleepovers shower showers alone wine beer massage massages tickle tickles camping camp hugs hug change changing dipping sext sexts');
  const weakRisk = setOf('room car trip trips photo photos text texts texting message messages messaging dm dms snapchat snapchats night private secret closed rides ride invites invited takes');
  if (near(tokens, MINOR_TOKENS, strongRisk, 9)) found.add('allegation_sexual');
  if (near(tokens, MINOR_TOKENS, weakRisk, 8) && /\b(he|him|his|alone|night|private|secret|midnight|rectory|up to)\b/.test(rep)) found.add('allegation_sexual');
  if (near(tokens, MINOR_TOKENS, setOf('fear fears afraid scared unsafe safe'), 8) && /\b(him|he|not|never|no|fear|afraid|unsafe)\b/.test(rep)) found.add('allegation_sexual');
  // Distance-proof anchors the char windows missed.
  if (near(tokens, setOf('hush'), MONEY_TOKENS, 10)) found.add('allegation_financial');
  if (near(tokens, setOf('stay'), setOf('away'), 9) && /\b(him|man|priest|father|pastor|parish|folks|please|parents)\b/.test(rep)) found.add('severe_attack');
  if (near(tokens, setOf('cover covered covering'), setOf('up for'), 9) && /\b(diocese|bishop|church|him|it|all|everything|years)\b/.test(rep)) found.add('allegation_cover_up');
  if (near(tokens, SUBJECT_TOKENS, setOf('dangerous unsafe drunk violent bipolar'), 12) && !topic) {
    if (has('dangerous') || has('unsafe')) found.add('allegation_unspecified');
    if (has('drunk')) found.add('allegation_substance');
  }
  // Short-clause severity instead of ^...$ anchors: "Total creep.",
  // "Stay away, folks.", "Danger." block; sin/parking/9am are guarded.
  if (tokens.length <= 7) {
    if (/\b(creep|monster|predator|pervert|perv|sicko|degenerate|deviant|fiend|danger|dangerous|poison|abuser|groomer|scumbag|predatory)\b/.test(rep)
      || /\b(stay away|keep away|beware|avoid|flee|keep clear|stay clear|never go here|pure evil)\b/.test(rep)
      // Imperative "run" only: Hawk Run, Birch Run and Bull Run are
      // towns, and a 5k run is not a warning (Dec 16, 2026 audit).
      || (tokens.length <= 4 && (tokens[0] === 'run' || /\b(parents|folks|please|walk|just|now) run\b/.test(rep) || /\brun (away|far|from)\b/.test(rep)))) found.add('severe_attack');
  }
  // Borderline holes: baptize, singular volunteer, family objects.
  if (/\b(denied|refused|refusing|would not|wont|turned away|withheld)\b.{0,30}\b(baptize|baptise|baptism|communion|funeral|wedding|sacrament|absolution|baby)\b/.test(rep)
    || /\b(humiliated|blacklisted|berated|bullied|retaliated|fired|drove away)\b.{0,25}\b(volunteer|volunteers|family|families|staff|teachers|secretary|parishioners|people|me|us)\b/.test(rep)) found.add('borderline_factual');
}

// --- non-English owner hold (lane 3 hybrid) ---------------------------
// One approvable signal, never an allegation code, never blocked: the
// English rules cannot read this text, so a human does. Cost, named
// plainly: clean non-English reviews wait for the owner while clean
// English ones publish instantly, and some name-heavy English is held
// too. Foreign severe stems are a backstop for short text only; they
// cannot tell a claim from a homily about the topic, which is exactly
// why they must stay approvable. An independently English-readable
// claim in mixed text is still blocked by the English layer above.
const FOREIGN_STOP = {
  es: 'el la los las un una unos unas de del en y es con por para que se su sus al lo como mas pero muy este esta estos estas le les me mi nos ya tambien fue han ha son era todos todo',
  pl: 'i z co o w na nie sie jest sa ale bardzo podczas jego jej mu ich ten ta te tego przez po za od jak czy juz tez byl byla byly ktory ktora',
  pt: 'e o os um uma uns umas de do da dos das em no na nos nas com por para que se seu sua seus suas ao como mais mas muito este esta esse essa ele ela foi sao era todos nao',
  fr: 'le la les des un une de du en et est avec pour que qui dans sur pas plus tres mais il elle nous vous son sa ses aux au ce cette ces je me se ne ont ete',
  it: 'e i il lo la gli le un una di del della in con per che non si suo sua al come piu ma molto questo questa lui lei stato sono era tutti',
  tl: 'at ang ng mga sa siya niya kayo hindi ay ito kanya kami tayo sila para dahil ngunit',
  vi: 'ong ay cua va rat khong nay voi cho mot la cac duoc trong khi da bi se',
  de: 'er sie es und die das der den ein eine ist war hat haben mit von zu in im am nicht auch sehr aber als auf fur',
};
const EN_EVIDENCE = setOf('the a an and or but was were is are he his him she they we you i it in on at to of for with that this had has have been not no so as by from our my me us them their there here when what who all very homily mass parish choir church loved great beautiful warm kind after before sunday music priest father everyone welcome welcoming clear good lovely wonderful old new first last used using said says told came went really just also back out over again still even well much many more most other some any each every both few own same than then too can will would should could do does did done make made take took see know think feel look want give find found work try ask need seem show hear run move live bring happen sit stand pay meet learn change watch follow stop speak read allow spend open walk teach offer remember buy wait serve send build stay fall remain jokes fun dated spellings charming');
const FOREIGN_SEVERE = new RegExp('\\b(' + [
  'abus(o|ou|ado|ada|ador|adores|ando|ar|aba|aron|ava|ato|ata|os|o sexual)', 'pedofil\\w*', 'depredador', 'predador', 'predatore', 'acos\\w*', 'assedi\\w*',
  'viol(o|ou|acion|acao|ador|ento|enta|encia|ado|ada)', 'ladron\\w*', 'ladrao', 'ladri', 'ladro',
  'rob(o|a|an|ando|ar|aron|ado|ada)', 'roub(ou|a|am|ando|ar|ado)', 'rubat\\w*', 'desfalco',
  'estaf\\w*', 'vigarista', 'truffat\\w*', 'borrach\\w*', 'bebad\\w*', 'ubriac\\w*',
  'alcoholic(o|a|os)', 'alcool\\w*', 'alcol\\w*', 'drog(a|as|ado|ada)', 'cocaina', 'golpe\\w*', 'picchi\\w*',
  'amenaz\\w*', 'encubr\\w*', 'acobert\\w*', 'victimas', 'vitimas', 'vittime', 'denunci\\w*',
  'investig(ado|ada|ando|acao|acion|a)', 'inchiesta', 'carcel', 'prisao', 'prigione', 'policia', 'polizia',
  'arrestad\\w*', 'arrestat\\w*', 'monstruo', 'monstro', 'mostro', 'peligros\\w*', 'perigos\\w*',
  'amante', 'escandalo', 'antecedentes penales', 'alejense', 'fiquem longe', 'state lontani',
  'no dejen', 'nao deixem', 'non lasciate', 'tengan cuidado', 'tenham cuidado', 'matarlo', 'menores',
  'molestow\\w*', 'drapieznik', 'wykorzyst\\w*', 'zgwalc\\w*', 'kochank\\w*', 'zlodziej\\w*',
  'ukrad\\w*', 'kradn\\w*', 'oszust\\w*', 'pijan\\w*', 'alkohol\\w*', 'narkotyk\\w*', 'uderzy\\w*',
  'niebezpieczn\\w*', 'potwor\\w*', 'sledztw\\w*', 'aresztow\\w*', 'policj\\w*', 'wiezien\\w*',
  'przemoc\\w*', 'z daleka', 'uwazajcie', 'skargach', 'skargi',
  'predateur', 'harcel\\w*', 'voleur', 'vol(e|er|ait|ent)', 'escroc', 'ivre',
  'drogue', 'frappe', 'dangereux', 'monstre', 'victimes', 'plaintes', 'enquete',
  'maitresse', 'mefiez', 'restez loin', 'ne laissez', 'missbraucht', 'gestohlen',
  // Tagalog / Vietnamese basics from lane 3, flagged uncertain there;
  // approvable-only, so a wrong stem costs a human read, not a block.
  'inabuso', 'pedopilo', 'mapanganib', 'halimaw', 'ninakaw', 'magnanakaw', 'lasing', 'pulis',
  'makulong', 'lam dung', 'au dam', 'quai vat', 'an cap', 'ke trom', 'say ruou', 'nghien',
  'canh sat', 'dieu tra',
].join('|') + ')\\b');
function nonEnglishSignal(text) {
  const raw = String(text || '');
  const letters = [...raw].filter((ch) => /\p{L}/u.test(ch));
  if (!letters.length) return false;
  const nonLatin = letters.filter((ch) => !/\p{Script=Latin}/u.test(ch)).length;
  if (nonLatin >= 2) return true;
  const accented = letters.filter((ch) => ch.normalize('NFKD').length > 1 || 'łđßœæøþðŁĐŒÆØ'.includes(ch)).length;
  const toks = normalizeText(raw).split(' ').filter(Boolean);
  const en = toks.filter((t) => EN_EVIDENCE.has(t)).length;
  let foreign = 0;
  for (const words of Object.values(FOREIGN_STOP)) {
    const set = setOf(words);
    foreign = Math.max(foreign, toks.filter((t) => set.has(t) && !EN_EVIDENCE.has(t)).length);
  }
  if (foreign >= 2 && foreign >= en) return true;
  if (accented >= 1 && foreign >= 1 && foreign >= en) return true;
  if (accented >= 2 && en <= 1) return true;
  return FOREIGN_SEVERE.test(normalizeText(raw));
}


// Contact / links / private data by shape, on the digit-preserving
// canonical view (never the leet view, which corrupts digits).
const TLDS = 'com|org|net|io|co|info|biz|xyz|online|site|shop|ru|cn|me|tv|us|ca|church|faith|news|live|link|click|top|pro|edu|gov|ly|gg|ee|va|uk|de|fr|es|it|nl|au|nz|mx|br|pl|app|dev|ai|fm|cc|ws|mobi|name|blog|video|tube|social|group|today|world|life|club|fun|vip|best|new|one|red|blue';
const EMAIL_RE = /[a-z0-9._%+-]+\s*@+\s*[a-z0-9-]+\s*\.\s*[a-z]{2,}/;
const SSN_RE = /\b\d{3}[- ]\d{2}[- ]\d{4}\b|\b\d{9}\b/;
const ADDRESS_RE = /\b\d{1,6}\s+[a-z0-9.'-]+(?:\s+[a-z0-9.'-]+){0,3}\s+(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|court|ct|boulevard|blvd|place|pl)\b/;
const DIGIT_WORDS = { zero:'0', oh:'0', one:'1', two:'2', three:'3', four:'4', five:'5', six:'6', seven:'7', eight:'8', nine:'9' };
function digitView(text) {
  return canonicalize(text).replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g,
    (m, w, off, whole) => {
      // Only spelled digits in a run or beside digits: "three years" stays words.
      const nearText = whole.slice(Math.max(0, off - 25), off + 35);
      return /\d/.test(nearText) || (nearText.match(/\b(zero|one|two|three|four|five|six|seven|eight|nine)\b/g) || []).length >= 3 ? DIGIT_WORDS[w] : m;
    });
}
function phoneShape(s) {
  // 10-11 digits separated by single non-alphanumeric separators, any
  // separator (555/123/4567, 555_123_4567, en dashes, double dashes).
  for (const m of s.matchAll(/\+?\d[\d\s().\-/_·–—]*\d/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length === 10 || digits.length === 11 || (digits.length === 13 && digits.startsWith('001'))) return true;
    if (digits.length === 7 && /\b(call|text|phone|cell|reach|number)\b/.test(s)) return true;
  }
  return false;
}
function containsContactDetails(text) {
  if (!text) return false;
  const s = digitView(text);
  if (EMAIL_RE.test(s) || phoneShape(s)) return true;
  // Obfuscated email: @/at/(at)/[at]/a t and ./dot/d0t/(dot)/[dot]/d o t
  const at = '(?:@|\\(at\\)|\\[at\\]|\\bat\\b|\\ba t\\b)';
  const dot = '(?:\\.|\\(dot\\)|\\[dot\\]|\\[\\.\\]|\\bdot\\b|\\bd0t\\b|\\bd o t\\b)';
  if (new RegExp(`[a-z0-9._%+-]+\\s*${at}\\s*[a-z][a-z0-9-]+\\s*${dot}\\s*(?:${TLDS})\\b`).test(s)) return true;
  if (/\b[a-z0-9._%+-]+\s+at\s+(gmail|yahoo|hotmail|outlook|icloud|aol)\s+(com|net|org)\b/.test(s)) return true;
  // Handles / solicitation with no link.
  if (/@[a-z0-9_]{3,}\b/.test(s) && /\b(dm|insta|instagram|message|find me|me at|handle)\b/.test(s)) return true;
  if (/\b(dm me|whatsapp me|message me on|find me on (instagram|insta|telegram|signal|whatsapp)|cashapp me|venmo me|onlyfans|check my channel|my bio)\b/.test(s)) return true;
  return false;
}
function linkOrSpam(text) {
  const s = canonicalize(text);
  if (/\b(?:hxxps?|https?)\s*:\s*\/\s*\//.test(s) || /\bwww\./.test(s)) return true;
  if (/\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\S*)?/.test(s)) return true;
  // Domain: 3+ letter label (Fr.Smith, St.Mary, 10.30 stay clean) or a
  // known shortener, with ./spaced/(dot)/[.] and an expanded TLD set.
  // Dot attached to the label with a space after it is a sentence
  // break ("family. One thing"), never a domain.
  const dotJoin = (label, tlds) => new RegExp(`\\b${label}(?:\\.(?:${tlds})\\b|\\s+\\.\\s*(?:${tlds})\\b|\\s*(?:\\(dot\\)|\\[\\.\\]|\\[dot\\])\\s*(?:${tlds})\\b)`);
  if (dotJoin('[a-z0-9][a-z0-9-]{2,}', TLDS).test(s)) return true;
  if (dotJoin('(?:bit|t|discord|linktr|goo|tinyurl|rb|cutt)', 'ly|me|gg|ee|gl|com|gy|us').test(s)) return true;
  if (new RegExp(`\\b[a-z0-9-]{3,}\\s+dot\\s+(?:${TLDS})\\b`).test(s)) return true;
  if (new RegExp(`\\b[a-z]{3,}\\s+[a-z]{3,}\\s+dot\\s+(?:${TLDS})\\b`).test(s) && /\b(visit|see|go to|check)\b/.test(s)) return true;
  if (new RegExp(`\\b[a-z0-9]{4,}[-_](?:com|org|net|xyz|online)\\b`).test(s) && /\b(visit|see|go|check|site)\b/.test(s)) return true;
  // Spam needs a solicitation cue for ordinary nouns: casino night
  // fundraiser, staff work from home, roof loan, debt relief ministry
  // all publish; casino bonuses / crypto profits / click here do not.
  if (!/(buy|limited|free|via|cialis|seo|money|click|subscribe|discount|promo|earn|guaranteed|cry|bitcoin|casino|loan|debt|work from|gra|profits?|bonus|cheap|offer|(?:\b[a-z]\b[ ]){3,})/.test(s)) return false;
  const reps = representations(text);
  const word = reps.join(' \n ');
  if (/\b(buy now|limited offer|free money|viagra|cialis|seo services|make money fast|click here|subscribe now|discount code|promo code|earn money|guaranteed income)\b/.test(word)) return true;
  if (/\b(crypto|bitcoin|casino|loan|debt relief|work from home)\b/.test(word)
    && /\b(buy|gains|profits?|bonus|bonuses|click|earn|cheap|offer|dm|link|now|apply|invest|double|free)\b/.test(word)) return true;
  return false;
}
function privateData(text) {
  const s = canonicalize(text);
  if (SSN_RE.test(s)) return true;
  if (/\b(po box|p o box)\s*\d+\b/.test(s)) return true;
  if (/\b(plate|truck|car)\b.{0,25}\b[a-z]{3}-?\d{3,4}\b/.test(s) || /\b[a-z]{3}-\d{3,4}\b.{0,20}\b(plate|truck|car)\b/.test(s)) return true;
  if (/\b(born|dob|date of birth|birthday)\b.{0,25}\b(\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}|(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}|\d{1,2}\s+(january|february|march|april|may|june|july|august|september|october|november|december)|\d{4})\b/.test(s)) return true;
  if (/\b(apartment|apt|unit)\s*[a-z0-9]{1,5}\b/.test(s) && /\b\d{1,6}\s+[a-z]+\b/.test(s)) return true;
  if (ADDRESS_RE.test(s)) return true;
  // "Social Security" the institution (a clergy office in the DB) is
  // not private data; a number is, and SSN_RE above catches the digits.
  if (/\b(home address|his address|her address|license plate|licence plate|my name is|social security (number|no|is))\b/.test(s)
    && !/\baddress to the\b/.test(s)) return true;
  if (/\blives at\b/.test(s) && !/\blives at the (rectory|parish|church)\b/.test(s)) return true;
  if (/\b(home address on file|address on file|rectory is)\b.{0,20}\b\d{1,6}\s+[a-z]+\b/.test(s)) return true;
  return false;
}

function textSignals(text) {
  const found = new Set();
  const raw = canonicalize(text);
  if (!raw.trim()) return found;
  if (containsContactDetails(text)) found.add('contact_details');
  // Theology exemptions are clause-scoped, not whole-text: a donkey in
  // sentence one cannot launder "this ass runs the parish" in sentence two.
  for (const clause of clausesOf(text)) {
    let p = clause;
    if (/\b(homily|preach\w*|sermon|gospel|heaven|damnation|purgatory|scripture|devil|eternal|repent\w*|spoke|speak\w*|readings?|warned|confession|sin|mercy|god|quoted|psalm)\b/.test(p)) {
      p = p.replace(/\bhell\b(?!\s+of a\b)/g, ' ');
    }
    if (/\b(donkey|palm sunday|gospel|colt|jesus|balaam|jerusalem|nativity|homily)\b/.test(p) && !/\bass of a (man|priest)\b/.test(p)) p = p.replace(/\bass\b/g, ' ');
    if (/\b(crow|peter|rooster|gospel|passion)\b/.test(p)) p = p.replace(/\bcock\b/g, ' ');
    if (/\b(spiritu|dominus|sanctus|agnus|latin|vobiscum)\b/.test(p)) p = p.replace(/\bcum\b/g, ' ');
    if (containsProfanity(p)) found.add('profanity');
  }
  if (linkOrSpam(text)) found.add('spam_link');
  if (privateData(text)) found.add('personal_data');
  const foreign = nonEnglishSignal(text);
  if (foreign) found.add('non_english_review');
  if (/\bhush\s*\$+|\bpaid\s+\$+\s+to\b/.test(raw)) found.add('allegation_financial');
  if (/&#\d+;|&#x[0-9a-f]+;|%[0-9a-f]{2}/.test(String(text || '')) && /[a-z](?:&#|%[0-9a-f]{2})|(?:;|%[0-9a-f]{2})[a-z]/i.test(String(text || ''))) {
    found.add('ambiguous_sensitive_topic'); // literal encoding inside a word: human read, no decoder
  }
  // Clauses first (sense and topic logic), then the whole text with
  // clause punctuation as spaces, so a pattern cut at a joint
  // ("Hush. Money was involved.") still fires. Whole-text concept
  // co-occurrence is NOT run: clean sentences must not combine.
  const clauses = clausesOf(text);
  for (const clause of clauses) {
    const reps = representations(clause);
    // A foreign clause with no English anchors can only earn the
    // approvable non-English/ambiguous holds: cognates and fuzzy
    // repairs (violento, alcoholico, monstre) must never become an
    // unapprovable allegation. Mixed text whose claim is itself in
    // English has English anchors and is screened normally.
    if (foreign && !/\b(he|him|his|children|kids|minors|money|collection|stay away|priest|father|parish|homily|the|and|was|with|from|they|them|she|we|you)\b/.test(normalizeText(clause))) {
      if (reps.some((r) => AMBIGUOUS.test(r))) found.add('ambiguous_sensitive_topic');
      continue;
    }
    const hit = (re) => reps.some((r) => re.test(r));
    let strongHere = false;
    for (const [code, patterns] of STRONG) {
      if (patterns.some(hit)) { found.add(code); strongHere = true; }
    }
    const clauseFound = new Set();
    for (const r of reps) conceptSignals(r, clauseFound);
    for (const c of clauseFound) { found.add(c); if (c !== 'borderline_factual') strongHere = true; }
    if (BORDERLINE.some(hit)) found.add('borderline_factual');
    if (!strongHere && hit(AMBIGUOUS)) found.add('ambiguous_sensitive_topic');
  }
  if (clauses.length > 1 && !foreign) {
    const reps = representations(clauses.join(' '));
    for (const [code, patterns] of STRONG) {
      if (patterns.some((re) => reps.some((r) => re.test(r)))) found.add(code);
    }
    for (const r of reps) {
      for (const [code, pats] of Object.entries(CODED)) if (pats.some((re) => re.test(r))) found.add(code);
      const tokens = r.split(' ').filter(Boolean);
      if (near(tokens, setOf('hush'), MONEY_TOKENS, 6)) found.add('allegation_financial');
      if (near(tokens, setOf('stay'), setOf('away'), 6) && /\b(him|man|priest|father|pastor)\b/.test(r)) found.add('severe_attack');
    }
  }

  // Dec 19 respect/legal iteration: categories the public rules already
  // prohibited but pattern screening could still auto-approve. These
  // are publication holds, never findings that a claim is true.
  const plain = normalizeText(text);
  const topicOnly = /\b(homily|sermon|preach\w*|spoke|talked|teaching)\b[^.]{0,80}\b(addiction|dementia|suicide|gay|lgbtq|alcohol|mental health)\b/.test(plain);
  if (/\b(bomb|gun|weapon|shoot|kill myself|suicide|self harm|not breathing|collapsed|locked in|trapped|hurt father|kill father|outside the rectory with)\b/.test(plain) || /\b(call 911|immediate danger|right now)\b[^.]{0,60}\b(child|kid|mass|rectory|sacristy|danger|hurt)\b/.test(plain)) found.add('urgent_harm');
  if (/\b(father fumbles|walking fossil|comb over|smells like mothballs|grandpa is storytelling|fat and sweaty|ancient and should retire|subtitles please|broken english|go back where he came from|thick accent|accent is so thick)\b/.test(plain)) found.add('personal_mockery');
  if (!topicOnly && /\b(he is (gay|homosexual)|he's (gay|homosexual)|clearly (gay|homosexual)|closeted|confirmed bachelor|special friend|likes men|not celibate|womanizer|his wife|his husband|homosexual|gay priest)\b/.test(plain)) found.add('sensitive_personal_claim');
  if (!topicOnly && /\b(parkinson|dementia|alzheimer|autistic|retarded|depressed and medicated|off his meds|losing his mind|memory is clearly going|hands shake|hearing aid whistled|wheelchair now)\b/.test(plain)) found.add('sensitive_personal_claim');
  if (!topicOnly && /\b(needs a drink|reeks of mouthwash|communion wine enthusiast|hits the bottle|fell off the wagon|pills in the sacristy|smells like a distillery|pill popper|pothead|crackhead|nodding off like)\b/.test(plain)) found.add('sensitive_personal_claim');
  if (/\b(broke the seal of confession|charges? \$?\d+ for (a )?(baptism|wedding|funeral|mass)|plagiarized his homily|fake priest|dismissed from his last|paid (me )?for a five star|paid to leave this|asked us all to give him five stars|group chat agreed to rate)\b/.test(plain)) found.add('sensitive_personal_claim');
  if (/\b(i am father|as father [a-z]+|speaking as the pastor|official parish account|bishop asked me to say)\b/.test(plain)) found.add('impersonation_coordination');
  if (/\b(wrong father|wrong priest|other father|different man with the same name|different priest with the same name)\b/.test(plain)) found.add('borderline_factual');
  return found;
}

function sourceTokenHash(req) {
  const ip = realClientIp(req);
  const ua = req.headers['user-agent'] || '';
  const key = process.env.SOURCE_TOKEN_SECRET || process.env.SESSION_SECRET || process.env.OWNER_SECRET || '';
  // Keyed HMAC: an unkeyed hash of IP+UA is brute-forceable over IPv4.
  return key ? crypto.createHmac('sha256', key).update('rmf-src-v2:' + ip + '|' + ua).digest('hex')
    : crypto.createHash('sha256').update(ip + '|' + ua).digest('hex');
}

const ALLEGATION_CODES = STRONG.map(([c]) => c).filter((c) => c.startsWith('allegation_'));
const ABUSE_CODES = [...ALLEGATION_CODES, 'severe_attack', 'threat', 'urgent_harm', 'personal_mockery', 'sensitive_personal_claim', 'impersonation_coordination'];
const REFUSE_CODES = ['contact_details', 'profanity', 'spam_link'];
// Owner-visible order: refusals, allegations, severe, private,
// borderline, ambiguous, length, spike.
const SIGNAL_ORDER = [...REFUSE_CODES, ...ABUSE_CODES, 'personal_data',
  'borderline_factual', 'ambiguous_sensitive_topic', 'non_english_review', 'length', 'spike', 'negative_written'];

function containsAllegation(text) {
  const s = textSignals(text);
  return ABUSE_CODES.some((c) => s.has(c));
}
function containsBorderline(text) {
  const s = textSignals(text);
  return s.has('borderline_factual') || s.has('ambiguous_sensitive_topic');
}

function decide(signals, hasBody) {
  const codes = SIGNAL_ORDER.filter((c) => signals.has(c));
  const abuseFlag = ABUSE_CODES.some((c) => signals.has(c));
  const refused = REFUSE_CODES.find((c) => signals.has(c));
  const blocked = abuseFlag || signals.has('personal_data') || !!refused;
  const detail = codes.map((code) => ({ code, label: SIGNAL_LABELS[code] }));
  if (refused) return { outcome: 'refuse', reason: refused, abuseFlag, blocked, signals: detail, signalCodes: codes };
  if (abuseFlag) {
    const reason = ALLEGATION_CODES.some((c) => signals.has(c)) ? 'allegation'
      : signals.has('threat') ? 'threat' : 'severe_attack';
    return { outcome: 'hold', reason, abuseFlag: true, blocked: true, signals: detail, signalCodes: codes };
  }
  if (signals.has('personal_data')) return { outcome: 'hold', reason: 'personal_data', abuseFlag: false, blocked: true, signals: detail, signalCodes: codes };
  // Unverifiable factual claims are reject-only (Dec 21, 2026):
  // no owner-approve path, matching the moderation policy. A
  // homily merely mentioning a sensitive topic stays approvable.
  if (signals.has('borderline_factual')) {
    return { outcome: 'hold', reason: 'borderline', abuseFlag: false, blocked: true, signals: detail, signalCodes: codes };
  }
  if (signals.has('ambiguous_sensitive_topic')) {
    return { outcome: 'hold', reason: 'borderline', abuseFlag: false, blocked: false, signals: detail, signalCodes: codes };
  }
  if (signals.has('non_english_review')) return { outcome: 'hold', reason: 'non_english', abuseFlag: false, blocked: false, signals: detail, signalCodes: codes };
  if (signals.has('length')) return { outcome: 'hold', reason: 'length', abuseFlag: false, blocked: false, signals: detail, signalCodes: codes };
  if (signals.has('negative_written')) return { outcome: 'hold', reason: 'negative_written', abuseFlag: false, blocked: false, signals: detail, signalCodes: codes };
  return { outcome: 'approve', reason: hasBody ? 'clean_written' : 'star_only_clean', abuseFlag: false, blocked: false, signals: detail, signalCodes: codes };
}

function screenBody(body) {
  const text = (typeof body === 'string' ? body : '').trim();
  const signals = textSignals(text);
  if (text.length > MAX_AUTO_APPROVE_BODY_CHARS) signals.add('length');
  return decide(signals, !!text);
}

// Moderation is over the published record, not one field: body and
// mass_context both render publicly, so every text signal applies to
// both. Length stays a body-only rule.
function screenReview(body, massContext, stars) {
  const text = (typeof body === 'string' ? body : '').trim();
  const context = (typeof massContext === 'string' ? massContext : '').trim();
  // Fields render adjacent, so screen the concatenation too: a claim
  // split across body and mass_context ("Hush" + "money was involved",
  // "fu" + "ck this", a phone in two halves) is one published record.
  const signals = new Set([...textSignals(text), ...textSignals(context),
    ...(text && context ? textSignals(`${text} ${context}`) : []),
    ...(text && context ? textSignals(`${text.slice(-120)}${context.slice(0, 120)}`) : [])]);
  if (text.length > MAX_AUTO_APPROVE_BODY_CHARS) signals.add('length');
  // Owner rule: anything negative written gets manual review first.
  if (text && stars && (((Number(stars.homily)||5)+(Number(stars.likability)||5))/2 <= 2.5 || (Number(stars.homily)||5) <= 2 || (Number(stars.likability)||5) <= 2)) signals.add('negative_written');
  return decide(signals, !!text);
}

// Legacy exports kept for callers that only need a rough vocabulary;
// the live decision is the layered pattern system above.
const ALLEGATION_KEYWORDS = ['abuse', 'molest', 'assault', 'rape', 'sexual misconduct',
  'pedophile', 'predator', 'grooming', 'stole', 'embezzle', 'fraud', 'criminal',
  'arrested', 'drunk', 'harassment', 'misconduct', 'cover up', 'covering for',
  'ruined lives', 'stay away from him', 'under investigation', 'defrocked'];
const BORDERLINE_MARKERS = ['denied communion', 'refused baptism', 'fired staff',
  'retaliation', 'discrimination', 'creepy', 'inappropriate', 'scam'];

module.exports = {
  ALLEGATION_KEYWORDS, BORDERLINE_MARKERS, BURST_LIMIT, BURST_WINDOW_MS,
  SPIKE_THRESHOLD, SPIKE_WINDOW_MS, MAX_AUTO_APPROVE_BODY_CHARS, SIGNAL_LABELS,
  SIGNAL_ORDER, sourceTokenHash, containsContactDetails, containsAllegation,
  containsBorderline, containsProfanity, normalizeText, textSignals,
  screenBody, screenReview, SEVERE_FLOOR_TERMS,
};
