// RateMyFather — parish entity derivation (Mass schedules proposal,
// Phase 0, Dec 3, 2026).
//
// Builds and maintains the `parishes` and `worship_sites` tables
// (migration 015) from the priest directory, and links priest rows to
// their parish entity through priests.parish_id. This script is the
// ONLY writer of parish identity data in Phase 0.
//
// What it does:
//   1. Groups priest rows on their stored (parish, city, state)
//      triple — the same grouping the parish pages have always used —
//      and normalizes each group to a match_key (trimmed, case-folded)
//      so case-variant spellings of one parish resolve to one entity.
//   2. Classifies each group with the site's own assignmentKind
//      classifier, extracted from server.js at run time so the two
//      can never drift. Only groups classified 'parish' become
//      parishes; sections, orders, offices, schools, hospitals, and
//      chaplaincies are not parishes and get no entity.
//   3. Upserts one parish per match_key (canonical name/city/state =
//      the stored form carried by the most priest rows) and one
//      primary worship site per parish.
//   4. Applies the enrichment file (scripts/parish-enrichment.json):
//      identity data read by hand from official diocesan sources.
//      Enrichment only ever fills fields; a re-run without an entry
//      never clears a field an earlier entry set.
//   5. Sets priests.parish_id for every priest in a parish group.
//      No other priest column is read for writing and none is changed.
//
// Idempotent: re-running converges to the same state. --dry-run
// reports what would change without writing.
//
// Usage:
//   NODE_PATH=<dir with @neondatabase/serverless> node scripts/derive-parishes.js [--dry-run]
//   (On the server the pg driver, a declared dependency, is used.)
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DRY = process.argv.includes('--dry-run');
const CHECKED_DATE = '2026-12-03';

// States lying entirely inside one IANA time zone. Split states
// (FL, TX, IN, KY, TN, the plains and mountain splits, AK, MI, NV,
// OR, ID, ND, SD, NE, KS) are deliberately absent: their worship
// sites keep a NULL timezone until a later phase resolves them.
const STATE_TZ = {
  AL: 'America/Chicago', AR: 'America/Chicago', AZ: 'America/Phoenix',
  CA: 'America/Los_Angeles', CO: 'America/Denver', CT: 'America/New_York',
  DC: 'America/New_York', DE: 'America/New_York', GA: 'America/New_York',
  HI: 'Pacific/Honolulu', IA: 'America/Chicago', IL: 'America/Chicago',
  LA: 'America/Chicago', MA: 'America/New_York', MD: 'America/New_York',
  ME: 'America/New_York', MN: 'America/Chicago', MO: 'America/Chicago',
  MS: 'America/Chicago', MT: 'America/Denver', NC: 'America/New_York',
  NH: 'America/New_York', NJ: 'America/New_York', NM: 'America/Denver',
  NY: 'America/New_York', OH: 'America/New_York', OK: 'America/Chicago',
  PA: 'America/New_York', RI: 'America/New_York', SC: 'America/New_York',
  UT: 'America/Denver', VA: 'America/New_York', VT: 'America/New_York',
  WA: 'America/Los_Angeles', WI: 'America/Chicago', WV: 'America/New_York',
  WY: 'America/Denver',
  PR: 'America/Puerto_Rico', GU: 'Pacific/Guam', VI: 'America/St_Thomas',
  AS: 'Pacific/Pago_Pago', MP: 'Pacific/Saipan',
};

// ---------- database access (same pattern as integrity-check.js) ----------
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

