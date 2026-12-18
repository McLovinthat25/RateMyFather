// RateMyFather — permanent data integrity check (initiative Part 4,
// Dec 1, 2026). Read-only: this script never writes to the database,
// never merges, deletes, or "repairs" anything. It reports findings
// with a severity and lets a human decide.
//
// It centralizes the error classes found by the Nov 30 – Dec 1 passes:
//   - rating-math divergence between surfaces (the Alba-Infante class:
//     one priest, two different "overall" scores on different pages)
//   - pagination drift (browse totals that change page to page and
//     rows that repeat or vanish — the missing-tiebreaker class)
//   - duplicate directory rows (exact name+city+parish groups)
//   - classification mismatches (the JS assignment classifier vs its
//     SQL mirror; "Currently at Retired" is the shape this guards)
//   - review stacking (the Ross/Parrish class: repeat reviews of one
//     priest from one source slipping past duplicate prevention)
//   - import damage (name fragments, run-on parish text, raw codes)
//
// Severity classes:
//   critical — a public surface can state something false right now
//              (wrong score, broken pagination, a stacked review
//              published, a NEW verified-current claim on a section
//              heading). Exit code is 1 while any critical stands.
//   high     — data is wrong or contradictory in the directory and
//              will surface; includes the known, guarded findings in
//              the baseline file (documented, suppressed from public
//              claims, awaiting owner decisions).
//   medium   — hygiene: incomplete or unpolished data that is
//              presented honestly as-is (missing city/state halves,
//              a diocese code with no display name).
//   low/info — observations, including findings resolved since the
//              baseline was written.
//
// Counts are never capped (Dec 13, 2026: LIMIT 20 with no ORDER BY
// reported 20 cache-drift priests when there were 38). Queries return
// every row in deterministic order; add() caps only the printed ID list.
//
// Known findings live in scripts/integrity-baseline.json. Anything
// beyond the baseline is new and is flagged at the higher severity.
// Regenerate the baseline only deliberately, after the owner has
// ruled on the deltas:  node scripts/integrity-check.js --write-baseline
//
// Usage:
//   node scripts/integrity-check.js [--no-live] [--json out.json]
//     [--base https://ratemyfather.com]
//   From this VM, Postgres over TCP is blocked; run with the Neon
//   serverless driver on the path:
//     NODE_PATH=/tmp/rmfwork/node_modules node scripts/integrity-check.js
//   On the server the pg driver (a declared dependency) is used.
'use strict';
const fs = require('fs');
const path = require('path');
const { verifiedCurrentSqlFor, currentUsParishSqlFor } = require('../lib/verification-facts');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const NO_LIVE = args.includes('--no-live');
const WRITE_BASELINE = args.includes('--write-baseline');
const BASE_URL = (args.includes('--base') ? args[args.indexOf('--base') + 1] : 'https://ratemyfather.com').replace(/\/$/, '');
const JSON_OUT = args.includes('--json') ? args[args.indexOf('--json') + 1] : null;

const findings = [];
function add(check, severity, detail, ids) {
  findings.push({ check, severity, detail, ...(ids && ids.length ? { ids: ids.slice(0, 50) } : {}) });
}
function pass(check, detail) { findings.push({ check, severity: 'pass', detail }); }

