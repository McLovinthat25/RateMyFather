'use strict';
// Verification-facts model (migration 016, Master Directive Part
// III.1, Dec 3, 2026). Single source of truth for how a stored
// verification_source / status_note string is classified into an
// evidence class, and for which classes can support which fact.
// Used by scripts/backfill-verification-facts.js (the backfill),
// server.js (claim gating reads the derived vf_* cache columns this
// classification produces), and scripts/integrity-check.js (the
// Part III.5 reconciliation). Conservative by design: when in doubt,
// the weaker claim wins.
//
// Evidence classes and what they can prove:
//   birthday_list, prayer_calendar -- LIFE ONLY. A birthday list or a
//     prayer calendar names living priests; it does not establish
//     where a priest serves. (The Aakula class, Dec 3, 2026.)
//   obituary -- LIFE STATUS ONLY. An obituary (his own, or a
//     relative's naming him as survivor) establishes a life-status
//     fact, never a current assignment.
//   jubilarian_list -- LIFE, and an assignment ONLY when the source
//     or finding note actually names the priest's stored parish
//     (jubilarian biographies that name the current post were
//     hand-kept in the Dec 3 audit; a bare jubilarian listing is
//     life-only).
//   diocesan_announcement, diocesan_directory, parish_staff_page,
//   diocesan_newspaper_list, sweep_other -- assignment-capable: the
//     source is of a kind that states where a priest serves.
//   directory_2017 -- the 2017 listing itself: historical assignment
//     only, never a current claim.
//   legacy_unspecified -- no source text was stored, so nothing about
//     the evidence can be asserted: NEVER assignment-capable.

const LIFE_ONLY_CLASSES = new Set(['birthday_list', 'prayer_calendar', 'obituary']);
const ASSIGNMENT_CAPABLE_CLASSES = new Set([
  'diocesan_announcement', 'diocesan_directory', 'parish_staff_page',
  'diocesan_newspaper_list', 'sweep_other',
]);

