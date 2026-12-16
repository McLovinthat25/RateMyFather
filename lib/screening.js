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
const { containsProfanity } = require('./profanity');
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
  personal_data: 'possible private personal information',
  borderline_factual: 'a factual claim that needs a human read',
  ambiguous_sensitive_topic: 'a sensitive topic with no clear person-directed claim',
  length: 'long text',
  spike: 'a lot of reviews of this priest arrived in one day',
};

// --- normalization ---------------------------------------------------
// Lowercase, strip accents and apostrophes, decode digits/symbols
// used as letters inside words, turn punctuation and hyphens into
// spaces, and collapse letter runs of three or more (abuuuse,
// staaay, cooover). Runs of two stay, so good/god and similar pairs
// are never merged. A second representation joins runs of single
// letters, so "a b u s e" and "a.b.u.s.e" read as the word they are.
function normalizeText(text) {
  let s = String(text || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  s = s.replace(/['\u2018\u2019`]/g, '').replace(/&/g, ' and ');
  const leet = { '@': 'a', '$': 's', '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't' };
  s = s.replace(/[@$013457]/g, (ch, off, whole) => {
    const before = whole[off - 1] || '';
    const after = whole[off + 1] || '';
    return /[a-z]/.test(before) || /[a-z]/.test(after) ? leet[ch] : ch;
  });
  s = s.replace(/[^a-z0-9]+/g, ' ').replace(/([a-z])\1{2,}/g, '$1').replace(/\s+/g, ' ').trim();
  return s;
}

function representations(text) {
  const base = normalizeText(text);
  const tokens = base.split(' ').filter(Boolean);
  const joined = [];
  let run = [];
  const flush = () => { if (run.length) { joined.push(run.length >= 3 ? run.join('') : run.join(' ')); run = []; } };
  for (const t of tokens) {
    if (/^[a-z]$/.test(t)) run.push(t);
    else { flush(); joined.push(t); }
  }
  flush();
  const second = joined.join(' ');
  // "a p r e d a t o r": the article is not part of the split word.
  const third = second.replace(/\b[ai]([a-z]{3,})\b/g, (m, rest) => `${m[0]} ${rest}`);
  return [...new Set([base, second, third])];
}

// Clauses, so a clean sentence about a homily cannot launder a direct
// claim in the next sentence, and a direct claim cannot turn a
// theological sentence into something it is not.
function clausesOf(text) {
  // Letter-by-letter evasions (a.b.u.s.e.d) are one word, not clauses.
  const unsplit = String(text || '').replace(/\b(?:[a-z][.\-_]){2,}[a-z]\b/gi,
    (m) => m.replace(/[.\-_]/g, ''));
  return unsplit.split(/[.!?;\n]+/).map((c) => c.trim()).filter(Boolean);
}

const P = '(?:he|him|his|hes|this priest|the priest|this father|father|this pastor|the pastor|pastor|this man|the man|this guy|monsignor|clergy)';
const PEOPLE = '(?:me|us|him|her|them|children|kids|child|kid|minors|minor|boys|girls|students|altar servers|parishioners|people|someone|somebody|women|men|families|staff|employees|a parishioner|a child|a kid|a minor|a woman|a man|a student)';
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
    /\b(check|look into|investigate|research|ask about|dig into)\b.{0,20}\b(his|the priests|this priests|his past|his record|his history|his placements|his assignments|his background)\b/,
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
const AMBIGUOUS = /\b(abuse|abused|abusive|misconduct|molestation|assault|rape|predator|victims?|crime|criminal|police|fraud|theft|stolen|lawsuit|investigation|allegation|allegations|accused|scandal|alcohol|alcoholic|drugs|drunk|addict|sexual|harassment|cover up|complaints?|suspended|defrocked)\b/;

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_RE = /(?:\+?1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)\d{3}[-.\s]?\d{4}\b/;
const OBFUSCATED_EMAIL_RE = /\b[a-z0-9._%+-]+\s*(?:\(at\)|\[at\]|\bat\b)\s*[a-z0-9-]+\s*(?:\(dot\)|\[dot\]|\bdot\b)\s*(?:com|org|net|edu|gov|io|co)\b/i;
const URL_RE = /(?:https?:\/\/|www\.)[^\s]+|\b[a-z0-9][a-z0-9-]*\.(?:com|org|net|io|co|info|biz|xyz|online|site|shop|ru|cn)\b(?:\/[^\s]*)?/i;
const SPAM_RE = /\b(buy now|limited offer|free money|crypto|bitcoin|casino|viagra|cialis|seo services|make money fast|work from home|click here|subscribe now|discount code|promo code|loan approved|debt relief)\b/i;
const SSN_RE = /\b\d{3}[- ]\d{2}[- ]\d{4}\b/;
const ADDRESS_RE = /\b\d{1,6}\s+[a-z0-9.'-]+(?:\s+[a-z0-9.'-]+){0,3}\s+(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|court|ct|boulevard|blvd|place|pl)\b/i;

function sourceTokenHash(req) {
  const ip = realClientIp(req);
  const ua = req.headers['user-agent'] || '';
  return crypto.createHash('sha256').update(ip + '|' + ua).digest('hex');
}

function containsContactDetails(text) {
  if (!text) return false;
  return EMAIL_RE.test(text) || PHONE_RE.test(text) || OBFUSCATED_EMAIL_RE.test(text);
}

function textSignals(text) {
  const found = new Set();
  const raw = String(text || '');
  if (!raw.trim()) return found;
  if (containsContactDetails(raw)) found.add('contact_details');
  if (containsProfanity(raw)) found.add('profanity');
  if (URL_RE.test(raw) || SPAM_RE.test(normalizeText(raw))) found.add('spam_link');
  if (SSN_RE.test(raw) || ADDRESS_RE.test(raw)
    || /\b(home address|lives at|his address|her address|license plate|licence plate|my name is|social security)\b/i.test(raw)) {
    found.add('personal_data');
  }
  for (const clause of clausesOf(raw)) {
    const reps = representations(clause);
    const hit = (re) => reps.some((r) => re.test(r));
    let strongHere = false;
    for (const [code, patterns] of STRONG) {
      if (patterns.some(hit)) { found.add(code); strongHere = true; }
    }
    if (BORDERLINE.some(hit)) found.add('borderline_factual');
    // A bare sensitive word in a clause with no strong claim still
    // waits for the owner; beside a strong claim it adds nothing.
    if (!strongHere && hit(AMBIGUOUS)) found.add('ambiguous_sensitive_topic');
  }
  return found;
}

const ALLEGATION_CODES = STRONG.map(([c]) => c).filter((c) => c.startsWith('allegation_'));
const ABUSE_CODES = [...ALLEGATION_CODES, 'severe_attack', 'threat'];
const REFUSE_CODES = ['contact_details', 'profanity', 'spam_link'];
// Owner-visible order: refusals, allegations, severe, private,
// borderline, ambiguous, length, spike.
const SIGNAL_ORDER = [...REFUSE_CODES, ...ABUSE_CODES, 'personal_data',
  'borderline_factual', 'ambiguous_sensitive_topic', 'length', 'spike'];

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
  if (signals.has('borderline_factual') || signals.has('ambiguous_sensitive_topic')) {
    return { outcome: 'hold', reason: 'borderline', abuseFlag: false, blocked: false, signals: detail, signalCodes: codes };
  }
  if (signals.has('length')) return { outcome: 'hold', reason: 'length', abuseFlag: false, blocked: false, signals: detail, signalCodes: codes };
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
function screenReview(body, massContext) {
  const text = (typeof body === 'string' ? body : '').trim();
  const context = (typeof massContext === 'string' ? massContext : '').trim();
  const signals = new Set([...textSignals(text), ...textSignals(context)]);
  if (text.length > MAX_AUTO_APPROVE_BODY_CHARS) signals.add('length');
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
  screenBody, screenReview,
};
