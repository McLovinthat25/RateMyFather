'use strict';
// Voluntary opt-out / removal suppression (Dec 16, 2026; edge pass 2).
//
// RateMyFather is a voluntary service: a priest who asks to be
// removed stays removed. His row is kept (never hard-deleted) with
// life_status 'removed'; 'opted_out' is recognised everywhere too,
// before any code can set it. No schema change: removed rows are the
// suppression list.
//
// Two tiers, because identity from a name is not binary:
//  - 'strong': same parsed surname/given (titles, orders, degrees,
//    accents/lookalikes, zero-width, compounds, full-or-initial
//    middle, name order normalised; conflicting middle initials or
//    generational suffixes distinguish) plus a corroborating key
//    (ordination year, ZIP, diocese, state, city, or a parish that
//    is not generic-on-its-own), or no keys to tell them apart.
//  - 'hold': a plausible same man a human must not publish past --
//    common diminutive, initial-only or compact initials, surname
//    only, one-edit surname, omitted second surname, a one-year
//    ordination difference at the same place, or insufficient keys.
// Public add-a-priest refuses 'strong' and lets 'hold' land in the
// owner queue (it is already unpublished there); every publish /
// apply path refuses both, so a hold can never become public by a
// stale card. One exemption (Dec 18, 2026 integrity sweep): a merge
// loser (status 'rejected', life_status 'removed', with a recorded
// owner_decisions merge naming the candidate row itself as the
// survivor) does not suppress its own survivor -- the survivor is
// already public by owner decision, and routine updates to him
// (a rename, an undo, a future publish path) must not be blocked by
// his merge residue. The exemption is pair-specific: the same loser
// still suppresses every other candidate, including a fresh pending
// recreation, and an approved+removed opt-out row is never exempt.
// A clearly different man (conflicting suffix/middle,
// ordination more than a year apart, or an exact namesake with
// conflicting geography and no identity key in common) matches
// neither. A cross-state move under a new parish with no ordination
// year remains indistinguishable from a namesake; that is a limit
// of the data, not a claim this matcher makes.
const { canonicalize } = require('./profanity');

const SUPPRESSED_LIFE_STATUSES = ['removed', 'opted_out'];
const SUPPRESSED_REASON = 'suppressed-removed-or-opted-out';
const NAME_NOISE = new Set(('rev reverend fr father msgr monsignor deacon dr very bishop archbishop cardinal abbot pope '
  + 'pastor chaplain ofm sj op osb csc cm cp csb ofmcap ofmconv sdb ssp fssp icrsp phd std mdiv ma ms dd dmin jcd jcl ssl lic the').split(' '));
const SUFFIX = { jr: 'jr', junior: 'jr', sr: 'sr', senior: 'sr', ii: '2', '2nd': '2', iii: '3', '3rd': '3', iv: '4', '4th': '4', v: '5' };
// Common given-name forms only. A diminutive is hold evidence, never
// proof on its own: geography/identity still has to agree (below).
const GIVEN = {};
for (const [canon, forms] of Object.entries({
  michael: 'mike mick mickey miguel', robert: 'bob bobby rob robbie bert roberto', william: 'bill billy will willie liam guillermo',
  james: 'jim jimmy jamie santiago', joseph: 'joe joey jose pepe giuseppe', thomas: 'tom tommy tomas', daniel: 'dan danny',
  christopher: 'chris christoph', anthony: 'tony antonio', stephen: 'steven steve stefan esteban', david: 'dave davey',
  charles: 'chuck charlie chas carlos', richard: 'rick ricky rich dick ricardo', andrew: 'andy drew andres', kevin: 'kev',
  john: 'jon sean shawn jack juan jean giovanni ian', edward: 'ed eddie ted teddy ned eduardo', francis: 'frank fran francisco pancho',
  patrick: 'pat paddy patricio', timothy: 'tim timmy', matthew: 'matt mateo', nicholas: 'nick nicky nicolas', samuel: 'sam sammy',
  benjamin: 'ben benny', alexander: 'alex alejandro', frederick: 'fred freddie', george: 'jorge', peter: 'pete pedro pietro',
  paul: 'pablo paolo', mark: 'marc marco marcos', luke: 'lucas', philip: 'phil felipe', gregory: 'greg gregorio',
  lawrence: 'larry lorenzo', gerald: 'jerry gerry', donald: 'don donnie', ronald: 'ron ronnie', kenneth: 'ken kenny',
  eugene: 'gene', albert: 'al alberto', henry: 'hank harry enrique', walter: 'walt', arthur: 'art arturo', bernard: 'bernie bernardo',
  stanley: 'stan', leonard: 'leo leonardo', vincent: 'vince vinnie vicente', raymond: 'ray ramon', martin: 'marty',
  dennis: 'denny', jacob: 'jake', isaac: 'ike', theodore: 'theo', nathaniel: 'nathan nate', zachary: 'zach zack',
  joshua: 'josh', jonathan: 'jonny', gabriel: 'gabe', raphael: 'rafael', emmanuel: 'manuel manny', augustine: 'augustin agustin',
  benedict: 'benito', dominic: 'domingo', ignatius: 'ignacio', xavier: 'javier', aloysius: 'luis louis lou',
})) { GIVEN[canon] = canon; for (const f of forms.split(' ')) if (!GIVEN[f]) GIVEN[f] = canon; }