// Classify stored evidence text. Patterns are matched against the
// verification_source first; the status_note is consulted only when
// the source is empty (473 legacy rows carry their evidence only in
// the note). Returns 'legacy_unspecified' when there is no text at
// all or no classifiable signal in a source-only-URL string.
function classifyEvidence(sourceText, noteText) {
  const src = String(sourceText || '').trim();
  const note = String(noteText || '').trim();
  const text = (src || note).toLowerCase();
  if (!text) return 'legacy_unspecified';
  // Assignment-capable classes are tested FIRST: stored sources often
  // cite several documents ("parish staff page ... The Vocation
  // Prayer Calendar also names him"), and where any cited source is of
  // a class that states the assignment, that is the operative
  // evidence. A pure birthday / prayer-calendar / obituary source
  // matches none of the assignment patterns and still lands in its
  // life-only class (the Aakula source, a newspaper birthday list,
  // matches no assignment pattern).
  if (/appointment|appointed|assign(ed|ment).*announc|announc.*assign/.test(text)) return 'diocesan_announcement';
  if (/staff page|staff director|our staff|parish staff|faculty and staff|meet our (priests|staff|pastor)/.test(text)) return 'parish_staff_page';
  if (/director(y|ies)|parish finder|people finder|clergy index|index of clergy|parishfinder|priest finder|find a parish/.test(text)) return 'diocesan_directory';
  if (/birthday/.test(text)) return 'birthday_list';
  if (/prayer[ -]?calendar|vocation prayer/.test(text)) return 'prayer_calendar';
  if (/obituar|necrology/.test(text)) return 'obituary';
  if (/jubilarian|jubilee|jubilar/.test(text)) return 'jubilarian_list';
  if (/catholic messenger|catholic herald|catholic sun|catholic register|catholic review|catholic news|the leaven|today'?s catholic|east tennessee catholic|catholic (newspaper|diocese newspaper)|diocesan newspaper/.test(text)) return 'diocesan_newspaper_list';
  if (src) return 'sweep_other';
  return 'legacy_unspecified';
}

// Does the evidence text name the stored parish? Used only for the
// jubilarian rule: a distinctive parish token (a word of 4+ letters
// that is not a generic church word) must appear in the text.
const PARISH_STOPWORDS = new Set(['saint', 'church', 'parish', 'catholic', 'lady', 'holy', 'sacred', 'heart', 'christ', 'king', 'queen', 'angels', 'souls', 'spirit', 'cross', 'name', 'jesus', 'mary', 'joseph', 'john', 'paul', 'peter', 'james', 'francis', 'anthony', 'michael', 'patrick', 'thomas', 'andrew', 'luke', 'mark', 'matthew', 'ann', 'anne', 'rose', 'claire', 'clare', 'theresa', 'teresa', 'elizabeth', 'margaret', 'catherine', 'katherine', 'frances', 'helen', 'agnes', 'cecelia', 'cecilia', 'lucy', 'monica', 'rita', 'gerard', 'jude', 'philip', 'stephen', 'lawrence', 'vincent', 'martin', 'gregory', 'leo', 'pius', 'benedict', 'augustine', 'ambrose', 'jerome', 'ignatius', 'dominic', 'bernard', 'boniface', 'aloysius', 'stanislaus', 'casimir', 'wenceslaus', 'hedwig', 'bridget', 'brigid', 'columba', 'brendan', 'kevin', 'malachy', 'aidan', 'ciaran', 'declan', 'finnian', 'lorcan']);
function parishTokenMention(parish, text) {
  if (!parish || !text) return false;
  const t = ' ' + String(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' ';
  const tokens = String(parish).toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ')
    .filter((w) => w.length >= 4 && !PARISH_STOPWORDS.has(w));
  return tokens.some((w) => t.includes(' ' + w + ' ') || t.includes(' ' + w + 's '));
}

// Listing-kind classifier: an exact copy of the KIND_PATTERNS /
// SECTION_PARISH_LABELS logic in server.js (the integrity check
// verifies the JS and SQL mirrors agree; this copy exists so the
// backfill can decide assignment_current vs affiliation without
// importing the server). Keep in step with server.js.
const SECTION_LABELS = new Set(['Retired', 'Laicized', 'Suspended', 'Leave of Absence',
  'Absent on Leave', 'Absent On Leave', 'Absent on Sick Leave', 'Absent', 'On Leave', 'On Leave of Absence',
  'On Leave/Unassigned', 'Unassigned', 'Unassigned or Leave of Absence', 'Absent on Leave, Sick, Disabled or Inactive',
  'Administrative Leave', 'Senior Priests', 'Special Assignment', 'Other Assignments',
  'Special or Other Diocesan Assignment', 'Graduate Studies', 'Lend Lease',
  'On Duty Outside the Diocese', 'On Duty Outside the Archdiocese']);
const KIND_RES = {
  sectionJunk: /(^in res\b|^in residence\b|\breligious serving\b|^priests? serving\b|^serving (in|outside|abroad)\b|\bserving in [^:]+:$|^outside (the )?(diocese|archdiocese)\b|^\(?pastor of\)?$|^(unknown|not assigned|no assignment)\b)/i,
  residence: /(\bconvent\b|\bresidence\b|\bretirement (home|house|center|centre|community)\b|\bclergy house\b|\bpriests?'? retirement\b)/i,
  healthcare: /(hospital|medical center|medical centre|health care|health system|health center|healthcare|(chi|franciscan|dignity|trinity|ascension|commonspirit) health|clinic|nursing home|hospice|sanatorium|infirmary)/i,
  chaplaincy: /(\bchaplain (of|for|to)\b|\bchaplaincy\b|prison ministry|maritime ministry|jail ministry|correctional (facility|center|centre|institution)|army chaplains|navy chaplains|air force|military chaplains|military services|archdiocese for the military|military ordinariate|national guard|army reserve|department of veterans affairs|veterans affairs|active military duty|chaplain corps)/i,
  office: /(postulation office|\boffice of\b|\bchancery\b|presbyteral council|college of consultors|diocesan consultors|defenders? of the bond|\bjudges\b|chancellor|judicial vicar|vicar for|promoter of justice|eparchial censor|arbitration board|priest'?s senate|archdiocesan consultors|ex officio|bishop'?s priest secretary|clergy, vicar|\barchives\b)/i,
  parishMarker: /\b(church|parish|cathedral|basilica)\b/i,
  education: /(university|college|seminary|\bschool\b|academy|campus ministry|\bnewman\b)/i,
  order: /(\bprovince\b|provincial|society of|congregation of|missionaries|missionary society|order of|divine word|opus dei|\babbey\b|monastery|friars|oblates|monks of|provincialate)/i,
};
function assignmentKindOf(parish) {
  const raw = String(parish || '').trim();
  if (!raw) return 'none';
  if (SECTION_LABELS.has(raw)) return 'section';
  if (KIND_RES.sectionJunk.test(raw)) return 'section';
  if (KIND_RES.residence.test(raw)) return 'residence';
  if (KIND_RES.healthcare.test(raw)) return 'healthcare';
  if (KIND_RES.chaplaincy.test(raw)) return 'chaplaincy';
  if (KIND_RES.office.test(raw)) return 'office';
  if (KIND_RES.parishMarker.test(raw)) return 'parish';
  if (KIND_RES.education.test(raw)) return 'education';
  if (KIND_RES.order.test(raw)) return 'order';
  return 'parish';
}
const WORKPLACE_KINDS = new Set(['parish', 'chaplaincy', 'education', 'healthcare']);

// Typed assignment locations (migration 026, Dec 11, 2026). A specific
// monastery, abbey, religious house, diocesan office, seminary,
// hospital or chaplaincy is a real place a source can assign a priest
// to; it is simply not a parish, and every surface must say what it
// is. What stays unassignable is the abstract: directory sections,
// an order's province, councils/consultors/judges and bare role names.
// The explicit type is stored on the staging row, the fact, and the
// priest cache; this classifier supplies the honest default and the
// guardrail, never a disguise (a monastery can never publish as parish).
const LOCATION_TYPES = ['parish','monastery','abbey','religious_house','office','seminary','education','chaplaincy','healthcare'];
const LOCATION_TYPE_LABELS = {
  parish: 'Parish', monastery: 'Monastery', abbey: 'Abbey',
  religious_house: 'Religious house', office: 'Diocesan office',
  seminary: 'Seminary', education: 'School / university',
  chaplaincy: 'Chaplaincy', healthcare: 'Hospital / healthcare',
};
const ABSTRACT_LOCATION_RE = /(\bprovince\b|provincialate|presbyteral council|college of consultors|diocesan consultors|archdiocesan consultors|defenders? of the bond|^judges$|arbitration board|priest'?s senate|ex officio|promoter of justice|eparchial censor|bishop'?s priest secretary|clergy, vicar)/i;
function locationTypeOf(name) {
  const raw = String(name || '').trim();
  if (!raw || assignmentKindOf(raw) === 'section' || ABSTRACT_LOCATION_RE.test(raw)) return null;
  if (/\b(archabbey|abbey)\b/i.test(raw)) return 'abbey';
  if (/\bmonastery\b/i.test(raw)) return 'monastery';
  if (/\bseminary\b/i.test(raw)) return 'seminary';
  if (KIND_RES.healthcare.test(raw)) return 'healthcare';
  if (KIND_RES.chaplaincy.test(raw)) return 'chaplaincy';
  if (/(\boffice of\b|\bchancery\b|\bpastoral (center|centre)\b|postulation office|^archives$|\bdiocesan archives\b)/i.test(raw)) return 'office';
  if (/(\bresidence\b|\bfriary\b|\bmotherhouse\b|\bconvent\b|\bclergy house\b|\bhouse\b|oratory of|retirement (home|house|center|centre|community))/i.test(raw)
      && !KIND_RES.parishMarker.test(raw)) return 'religious_house';
  if (KIND_RES.education.test(raw) && !KIND_RES.parishMarker.test(raw)) return 'education';
  if (KIND_RES.parishMarker.test(raw)) return 'parish';
  // Bare order/role names carry no specific place on their own; an
  // audited explicit type may still name the house they denote.
  if (KIND_RES.order.test(raw) || KIND_RES.office.test(raw)) return null;
  return 'parish';
}
// Resolve a publishable type: explicit wins only where it does not
// contradict the name (no monastery-as-parish), abstract/section
// names never publish, and a bare order name needs an explicit
// non-parish type from the audited evidence.
function resolveLocationType(name, explicit) {
  const raw = String(name || '').trim();
  if (!raw || assignmentKindOf(raw) === 'section' || ABSTRACT_LOCATION_RE.test(raw)) return null;
  const derived = locationTypeOf(raw);
  const want = LOCATION_TYPES.includes(explicit) ? explicit : null;
  if (want) {
    // An audited explicit non-parish type wins over the default-parish
    // fallback for names with no parish marker (Villa Tevere, a Jesuit
    // center, a hospital named without 'hospital'): the default is
    // absence of a marker, not evidence of a parish. A real parish
    // marker, or a derived non-parish type, still contradicts.
    if (derived === 'parish' && want !== 'parish' && !KIND_RES.parishMarker.test(raw)) return want;
    if (derived && want !== derived) return null;
    if (!derived && want === 'parish') return null;
    return want;
  }
  return derived;
}

// Can this evidence class support an assignment_current fact for a
// verified, active priest? Jubilarian evidence needs the parish
// token check as well (handled by the caller).
function isAssignmentCapable(evidenceClass) {
  return ASSIGNMENT_CAPABLE_CLASSES.has(evidenceClass);
}

module.exports = {
  LIFE_ONLY_CLASSES, ASSIGNMENT_CAPABLE_CLASSES, WORKPLACE_KINDS,
  classifyEvidence, parishTokenMention, assignmentKindOf, isAssignmentCapable,
  LOCATION_TYPES, LOCATION_TYPE_LABELS, locationTypeOf, resolveLocationType,
};
