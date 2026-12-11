// RateMyFather — variant-aware duplicate-candidate detection (Dec 6, 2026).
//
// Finds candidate priest pairs the exact-match definition
// (name + city + parish, scripts/integrity-check.js) cannot see:
// spelling variants, transposed letters, apostrophes, initials vs full
// first names, and phonetic (Soundex) near-matches.
//
// READ-ONLY. Never merges, deletes, or edits anything. It scores and
// classifies candidate pairs into three classes and writes the candidate
// list as JSON for owner review:
//
//   PROVEN_SAME      — evidence packet for the owner; NO merge happens
//                      here (merges are owner decisions, and a pair is
//                      never merged on name evidence alone).
//   PROVEN_DIFFERENT — decisive conflicting evidence in the directory's
//                      own data (see classifyPair); recorded as a ruling
//                      with the evidence, no data change.
//   STILL_AMBIGUOUS  — flagged with reasons; needs outside evidence.
//
// Classification rules (deliberately conservative; see the Nov 30
// duplicate reconciliation for the worked cases these rules encode):
//
// PROVEN_DIFFERENT if any of:
//   D1  both rows carry a death_date and the dates differ.
//   D2  one row carries a death_date and the other holds a verified
//       current assignment (a deceased man cannot hold one).
//   D3  different dioceses AND ordination years both present and
//       differing by >= 2 (the Nov 30 "Retired"-key pattern: different
//       dioceses, different years, separately documented lives).
//   D4  ordination years both present and differing by >= 10.
//   D5  same diocese AND ordination years differing by >= 5 AND
//       different ordinary parishes in different cities.
//   D6  both rows verified-current at different parishes in different
//       dioceses (two simultaneous verified pastorates).
//   D7  one row deceased with a death_date and the other verified
//       alive/retired in a different diocese.
//   NOTE: an ordination-year conflict ALONE is never decisive — the
//   six Nov 30 same-person groups all carry one (1971 vs 1972,
//   1980 vs 1984, 1989 vs 1987, 2009 vs 2011, 1999 vs 2000).
//
// PROVEN_SAME requires: no decisive conflict above, name score >= 32/40,
// ordination years equal / one missing / differing by <= 1 (or <= 4 when
// parish AND city both match exactly — the Grant 1980-vs-1984 typo
// class), dioceses same or one missing or one row is a bare section /
// role listing, AND at least one corroborator:
//   (a) same ordinary parish + same city;
//   (b) same city + same diocese;
//   (c) one row is a bare section/role listing and the other is a
//       verified (current or otherwise) ordinary assignment;
//   (d) a note cross-reference (one row's note names the other row's id,
//       or says "same priest" with matching year/diocese);
//   (e) byte-identical verification_source text;
//   (f) the same death_date on both rows.
// A conflicting middle initial blocks PROVEN_SAME unless (d) or (a)
// holds (the Perrault/Perreault case).
//
// Everything else is STILL_AMBIGUOUS with reason codes.
//
// Usage:
//   node scripts/duplicate-candidates.js [--json out.json]
//       [--legacy path/to/duplicate-scan-2026-11-25.json]
//   From this VM, Postgres over TCP is blocked; run with the Neon
//   serverless driver on the path:
//     NODE_PATH=/tmp/rmfwork/node_modules node scripts/duplicate-candidates.js
//   On the server the pg driver (a declared dependency) is used.
//   --legacy annotates each candidate group with whether it descends
//   from one of the Nov 25 scan's 441 ambiguous groups, and reports
//   the legacy groups that produced no candidate on re-derivation.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;
const LEGACY_PATH = args.includes('--legacy') ? args[args.indexOf('--legacy') + 1] : null;

// ---------- DB ----------
function loadEnvLocal() {
  try {
    const text = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8');
    for (const line of text.split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (!m) continue;
      let v = m[2].trim();
      if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
      process.env[m[1]] = v;
    }
  } catch (e) { /* env may already be set */ }
}
let q = null;
async function initDb() {
  loadEnvLocal();
  const raw = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!raw) throw new Error('no DATABASE_URL / DATABASE_URL_UNPOOLED available');
  try {
    const { neon } = require('@neondatabase/serverless');
    const u = new URL(raw);
    u.searchParams.delete('channel_binding');
    const sql = neon(u.toString());
    q = async (text, params) => sql.query(text, params || []);
    await q('SELECT 1');
    return 'neon-serverless';
  } catch (e) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
    q = async (text, params) => (await pool.query(text, params)).rows;
    await q('SELECT 1');
    return 'pg';
  }
}

