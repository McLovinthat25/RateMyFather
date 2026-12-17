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
  'On Duty Outside the Diocese', 'On Duty Outside the Archdiocese',
  'On Sabbatical', 'Awaiting Assignment']);
const KIND_RES = {
  sectionJunk: /(^in res\b|^in residence\b|\breligious serving\b|^priests? serving\b|^serving (in|outside|abroad)\b|\bserving in [^:]+:$|^outside (the )?(diocese|archdiocese)\b|^\(?pastor of\)?$|^(unknown|not assigned|no assignment)\b)/i,
  residence: /(\bconvent\b|\bresidence\b|\bretirement (home|house|center|centre|community)\b|\bclergy house\b|\bpriests?'? retirement\b)/i,
  healthcare: /(hospital|medical center|medical centre|health care|health system|health center|healthcare|(chi|franciscan|dignity|trinity|ascension|commonspirit) health|clinic|nursing home|hospice|sanatorium|infirmary)/i,
  chaplaincy: /(\bchaplain (of|for|to)\b|\bchaplaincy\b|prison ministry|maritime ministry|jail ministry|correctional (facility|center|centre|institution)|army chaplains|navy chaplains|air force|military chaplains|military services|archdiocese for the military|military ordinariate|national guard|army reserve|department of veterans affairs|veterans affairs|active military duty|chaplain corps)/i,
  office: /(postulation office|\boffice of\b|\bchancery\b|presbyteral council|college of consultors|diocesan consultors|defenders? of the bond|\bjudges\b|chancellor|judicial vicar|vicar for|promoter of justice|eparchial censor|arbitration board|priest'?s senate|archdiocesan consultors|ex officio|bishop'?s priest secretary|clergy, vicar|\barchives\b|^(arch)?diocese of |^eparchy of |lists? of deans|consejo presbiteral|\bvicars? forane\b)/i,
  parishMarker: /\b(church|parish|cathedral|basilica)\b/i,
  education: /(university|college|seminary|\bschool\b|academy|campus ministry|\bnewman\b)/i,
  order: /(\bprovince\b|provincial|society of|congregation of|missionaries|missionary society|order of|divine word|opus dei|\babbey\b|monastery|friars|oblates|monks of|provincialate|legionaries of christ)/i,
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
const ABSTRACT_LOCATION_RE = /(\bprovince\b|provincialate|presbyteral council|college of consultors|diocesan consultors|archdiocesan consultors|defenders? of the bond|^judges$|arbitration board|priest'?s senate|ex officio|promoter of justice|eparchial censor|bishop'?s priest secretary|clergy, vicar|lists? of deans|consejo presbiteral|\bvicars? forane\b)/i;
// R6-2 (Dec 16, 2026 census): this is the one typed-location
// classifier. server.js locationKind consults it before its legacy
// presentation rules, so page base and the verified-current type
// cannot diverge for these classes again (Mary Mother of the Church
// Abbey was 'abbey' here and a parish page there). Census-safe
// classes only: tribunals, foundations, vicariates and communications
// offices are offices; priories, hermitages, novitiates and retreat
// houses are religious houses; schools (plural) are education.
// Church-attached houses stay parishes (Holy Rosary Parish &
// Dominican Priory; St. Dominic Church & Priory), as do the
// monastery-with-parish/basilica review cases. Woodside Priory is
// the census review case (a school in fact, type not adjudicated):
// it is deliberately not guessed here and keeps its prior base until
// an explicit type is recorded. Cemeteries and bare ministries have
// no honest type in the migration-026 enum, so they are not forced
// into one.
const R6_REVIEW_HOLD_NAMES = new Set(['woodside priory']);
const R6_OFFICE_RE = /(\btribunal\b|\bfoundation\b|\bvicariate of\b|\bcommunications office\b|\beparchy of\b)/i;
const R6_HOUSE_RE = /(\bpriory\b|\bhermitage\b|\bnovitiate\b|\bretreat\b)/i;
// Named once so locationTypeOf (JS) and derivedParishTypeSql (its SQL
// mirror, below) can never drift pattern by pattern.
const TRIBUNAL_RE = /\btribunal\b/i;
const ABBEY_RE = /\b(archabbey|abbey)\b/i;
const MONASTERY_RE = /\bmonastery\b/i;
const PARISH_CATHEDRAL_BASILICA_RE = /\b(parish|cathedral|basilica)\b/i;
const SCHOOLS_RE = /\bschools\b/i;
const SEMINARY_RE = /\bseminary\b/i;
const HOUSE_OF_FORMATION_RE = /\bhouse of formation\b/i;
const OFFICE_PLACE_RE = /(\boffice of\b|\bchancery\b|\bpastoral (center|centre)\b|postulation office|^archives$|\bdiocesan archives\b|^(arch)?diocese of |^eparchy of )/i;
const HOUSE_PLACE_RE = /(\bresidence\b|\bfriary\b|\bmotherhouse\b|\bconvent\b|\bclergy house\b|\bhouse\b|oratory of|retirement (home|house|center|centre|community))/i;
function locationTypeOf(name) {
  const raw = String(name || '').trim();
  if (!raw || assignmentKindOf(raw) === 'section' || ABSTRACT_LOCATION_RE.test(raw)) return null;
  if (R6_REVIEW_HOLD_NAMES.has(raw.toLowerCase())) return 'parish';
  // A tribunal is an office even where its name carries a church word.
  if (TRIBUNAL_RE.test(raw)) return 'office';
  if (ABBEY_RE.test(raw) && !PARISH_CATHEDRAL_BASILICA_RE.test(raw)) return 'abbey';
  if (MONASTERY_RE.test(raw) && !PARISH_CATHEDRAL_BASILICA_RE.test(raw)) return 'monastery';
  if (R6_HOUSE_RE.test(raw) && !KIND_RES.parishMarker.test(raw)) return 'religious_house';
  if (R6_OFFICE_RE.test(raw) && !KIND_RES.parishMarker.test(raw)) return 'office';
  if (SCHOOLS_RE.test(raw) && !KIND_RES.parishMarker.test(raw)) return 'education';
  if (SEMINARY_RE.test(raw)) return 'seminary';
  if (KIND_RES.healthcare.test(raw)) return 'healthcare';
  if (KIND_RES.chaplaincy.test(raw)) return 'chaplaincy';
  // A named house of formation is the specific house, even when its
  // name starts with its diocese (Dec 15, 2026 reconciliation).
  if (HOUSE_OF_FORMATION_RE.test(raw)) return 'religious_house';
  if (OFFICE_PLACE_RE.test(raw)) return 'office';
  if (HOUSE_PLACE_RE.test(raw)
      && !KIND_RES.parishMarker.test(raw)) return 'religious_house';
  if (KIND_RES.education.test(raw) && !KIND_RES.parishMarker.test(raw)) return 'education';
  if (KIND_RES.parishMarker.test(raw)) return 'parish';
  // Bare order/role names carry no specific place on their own; an
  // audited explicit type may still name the house they denote.
  if (KIND_RES.order.test(raw) || KIND_RES.office.test(raw)) return null;
  return 'parish';
}
// R6-1 role-title guard (Dec 16, 2026). The Dec 8 campaign wrote
// the role line as the parish ("Pastor", "Pastor St. Stephen the
// Martyr Parish (Omaha) ...", "Pastor, St. Pius V, Buena Park") on
// 118 reachable groups. Every write path refuses an assignment name
// that is or begins with a role title. This is a writer guard only:
// locationTypeOf is unchanged, so existing rows keep their badges
// until the data repair renames them. Legitimate names that merely
// contain a role later (St. Bernard, Our Lady of the Angels, a
// parish of St. John the Baptist), Pastoral Center, Chaplaincy and
// the Chaplain Corps (a real organisation, not a role line) pass.
const ROLE_TITLE_RE = /^(?:to\s+)?(?:parochial\s+(?:vicar|administrator)|associate\s+pastor|pastor|administrator|rector|chaplain)\b/i;
function roleTitleAssignment(name) {
  const raw = String(name || '').trim();
  if (!raw) return false;
  if (/^chaplain\s+corps\b/i.test(raw)) return false;
  if (ROLE_TITLE_RE.test(raw)) return true;
  // A bare modified role is still a role, never a place.
  return /^(?:shared|senior|interim|acting|new|former|emeritus|associate|assistant|co-?)?\s*(?:pastor|parochial vicar|parochial administrator|administrator|rector|chaplain)$/i.test(raw);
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

// ---- Verified-current evidence (Dec 11, 2026 correction) ----
// A priest need not have moved within 12 months. current_as_of is
// the date as of which the evidence proves the assignment current:
// the observation date for a current official listing (however long
// he has served there, and whatever tenure date the page prints),
// or the source date for dated evidence. It is NULL for future,
// unknown-provenance, 2017/legacy and non-assignment evidence.
// source_date itself is never overwritten. The 2026 classifier below
// is the exact audited classifier used for the one-off backfill
// (verified-current-provenance-audit-2026-12-11); ANNOUNCE is kept
// for audit, not as a veto: a live-listing signal is required.
function audited2026Bucket(f){return !f.source_date?'undated':f.source_date>'2026-12-11'?'future':f.source_date>='2025-12-11'?'fresh':'old'}
// ---- classifier (to be documented) ----
const LIVE=/(director(y|ies)|\bdir\.|parish ?finder|parishfinder|find (a |our |the )?(priest|clergy|parish|church|pastor)|clergy (page|roster|index|search|list|profile|listing)|priests? (page|roster|profile|search|list|listing)|our priests|priests serving|priests assigned|staff (page|directory|listing)|parish staff|meet (our|the)|faculty (directory|page|profile|and staff)|people page|clergy profile|location directory|parish (page|website|site|listing)|church (page|website|site)|clergy\b[^.]{0,40}\b(listed|listing|profile)|official [^.]{0,60}\broster|pastor page|about (us|our pastor)|leadership page|ministry team|clergy-search|priests with faculties|parroquias|ministry finder|new deaneries|diocesan priests pdf|2026 list|other-priests|priests \| catholic|leadership - archdiocese|priest finder|clergy finder|vicariates page|deanery listing|members page|community members|resident jesuits|order priests|2026 (catalog|compendium)|catalog[^.]{0,30}2026|priest-directory|our-priests|\/staff\b|\/parishes\b|\/directory\b|directory\/|parishfinder|find-clergy|clergy-directory|\/(priests|clergy)\/?(?=$| ;|\)|,))/i;
const ANNOUNCE=/(appointment|appointed|assignment (changes|announc|list|post)|assignments (announced|effective|for|of)|announc|transfers|clergy changes|pastoral assignments|new assignments|change list|officials\b|installation|installed as|ordination|jubilarian|jubilee|anniversary|obituar|in memoriam|necrology|news article|article\b|herald|newspaper|bulletin|letter\b|decree|archive|2017|official catholic directory of the united states)/i;
// dated snapshot directory/bulletin: explicit edition/revision year
function audited2026DatedSnapshotOld(t0){ const t=t0.replace(/(crawled|fetched|accessed|read|consulted|checked|retrieved)[^.;]{0,30}2026/gi,'OBSERVED');
  // 2026 edition is current
  let m;
  // directory with a year <=2025 adjacent (either order), unless also 2026 directory/edition
  const has2026Dir=/(2026[^.]{0,50}(directory|edition|dir\.)|(directory|edition)[^.]{0,50}2026|2025-2026|2026-2027|2026-27)/i.test(t);
  if(has2026Dir) return false;
  if(/\b(20(1[7-9]|2[0-5]))\b[^.]{0,60}\b(directory|dir\.|edition)\b/i.test(t)) return true;
  if(/\b(directory|dir\.)\b[^.]{0,60}\b(20(1[7-9]|2[0-4]))\b/i.test(t)) return true;
  // directory revised/as of/dated in 2025 or earlier (month names)
  if(/(revised|as of|dated|updated|current through|edition)[^.]{0,30}\b(20(1[7-9]|2[0-5]))\b/i.test(t) && /directory/i.test(t)) return true;
  if(/\b(directory)\b[^.]{0,40}\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? (20(1[7-9]|2[0-5]))\b/i.test(t)) return true;
  if(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.? (20(1[7-9]|2[0-5]))\b[^.]{0,30}directory/i.test(t)) return true;
  if(/\bdirectory\b[^.;]{0,30}\b(january|february|march|april|may|june|july|august|september|october|november|december) \d{1,2}, (20(1[7-9]|2[0-5]))\b/i.test(t)) return true;
  return false;
}
function audited2026FreshBulletinOrDir(t0){ const t=t0.replace(/(crawled|fetched|accessed|read|consulted|checked|retrieved)[^.;]{0,30}2026/gi,'OBSERVED');
  return /(bulletin[^.]{0,60}2026|2026[^.]{0,60}bulletin|bulletins\/2026|2026\d{4}B?\.pdf|directory[^.]{0,60}2026|2026[^.]{0,60}directory)/i.test(t);
}
function classifyAudited2026(f,p,stg){
  const t=[f.source_name,f.source_url||'',stg?stg.match_basis||'':'',stg?stg.source_title||'':''].join(' ; ');
  const live=LIVE.test(t);
  const ann=ANNOUNCE.test(t);
  const oldSnap=audited2026DatedSnapshotOld(t);
  const freshBD=audited2026FreshBulletinOrDir([f.source_name,f.source_url||''].join(' ; '));
  // live listing wins over announcement mention only if a directory/staff/finder signal is present
  // (LIVE already requires that); old dated snapshot kills it unless fresh bulletin/dir also present
  let isLive=false, why='';
  if(/intranet\.archmil\.org\/Priest-directory|wikipedia/i.test(t)) { /* no-assignment / non-official */ }
  else if(f.source_date && f.source_date<'2025-12-11' && /bulletin/i.test(f.source_name+' '+(f.source_url||'')) && !freshBD) { /* old bulletin */ }
  else if(/directory[^.]{0,100}is stale/i.test(t)) { /* stale directory explicitly */ }
  else if(live && !oldSnap){isLive=true;why='live-listing'}
  else if(live && oldSnap && freshBD){isLive=true;why='live+fresh2026'}
  else if(freshBD && /bulletin/i.test(t)){isLive=true;why='fresh-bulletin-2026'}
  const tNoObs=[f.source_name,f.source_url||''].join(' ; ').replace(/(crawled|fetched|accessed|read|consulted|checked|retrieved)[^.;]{0,30}2026/gi,'OBSERVED');
  const neg=/(no later|no 2026|not in the 2026|does not|did not|no change|no appointment in|absent from)/i.test(tNoObs);
  const freshAppt=!neg && /((appointments?|assignments?|clergy changes|transfers|officials)[^.;]{0,45}2026|2026[^.;]{0,45}(appointments?|assignments?|clergy changes|transfers))/i.test(tNoObs);
  if(!isLive && freshAppt){isLive=true;why='fresh-2026-appointment-in-text'}
  return {t,live,ann,oldSnap,freshBD,freshAppt,isLive,why};
}
function dateOnly(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
function utcToday() { return new Date().toISOString().slice(0, 10); }
function minus12Months(d) {
  const [y, m, day] = d.split('-').map(Number);
  const last = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
  return `${y - 1}-${String(m).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
}
// One boundary everywhere: calendar 12 months, no future grace.
// (Postgres CURRENT_DATE and this JS both run in UTC.)
function isFreshDate(v, today) {
  const d = dateOnly(v); const t = dateOnly(today) || utcToday();
  return !!d && d >= minus12Months(t) && d <= t;
}
function freshCurrentSql(col) {
  return `(${col} IS NOT NULL AND ${col} >= CURRENT_DATE - INTERVAL '12 months' AND ${col} <= CURRENT_DATE)`;
}
function sqlPat(re) { return (typeof re === 'string' ? re : re.source).replace(/\\b/g, '\\y').replace(/'/g, "''"); }
// SQL mirror of assignmentLocationType presence: an explicit type, or
// locationTypeOf(parish) non-null (specific abbey/monastery/seminary/
// office/house included; sections, abstract bodies, bare order/role
// names excluded).
function assignmentLocationSql(parishCol, typeCol) {
  const labels = [...SECTION_LABELS].map((s) => `'${s.replace(/'/g, "''")}'`).join(', ');
  const specific = ['(\\b(archabbey|abbey|monastery|seminary)\\b)', KIND_RES.healthcare, KIND_RES.chaplaincy,
    '(\\boffice of\\b|\\bchancery\\b|\\bpastoral (center|centre)\\b|postulation office|^archives$|\\bdiocesan archives\\b|^(arch)?diocese of |^eparchy of )',
    '(\\bresidence\\b|\\bfriary\\b|\\bmotherhouse\\b|\\bconvent\\b|\\bclergy house\\b|\\bhouse\\b|oratory of|retirement (home|house|center|centre|community))',
    KIND_RES.education, R6_OFFICE_RE, R6_HOUSE_RE, '(\\bschools\\b)', KIND_RES.parishMarker].map((r) => `${parishCol} ~* '${sqlPat(r)}'`).join(' OR ');
  return `(${parishCol} IS NOT NULL AND btrim(${parishCol}) <> '' AND (${typeCol} IN (${LOCATION_TYPES.map((t) => `'${t}'`).join(', ')}) OR (btrim(${parishCol}) NOT IN (${labels}) AND ${parishCol} !~* '${sqlPat(KIND_RES.sectionJunk)}' AND ${parishCol} !~* '${sqlPat(ABSTRACT_LOCATION_RE)}' AND ((${specific}) OR (${parishCol} !~* '${sqlPat(KIND_RES.order)}' AND ${parishCol} !~* '${sqlPat(KIND_RES.office)}')))))`;
}
// The one SQL verified-current predicate. refs are column expressions.
function verifiedCurrentSql(r) {
  return `COALESCE((${r.life} = 'active' AND ${r.verification} = 'verified' AND ${assignmentLocationSql(r.parish, r.type)} AND ${r.vf} AND ${freshCurrentSql(r.currentAsOf)}), FALSE)`;
}
function verifiedCurrentSqlFor(alias) {
  const a = alias ? alias + '.' : '';
  return verifiedCurrentSql({ life: a + 'life_status', verification: a + 'verification_status', parish: a + 'parish', type: a + 'assignment_location_type', vf: a + 'vf_assignment_current', currentAsOf: a + 'vf_current_as_of' });
}
// ---- US parish coverage (Dec 15, 2026, wave 3) ----
// The one definition behind every "US parish verified / 19,471"
// figure; scripts/coverage-counts.js is the canonical counter and
// wave scripts must call this instead of copying a predicate. The
// site itself prints no 19,471 figure: About's verified-current
// bucket is the bare verifiedCurrentSqlFor('') above, which has
// never excluded user-added rows. The exclusion lived only in
// ad-hoc wave counting scripts (`!r.user_added`), so priests added
// through the pending-intake class and then verified in named US
// parishes raised verified-current but not the parish numerator.
// Intake class is provenance, not evidence: a verified-current
// approved priest in a US parish counts however his record arrived.
// What still does not count: office / bare-diocese / seminary /
// healthcare / chaplaincy / house types (effective type must be
// 'parish'), non-US or missing state, and anyone not approved and
// active (verifiedCurrentSql already requires active; the row
// checks here are defence in depth, so a retired row handed in by
// mistake still cannot count). Records, not persons. Unchanged
// from the prior predicate, and worth knowing: role-only place
// values (the Philadelphia 'Pastor' / 'Parochial Vicar' rows) still
// default to parish under locationTypeOf and count, exactly as
// they did before; fixing those names is a data job, not a
// predicate change. Territories are in the US figure and out of
// the states/DC figure, as before; always name the denominator.
const US_COVERAGE_STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR GU VI AS MP'.split(' ');
const STATES_DC = US_COVERAGE_STATES.filter((s) => !['PR', 'GU', 'VI', 'AS', 'MP'].includes(s));
const US_PARISH_DENOMINATOR = { count: 19471, label: '19,471 priests in parish ministry (2023, 175 dioceses)' };
function isParishCoverageRow(r, states) {
  if (!r || (r.status && r.status !== 'approved') || (r.life_status && r.life_status !== 'active')) return false;
  if (!String(r.parish || '').trim()) return false;
  if ((r.assignment_location_type || locationTypeOf(r.parish)) !== 'parish') return false;
  return (states || US_COVERAGE_STATES).includes(String(r.state || '').trim().toUpperCase());
}
// rows: approved rows already filtered by verifiedCurrentSqlFor,
// carrying parish, state, assignment_location_type, user_added
// (status / life_status optional but checked when present).
function usParishCoverage(rows) {
  const us = (rows || []).filter((r) => isParishCoverageRow(r, US_COVERAGE_STATES));
  return {
    usParish: us.length,
    statesDcParish: us.filter((r) => isParishCoverageRow(r, STATES_DC)).length,
    usParishUserAdded: us.filter((r) => r.user_added).length,
    denominator: US_PARISH_DENOMINATOR.count,
    denominatorLabel: US_PARISH_DENOMINATOR.label,
    usParishPct: +(100 * us.length / US_PARISH_DENOMINATOR.count).toFixed(1),
  };
}

// ---- Current US parish primary + population cells (Dec 16, 2026) ----
// The primary product population: verified-current, US state
// (50/DC/PR/GU/VI/AS/MP), effective location type 'parish'. This is
// exactly the usParishCoverage numerator, in SQL, so browse, rankings
// and the coverage count can never print different primaries. It does
// NOT add status='approved': like verifiedCurrentSqlFor, callers state
// the approved population they mean. No role is claimed: there is no
// role column, so this is a verified current assignment at a US
// parish (pastor, parochial vicar, administrator alike), never a
// pastor-only list.
//
// Effective type follows coverage JS, not server.js
// assignmentLocationType: coverage is
//   assignment_location_type || locationTypeOf(parish)
// so ANY non-empty stored type wins (a stored 'office', and equally a
// hypothetical junk value, is not a parish), while the server display
// helper accepts only LOCATION_TYPES and otherwise derives. Migration
// 026 constrains the column to LOCATION_TYPES or NULL, and the
// Dec 16 parity read checked the live values, so the two agree on
// real rows; where they could differ, this predicate and
// isParishCoverageRow are the ones that must stay identical.
//
// derivedParishTypeSql is a true mirror of locationTypeOf(raw)==='parish',
// branch for branch in the same precedence, built from the same named
// regex constants (not listingKindSql, which has no abbey/monastery/
// seminary classes and defaults unknown names differently): section /
// abstract names are null, the Woodside Priory review hold stays
// parish, then every non-parish return above the parish returns is
// negated, and parish is the parish marker or the final default
// (not a bare order/office name). raw is btrim(parish), as JS trims;
// SECTION_LABELS stay case-sensitive, as the JS Set is.
function derivedParishTypeSql(parishCol) {
  const raw = `btrim(${parishCol})`;
  const labels = [...SECTION_LABELS].map((s) => `'${s.replace(/'/g, "''")}'`).join(', ');
  const m = (re) => `${raw} ~* '${sqlPat(re)}'`;
  const marker = m(KIND_RES.parishMarker);
  return `(${parishCol} IS NOT NULL AND ${raw} <> ''`
    + ` AND ${raw} NOT IN (${labels}) AND NOT ${m(KIND_RES.sectionJunk)} AND NOT ${m(ABSTRACT_LOCATION_RE)}`
    + ` AND (lower(${raw}) = 'woodside priory' OR (`
    + `NOT ${m(TRIBUNAL_RE)}`
    + ` AND NOT (${m(ABBEY_RE)} AND NOT ${m(PARISH_CATHEDRAL_BASILICA_RE)})`
    + ` AND NOT (${m(MONASTERY_RE)} AND NOT ${m(PARISH_CATHEDRAL_BASILICA_RE)})`
    + ` AND NOT (${m(R6_HOUSE_RE)} AND NOT ${marker})`
    + ` AND NOT (${m(R6_OFFICE_RE)} AND NOT ${marker})`
    + ` AND NOT (${m(SCHOOLS_RE)} AND NOT ${marker})`
    + ` AND NOT ${m(SEMINARY_RE)} AND NOT ${m(KIND_RES.healthcare)} AND NOT ${m(KIND_RES.chaplaincy)}`
    + ` AND NOT ${m(HOUSE_OF_FORMATION_RE)} AND NOT ${m(OFFICE_PLACE_RE)}`
    + ` AND NOT (${m(HOUSE_PLACE_RE)} AND NOT ${marker})`
    + ` AND NOT (${m(KIND_RES.education)} AND NOT ${marker})`
    + ` AND (${marker} OR (NOT ${m(KIND_RES.order)} AND NOT ${m(KIND_RES.office)}))`
    + `)))`;
}
function effectiveParishTypeSql(parishCol, typeCol) {
  return `(${typeCol} = 'parish' OR ((${typeCol} IS NULL OR ${typeCol} = '') AND ${derivedParishTypeSql(parishCol)}))`;
}
function currentUsParishSqlFor(alias) {
  const a = alias ? alias + '.' : '';
  const states = US_COVERAGE_STATES.map((s) => `'${s}'`).join(', ');
  return `COALESCE((${verifiedCurrentSqlFor(alias)} AND upper(btrim(COALESCE(${a}state, ''))) IN (${states}) AND ${effectiveParishTypeSql(a + 'parish', a + 'assignment_location_type')}), FALSE)`;
}
// JS twin. A boolean vc / verified_current on the row (the SQL
// predicate's own output, as the counts queries select it) is taken as
// given; otherwise verified-current is recomputed from the row fields
// exactly as server.js isVerifiedCurrent does, and
// isParishCoverageRow then applies the coverage effective-type rule,
// so a junk stored type still cannot count.
function isCurrentUsParishRow(r) {
  if (!r) return false;
  const vc = typeof r.vc === 'boolean' ? r.vc
    : typeof r.verified_current === 'boolean' ? r.verified_current
    : r.life_status === 'active' && r.verification_status === 'verified'
      && !!String(r.parish || '').trim()
      && (LOCATION_TYPES.includes(r.assignment_location_type) || !!locationTypeOf(r.parish))
      && r.vf_assignment_current === true && isFreshDate(r.vf_current_as_of);
  return vc && isParishCoverageRow(r, US_COVERAGE_STATES);
}
// One partition of a record population, first match wins (the
// Dec 16, 2026 census cells). Rows carry a vc boolean from
// verifiedCurrentSqlFor plus parish, state, assignment_location_type,
// life_status (status / user_added optional). The caller states the
// population: coverage-counts and the owner page pass every approved
// record (removed rows sit in the historical cell, visible to the
// owner); About passes approved minus removed/opted-out/laicized, so
// no removed man is counted on a public page. Either way the cells
// sum to the rows handed in, by construction. Records, not persons.
const POPULATION_CELLS = [
  { key: 'main_verified_current_us_parish', label: 'Current US parish priests', definition: 'Verified current assignment at a parish in the 50 states, DC, or a US territory. The directory browse and rankings open here.' },
  { key: 'verified_current_us_non_parish', label: 'Verified current, US non-parish assignments', definition: 'Verified current assignment in the United States that is not a parish: a school, diocesan office, seminary, religious house, hospital, abbey, monastery, or chaplaincy.' },
  { key: 'verified_current_outside_us', label: 'Verified current, outside the United States', definition: 'Verified current assignment with a state value outside the United States.' },
  { key: 'verified_current_missing_state', label: 'Verified current, no state on file', definition: 'Verified current assignment, but no state is recorded, so it cannot be placed in the US parish directory.' },
  { key: 'non_active_historical', label: 'Historical and non-active records', definition: 'A life status other than active or unknown: retired, deceased, moved, a bishop, on leave, suspended, or otherwise resolved.' },
  { key: 'outside_us_remaining', label: 'Outside the United States, remaining', definition: 'Not verified current, with a state value outside the United States.' },
  { key: 'missing_state_remaining', label: 'No state on file, remaining', definition: 'Not verified current, and no state is recorded.' },
  { key: 'unverified_stale_unknown_us_remaining', label: 'US records not verified current', definition: 'A US state on file, but the assignment is unchecked, stale, or unconfirmed. Findable by name, labelled not yet verified, never in the current directory or rankings.' },
];
function classifyPopulationRow(r) {
  const st = String((r && r.state) || '').trim().toUpperCase();
  const inUs = US_COVERAGE_STATES.includes(st);
  const vc = !!r && (typeof r.vc === 'boolean' ? r.vc : r.verified_current === true);
  if (vc) {
    if (isParishCoverageRow(r, US_COVERAGE_STATES)) return 'main_verified_current_us_parish';
    if (inUs) return 'verified_current_us_non_parish';
    return st ? 'verified_current_outside_us' : 'verified_current_missing_state';
  }
  const life = String((r && r.life_status) || '').trim().toLowerCase();
  if (life && life !== 'active' && life !== 'unknown') return 'non_active_historical';
  if (!inUs) return st ? 'outside_us_remaining' : 'missing_state_remaining';
  return 'unverified_stale_unknown_us_remaining';
}
function populationCells(rows) {
  const counts = Object.fromEntries(POPULATION_CELLS.map((c) => [c.key, 0]));
  for (const r of rows || []) counts[classifyPopulationRow(r)] += 1;
  const cells = POPULATION_CELLS.map((c) => ({ ...c, count: counts[c.key] }));
  return { total: (rows || []).length, counts, cells, sum: cells.reduce((a, c) => a + c.count, 0) };
}

// An announcement is dated evidence, never a current listing, even
// when its title or URL also carries a live-listing word (Dec 15,
// 2026: the Grand Rapids July 2026 post "Pray for our priests as
// they begin new assignments", URL .../pray-for-our-priests-as-
// they-begin-new-assignments-2/, matched LIVE on "our priests" /
// "our-priests" and read as a current listing on the day it was
// opened, overstating current_as_of by five months). Matched only
// against the source's own name and URL, hyphens normalised, never
// against extraText: a match_basis note saying "no appointment
// found; the directory lists him" must not downgrade a real
// directory. Undated, an announcement proves no current_as_of at
// all (NULL), which is stricter than before, never weaker. Bare
// "assignments" and "officials" are deliberately absent: a live
// assignments directory or diocesan-officials page is a listing.
const ANNOUNCEMENT_RE = /\b(appointments?|appointed|announcements?|announced|announces|(clergy|pastoral|priest|new) assignments|assignments (effective|announced|changes|for|\d{4})|\d{4} assignments|assignment (changes|list)|clergy changes|change list|transfers|installed as|installation of|begins? (their |his )?new|beginning (their |his )?new)\b/i;
// Going-forward writer classification. A current official listing
// observed on observedDate qualifies regardless of tenure/printed
// dates; an old appointment, bulletin or dated directory edition
// read today stays dated evidence only; future/unknown is NULL.
function qualifyingCurrentEvidence(o) {
  const today = dateOnly(o.today) || utcToday();
  const sourceDate = dateOnly(o.sourceDate);
  const observed = dateOnly(o.observedDate);
  const cls = o.evidenceClass || '';
  const text = [o.sourceName || '', o.sourceUrl || '', o.extraText || ''].join(' ; ');
  if (['directory_2017', 'legacy_unspecified', 'owner_approved'].includes(cls)) return null;
  if (/intranet\.archmil\.org\/Priest-directory|wikipedia/i.test(text)) return null;
  if (sourceDate && sourceDate > today) return null;
  const obsYear = observed ? Number(observed.slice(0, 4)) : Number(today.slice(0, 4));
  const dirYears = [...text.matchAll(/(?:directory|edition|dir\.)[^.]{0,60}?\b(20\d{2})\b|\b(20\d{2})\b[^.]{0,60}?(?:directory|edition|dir\.)/gi)]
    .map((m) => Number(m[1] || m[2])).filter((y) => y !== obsYear || !/(crawled|fetched|accessed|read|consulted|checked|retrieved)/i.test(text));
  const oldEdition = dirYears.length > 0 && Math.max(...dirYears) < obsYear;
  const oldBulletin = /bulletin/i.test(text) && sourceDate && !isFreshDate(sourceDate, today);
  const liveClass = ['diocesan_directory', 'parish_staff_page'].includes(cls);
  const primary = [o.sourceName || '', o.sourceUrl || ''].join(' ; ').replace(/[-_/]+/g, ' ');
  const announcement = ANNOUNCEMENT_RE.test(primary);
  const live = !['diocesan_announcement', 'diocesan_newspaper_list'].includes(cls)
    && (liveClass || LIVE.test(text)) && !oldEdition && !oldBulletin && !announcement
    && !/directory[^.]{0,100}is stale/i.test(text);
  if (live && observed && observed <= today) return { currentAsOf: observed, basis: 'current_listing', label: null };
  if (sourceDate) return { currentAsOf: sourceDate, basis: 'dated', label: null };
  return null;
}

module.exports = {
  LIFE_ONLY_CLASSES, ASSIGNMENT_CAPABLE_CLASSES, WORKPLACE_KINDS,
  classifyEvidence, parishTokenMention, assignmentKindOf, isAssignmentCapable,
  LOCATION_TYPES, LOCATION_TYPE_LABELS, locationTypeOf, resolveLocationType, roleTitleAssignment,
  classifyAudited2026, audited2026Bucket, dateOnly, isFreshDate, freshCurrentSql,
  assignmentLocationSql, verifiedCurrentSql, verifiedCurrentSqlFor, qualifyingCurrentEvidence,
  US_COVERAGE_STATES, STATES_DC, US_PARISH_DENOMINATOR, isParishCoverageRow, usParishCoverage,
  derivedParishTypeSql, effectiveParishTypeSql, currentUsParishSqlFor, isCurrentUsParishRow,
  POPULATION_CELLS, classifyPopulationRow, populationCells,
};
