// RateMyFather — canonical statistics consistency check (Dec 6, 2026
// audit, Phase 2A). The audit found the site's public numbers were
// produced by several independent code paths plus one hardcoded
// string, and that outside readers could find different totals on
// different pages (55 vs 59 Erie schedule parishes; 50 vs 51 reviews;
// 10,558 vs a stale internal 10,571). The definitions are now:
//
//   approved reviews   = reviews WHERE status='approved'
//   verified current   = lib verifiedCurrentSqlFor (active, verified,
//                        typed assignment place, vf_assignment_current,
//                        evidence current within 12 months), matching
//                        the About page's mutually exclusive buckets
//                        (P1-10, Batch 2); the five About bucket rows
//                        must also sum exactly to the printed total
//   primary            = lib currentUsParishSqlFor: verified current
//                        at a US parish. Browse opens on it, and the
//                        About population cells lead with it and sum
//                        to the full-directory total
//   Erie schedules     = parishes in diocese E with a live schedule
//                        (PARISH_LIVE_SCHEDULE_SQL in server.js:
//                        current version, >= 1 rule, checked <= 365d)
//
// This script recomputes those three numbers from the database and
// compares them with the numbers the LIVE pages print. Any mismatch
// fails the run (exit 1). Read-only toward the database; it only
// GETs public pages.
//
// Usage: node scripts/stats-consistency.js [--base https://ratemyfather.com]
// DATABASE_URL_UNPOOLED (or DATABASE_URL) must be in the environment
// or in ../.env.local relative to this repo.

const fs = require('fs');
const path = require('path');
const { verifiedCurrentSqlFor, currentUsParishSqlFor } = require('../lib/verification-facts');

function loadEnv() {
  if (process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL) return;
  try {
    const txt = fs.readFileSync(path.join(__dirname, '..', '.env.local'), 'utf8');
    for (const line of txt.split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) process.env[m[1]] = m[2].trim().replace(/^"|"$/g, '');
    }
  } catch { /* env may be provided by the caller */ }
}

async function makeSql() {
  const raw = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!raw) throw new Error('no DATABASE_URL / DATABASE_URL_UNPOOLED available');
  try {
    const u = new URL(raw);
    u.searchParams.delete('channel_binding');
    const { neon } = require('@neondatabase/serverless');
    return neon(u.toString());
  } catch {
    // Fall back to pg (the repo's own driver), same adapter shape the
    // integrity battery uses: an object whose .query returns rows.
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: raw, max: 2 });
    return { query: async (text) => (await pool.query(text)).rows };
  }
}

const base = (process.argv.find((a) => a.startsWith('--base=')) || '--base=https://ratemyfather.com').slice(7);

async function getText(url) {
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.text();
}

function findNum(html, re, label, failures) {
  const m = html.match(re);
  if (!m) { failures.push(`${label}: pattern not found (${re})`); return null; }
  return parseInt(m[1].replace(/,/g, ''), 10);
}