// ---------- database access (read-only) ----------
function loadEnvLocal() {
  try {
    const txt = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8');
    for (const line of txt.split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m && !process.env[m[1]]) {
        let v = m[2].trim();
        if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
        process.env[m[1]] = v;
      }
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

// ---------- extraction of the site's own definitions ----------
// The classifier patterns, label sets, and name maps are read out of
// server.js itself, so this check can never drift from the code it is
// checking: if someone edits the patterns, the check uses the edited
// patterns on its next run.
function extractLiteral(name, kind) {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  let m;
  if (kind === 'object') m = src.match(new RegExp('const ' + name + ' = (\\{[\\s\\S]*?\\});'));
  else if (kind === 'set') m = src.match(new RegExp('const ' + name + ' = new Set\\((\\[[\\s\\S]*?\\])\\);'));
  if (!m) throw new Error('could not extract ' + name + ' from server.js');
  return Function('"use strict"; return (' + m[1] + ');')();
}
function serverSource() { return fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'); }

// ---------- fixtures (no production data is touched) ----------
function fixtureRatingMath() {
  // The historical case, as a fixture: Alba-Infante's single approved
  // review is pace 4, homily 5, likability 5. The retired composite
  // (pace included) yields 4.7; the canonical overall — homily and
  // likability only, pace is a speed measure, not a quality grade —
  // yields 5.0. The two disagreeing numbers on his pages in Nov 30
  // were exactly these two formulas rendered by different surfaces.
  const review = { pace: 4, homily: 5, likability: 5 };
  const canonical = (review.homily + review.likability) / 2;
  const legacy = (review.pace + review.homily + review.likability) / 3;
  if (canonical !== 5.0) { add('fixture-rating-math', 'critical', `canonical overall for the fixture is ${canonical}, expected 5.0`); return; }
  if (Number(legacy.toFixed(1)) !== 4.7) { add('fixture-rating-math', 'critical', 'legacy composite no longer reproduces the historical 4.7; fixture is stale'); return; }
  // Source assertions: the site's own overallAvg must implement the
  // canonical definition and must not read pace.
  const src = serverSource();
  const body = (src.match(/function overallAvg\(st\) \{([\s\S]*?)\n\}/) || [])[1] || '';
  if (!body) { add('fixture-rating-math', 'critical', 'overallAvg not found in server.js'); return; }
  if (/pace/.test(body)) { add('fixture-rating-math', 'critical', 'overallAvg reads pace — the retired composite is back'); return; }
  if (!/homily/.test(body) || !/likability/.test(body)) { add('fixture-rating-math', 'critical', 'overallAvg does not combine homily and likability'); return; }
  const sqlComposite = (src.match(/\(AVG\(r\.homily\) \+ AVG\(r\.likability\)\) \/ 2/g) || []).length;
  if (sqlComposite < 1) { add('fixture-rating-math', 'critical', 'no SQL surface computes the canonical (homily+likability)/2 composite'); return; }
  if (/\(AVG\(r\.pace\) \+ AVG\(r\.homily\)/.test(src)) { add('fixture-rating-math', 'critical', 'a SQL surface computes an average including pace'); return; }
  pass('fixture-rating-math', `fixture overall = 5.0 (canonical) vs 4.7 (retired composite); overallAvg is pace-free; ${sqlComposite} SQL surfaces use the canonical composite`);
}
function fixturePagination() {
  // The class, demonstrated on synthetic rows: when many rows tie on
  // the sort key, a paginated ORDER BY without a unique tiebreaker
  // makes page membership depend on the order rows happen to arrive
  // in — rows repeat across pages or vanish. With the id tiebreaker,
  // page membership is identical under any arrival order.
  const rows = [];
  for (let i = 1; i <= 120; i++) rows.push({ id: i, score: 5 - Math.floor((i - 1) / 40) }); // 3 tied bands of 40
  const pageSize = 50;
  const pagesOf = (sorted) => {
    const seen = [];
    for (let p = 0; p * pageSize < sorted.length; p++) seen.push(sorted.slice(p * pageSize, (p + 1) * pageSize).map((r) => r.id));
    return seen;
  };
  const byScoreOnly = (a, b) => b.score - a.score;
  const byScoreId = (a, b) => b.score - a.score || a.id - b.id;
  const forward = [...rows].sort(byScoreOnly);
  const reversedArrival = [...rows].reverse().sort(byScoreOnly);
  const fPages = pagesOf(forward).flat();
  const rPages = pagesOf(reversedArrival).flat();
  const unstable = fPages.join(',') !== rPages.join(',');
  const stablePages = pagesOf([...rows].reverse().sort(byScoreId)).flat().join(',') === pagesOf([...rows].sort(byScoreId)).flat().join(',');
  if (!unstable) { add('fixture-pagination', 'critical', 'synthetic tie set no longer demonstrates order dependence; fixture is stale'); return; }
  if (!stablePages) { add('fixture-pagination', 'critical', 'id tiebreaker failed to stabilize synthetic pagination'); return; }
  pass('fixture-pagination', 'tied rows paginate differently under different arrival orders without a unique key, and identically with the id tiebreaker');
}
function sourceTiebreakers() {
  // Every paginated query in server.js (LIMIT ... OFFSET) must end
  // its ORDER BY in a unique key, and the browse sort strings must
  // carry priests.id.
  const src = serverSource();
  const bad = [];
  const re = /ORDER BY ([^`]*?) LIMIT/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const clause = m[1];
    // The browse rated views interpolate a sort string (ORDER BY
    // ${order}); those strings are asserted directly below.
    if (clause.includes('${')) continue;
    const isPaginated = /OFFSET/.test(src.slice(m.index, m.index + clause.length + 120));
    if (!isPaginated) continue;
    // A unique id tiebreaker ends the clause: p.id / priests.id, a bare
    // , id, or any id column (e.g. s.id, dd.priest_id — the
    // data-quality queue's scored CTE and dismissals keys), with an
    // optional ASC/DESC. Anything else is unstable pagination.
    if (!/(p\.id|priests\.id|,\s*(\w+\.)?\w*id)(\s+(ASC|DESC))?\s*$/.test(clause.trim()) && !/p\.id/.test(clause)) bad.push(clause.trim().slice(0, 80));
  }
  // The browse rated sorts interpolate nameSortSql('priests.name')
  // (surname sort) before the unique priests.id tiebreaker; assert
  // those exact interpolated strings, and that nameSortSql itself
  // still exists (Dec 18, 2026: the pre-refactor literals without
  // the interpolation were a false-positive critical).
  if (!/function nameSortSql\(col\)/.test(src)) bad.push('nameSortSql definition missing');
  for (const key of ["s.rank_score DESC, s.n DESC, ${nameSortSql('priests.name')}, priests.id", "s.n DESC, s.rank_score DESC, ${nameSortSql('priests.name')}, priests.id", "s.latest DESC NULLS LAST, ${nameSortSql('priests.name')}, priests.id"]) {
    if (!src.includes(key)) bad.push('missing browse order: ' + key);
  }
  if (bad.length) add('source-tiebreakers', 'critical', 'paginated ORDER BY without a unique id tiebreaker: ' + bad.join(' | '), []);
  else pass('source-tiebreakers', 'every paginated ORDER BY in server.js ends in a unique id tiebreaker');
}

// ---------- database checks ----------
const ACTIVE_WHERE = `(COALESCE(life_status,'') NOT IN ('deceased','retired','laicized','removed','suspended','on_leave','bishop') AND ((parish IS DISTINCT FROM 'Retired' AND parish IS DISTINCT FROM 'Laicized' AND parish IS DISTINCT FROM 'Suspended' AND parish IS DISTINCT FROM 'Leave of Absence') OR life_status = 'active'))`;
async function dbChecks(baseline) {
  // Duplicate exact groups (name+city+parish)
  const dupRows = await q(`SELECT name, city, parish, COUNT(*)::int AS n FROM priests WHERE status='approved' GROUP BY name, city, parish HAVING COUNT(*)>1 ORDER BY name`);
  const dupKeys = new Set(dupRows.map((r) => `${r.name}|${r.city || ''}|${r.parish || ''}`));
  const baseDup = new Set(baseline.duplicateGroups || []);
  const newDups = [...dupKeys].filter((k) => !baseDup.has(k));
  const goneDups = [...baseDup].filter((k) => !dupKeys.has(k));
  if (newDups.length) add('db-duplicate-groups', 'high', `${newDups.length} NEW exact duplicate group(s) beyond the baseline: ${newDups.slice(0, 10).join(' ; ')}`);
  if (dupKeys.size) add('db-duplicate-groups', 'high', `${dupKeys.size} exact duplicate group(s) on file (baseline: ${baseDup.size}); individually resolved Nov 30 — most are different men and must never be merged on name evidence alone`);
  if (goneDups.length) add('db-duplicate-groups', 'low', `${goneDups.length} baseline duplicate group(s) no longer present`);
  if (!dupKeys.size) pass('db-duplicate-groups', 'no exact duplicate groups');

  // The Retired class: parish='Retired' with verified + active.
  const ret = await q(`SELECT id FROM priests WHERE status='approved' AND parish='Retired' AND verification_status='verified' AND life_status='active' ORDER BY id`);
  const retIds = ret.map((r) => r.id);
  const baseRet = new Set(baseline.retiredGuardedIds || []);
  const newRet = retIds.filter((id) => !baseRet.has(id));
  if (newRet.length) add('db-retired-class', 'critical', `${newRet.length} NEW record(s) present "Retired" as a verified active assignment — the Nov 30 bug shape`, newRet);
  if (retIds.length) add('db-retired-class', 'high', `${retIds.length} guarded Retired-class record(s) (baseline ${baseRet.size}); the isVerifiedCurrent guard suppresses current-assignment claims for them; owner decision pending`, retIds);
  if (!retIds.length) pass('db-retired-class', 'no Retired-class records');

  // Classification mirror: JS assignmentKind vs the SQL CASE, over
  // every distinct stored parish value.
  const patterns = extractLiteral('KIND_PATTERNS', 'object');
  const sectionLabels = extractLiteral('SECTION_PARISH_LABELS', 'set');
  const res = Object.fromEntries(Object.entries(patterns).map(([k, v]) => [k, new RegExp(v, 'i')]));
  const sectionSet = new Set(sectionLabels);
  function kindOf(raw0) {
    const raw = String(raw0 || '').trim();
    if (!raw) return 'none';
    if (sectionSet.has(raw)) return 'section';
    if (res.sectionJunk.test(raw)) return 'section';
    if (res.residence.test(raw)) return 'residence';
    if (res.healthcare.test(raw)) return 'healthcare';
    if (res.chaplaincy.test(raw)) return 'chaplaincy';
    if (res.office.test(raw)) return 'office';
    if (res.parishMarker.test(raw)) return 'parish';
    if (res.education.test(raw)) return 'education';
    if (res.order.test(raw)) return 'order';
    return 'parish';
  }
  const pat = (k) => patterns[k].replace(/\\b/g, '\\y').replace(/'/g, "''");
  const labelsSql = sectionLabels.map((s) => `'${s.replace(/'/g, "''")}'`).join(', ');
  const caseSql = `(CASE WHEN parish IS NULL OR parish = '' THEN 'none' WHEN parish IN (${labelsSql}) THEN 'section' WHEN parish ~* '${pat('sectionJunk')}' THEN 'section' WHEN parish ~* '${pat('residence')}' THEN 'residence' WHEN parish ~* '${pat('healthcare')}' THEN 'healthcare' WHEN parish ~* '${pat('chaplaincy')}' THEN 'chaplaincy' WHEN parish ~* '${pat('office')}' THEN 'office' WHEN parish ~* '${pat('parishMarker')}' THEN 'parish' WHEN parish ~* '${pat('education')}' THEN 'education' WHEN parish ~* '${pat('order')}' THEN 'order' ELSE 'parish' END)`;
  const distinct = await q(`SELECT DISTINCT parish, ${caseSql} AS sql_kind FROM priests WHERE parish IS NOT NULL`);
  const mismatches = distinct.filter((r) => kindOf(r.parish) !== r.sql_kind).map((r) => r.parish);
  if (mismatches.length) add('db-classification-mirror', 'high', `${mismatches.length} parish value(s) classify differently in JS and SQL: ${mismatches.slice(0, 10).join(' ; ')}`);
  else pass('db-classification-mirror', `JS and SQL classifiers agree on all ${distinct.length} distinct parish values`);

  // Required fields and place consistency
  const noName = await q(`SELECT id FROM priests WHERE status='approved' AND (name IS NULL OR btrim(name)='') ORDER BY id`);
  if (noName.length) add('db-required-fields', 'critical', `${noName.length} approved priest(s) with an empty name`, noName.map((r) => r.id));
  const halfPlace = await q(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ((city IS NULL OR city='') <> (state IS NULL OR state=''))`);
  if (halfPlace[0].n) add('db-required-fields', 'medium', `${halfPlace[0].n} record(s) carry a city without a state or a state without a city`);
  const stateNames = extractLiteral('STATE_NAMES', 'object');
  const badStates = await q(`SELECT DISTINCT state FROM priests WHERE state IS NOT NULL AND state <> ''`);
  const unknownStates = badStates.map((r) => r.state).filter((s) => !stateNames[s]);
  if (unknownStates.length) add('db-required-fields', 'medium', `state value(s) the site has no name for: ${unknownStates.join(', ')}`);
  if (!noName.length && !halfPlace[0].n && !unknownStates.length) pass('db-required-fields', 'names present; city/state pairs consistent; all state codes known');

  // Raw diocese codes (no display name anywhere dioceseName() looks)
  const dioNames = extractLiteral('DIOCESE_NAMES', 'object');
  const eparchyNames = extractLiteral('EPARCHY_NAMES', 'object');
  const sectionCodes = extractLiteral('SECTION_CODE_LABELS', 'object');
  const codes = await q(`SELECT DISTINCT diocese_code FROM priests WHERE diocese_code IS NOT NULL AND diocese_code <> ''`);
  const rawCodes = codes.map((r) => r.diocese_code).filter((c) => !dioNames[c] && !eparchyNames[c] && !sectionCodes[c]);
  if (rawCodes.length) add('db-raw-diocese-codes', 'medium', `diocese code(s) with no display name (public pages would print the raw code): ${rawCodes.join(', ')}`);
  else pass('db-raw-diocese-codes', `all ${codes.length} diocese codes in the data have display names`);

  // Review invariants
  const orphans = await q(`SELECT r.id FROM reviews r LEFT JOIN priests p ON p.id = r.priest_id WHERE p.id IS NULL ORDER BY r.id`);
  if (orphans.length) add('db-review-invariants', 'critical', `${orphans.length} review(s) reference a priest who does not exist`, orphans.map((r) => r.id));
  const stackSrc = await q(`SELECT priest_id, COUNT(*)::int AS n FROM reviews WHERE status <> 'rejected' GROUP BY priest_id, source_token_hash HAVING COUNT(*)>1 ORDER BY priest_id`);
  if (stackSrc.length) add('db-review-invariants', 'critical', `${stackSrc.length} priest/source pair(s) hold more than one live review — the stacking invariant is broken`, stackSrc.map((r) => r.priest_id));
  const stackBrowser = await q(`SELECT priest_id, COUNT(*)::int AS n FROM reviews WHERE status <> 'rejected' AND browser_token_hash IS NOT NULL GROUP BY priest_id, browser_token_hash HAVING COUNT(*)>1 ORDER BY priest_id`);
  if (stackBrowser.length) add('db-review-invariants', 'critical', `${stackBrowser.length} priest/browser pair(s) hold more than one live review`, stackBrowser.map((r) => r.priest_id));
  const badStatus = await q(`SELECT DISTINCT status FROM reviews WHERE status NOT IN ('approved','pending','rejected')`);
  if (badStatus.length) add('db-review-invariants', 'high', `review status value(s) outside the known set: ${badStatus.map((r) => r.status).join(', ')}`);
  if (!orphans.length && !stackSrc.length && !stackBrowser.length && !badStatus.length) pass('db-review-invariants', 'no orphan reviews; duplicate-prevention invariant holds on both tokens; statuses valid');

  // Import damage shapes
  const frag = await q(`SELECT id, name FROM priests WHERE name ~ '\\s''[0-9]' ORDER BY id`);
  if (frag.length) add('db-name-damage', 'medium', `${frag.length} name(s) still carry an ordination-year fragment`, frag.map((r) => r.id));
  const longParish = await q(`SELECT id FROM priests WHERE LENGTH(parish) > 200 ORDER BY id`);
  if (longParish.length) add('db-name-damage', 'medium', `${longParish.length} parish value(s) over 200 characters (run-on import shape)`, longParish.map((r) => r.id));
  if (!frag.length && !longParish.length) pass('db-name-damage', 'no name fragments or run-on parish values');

  // Verification facts (migration 016, Part III.1/III.5): the facts
  // table is authoritative; the priests.vf_* columns are its derived
  // cache. Any drift between them, any assignment_current fact on
  // life-only evidence, or any checked priest with no fact is a
  // critical false-claim risk.
  const factTotal = await q(`SELECT COUNT(*)::int AS n FROM verification_facts`);
  // Scoped to approved, non-removed rows (Dec 18, 2026): a rejected
  // merge loser keeps verification_status='verified' with his facts
  // moved to the survivor, so counting him here was a false-alarm
  // critical, not a public false claim. A checked approved priest
  // with no fact is still critical.
  const uncheckedFacts = await q(`SELECT p.id FROM priests p WHERE p.status = 'approved' AND COALESCE(p.life_status, '') NOT IN ('removed', 'opted_out') AND p.verification_status IS NOT NULL AND NOT EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type <> 'assignment_historical') ORDER BY p.id`);
  if (uncheckedFacts.length) add('db-verification-facts', 'critical', `${uncheckedFacts.length} checked priest(s) have no sweep-derived verification fact`, uncheckedFacts.map((r) => r.id));
  const lifeOnlyAssign = await q(`SELECT priest_id FROM verification_facts WHERE fact_type='assignment_current' AND status='current' AND evidence_class IN ('birthday_list','prayer_calendar','obituary','directory_2017','legacy_unspecified') ORDER BY priest_id, id`);
  if (lifeOnlyAssign.length) add('db-verification-facts', 'critical', `${lifeOnlyAssign.length} assignment_current fact(s) rest on life-only or unspecified evidence — the Aakula pattern inside the facts model`, lifeOnlyAssign.map((r) => r.priest_id));
  const badAssign = await q(`SELECT f.priest_id FROM verification_facts f JOIN priests p ON p.id = f.priest_id WHERE f.fact_type='assignment_current' AND f.status='current' AND (p.verification_status <> 'verified' OR p.life_status <> 'active') ORDER BY f.priest_id, f.id`);
  if (badAssign.length) add('db-verification-facts', 'critical', `${badAssign.length} assignment_current fact(s) on priests who are not verified+active`, badAssign.map((r) => r.priest_id));
  const cacheDrift = await q(`SELECT id FROM priests p WHERE p.vf_assignment_current <> EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current') OR p.vf_life_verified <> EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='life_status' AND f.status='current' AND f.evidence_class <> 'directory_2017') ORDER BY p.id`);
  if (cacheDrift.length) add('db-verification-facts', 'critical', `${cacheDrift.length} priest(s) whose vf_* cache disagrees with verification_facts`, cacheDrift.map((r) => r.id));
  // Extended cache fields (Dec 18, 2026 sweep): the boolean check
  // above cannot see a stale vf_current_as_of / basis / label or a
  // stored assignment_location_type that disagrees with the current
  // assignment fact, and each of those feeds a public claim or the
  // headline predicate. Same for a second current assignment/life
  // fact (which current claim would the cache be mirroring?) and a
  // vf_current_as_of with no fact behind it.
  const extDrift = await q(`SELECT p.id FROM priests p JOIN verification_facts f ON f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current' WHERE p.vf_current_as_of IS DISTINCT FROM f.current_as_of OR p.vf_evidence_basis IS DISTINCT FROM f.evidence_basis OR p.vf_current_label IS DISTINCT FROM f.current_as_of_label OR p.assignment_location_type IS DISTINCT FROM f.location_type ORDER BY p.id`);
  if (extDrift.length) add('db-verification-facts', 'critical', `${extDrift.length} priest(s) whose extended vf_* cache (current_as_of / evidence_basis / current_label / assignment_location_type) disagrees with the current assignment fact`, extDrift.map((r) => r.id));
  const multiAssign = await q(`SELECT priest_id FROM verification_facts WHERE fact_type='assignment_current' AND status='current' GROUP BY priest_id HAVING COUNT(*) > 1 ORDER BY priest_id`);
  if (multiAssign.length) add('db-verification-facts', 'critical', `${multiAssign.length} priest(s) hold more than one current assignment_current fact`, multiAssign.map((r) => r.priest_id));
  const multiLife = await q(`SELECT priest_id FROM verification_facts WHERE fact_type='life_status' AND status='current' GROUP BY priest_id HAVING COUNT(*) > 1 ORDER BY priest_id`);
  if (multiLife.length) add('db-verification-facts', 'critical', `${multiLife.length} priest(s) hold more than one current life_status fact`, multiLife.map((r) => r.priest_id));
  const asOfNoFact = await q(`SELECT p.id FROM priests p WHERE p.vf_current_as_of IS NOT NULL AND NOT EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current') ORDER BY p.id`);
  if (asOfNoFact.length) add('db-verification-facts', 'critical', `${asOfNoFact.length} priest(s) carry vf_current_as_of with no current assignment fact behind it`, asOfNoFact.map((r) => r.id));
  if (!uncheckedFacts.length && !lifeOnlyAssign.length && !badAssign.length && !cacheDrift.length && !extDrift.length && !multiAssign.length && !multiLife.length && !asOfNoFact.length) pass('db-verification-facts', `${factTotal[0].n} verification facts; every checked approved priest has sweep facts; no assignment_current fact on life-only evidence; vf_* cache (booleans and extended fields) matches the facts exactly; one current assignment and life fact per priest at most`);

  // Primary-population leak probes (Dec 18, 2026 sweep): rows inside
  // the headline current-verified-US-parish population whose stored
  // place cannot support that claim as stored -- a role title in the
  // parish field (defaults to parish type), a Canadian city coded
  // state='CA' (Canada/California collision), or a missing city or
  // diocese code. Each is +1 on the headline until fixed row-level
  // with a source check, so they report at high with ids, never
  // auto-corrected here. The population predicate is the canonical
  // currentUsParishSqlFor, the same one coverage-counts.js uses.
  const CANADIAN_CITIES = new Set(['ottawa', 'toronto', 'winnipeg', 'vancouver', 'montreal', 'montréal', 'calgary', 'edmonton', 'quebec', 'québec', 'quebec city', 'halifax', 'regina', 'saskatoon', 'mississauga', 'brampton', 'kelowna', 'victoria', 'london', 'kitchener', 'oshawa', 'gatineau', 'sherbrooke', 'st. john\'s', 'saint john', 'fredericton', 'charlottetown', 'whitehorse', 'yellowknife']);
  const primaryRows = await q(`SELECT p.id, p.name, p.parish, p.city, p.state, p.diocese_code FROM priests p WHERE p.status='approved' AND ${currentUsParishSqlFor('p')} ORDER BY p.id`);
  // Bare role only: "Pastor" alone is a leak; "Pastor St. Mary
  // Parish (Wayne)" carries a place and is a different data shape.
  const BARE_ROLE_RE = /^(?:(?:shared|senior|interim|acting|new|former|emeritus|associate|assistant|co-?)\s+)?(?:pastor|parochial vicar|parochial administrator|administrator|rector|chaplain|priest)$/i;
  const leakProbes = [
    ['role-only parish value', primaryRows.filter((r) => BARE_ROLE_RE.test(String(r.parish || '').trim()))],
    ['Canadian city coded state=CA', primaryRows.filter((r) => String(r.state || '').trim().toUpperCase() === 'CA' && CANADIAN_CITIES.has(String(r.city || '').trim().toLowerCase()))],
    ['missing city', primaryRows.filter((r) => !String(r.city || '').trim())],
    ['missing diocese_code', primaryRows.filter((r) => !String(r.diocese_code || '').trim())],
  ];
  let leakTotal = 0;
  for (const [label, rows] of leakProbes) {
    leakTotal += rows.length;
    if (rows.length) add('db-primary-leaks', 'high', `${rows.length} headline-population row(s) with ${label}: ${rows.slice(0, 10).map((r) => `${r.name} (${r.id}, ${r.parish || 'no parish'}, ${r.city || 'no city'} ${r.state || ''})`).join(' ; ')}`, rows.map((r) => r.id));
  }
  if (!leakTotal) pass('db-primary-leaks', `no role-only parish, CA-collision city, missing city, or missing diocese_code inside the ${primaryRows.length}-row headline population`);

  // About statistics (Part III.5): every printed figure has ONE
  // definition, recorded here; the live check below compares the
  // printed page against these populations.
  //   browse           = approved priests under ACTIVE_WHERE
  //   checked          = approved, verification_status NOT NULL
  //   verified_current = approved, vf_assignment_current AND the
  //                      listing kind is a workplace kind (the
  //                      assignment_current-fact population)
  //   resolved         = checked AND life_status NOT NULL AND <> 'active'
  //   unchecked        = browse population with verification_status NULL
  //   neither          = checked - verified_current - resolved
  //                      (order/office/section listings, unknown
  //                      life-only checks, and active priests whose
  //                      evidence does not support an assignment fact)
  const about = await q(`SELECT
    COUNT(*) FILTER (WHERE ${ACTIVE_WHERE})::int AS browse,
    COUNT(*) FILTER (WHERE verification_status IS NOT NULL)::int AS checked,
    COUNT(*) FILTER (WHERE ${verifiedCurrentSqlFor('')})::int AS verified_current,
    COUNT(*) FILTER (WHERE verification_status IS NOT NULL AND NOT ${verifiedCurrentSqlFor('')} AND life_status IS NOT NULL AND life_status <> 'active')::int AS resolved,
    COUNT(*) FILTER (WHERE (${ACTIVE_WHERE}) AND verification_status IS NULL)::int AS unchecked,
    COUNT(*) FILTER (WHERE verification_status IS NOT NULL AND NOT ${verifiedCurrentSqlFor('')} AND (life_status IS NULL OR life_status = 'active'))::int AS neither
    FROM priests WHERE status='approved'`);
  const a = about[0];
  if (a.checked !== a.verified_current + a.resolved + a.neither) add('db-about-stats', 'critical', `About populations do not reconcile: checked ${a.checked} != confirmed ${a.verified_current} + resolved ${a.resolved} + neither ${a.neither}`);
  else pass('db-about-stats', `About definitions reconcile: browse ${a.browse}; checked ${a.checked} = confirmed-current ${a.verified_current} + resolved ${a.resolved} + neither ${a.neither}; unchecked-in-browse ${a.unchecked}`);

  // The moved-headline class (remediation, Dec 3, 2026): a verified
  // profile whose life_status is moved/moved_out is headlined "Last
  // listed 2017 at <stored parish>". That headline is false when the
  // stored verification source itself names the stored parish in
  // appointment/current-assignment language — the sweep that produced
  // the row wrote the DESTINATION into the assignment fields while
  // setting life_status from the sending diocese's perspective (the
  // Alba-Infante pattern). Read-only detection: this check counts the
  // class and lists the strongest subset (source names the stored
  // parish AND carries appointment language). It never corrects
  // anything; the row-level correction list is owner-approved work
  // (remediation-944-review-2026-12-03.md). The class is a known,
  // documented population, so it reports at high severity with its
  // count; any GROWTH beyond the Dec 3, 2026 census (944 total, 152
  // naming the stored parish) is the signal to act on.
  const movedClass = await q(`SELECT id, parish, verification_source FROM priests WHERE status='approved' AND verification_status='verified' AND life_status IN ('moved','moved_out')`);
  const normTxt = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const parishInSource = (parish, src) => {
    const p = normTxt(parish);
    if (!p) return false;
    const variants = new Set([p, p.replace(/^st /, 'saint '), p.replace(/^saint /, 'st ')]);
    for (const suf of [' parish', ' church', ' catholic church', ' catholic parish', ' catholic']) {
      for (const v of [...variants]) if (v.endsWith(suf) && v.length - suf.length > 4) variants.add(v.slice(0, -suf.length));
    }
    const s = normTxt(src);
    return [...variants].some((v) => v.length > 4 && s.includes(v));
  };
  const APPT_LANG = /\b(pastor|parochial vicar|administrator|appointed|assigned|named|rector|chaplain|director of|president of)\b/i;
  const namingStored = movedClass.filter((r) => parishInSource(r.parish, r.verification_source));
  const strongSubset = namingStored.filter((r) => APPT_LANG.test(r.verification_source || ''));
  if (movedClass.length) add('db-moved-headline-class', 'high', `${movedClass.length} verified moved/moved_out profile(s) carry the "Last listed 2017" headline (Dec 3, 2026 census: 944); ${namingStored.length} have sources naming the stored parish (census: 152), ${strongSubset.length} of those with appointment language — the owner-approved correction list covers this class; growth beyond the census is new`, strongSubset.map((r) => r.id));
  else pass('db-moved-headline-class', 'no verified moved/moved_out profiles');

  return { kindOf };
}

// ---------- live-surface checks ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'rmf-integrity-check/1.0' } });
  return { status: res.status, text: await res.text() };
}
async function liveChecks(kindOf) {
  // Cross-surface rating agreement for every rated priest, computed
  // from the database by the canonical spec and compared with the
  // number the profile page itself prints. Alba-Infante (428) is the
  // named historical case and is asserted explicitly.
  const rated = await q(`SELECT priest_id, AVG(homily) AS h, AVG(likability) AS l, COUNT(*)::int AS n FROM reviews WHERE status='approved' GROUP BY priest_id ORDER BY priest_id`);
  let disagreements = [];
  for (const r of rated) {
    const expected = ((Number(r.h) + Number(r.l)) / 2).toFixed(1);
    const { status, text } = await fetchText(`${BASE_URL}/priest/${r.priest_id}`);
    const m = text.match(/is rated ([0-9.]+) out of 5/);
    if (status !== 200 || !m) { disagreements.push(`${r.priest_id}: profile unreadable (status ${status})`); }
    else if (m[1] !== expected) { disagreements.push(`${r.priest_id}: profile prints ${m[1]}, canonical spec says ${expected}`); }
    await sleep(300);
  }
  if (disagreements.length) add('live-rating-agreement', 'critical', disagreements.join(' ; '));
  else pass('live-rating-agreement', `all ${rated.length} rated profiles print the canonical overall (priest 428, the Alba-Infante case, prints 5.0)`);
  const alba = rated.find((r) => r.priest_id === 428);
  if (!alba) add('live-rating-agreement', 'high', 'priest 428 (Alba-Infante) has no approved reviews in the database — the historical fixture case is missing');
  else if (((Number(alba.h) + Number(alba.l)) / 2) !== 5.0) add('live-rating-agreement', 'high', 'priest 428 canonical overall is not 5.0; the fixture data changed');

  // Pagination dry run over the tie-heaviest browse view.
  const seen = new Set();
  let total = null;
  let dupes = 0;
  for (let p = 1; p <= 8; p++) {
    const { text } = await fetchText(`${BASE_URL}/browse?sort=top&page=${p}`);
    const tm = text.match(/of ([0-9,]+) priests/);
    if (tm) { const t = tm[1]; if (total === null) total = t; else if (t !== total) add('live-pagination', 'critical', `browse total changed between pages: ${total} vs ${t} on page ${p}`); }
    const ids = [...text.matchAll(/href="\/priest\/(\d+)"/g)].map((x) => x[1]);
    for (const id of ids) { if (seen.has(id)) dupes++; seen.add(id); }
    await sleep(300);
  }
  if (dupes) add('live-pagination', 'critical', `${dupes} priest card(s) repeated across the first 8 pages of /browse?sort=top`);
  else pass('live-pagination', `no repeated cards across 8 pages of the tie-heaviest browse view; total constant at ${total}`);

  // Sitemap composition: live count vs the count recomputed from the
  // database under the site's own rules.
  const { text: sm } = await fetchText(`${BASE_URL}/sitemap.xml`);
  const liveCount = (sm.match(/<loc>/g) || []).length;
  const profiles = await q(`SELECT COUNT(*)::int AS n FROM priests p WHERE p.status='approved' AND COALESCE(p.life_status,'') <> 'deceased' AND NOT ((p.city IS NULL OR btrim(p.city) = '') AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.priest_id = p.id AND r.status='approved') AND (p.verification_status IS DISTINCT FROM 'verified' OR (p.life_status = 'active' AND btrim(COALESCE(p.parish, '')) = 'Retired' AND (p.state IS NULL OR btrim(p.state) = ''))))`);
  const cities = await q(`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND city IS NOT NULL AND city <> '' AND state IS NOT NULL AND state <> '' GROUP BY state, city HAVING COUNT(*) >= 30) t`);
  const dioNames = extractLiteral('DIOCESE_NAMES', 'object');
  const sectionCodes = extractLiteral('SECTION_CODE_LABELS', 'object');
  const dios = await q(`SELECT diocese_code FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND diocese_code IS NOT NULL AND diocese_code <> '' GROUP BY diocese_code HAVING COUNT(*) >= 100`);
  const dioCount = dios.filter((r) => !sectionCodes[r.diocese_code]).length;
  const states = await q(`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state IS NOT NULL AND state <> '' GROUP BY state HAVING COUNT(*) >= 1000) t`);
  // Parish sitemap tier, mirroring parishPageInfo in server.js: a
  // group is sitemapped when it has a page — the count gate (2+
  // listed, anchored by a verified current assignment or a rated
  // priest) or the schedule path (a live stored schedule on its
  // parish entity; owner-approved middle path, Dec 3, 2026) — AND
  // it clears the index tier (3+ listed, or any rated priest). The
  // schedule EXISTS below is PARISH_LIVE_SCHEDULE_SQL from
  // server.js, keyed to the group through the entity match_key.
  const PARISH_SCHED = `EXISTS (SELECT 1 FROM parishes par WHERE par.match_key = LOWER(BTRIM(p.parish)) || '|' || LOWER(BTRIM(p.city)) || '|' || UPPER(BTRIM(p.state)) AND par.status='active' AND EXISTS (SELECT 1 FROM worship_sites ws JOIN schedule_versions sv ON sv.worship_site_id = ws.id AND sv.status = 'current' AND sv.checked_at >= CURRENT_DATE - 365 WHERE ws.parish_id = par.id AND EXISTS (SELECT 1 FROM schedule_rules sr WHERE sr.schedule_version_id = sv.id)))`;
  const parishGroups = await q(`SELECT p.parish, COUNT(DISTINCT p.id)::int AS n, COUNT(DISTINCT p.id) FILTER (WHERE ${verifiedCurrentSqlFor('p')})::int AS vc, COUNT(DISTINCT r.priest_id)::int AS rated, ${PARISH_SCHED} AS sched FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved' WHERE p.status='approved' AND (COALESCE(p.life_status,'') NOT IN ('deceased','retired','laicized','removed','suspended','on_leave','bishop') AND ((p.parish IS DISTINCT FROM 'Retired' AND p.parish IS DISTINCT FROM 'Laicized' AND p.parish IS DISTINCT FROM 'Suspended' AND p.parish IS DISTINCT FROM 'Leave of Absence') OR p.life_status = 'active')) AND p.parish IS NOT NULL AND p.parish <> '' AND p.city IS NOT NULL AND p.city <> '' AND p.state IS NOT NULL AND p.state <> '' GROUP BY p.parish, p.city, p.state`);
  const parishCount = parishGroups.filter((g) => kindOf(g.parish) === 'parish' && ((g.n >= 2 && (g.vc >= 1 || g.rated >= 1)) || g.sched) && (g.n >= 3 || g.rated >= 1)).length;
  // Content gate mirror (Dec 3, 2026): landing pages can also be
  // earned on measured richness — the CONTENT_GATE rule in server.js,
  // extracted from that file above so this recompute uses the site's
  // own constants. A territory qualifying on content but not on the
  // count gates adds its URL to the sitemap.
  const cg = extractLiteral('CONTENT_GATE', 'object');
  const ENR = `(par.address_line IS NOT NULL OR par.website_url IS NOT NULL OR par.phone IS NOT NULL OR par.diocese_finder_url IS NOT NULL)`;
  const SCHED = `EXISTS (SELECT 1 FROM worship_sites ws JOIN schedule_versions sv ON sv.worship_site_id = ws.id AND sv.status = 'current' AND sv.checked_at >= CURRENT_DATE - 365 WHERE ws.parish_id = par.id AND EXISTS (SELECT 1 FROM schedule_rules sr WHERE sr.schedule_version_id = sv.id))`;
  const dioParRows = await q(`SELECT par.diocese_code AS code, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ${ENR})::int AS enriched, COUNT(*) FILTER (WHERE ${SCHED})::int AS scheduled FROM parishes par WHERE par.status='active' AND par.diocese_code IS NOT NULL AND par.diocese_code <> '' GROUP BY par.diocese_code`);
  const dioVcRows = await q(`SELECT diocese_code AS code, COUNT(*)::int AS vc FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${verifiedCurrentSqlFor('')} AND diocese_code IS NOT NULL AND diocese_code <> '' GROUP BY diocese_code`);
  const dioVcMap = new Map(dioVcRows.map((r) => [r.code, r.vc]));
  const numericDioSet = new Set(dios.map((r) => r.diocese_code));
  let extraDio = 0;
  for (const r of dioParRows) {
    if (sectionCodes[r.code]) continue;
    const vc = dioVcMap.get(r.code) || 0;
    if (r.total > 0 && r.enriched / r.total >= cg.enrichedShare && r.scheduled >= cg.dioceseSchedules && vc >= cg.verifiedCurrent && !numericDioSet.has(r.code)) extraDio++;
  }
  const cityParRows = await q(`SELECT par.state, par.city, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE ${ENR})::int AS enriched, COUNT(*) FILTER (WHERE ${SCHED})::int AS scheduled FROM parishes par WHERE par.status='active' AND par.city IS NOT NULL AND par.city <> '' AND par.state IS NOT NULL AND par.state <> '' GROUP BY par.state, par.city`);
  const cityVcRows = await q(`SELECT state, city, COUNT(*)::int AS vc FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${verifiedCurrentSqlFor('')} AND city IS NOT NULL AND city <> '' AND state IS NOT NULL AND state <> '' GROUP BY state, city`);
  const cityVcMap = new Map(cityVcRows.map((r) => [`${r.state}|${String(r.city).toUpperCase()}`, r.vc]));
  const numericCityRows = await q(`SELECT state, city FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND city IS NOT NULL AND city <> '' AND state IS NOT NULL AND state <> '' GROUP BY state, city HAVING COUNT(*) >= 30`);
  const numericCitySet = new Set(numericCityRows.map((r) => `${r.state}|${String(r.city).toUpperCase()}`));
  let extraCities = 0;
  for (const r of cityParRows) {
    const key = `${r.state}|${String(r.city).toUpperCase()}`;
    const vc = cityVcMap.get(key) || 0;
    if (r.total > 0 && r.enriched / r.total >= cg.enrichedShare && r.scheduled >= cg.citySchedules && vc >= cg.verifiedCurrent && !numericCitySet.has(key)) extraCities++;
  }
  const expected = 12 + profiles[0].n + cities[0].n + dioCount + states[0].n + parishCount + extraDio + extraCities;
  // About page: the printed figures must match the Part III.5
  // definitions recomputed from the database (the page rounds with
  // approx() to the nearest 100 for checked/confirmed/resolved/
  // unchecked and prints browse exactly).
  const aboutRows = await q(`SELECT
    COUNT(*) FILTER (WHERE ${ACTIVE_WHERE})::int AS browse,
    COUNT(*) FILTER (WHERE verification_status IS NOT NULL)::int AS checked,
    COUNT(*) FILTER (WHERE ${verifiedCurrentSqlFor('')})::int AS verified_current,
    COUNT(*) FILTER (WHERE verification_status IS NOT NULL AND life_status IS NOT NULL AND life_status <> 'active')::int AS resolved,
    COUNT(*) FILTER (WHERE (${ACTIVE_WHERE}) AND verification_status IS NULL)::int AS unchecked
    FROM priests WHERE status='approved'`);
  const ab = aboutRows[0];
  const { text: aboutHtml } = await fetchText(`${BASE_URL}/about`);
  // Expected fragments follow the About copy as rewritten by the
  // Dec 3, 2026 live-audit fix (exact figures, no "about" rounding):
  // the page prints the full directory total, then the browse count,
  // checked, confirmed, resolved, and unchecked figures in prose.
  // (The previous fragments expected the pre-Dec-3 rounded wording
  // and failed against the corrected page; updated Dec 3, 2026 as
  // part of the remediation phase, and disclosed in its report.)
  const aboutExpect = [
    [`lists ${ab.browse.toLocaleString('en-US')} of them`, 'browse'],
    [`${ab.checked.toLocaleString('en-US')} profiles have been checked`, 'checked'],
    [`${ab.verified_current.toLocaleString('en-US')} of those checks confirmed`, 'verified_current'],
    [`${ab.resolved.toLocaleString('en-US')} checks resolved`, 'resolved'],
    [`${ab.unchecked.toLocaleString('en-US')} have not been checked yet`, 'unchecked'],
  ];
  const aboutMiss = aboutExpect.filter(([frag]) => !aboutHtml.includes(frag)).map(([, k]) => k);
  if (aboutMiss.length) add('live-about-stats', 'critical', `About page does not print the defined figures for: ${aboutMiss.join(', ')} (db: browse ${ab.browse}, checked ${ab.checked}, confirmed ${ab.verified_current}, resolved ${ab.resolved}, unchecked ${ab.unchecked})`);
  else pass('live-about-stats', `About page prints the defined populations (browse ${ab.browse}, checked ${ab.checked}, confirmed ${ab.verified_current}, resolved ${ab.resolved}, unchecked ${ab.unchecked})`);

  if (liveCount !== expected) add('live-sitemap', 'high', `sitemap carries ${liveCount} URLs; the database rules recompute ${expected} (12 static + ${profiles[0].n} profiles + ${cities[0].n} cities + ${dioCount} dioceses + ${states[0].n} states + ${parishCount} parishes + ${extraDio} content-gated dioceses + ${extraCities} content-gated cities)`);
  else pass('live-sitemap', `sitemap count ${liveCount} matches the recomputed composition exactly (including ${extraDio} content-gated diocese and ${extraCities} content-gated city pages)`);
}

(async () => {
  const baselinePath = path.join(ROOT, 'scripts', 'integrity-baseline.json');
  let baseline = { retiredGuardedIds: [], duplicateGroups: [] };
  if (fs.existsSync(baselinePath)) baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  fixtureRatingMath();
  fixturePagination();
  sourceTiebreakers();
  const driver = await initDb();
  if (WRITE_BASELINE) {
    const ret = await q(`SELECT id FROM priests WHERE status='approved' AND parish='Retired' AND verification_status='verified' AND life_status='active' ORDER BY id`);
    const dups = await q(`SELECT name, city, parish FROM priests WHERE status='approved' GROUP BY name, city, parish HAVING COUNT(*)>1 ORDER BY name`);
    const out = { ...baseline, generated: new Date().toISOString().slice(0, 10), retiredGuardedIds: ret.map((r) => r.id), duplicateGroups: dups.map((r) => `${r.name}|${r.city || ''}|${r.parish || ''}`) };
    fs.writeFileSync(baselinePath, JSON.stringify(out, null, 2) + '\n');
    console.log(`baseline rewritten: ${out.retiredGuardedIds.length} guarded ids, ${out.duplicateGroups.length} duplicate groups`);
    process.exit(0);
  }
  const { kindOf } = await dbChecks(baseline);
  if (!NO_LIVE) await liveChecks(kindOf);
  const counts = {};
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
  console.log(`integrity check (${driver}${NO_LIVE ? ', db only' : ', db + live'}) — ${new Date().toISOString()}`);
  for (const f of findings) console.log(`[${f.severity.toUpperCase()}] ${f.check}: ${f.detail}`);
  console.log(`summary: ${JSON.stringify(counts)}`);
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify({ at: new Date().toISOString(), counts, findings }, null, 2) + '\n');
  process.exit(counts.critical ? 1 : 0);
})().catch((e) => { console.error('integrity check failed to run:', e.message); process.exit(2); });