// ---------- name handling ----------
// Mirrors lib/auto-verify.js norm(): apostrophes dropped, not split, so
// O'Brien is one token on both sides; generational suffixes stripped.
const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);
function norm(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function normCompact(s) { return norm(s).replace(/ /g, ''); }
function soundex(s) {
  const t = normCompact(s);
  if (!t) return '';
  const codes = { b: '1', f: '1', p: '1', v: '1', c: '2', g: '2', j: '2', k: '2', q: '2', s: '2', x: '2', z: '2', d: '3', t: '3', l: '4', m: '5', n: '5', r: '6' };
  let out = t[0].toUpperCase();
  let prev = codes[t[0]] || '';
  for (let i = 1; i < t.length && out.length < 4; i++) {
    const c = codes[t[i]] || '';
    if (c && c !== prev) out += c;
    prev = c;
  }
  return (out + '000').slice(0, 4);
}
function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
function sim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const d = levenshtein(a, b);
  return 1 - d / Math.max(a.length, b.length);
}

// Names are stored "Surname, First Middle..."; two user-added rows are
// "First Last". Returns { surname, surnameKey, surnameSdx, first, firstKey,
// middleInitial }.
function parseName(name) {
  const raw = String(name || '').trim();
  let surnamePart, firstPart;
  if (raw.includes(',')) {
    [surnamePart, firstPart] = raw.split(',', 2);
  } else {
    const toks = raw.split(/\s+/);
    surnamePart = toks.length > 1 ? toks[toks.length - 1] : '';
    firstPart = toks.slice(0, -1).join(' ');
  }
  const sToks = norm(surnamePart).split(' ').filter((t) => !SUFFIXES.has(t));
  const surname = sToks.join(' ');
  const fToks = norm(firstPart).split(' ').filter(Boolean);
  const first = fToks[0] || '';
  let middleInitial = null;
  if (fToks.length > 1) {
    const m = fToks[1];
    if (m.length === 1) middleInitial = m;
  }
  return { surname, surnameKey: normCompact(surname), surnameSdx: soundex(surname), first, firstKey: first, middleInitial };
}

// ---------- listing kinds (mirrors server.js assignmentKind, same order) ----------
const SECTION_PARISH_LABELS = new Set(['Retired', 'Laicized', 'Suspended', 'Leave of Absence',
  'Absent on Leave', 'Absent On Leave', 'Absent on Sick Leave', 'Absent', 'On Leave', 'On Leave of Absence',
  'On Leave/Unassigned', 'Unassigned', 'Unassigned or Leave of Absence', 'Absent on Leave, Sick, Disabled or Inactive',
  'Administrative Leave', 'Senior Priests', 'Special Assignment', 'Other Assignments',
  'Special or Other Diocesan Assignment', 'Graduate Studies', 'Lend Lease',
  'On Duty Outside the Diocese', 'On Duty Outside the Archdiocese']);