(async () => {
  loadEnv();
  const sql = await makeSql();
  const failures = [];

  const [rev] = await sql.query(`SELECT COUNT(*)::int AS n FROM reviews WHERE status='approved'`);
  const [vc] = await sql.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${verifiedCurrentSqlFor('')}`);
  const [primary] = await sql.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${currentUsParishSqlFor('')}`);
  const [erie] = await sql.query(`
    SELECT COUNT(*)::int AS n FROM parishes par
    WHERE par.status='active' AND par.diocese_code='E'
      AND EXISTS (SELECT 1 FROM worship_sites ws
                  JOIN schedule_versions sv ON sv.worship_site_id = ws.id
                    AND sv.status='current' AND sv.checked_at >= CURRENT_DATE - 365
                  WHERE ws.parish_id = par.id
                    AND EXISTS (SELECT 1 FROM schedule_rules sr WHERE sr.schedule_version_id = sv.id))`);
  const canon = { reviews: rev.n, verified: vc.n, primary: primary.n, erieSchedules: erie.n };
  console.log('canonical (from DB):', JSON.stringify(canon));

  const home = await getText(base + '/');
  const homeErie = findNum(home, /published Mass times for ([\d,]+) parishes/, 'homepage Erie schedules', failures);
  if (homeErie !== null && homeErie !== canon.erieSchedules) failures.push(`homepage Erie schedules: page ${homeErie} != DB ${canon.erieSchedules}`);
  const homeRev = findNum(home, /only ([\d,]+) approved reviews in the whole directory/, 'homepage review total', failures);
  if (homeRev !== null && homeRev !== canon.reviews) failures.push(`homepage reviews: page ${homeRev} != DB ${canon.reviews}`);

  const dio = await getText(base + '/diocese/e');
  const dioErie = findNum(dio, /publish their weekly Mass times here: ([\d,]+) of them/, 'diocese Erie schedules', failures);
  if (dioErie !== null && dioErie !== canon.erieSchedules) failures.push(`diocese Erie schedules: page ${dioErie} != DB ${canon.erieSchedules}`);

  const about = await getText(base + '/about');
  const aboutVc = findNum(about, /([\d,]+) of those checks confirmed the priest in his current assignment/, 'about verified current', failures);
  if (aboutVc !== null && aboutVc !== canon.verified) failures.push(`about verified current: page ${aboutVc} != DB ${canon.verified}`);
  const aboutRev = findNum(about, /published ([\d,]+) approved reviews/, 'about review total', failures);
  if (aboutRev !== null && aboutRev !== canon.reviews) failures.push(`about reviews: page ${aboutRev} != DB ${canon.reviews}`);
  // About bucket table (P1-10): five mutually exclusive rows, read
  // from their data attributes, must sum to the printed total.
  const bucketRows = [...about.matchAll(/data-bucket="([a-z_]+)" data-count="(\d+)"/g)]
    .map((m) => ({ key: m[1], count: parseInt(m[2], 10) }));
  const bucketTotal = bucketRows.find((b) => b.key === 'total');
  const bucketSum = bucketRows.filter((b) => b.key !== 'total').reduce((a, b) => a + b.count, 0);
  if (bucketRows.length !== 6 || !bucketTotal) failures.push(`about buckets: expected 5 bucket rows + total, found ${bucketRows.length} row(s)`);
  else if (bucketSum !== bucketTotal.count) failures.push(`about buckets: rows sum ${bucketSum} != total ${bucketTotal.count}`);

  // About population cells: main cell is the primary, rows sum to total.
  const cellRows = [...about.matchAll(/data-cell="([a-z_]+)" data-count="(\d+)"/g)]
    .map((m) => ({ key: m[1], count: parseInt(m[2], 10) }));
  const cellTotal = cellRows.find((b) => b.key === 'total');
  const cellMain = cellRows.find((b) => b.key === 'main_verified_current_us_parish');
  const cellSum = cellRows.filter((b) => b.key !== 'total').reduce((a, b) => a + b.count, 0);
  if (cellRows.length !== 9 || !cellTotal || !cellMain) failures.push(`about population cells: expected 8 cells + total, found ${cellRows.length} row(s)`);
  else {
    if (cellSum !== cellTotal.count) failures.push(`about population cells: rows sum ${cellSum} != total ${cellTotal.count}`);
    if (cellMain.count !== canon.primary) failures.push(`about primary cell ${cellMain.count} != DB primary ${canon.primary}`);
  }

  const browse = await getText(base + '/browse');
  const browsePrimary = findNum(browse, /of ([\d,]+) current US parish priests/, 'browse primary', failures);
  if (browsePrimary !== null && browsePrimary !== canon.primary) failures.push(`browse primary ${browsePrimary} != DB primary ${canon.primary}`);

  const mod = await getText(base + '/moderation');
  const modPub = findNum(mod, /Reviews published: ([\d,]+)/, 'moderation published', failures);
  if (modPub !== null && modPub !== canon.reviews) failures.push(`moderation published: page ${modPub} != DB ${canon.reviews}`);

  if (failures.length) {
    console.error('STATS CONSISTENCY: FAIL');
    for (const f of failures) console.error(' -', f);
    process.exit(1);
  }
  console.log('STATS CONSISTENCY: PASS — homepage, diocese, about and moderation all print the canonical numbers.');
})().catch((e) => { console.error('stats-consistency error:', e.message); process.exit(2); });