function isSuppressedLifeStatus(v) {
  return SUPPRESSED_LIFE_STATUSES.includes(String(v || '').trim().toLowerCase());
}
function tokensOf(text) {
  let s = canonicalize(text)
    .replace(/\b(s\.?\s?j|o\.?\s?f\.?\s?m|o\.?\s?p|o\.?\s?s\.?\s?b|c\.?\s?s\.?\s?c|ph\.?\s?d|s\.?\s?t\.?\s?d|m\.?\s?div|d\.?\s?min)\./g, ' ')
    .replace(/['’`]/g, '');
  let toks = s.replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean)
    .map((t) => (t === 'st' || t === 'ste' ? 'saint' : t));
  // Compounds/particles: Mc Donald, O Neil, De La Cruz, Van Der Berg.
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    if (['mc', 'mac', 'o'].includes(toks[i]) && toks[i + 1]) { out.push((toks[i] === 'mac' ? 'mc' : toks[i]) + toks[++i]); continue; }
    if (['de', 'del', 'dela', 'di', 'la', 'le', 'von', 'van', 'der', 'den', 'ter', 'dos', 'das', 'do'].includes(toks[i]) && toks[i + 1]) {
      let joined = toks[i];
      while (['de', 'del', 'la', 'le', 'von', 'van', 'der', 'den', 'ter'].includes(toks[i + 1])) joined += toks[++i];
      out.push(joined + toks[++i]); continue;
    }
    out.push(toks[i].replace(/^mac(?=[a-z]{3,})/, 'mc'));
  }
  return out;
}

// Parsed person: surname tokens, given tokens, generational suffix.
function parsePerson(name) {
  const raw = String(name || '').replace(/\([^)]*\)/g, ' ').replace(/["“][^"”]*["”]/g, ' ');
  if (!raw.trim()) return null;
  let surname; let given; let suffix = null;
  const comma = raw.indexOf(',');
  if (comma >= 0) {
    surname = tokensOf(raw.slice(0, comma));
    given = tokensOf(raw.slice(comma + 1).split(',')[0]);
  } else {
    const toks = tokensOf(raw);
    const POST = new Set('ofm sj op osb csc cm cp csb ofmcap ofmconv sdb ssp fssp icrsp phd std mdiv ma ms dd dmin jcd jcl ssl lic'.split(' '));
    while (toks.length > 1 && POST.has(toks[toks.length - 1])) toks.pop();
    if (toks.length > 1 && SUFFIX[toks[toks.length - 1]]) suffix = SUFFIX[toks.pop()];
    surname = toks.slice(-1); given = toks.slice(0, -1);
  }
  const strip = (arr, isSurname) => arr.filter((t) => {
    if (SUFFIX[t] && !(t === 'v' && arr.length < 3)) { suffix = SUFFIX[t]; return false; }
    // Bishop/Church can be the surname itself; a title is noise in
    // the surname part only when a real surname follows it.
    return !(NAME_NOISE.has(t) && (!isSurname || arr.length > 1));
  });
  given = strip(given); surname = strip(surname, true);
  if (!surname.length) return null;
  return { surname, given, suffix };
}
function normalizedPersonName(name) {
  const p = parsePerson(name);
  if (!p || !p.given.length) return null;
  return { core: [...p.given.filter((t) => t.length > 1), ...p.surname].sort().join(' '),
    initials: p.given.filter((t) => t.length === 1), ...p };
}
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}
// Given tokens expanded so compact initials (KG) can be read either
// way; the caller tries both readings and keeps the better tier.
function givenReadings(given) {
  const readings = [given];
  if (given.length === 1 && /^[a-z]{2,3}$/.test(given[0])) readings.push([...given[0]]);
  return readings;
}
function nameTierOnce(x, y, gx, gy) {
  const sx = x.surname.join(''); const sy = y.surname.join('');
  let tier = 'strong';
  if (sx !== sy) {
    const subset = x.surname.every((t) => y.surname.includes(t)) || y.surname.every((t) => x.surname.includes(t));
    if (subset || (Math.min(sx.length, sy.length) >= 5 && editDistance(sx, sy) <= 1)) tier = 'hold';
    else return null;
  }
  if (!gx.length || !gy.length) return 'hold'; // surname only
  // Joined given (Mary-Ann / Maryann) counts as the same given name.
  const jx = gx.join(''); const jy = gy.join('');
  const a = gx[0]; const b = gy[0];
  if (a.length === 1 || b.length === 1) {
    if (a[0] !== b[0]) return null;
    tier = 'hold';
  } else if (a !== b && jx !== jy) {
    if (GIVEN[a] && GIVEN[a] === GIVEN[b]) tier = 'hold';
    else if (Math.min(a.length, b.length) >= 5 && editDistance(a, b) <= 1) tier = 'hold';
    else return null;
  }
  // Middle: every overlapping position must agree by initial, so a
  // full middle satisfies its initial and G.J. is not G.K.
  if (!(jx && jx === jy)) {
    const mx = gx.slice(1); const my = gy.slice(1);
    for (let i = 0; i < Math.min(mx.length, my.length); i++) {
      if (mx[i][0] !== my[i][0]) return null;
      if (mx[i].length > 1 && my[i].length > 1 && mx[i] !== my[i]
        && !(GIVEN[mx[i]] && GIVEN[mx[i]] === GIVEN[my[i]])) return null;
    }
  }
  return tier;
}
function nameTier(a, b) {
  const x = parsePerson(a); const y = parsePerson(b);
  if (!x || !y) return null;
  if (x.suffix && y.suffix && x.suffix !== y.suffix) return null;
  let best = null;
  for (const gx of givenReadings(x.given)) for (const gy of givenReadings(y.given)) {
    const t = nameTierOnce(x, y, gx, gy);
    if (t === 'strong') return 'strong';
    if (t) best = 'hold';
  }
  return best;
}
function namesMatch(a, b) { return nameTier(a, b) === 'strong'; }