const KIND_PATTERNS = {
  sectionJunk: /(^in res\b|^in residence\b|\breligious serving\b|^priests? serving\b|^serving (in|outside|abroad)\b|\bserving in [^:]+:$|^outside (the )?(diocese|archdiocese)\b|^\(?pastor of\)?$|^(unknown|not assigned|no assignment)\b)/i,
  residence: /(\bconvent\b|\bresidence\b|\bretirement (home|house|center|centre|community)\b|\bclergy house\b|\bpriests?'? retirement\b)/i,
  healthcare: /(hospital|medical center|medical centre|health care|health system|health center|healthcare|(chi|franciscan|dignity|trinity|ascension|commonspirit) health|clinic|nursing home|hospice|sanatorium|infirmary)/i,
  chaplaincy: /(\bchaplain (of|for|to)\b|\bchaplaincy\b|prison ministry|maritime ministry|jail ministry|correctional (facility|center|centre|institution)|army chaplains|navy chaplains|air force|military chaplains|military services|archdiocese for the military|military ordinariate|national guard|army reserve|department of veterans affairs|veterans affairs|active military duty|chaplain corps)/i,
  office: /(postulation office|\boffice of\b|\bchancery\b|presbyteral council|college of consultors|diocesan consultors|defenders? of the bond|\bjudges\b|chancellor|judicial vicar|vicar for|promoter of justice|eparchial censor|arbitration board|priest'?s senate|archdiocesan consultors|ex officio|bishop'?s priest secretary|clergy, vicar|\barchives\b)/i,
  parishMarker: /\b(church|parish|cathedral|basilica)\b/i,
  education: /(university|college|seminary|\bschool\b|academy|campus ministry|\bnewman\b)/i,
  order: /(\bprovince\b|provincial|society of|congregation of|missionaries|missionary society|order of|divine word|opus dei|\babbey\b|monastery|friars|oblates|monks of|provincialate)/i,
};
function listingKind(parish) {
  const raw = String(parish || '').trim();
  if (!raw) return 'none';
  if (SECTION_PARISH_LABELS.has(raw)) return 'section';
  if (KIND_PATTERNS.sectionJunk.test(raw)) return 'section';
  if (KIND_PATTERNS.residence.test(raw)) return 'residence';
  if (KIND_PATTERNS.healthcare.test(raw)) return 'healthcare';
  if (KIND_PATTERNS.chaplaincy.test(raw)) return 'chaplaincy';
  if (KIND_PATTERNS.office.test(raw)) return 'office';
  if (KIND_PATTERNS.parishMarker.test(raw)) return 'parish';
  if (KIND_PATTERNS.education.test(raw)) return 'education';
  if (KIND_PATTERNS.order.test(raw)) return 'order';
  return 'parish';
}
const NON_WORKPLACE = new Set(['section', 'office', 'order', 'residence', 'none']);

// Parish comparison: "St. Joseph Parish" == "St. Joseph"; "Saint" == "St".
function parishKey(p) {
  return norm(p).replace(/\bsaint\b/g, 'st').replace(/\b(parish|church|cathedral|basilica|mission|chapel)\b/g, '').replace(/\s+/g, ' ').trim();
}
function cityKey(c) { return norm(c); }

// ---------- pair evidence, scoring, classification ----------
function pairEvidence(a, b, reviewCounts) {
  const surnameSim = a.parsed.surnameKey === b.parsed.surnameKey ? 1 : sim(a.parsed.surnameKey, b.parsed.surnameKey);
  const surnameSdxSame = a.parsed.surnameSdx && a.parsed.surnameSdx === b.parsed.surnameSdx;
  let firstSim;
  let firstHow = 'different';
  if (a.parsed.firstKey === b.parsed.firstKey && a.parsed.firstKey) { firstSim = 1; firstHow = 'equal'; }
  else if (a.parsed.firstKey && b.parsed.firstKey && (a.parsed.firstKey.length === 1 || b.parsed.firstKey.length === 1)
    && a.parsed.firstKey[0] === b.parsed.firstKey[0]) { firstSim = 0.8; firstHow = 'initial'; }
  else { firstSim = sim(a.parsed.firstKey, b.parsed.firstKey); firstHow = firstSim >= 0.6 ? 'near' : 'different'; }

  const ordA = a.ordination_year, ordB = b.ordination_year;
  const ordDiff = (ordA != null && ordB != null) ? Math.abs(ordA - ordB) : null;
  const sameDiocese = !!a.diocese_code && a.diocese_code === b.diocese_code;
  const diffDiocese = !!a.diocese_code && !!b.diocese_code && a.diocese_code !== b.diocese_code;
  const sameCity = !!a.city && !!b.city && cityKey(a.city) === cityKey(b.city);
  const diffCity = !!a.city && !!b.city && cityKey(a.city) !== cityKey(b.city);
  const sameParish = !!a.parish && !!b.parish && parishKey(a.parish) === parishKey(b.parish);
  const diffParish = !!a.parish && !!b.parish && parishKey(a.parish) !== parishKey(b.parish);
  const kindA = listingKind(a.parish), kindB = listingKind(b.parish);
  const aNonWork = NON_WORKPLACE.has(kindA), bNonWork = NON_WORKPLACE.has(kindB);
  const midConflict = !!(a.parsed.middleInitial && b.parsed.middleInitial && a.parsed.middleInitial !== b.parsed.middleInitial);
  const noteA = `${a.status_note || ''} ${a.verification_source || ''}`;
  const noteB = `${b.status_note || ''} ${b.verification_source || ''}`;
  const idMention = new RegExp(`\\b${b.id}\\b`).test(noteA) || new RegExp(`\\b${a.id}\\b`).test(noteB);
  const samePriestPhrase = /same priest as|duplicate (of|pair)|same person/i.test(noteA) || /same priest as|duplicate (of|pair)|same person/i.test(noteB);
  const noteCrossRef = idMention || (samePriestPhrase && (sameDiocese || (ordA != null && ordA === ordB)));
  const sameSource = !!(a.verification_source && b.verification_source
    && a.verification_source.trim().length > 30
    && a.verification_source.trim() === b.verification_source.trim());
  const sameDeath = !!(a.death_date && b.death_date && String(a.death_date) === String(b.death_date));
  const deathDiff = !!(a.death_date && b.death_date && String(a.death_date) !== String(b.death_date));
  const reviewsA = reviewCounts.get(a.id) || 0;
  const reviewsB = reviewCounts.get(b.id) || 0;

  // Score 0-100: name 40 (surname 25 + first 15), ordination 20,
  // diocese 12, place 12, life-status compatibility 3, plus a small
  // corroboration bump (max 13) so strong same-evidence clears 70.
  let score = 0;
  const surnamePts = surnameSim >= 1 ? 25 : surnameSdxSame ? Math.round(15 + 10 * surnameSim) : Math.round(25 * surnameSim);
  const firstPts = firstHow === 'equal' ? 15 : firstHow === 'initial' ? 12 : Math.round(15 * firstSim);
  score += surnamePts + firstPts;
  if (ordA != null && ordB != null) score += ordDiff === 0 ? 20 : ordDiff === 1 ? 12 : ordDiff <= 4 ? 6 : ordDiff <= 9 ? 0 : -10;
  else if (ordA != null || ordB != null) score += 8;
  else score += 4;
  if (sameDiocese) score += 12;
  else if (diffDiocese) score += -4;
  if (sameParish && sameCity) score += 12;
  else if (sameCity) score += 8;
  else if (sameParish) score += 6;
  else if (aNonWork || bNonWork) score += 3;
  else if (diffCity) score += -4;
  if (a.life_status === b.life_status && a.life_status) score += 3;
  if (noteCrossRef) score += 8;
  if (sameSource) score += 5;
  if (sameDeath) score += 5;
  if (midConflict) score -= 5;
  score = Math.max(0, Math.min(100, score));

  return {
    surname_sim: +surnameSim.toFixed(3), surname_soundex_same: surnameSdxSame,
    first_sim: +firstSim.toFixed(3), first_match: firstHow,
    ord_a: ordA, ord_b: ordB, ord_diff: ordDiff,
    same_diocese: sameDiocese, diff_diocese: diffDiocese,
    diocese_a: a.diocese_code, diocese_b: b.diocese_code,
    same_city: sameCity, diff_city: diffCity,
    same_parish: sameParish, diff_parish: diffParish,
    kind_a: kindA, kind_b: kindB,
    life_a: a.life_status, life_b: b.life_status,
    death_a: a.death_date || null, death_b: b.death_date || null,
    middle_initial_conflict: midConflict,
    note_cross_ref: noteCrossRef, same_source_text: sameSource,
    same_death_date: sameDeath, death_dates_differ: deathDiff,
    verified_current_a: !!a.vf_assignment_current, verified_current_b: !!b.vf_assignment_current,
    reviews_a: reviewsA, reviews_b: reviewsB,
    score,
  };
}

function classifyPair(a, b, ev) {
  const reasons = [];
  // --- PROVEN_DIFFERENT (decisive conflicts) ---
  if (ev.death_dates_differ) return { classification: 'PROVEN_DIFFERENT', reasons: ['D1: both rows carry a death date and the dates differ'] };
  if ((a.death_date && b.vf_assignment_current) || (b.death_date && a.vf_assignment_current)) {
    return { classification: 'PROVEN_DIFFERENT', reasons: ['D2: one row is deceased (death date on file) and the other holds a verified current assignment'] };
  }
  if (ev.diff_diocese && ev.ord_diff != null && ev.ord_diff >= 2) {
    return { classification: 'PROVEN_DIFFERENT', reasons: [`D3: different dioceses (${ev.diocese_a} vs ${ev.diocese_b}) with ordination years ${ev.ord_a} vs ${ev.ord_b}`] };
  }
  if (ev.ord_diff != null && ev.ord_diff >= 10) {
    return { classification: 'PROVEN_DIFFERENT', reasons: [`D4: ordination years ${ev.ord_a} vs ${ev.ord_b} differ by ${ev.ord_diff}; a typo cannot explain this`] };
  }
  if (!ev.diff_diocese && ev.same_diocese && ev.ord_diff != null && ev.ord_diff >= 5 && ev.diff_parish && ev.diff_city) {
    return { classification: 'PROVEN_DIFFERENT', reasons: [`D5: same diocese, ordination years ${ev.ord_a} vs ${ev.ord_b}, different ordinary parishes in different cities`] };
  }
  if (a.vf_assignment_current && b.vf_assignment_current && ev.diff_diocese && ev.diff_parish) {
    return { classification: 'PROVEN_DIFFERENT', reasons: ['D6: both rows hold a verified current assignment in different dioceses'] };
  }
  if (((a.death_date && b.verification_status === 'verified' && (b.life_status === 'active' || b.life_status === 'retired'))
    || (b.death_date && a.verification_status === 'verified' && (a.life_status === 'active' || a.life_status === 'retired'))) && ev.diff_diocese) {
    return { classification: 'PROVEN_DIFFERENT', reasons: ['D7: one row is deceased (death date on file) and the other is verified alive/retired in a different diocese'] };
  }

  // --- PROVEN_SAME ---
  const nameScore = (ev.surname_sim >= 1 ? 25 : ev.surname_soundex_same ? Math.round(15 + 10 * ev.surname_sim) : Math.round(25 * ev.surname_sim))
    + (ev.first_match === 'equal' ? 15 : ev.first_match === 'initial' ? 12 : Math.round(15 * ev.first_sim));
  const ordOk = ev.ord_diff == null || ev.ord_diff === 0 || ev.ord_diff === 1
    || (ev.ord_diff <= 4 && ev.same_parish && ev.same_city);
  if (!ordOk) reasons.push(`ordination years ${ev.ord_a} vs ${ev.ord_b} differ by ${ev.ord_diff} without a same parish+city to explain it as a typo`);
  const dioOk = ev.same_diocese || !ev.diff_diocese || ev.kind_a === 'section' || ev.kind_a === 'office' || ev.kind_a === 'order'
    || ev.kind_b === 'section' || ev.kind_b === 'office' || ev.kind_b === 'order';
  if (!dioOk) reasons.push(`different dioceses (${ev.diocese_a} vs ${ev.diocese_b}) with neither row a bare section/role listing`);
  const corroborators = [];
  if (ev.same_parish && ev.kind_a === 'parish' && ev.same_city) corroborators.push('(a) same ordinary parish + same city');
  if (ev.same_city && ev.same_diocese) corroborators.push('(b) same city + same diocese');
  const aBare = NON_WORKPLACE.has(ev.kind_a) && !a.city && a.ordination_year == null;
  const bBare = NON_WORKPLACE.has(ev.kind_b) && !b.city && b.ordination_year == null;
  const aVerifiedOrdinary = (a.vf_assignment_current || a.verification_status === 'verified') && ev.kind_a === 'parish';
  const bVerifiedOrdinary = (b.vf_assignment_current || b.verification_status === 'verified') && ev.kind_b === 'parish';
  if ((aBare && bVerifiedOrdinary) || (bBare && aVerifiedOrdinary)) corroborators.push('(c) one row is a bare section/role listing and the other is a verified ordinary assignment');
  if (ev.note_cross_ref) corroborators.push('(d) note cross-reference between the rows');
  if (ev.same_source_text) corroborators.push('(e) byte-identical verification source text');
  if (ev.same_death_date) corroborators.push('(f) the same death date on both rows');
  if (nameScore >= 32 && ordOk && dioOk && corroborators.length > 0) {
    if (ev.middle_initial_conflict && !ev.note_cross_ref && !(ev.same_parish && ev.same_city)) {
      return { classification: 'STILL_AMBIGUOUS', reasons: ['conflicting middle initials with no cross-reference or same parish+city to settle it'] };
    }
    return { classification: 'PROVEN_SAME', reasons: [`name score ${nameScore}/40; ordination ${ev.ord_diff == null ? 'one/both unknown' : ev.ord_diff === 0 ? 'years match' : 'years differ by ' + ev.ord_diff + ' (typo class)'}; corroborator ${corroborators.join('; ')}`] };
  }
  if (nameScore < 32) reasons.push(`name score ${nameScore}/40 below the 32 threshold`);
  if (!ordOk) { /* already recorded */ } else if (ev.ord_diff != null && ev.ord_diff > 1) reasons.push(`ordination years differ by ${ev.ord_diff}`);
  if (!corroborators.length) reasons.push('no corroborator: no shared city/parish, no bare-listing + verified pairing, no note cross-reference, no shared source text');
  if (ev.middle_initial_conflict) reasons.push('conflicting middle initials');
  if (ev.diff_diocese) reasons.push(`different dioceses (${ev.diocese_a} vs ${ev.diocese_b})`);
  if (ev.reviews_a + ev.reviews_b > 0) reasons.push(`review(s) present (${ev.reviews_a} on ${a.id}, ${ev.reviews_b} on ${b.id}) — a merge would move review data; owner only`);
  return { classification: 'STILL_AMBIGUOUS', reasons };
}

// ---------- main ----------
async function main() {
  const driver = await initDb();
  const priests = await q(`SELECT id, name, parish, city, state, diocese_code, ordination_year,
    life_status, verification_status, vf_assignment_current, vf_life_verified,
    user_added, death_date, status_note, verification_source
    FROM priests WHERE status='approved' ORDER BY id`);
  const reviewRows = await q(`SELECT priest_id, COUNT(*)::int AS n FROM reviews WHERE status='approved' GROUP BY priest_id`);
  const reviewCounts = new Map(reviewRows.map((r) => [r.priest_id, r.n]));
  for (const p of priests) p.parsed = parseName(p.name);

  // Exact-match groups (the integrity-check definition) for tagging.
  const exactKey = (p) => `${p.name}\u0000${p.city || ''}\u0000${p.parish || ''}`;
  const exactGroups = new Map();
  for (const p of priests) {
    const k = exactKey(p);
    if (!exactGroups.has(k)) exactGroups.set(k, []);
    exactGroups.get(k).push(p.id);
  }
  const exactGroupOf = new Map();
  for (const [k, ids] of exactGroups) {
    if (ids.length > 1) for (const id of ids) exactGroupOf.set(id, ids);
  }

  // Candidate generation: block by surname Soundex and by exact
  // normalized surname; within a block require a first-name link
  // (equal, initial-of, or near) and a surname similarity floor.
  const pairKeys = new Set();
  const consider = (a, b) => {
    if (a.id === b.id) return;
    const key = a.id < b.id ? `${a.id}-${b.id}` : `${b.id}-${a.id}`;
    if (pairKeys.has(key)) return;
    const surnameSim = a.parsed.surnameKey === b.parsed.surnameKey ? 1 : sim(a.parsed.surnameKey, b.parsed.surnameKey);
    const sdxSame = a.parsed.surnameSdx && a.parsed.surnameSdx === b.parsed.surnameSdx;
    if (!(surnameSim >= 0.7 && (sdxSame || surnameSim >= 0.85))) return;
    const fa = a.parsed.firstKey, fb = b.parsed.firstKey;
    let firstOk = false;
    if (fa && fb) {
      if (fa === fb) firstOk = true;
      else if ((fa.length === 1 || fb.length === 1) && fa[0] === fb[0]) firstOk = true;
      else if (sim(fa, fb) >= 0.6) firstOk = true;
    }
    if (!firstOk) return;
    pairKeys.add(key);
  };
  const blocks = new Map();
  for (const p of priests) {
    for (const bk of [`sdx:${p.parsed.surnameSdx}`, `sur:${p.parsed.surnameKey}`]) {
      if (!blocks.has(bk)) blocks.set(bk, []);
      blocks.get(bk).push(p);
    }
  }
  for (const members of blocks.values()) {
    if (members.length < 2 || members.length > 400) continue; // absurd blocks need a human, not a pair scan
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) consider(members[i], members[j]);
    }
  }

  // Score + classify every candidate pair.
  const byId = new Map(priests.map((p) => [p.id, p]));
  const pairs = [];
  for (const key of pairKeys) {
    const [ia, ib] = key.split('-').map(Number);
    const a = byId.get(ia), b = byId.get(ib);
    const ev = pairEvidence(a, b, reviewCounts);
    const cls = classifyPair(a, b, ev);
    pairs.push({
      a: a.id, b: b.id,
      name_a: a.name, name_b: b.name,
      parish_a: a.parish, parish_b: b.parish,
      city_a: a.city, city_b: b.city,
      exact_group: !!(exactGroupOf.get(a.id) && exactGroupOf.get(a.id).includes(b.id)),
      classification: cls.classification,
      reasons: cls.reasons,
      evidence: ev,
    });
  }
  pairs.sort((x, y) => y.evidence.score - x.evidence.score || x.a - y.a || x.b - y.b);

  // Groups = connected components over pairs that are NOT proven different.
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (x, y) => { const rx = find(x), ry = find(y); if (rx !== ry) parent.set(rx, ry); };
  const groupedIds = new Set();
  for (const pr of pairs) {
    if (pr.classification === 'PROVEN_DIFFERENT') continue;
    groupedIds.add(pr.a); groupedIds.add(pr.b);
  }
  for (const id of groupedIds) parent.set(id, id);
  for (const pr of pairs) {
    if (pr.classification === 'PROVEN_DIFFERENT') continue;
    union(pr.a, pr.b);
  }
  const comps = new Map();
  for (const id of groupedIds) {
    const r = find(id);
    if (!comps.has(r)) comps.set(r, []);
    comps.get(r).push(id);
  }
  const pairByGroup = new Map();
  for (const pr of pairs) {
    if (pr.classification === 'PROVEN_DIFFERENT') continue;
    const r = find(pr.a);
    if (!pairByGroup.has(r)) pairByGroup.set(r, []);
    pairByGroup.get(r).push(pr);
  }
  const groups = [];
  for (const [root, ids] of comps) {
    ids.sort((x, y) => x - y);
    const gps = pairByGroup.get(root) || [];
    const hasSame = gps.some((p) => p.classification === 'PROVEN_SAME');
    const hasAmb = gps.some((p) => p.classification === 'STILL_AMBIGUOUS');
    const classification = hasSame && !hasAmb ? 'PROVEN_SAME' : 'STILL_AMBIGUOUS';
    // A component of > 8 rows is a name-collision cluster (common
    // surname + common first name), not one duplicate: the pairs
    // inside are the review unit, not the group.
    const clusterNote = ids.length > 8
      ? 'large name-collision cluster: review pair-by-pair, not as a single duplicate group'
      : null;
    groups.push({
      key: ids.map((id) => byId.get(id).name).join(' / ') + ` [${ids.join(', ')}]`,
      ids,
      rows: ids.map((id) => {
        const p = byId.get(id);
        return { id: p.id, name: p.name, parish: p.parish, city: p.city, state: p.state, diocese_code: p.diocese_code, ordination_year: p.ordination_year, life_status: p.life_status, verification_status: p.verification_status, vf_assignment_current: !!p.vf_assignment_current, death_date: p.death_date || null, reviews: reviewCounts.get(id) || 0, user_added: !!p.user_added };
      }),
      pairs: gps.map((p) => ({ a: p.a, b: p.b, classification: p.classification, reasons: p.reasons, exact_group: p.exact_group, evidence: p.evidence })),
      classification,
      ...(clusterNote ? { cluster_note: clusterNote } : {}),
      exact_group: gps.some((p) => p.exact_group),
    });
  }
  groups.sort((x, y) => x.ids[0] - y.ids[0]);

  // PROVEN_DIFFERENT pairs that attach to no group (both rows proven
  // different from each other) are still rulings: list them separately.
  const differentPairs = pairs.filter((p) => p.classification === 'PROVEN_DIFFERENT');

  // Legacy 441 reconciliation (optional input).
  let legacy = null;
  if (LEGACY_PATH) {
    const scan = JSON.parse(fs.readFileSync(LEGACY_PATH, 'utf8'));
    const amb = scan.classifications.filter((c) => c.verdict === 'ambiguous');
    const legacyKeys = [...new Set(amb.map((c) => c.group_key))];
    const legacyById = new Map(); // current priest id -> legacy group key(s)
    const legacyNoCandidate = [];
    const legacyGroups = legacyKeys.map((key) => {
      const entries = amb.filter((c) => c.group_key === key);
      const ids = [...new Set(entries.flatMap((c) => c.rows.map((r) => r.id)))].filter((id) => byId.has(id));
      const gone = [...new Set(entries.flatMap((c) => c.rows.map((r) => r.id)))].filter((id) => !byId.has(id));
      for (const id of ids) {
        if (!legacyById.has(id)) legacyById.set(id, []);
        legacyById.get(id).push(key);
      }
      const inGroups = groups.filter((g) => g.ids.some((id) => ids.includes(id)));
      const inDiff = differentPairs.filter((p) => ids.includes(p.a) || ids.includes(p.b));
      const status = inGroups.length || inDiff.length ? 're-derived' : 'no_candidate';
      if (status === 'no_candidate') legacyNoCandidate.push({ key, ids_present: ids, ids_gone: gone });
      return { key, ids_present: ids, ids_gone: gone, status, new_classification: inGroups.length ? inGroups[0].classification : (inDiff.length ? 'PROVEN_DIFFERENT' : null), new_group_ids: inGroups.length ? inGroups[0].ids : (inDiff.length ? [inDiff[0].a, inDiff[0].b] : []) };
    });
    for (const g of groups) {
      const keys = [...new Set(g.ids.flatMap((id) => legacyById.get(id) || []))];
      if (keys.length) g.legacy_441_keys = keys;
    }
    legacy = {
      source: LEGACY_PATH,
      ambiguous_group_keys: legacyKeys.length,
      re_derived: legacyGroups.filter((g) => g.status === 're-derived').length,
      no_candidate: legacyNoCandidate.length,
      groups: legacyGroups,
      no_candidate_detail: legacyNoCandidate,
    };
  }

  const counts = {
    priests_scanned: priests.length,
    candidate_pairs: pairs.length,
    pairs_proven_same: pairs.filter((p) => p.classification === 'PROVEN_SAME').length,
    pairs_proven_different: differentPairs.length,
    pairs_still_ambiguous: pairs.filter((p) => p.classification === 'STILL_AMBIGUOUS').length,
    candidate_groups: groups.length,
    groups_proven_same: groups.filter((g) => g.classification === 'PROVEN_SAME').length,
    groups_still_ambiguous: groups.filter((g) => g.classification === 'STILL_AMBIGUOUS').length,
    exact_groups_overlap: groups.filter((g) => g.exact_group).length,
  };
  const out = {
    generated_at: new Date().toISOString(),
    driver,
    method: 'variant-aware duplicate detection: normalized names (apostrophes dropped, suffixes stripped), Soundex surname blocking, Levenshtein surname/first-name similarity, scored evidence per pair; see scripts/duplicate-candidates.js header for the classification rules',
    counts,
    groups,
    proven_different_pairs: differentPairs,
    ...(legacy ? { legacy_441: legacy } : {}),
  };
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ counts, ...(legacy ? { legacy_441: { ambiguous_group_keys: legacy.ambiguous_group_keys, re_derived: legacy.re_derived, no_candidate: legacy.no_candidate } } : {}) }, null, 1));
  if (JSON_OUT) console.log(`wrote ${JSON_OUT}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