// ---------- the site's own classifier, extracted from server.js ----------
function extractLiteral(name, kind) {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  let m;
  if (kind === 'object') m = src.match(new RegExp('const ' + name + ' = (\\{[\\s\\S]*?\\});'));
  else if (kind === 'set') m = src.match(new RegExp('const ' + name + ' = new Set\\((\\[[\\s\\S]*?\\])\\);'));
  if (!m) throw new Error('could not extract ' + name + ' from server.js');
  return Function('"use strict"; return (' + m[1] + ');')();
}
const KIND_PATTERNS = extractLiteral('KIND_PATTERNS', 'object');
const SECTION_PARISH_LABELS = new Set(extractLiteral('SECTION_PARISH_LABELS', 'set'));
const KIND_RES = Object.fromEntries(Object.entries(KIND_PATTERNS).map(([k, v]) => [k, new RegExp(v, 'i')]));
function assignmentKind(p) {
  const raw = String((p && p.parish) || '').trim();
  if (!raw) return 'none';
  if (SECTION_PARISH_LABELS.has(raw)) return 'section';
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

const normPart = (s) => String(s || '').trim().toLowerCase();
const matchKey = (parish, city, state) =>
  normPart(parish) + '|' + normPart(city) + '|' + String(state || '').trim().toUpperCase();

async function main() {
  const driver = await initDb();
  console.log(`derive-parishes (${driver})${DRY ? ' — DRY RUN' : ''}`);

  // All priest rows carrying a full place triple, with their group.
  const priests = await q(
    `SELECT id, parish, city, state, diocese_code FROM priests
     WHERE parish IS NOT NULL AND parish <> '' AND city IS NOT NULL AND city <> '' AND state IS NOT NULL AND state <> ''`);
  const noTriple = (await q(
    `SELECT COUNT(*)::int AS n FROM priests WHERE parish IS NULL OR parish = '' OR city IS NULL OR city = '' OR state IS NULL OR state = ''`))[0].n;

  // Group raw triples by normalized match_key.
  const byKey = new Map();
  for (const p of priests) {
    const k = matchKey(p.parish, p.city, p.state);
    if (!byKey.has(k)) byKey.set(k, { variants: new Map(), priestIds: [], codes: new Map() });
    const g = byKey.get(k);
    const vk = p.parish + '\u0000' + p.city + '\u0000' + p.state;
    if (!g.variants.has(vk)) g.variants.set(vk, { parish: p.parish, city: p.city, state: p.state, n: 0 });
    g.variants.get(vk).n++;
    g.priestIds.push(p.id);
    if (p.diocese_code) g.codes.set(p.diocese_code, (g.codes.get(p.diocese_code) || 0) + 1);
  }

  const kindCounts = {};
  const entities = [];
  let ambiguousCode = 0;
  for (const [k, g] of byKey) {
    const variants = [...g.variants.values()].sort((a, b) => b.n - a.n || a.parish.localeCompare(b.parish));
    const canon = variants[0];
    const kind = assignmentKind({ parish: canon.parish });
    kindCounts[kind] = (kindCounts[kind] || 0) + 1;
    if (kind !== 'parish') continue;
    // Modal diocese code; a tie is reported and resolved alphabetically
    // only so the run is deterministic — the count is in the report.
    const codes = [...g.codes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (codes.length > 1 && codes[0][1] === codes[1][1]) ambiguousCode++;
    entities.push({
      match_key: k, name: canon.parish, city: canon.city, state: canon.state,
      diocese_code: codes.length ? codes[0][0] : null,
      priestIds: g.priestIds, variantCount: variants.length,
    });
  }
  console.log(`groups (normalized): ${byKey.size}; by kind: ${JSON.stringify(kindCounts)}`);
  console.log(`parish entities: ${entities.length}; case-variant merges: ${entities.filter(e => e.variantCount > 1).length}; modal-code ties: ${ambiguousCode}`);

  // Enrichment, keyed by the same match_key.
  const enrichDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'parish-enrichment.json'), 'utf8'));
  const enrich = new Map();
  for (const e of enrichDoc.entries) enrich.set(matchKey(e.parish, e.city, e.state), e);
  const enrichMatched = new Set();

  let created = 0, updated = 0, sitesCreated = 0, sitesUpdated = 0, enrichedCount = 0;
  const idByKey = new Map();
  for (const ent of entities) {
    const e = enrich.get(ent.match_key);
    if (e) { enrichMatched.add(ent.match_key); enrichedCount++; }
    const srcLabel = e
      ? (e.finder_only ? 'Diocese of Erie parish directory listing (eriercd.org)' : 'Diocese of Erie parish directory (eriercd.org)')
      : 'Derived from the 2017 directory listings on this site';
    const srcUrl = e ? enrichDoc.directory_url : null;
    if (DRY) { idByKey.set(ent.match_key, null); continue; }
    const rows = await q(
      `INSERT INTO parishes (name, city, state, diocese_code, match_key, address_line, website_url, phone, zip, diocese_finder_url, identity_source, identity_source_url, identity_checked_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (match_key) DO UPDATE SET
         name = EXCLUDED.name, city = EXCLUDED.city, state = EXCLUDED.state,
         diocese_code = EXCLUDED.diocese_code,
         address_line = COALESCE(EXCLUDED.address_line, parishes.address_line),
         website_url = COALESCE(EXCLUDED.website_url, parishes.website_url),
         phone = COALESCE(EXCLUDED.phone, parishes.phone),
         zip = COALESCE(EXCLUDED.zip, parishes.zip),
         diocese_finder_url = COALESCE(EXCLUDED.diocese_finder_url, parishes.diocese_finder_url),
         identity_source = CASE WHEN EXCLUDED.identity_source_url IS NOT NULL THEN EXCLUDED.identity_source ELSE parishes.identity_source END,
         identity_source_url = COALESCE(EXCLUDED.identity_source_url, parishes.identity_source_url),
         identity_checked_at = COALESCE(EXCLUDED.identity_checked_at, parishes.identity_checked_at),
         updated_at = NOW()
       RETURNING id, (xmax = 0) AS inserted`,
      [ent.name, ent.city, ent.state, ent.diocese_code, ent.match_key,
       e ? e.address_line : null, e ? e.website_url : null, e ? e.phone : null, e ? e.zip : null,
       e ? e.diocese_finder_url : null, srcLabel, srcUrl, e ? CHECKED_DATE : null]);
    const row = rows[0];
    idByKey.set(ent.match_key, row.id);
    if (row.inserted) created++; else updated++;

    // One primary worship site per parish.
    const tz = STATE_TZ[ent.state] || null;
    const siteRows = await q(
      `INSERT INTO worship_sites (parish_id, name, address_line, city, state, zip, timezone, is_primary)
       SELECT $1,$2,$3,$4,$5,$6,$7,TRUE
       WHERE NOT EXISTS (SELECT 1 FROM worship_sites WHERE parish_id = $1 AND is_primary)`,
      [row.id, ent.name, e ? e.address_line : null, ent.city, ent.state, e ? e.zip : null, tz]);
    if (siteRows.length) sitesCreated++;
    else {
      await q(
        `UPDATE worship_sites SET
           address_line = COALESCE($2, address_line), zip = COALESCE($3, zip),
           timezone = COALESCE(timezone, $4), updated_at = NOW()
         WHERE parish_id = $1 AND is_primary`,
        [row.id, e ? e.address_line : null, e ? e.zip : null, tz]);
      sitesUpdated++;
    }
  }
  console.log(`parishes: ${created} inserted, ${updated} updated; worship sites: ${sitesCreated} inserted, ${sitesUpdated} updated; enriched: ${enrichedCount}`);
  const unmatchedEnrich = [...enrich.keys()].filter((k) => !enrichMatched.has(k));
  if (unmatchedEnrich.length) console.log('WARNING unmatched enrichment keys:', unmatchedEnrich);

  // Link priests. Done per entity in one UPDATE over its priest ids,
  // chunked; only rows whose parish_id differs are touched.
  let linked = 0;
  if (!DRY) {
    for (const ent of entities) {
      const pid = idByKey.get(ent.match_key);
      const ids = ent.priestIds;
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const r = await q(
          `UPDATE priests SET parish_id = $1 WHERE id = ANY($2::int[]) AND parish_id IS DISTINCT FROM $1 RETURNING id`,
          [pid, chunk]);
        linked += r.length;
      }
    }
  } else {
    linked = entities.reduce((a, e) => a + e.priestIds.length, 0);
  }
  console.log(`priests linked (rows changed${DRY ? ', would be' : ''}): ${linked}`);

  const totals = await q(
    `SELECT (SELECT COUNT(*)::int FROM parishes) AS parishes,
            (SELECT COUNT(*)::int FROM worship_sites) AS sites,
            (SELECT COUNT(*)::int FROM priests WHERE parish_id IS NOT NULL) AS priests_linked,
            (SELECT COUNT(*)::int FROM priests) AS priests_total,
            (SELECT COUNT(*)::int FROM parishes WHERE website_url IS NOT NULL) AS with_website,
            (SELECT COUNT(*)::int FROM parishes WHERE address_line IS NOT NULL) AS with_address,
            (SELECT COUNT(*)::int FROM parishes WHERE diocese_finder_url IS NOT NULL) AS with_finder`);
  console.log('totals:', JSON.stringify(totals[0]), `; priests without a full place triple: ${noTriple}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