const STATE_CODES = {};
for (const [c, n] of Object.entries({ AL:'alabama',AK:'alaska',AZ:'arizona',AR:'arkansas',CA:'california',CO:'colorado',CT:'connecticut',DE:'delaware',DC:'district of columbia',FL:'florida',GA:'georgia',HI:'hawaii',ID:'idaho',IL:'illinois',IN:'indiana',IA:'iowa',KS:'kansas',KY:'kentucky',LA:'louisiana',ME:'maine',MD:'maryland',MA:'massachusetts',MI:'michigan',MN:'minnesota',MS:'mississippi',MO:'missouri',MT:'montana',NE:'nebraska',NV:'nevada',NH:'new hampshire',NJ:'new jersey',NM:'new mexico',NY:'new york',NC:'north carolina',ND:'north dakota',OH:'ohio',OK:'oklahoma',OR:'oregon',PA:'pennsylvania',RI:'rhode island',SC:'south carolina',SD:'south dakota',TN:'tennessee',TX:'texas',UT:'utah',VT:'vermont',VA:'virginia',WA:'washington',WV:'west virginia',WI:'wisconsin',WY:'wyoming',PR:'puerto rico',GU:'guam' })) { STATE_CODES[c.toLowerCase()] = c; STATE_CODES[n] = c; }
const normText = (v) => tokensOf(v).join(' ');
const normState = (v) => { const s = canonicalize(v).replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim(); return STATE_CODES[s] || (s ? s.toUpperCase() : ''); };
const normCode = (v) => canonicalize(v).replace(/[^a-z0-9]+/g, '');
const normZip = (v) => { const m = String(v || '').match(/\d{5}/); return m ? m[0] : ''; };
const normYear = (v) => { const m = String(v == null ? '' : v).match(/(?:19|20)\d{2}/); return m ? Number(m[0]) : null; };
const normParish = (v) => normText(v).replace(/\b(church|parish|catholic|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
const GENERIC_PARISH = new Set(['saint mary','saint joseph','saint john','saint patrick','saint peter','saint paul','saint anthony','saint francis','saint ann','saint anne','saint michael','saint thomas','saint james','saint luke','saint mark','saint matthew','saint elizabeth','saint catherine','saint theresa','saint agnes','saint augustine','holy cross','holy spirit','holy family','sacred heart','immaculate conception','our lady','christ king','corpus christi','saint jude','saint rita','saint helen','saint martha','saint nicholas','saint philip','saint andrew','saint bartholomew','saint bernard','saint brigid','saint cecilia','saint clare','saint dominic','saint edward','saint george','saint gregory','saint henry','saint lawrence','saint leo','saint martin','saint monica','saint patricks','saint marys','saint johns','saint peters','saint pauls','saint josephs','saint anns','saint michaels','saint thomass','saint anthonys','saint franciss']);
function keysOf(p) {
  return { year: normYear(p.ordination_year), zip: normZip(p.zip), code: normCode(p.diocese_code),
    state: normState(p.state), city: normText(p.city), parish: normParish(p.parish) };
}

// 'strong' | 'hold' | null for candidate recreating suppressed.
function suppressionAssessment(candidate, suppressed) {
  if (!candidate || !suppressed) return null;
  const tier = nameTier(candidate.name, suppressed.name);
  if (!tier) return null;
  const a = keysOf(candidate); const b = keysOf(suppressed);
  if (a.year && b.year && Math.abs(a.year - b.year) > 1) return null;
  const same = (k) => !!a[k] && a[k] === b[k];
  const conflict = (k) => !!a[k] && !!b[k] && a[k] !== b[k];
  const yearOffByOne = !!(a.year && b.year && a.year !== b.year);
  // A generic parish name is a key only with agreeing place; a
  // distinctive one still cannot override conflicting geography.
  const parishKey = same('parish') && !conflict('state')
    && (!GENERIC_PARISH.has(a.parish) || same('city') || same('state') || same('zip') || (!a.city && !a.state && !b.city && !b.state));
  const positive = (a.year && a.year === b.year) || same('zip') || same('code')
    || (same('state') && !conflict('code')) || (same('city') && !conflict('state')) || parishKey;
  const placePositive = same('zip') || same('code') || same('state') || same('city') || parishKey;
  const anyA = Object.values(a).some(Boolean); const anyB = Object.values(b).some(Boolean);
  if (yearOffByOne) return placePositive ? 'hold' : null;
  if (positive) return tier;
  // Exact namesake with conflicting geography and nothing in common
  // is a different man as far as the data can tell.
  if (conflict('state') || conflict('zip') || (conflict('city') && conflict('parish'))) return null;
  if (!anyA || !anyB) return tier === 'strong' && !anyA ? 'strong' : 'hold';
  return 'hold'; // keys present but none comparable/agreeing
}
function suppressionMatch(candidate, suppressed) { return !!suppressionAssessment(candidate, suppressed); }

// A suppressed row is exempt for one candidate only: the recorded
// survivor of the merge that produced it. `row.merge_loser_of_candidate`
// is computed in SQL from owner_decisions; the rejected status is
// required too, so an approved+removed opt-out can never be exempt
// even if a stray decision row named him.
function isMergeLoserExempt(row) {
  return !!row && row.status === 'rejected' && row.merge_loser_of_candidate === true;
}

// Removed rows are few and publish paths are not hot. Default
// returns either tier (publish paths refuse both); pass
// { strongOnly: true } where a hold should reach a human queue.
// excludeId is the candidate row's own id on every publish path
// (null for a public add, which has no row yet and gets no
// exemption); it is also the survivor id the merge-loser exemption
// is keyed to.
async function findSuppressedMatch(query, candidate, excludeId, opts) {
  const candidateId = excludeId != null ? excludeId : (candidate && candidate.id != null ? candidate.id : null);
  const rows = (await query(
    `SELECT p.id, p.name, p.parish, p.city, p.state, p.zip, p.diocese_code, p.ordination_year, p.status, p.life_status,
            EXISTS (SELECT 1 FROM owner_decisions od
                     WHERE od.value->>'decision' = 'merged'
                       AND od.value->>'loser_id' = p.id::text
                       AND od.value->>'survivor_id' = $1::text) AS merge_loser_of_candidate
       FROM priests p WHERE p.life_status IN ('removed','opted_out')`,
    [candidateId == null ? '' : String(candidateId)])).rows;
  let hold = null;
  for (const r of rows) {
    if (Number(r.id) === Number(excludeId)) continue;
    if (isMergeLoserExempt(r)) continue;
    const tier = suppressionAssessment(candidate, r);
    if (tier === 'strong') return { ...r, suppression_tier: 'strong' };
    if (tier === 'hold' && !hold) hold = { ...r, suppression_tier: 'hold' };
  }
  return opts && opts.strongOnly ? null : hold;
}

module.exports = {
  SUPPRESSED_LIFE_STATUSES, SUPPRESSED_REASON, isSuppressedLifeStatus,
  normalizedPersonName, namesMatch, nameTier, suppressionAssessment, suppressionMatch, findSuppressedMatch, isMergeLoserExempt,
};
