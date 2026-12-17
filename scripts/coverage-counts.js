'use strict';
// RateMyFather — canonical coverage counts (Dec 15, 2026, wave 3).
// SELECT-only. This replaces the ad-hoc wave counting scripts, whose
// US parish predicate excluded user_added rows, so priests added
// through the pending-intake class and then verified in named US
// parishes raised verified-current but not the parish numerator
// (8,176 after wave 2 was understated by every such priest).
// Definitions live in lib/verification-facts.js (verifiedCurrentSqlFor,
// currentUsParishSqlFor, usParishCoverage, populationCells) and are
// not restated here. The headline is current verified US parish
// priests; every other approved record is emitted in its own
// population cell, and the cells sum to approved. The SQL primary
// count is asserted equal to the JS coverage numerator on the same
// read, so the public headline and this counter cannot diverge.
// Records, not persons. Always report the denominator by its label.
//
// Usage: node scripts/coverage-counts.js [out.json]
// DATABASE_URL_UNPOOLED (or DATABASE_URL) must be in the environment
// or in ../.env.local relative to this repo. No value is printed.

const fs = require('fs');
const path = require('path');
const vf = require('../lib/verification-facts');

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

async function makeQuery() {
  const raw = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!raw) throw new Error('no DATABASE_URL / DATABASE_URL_UNPOOLED available');
  try {
    const u = new URL(raw);
    u.searchParams.delete('channel_binding');
    const { neon } = require('@neondatabase/serverless');
    const sql = neon(u.toString());
    return async (text) => sql.query(text);
  } catch {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: raw, max: 2 });
    return async (text) => (await pool.query(text)).rows;
  }
}

(async () => {
  loadEnv();
  const query = await makeQuery();
  const vc = vf.verifiedCurrentSqlFor('p');
  const [a] = await query(`SELECT
      count(*) FILTER (WHERE status='approved')::int AS approved,
      count(*) FILTER (WHERE status='approved' AND ${vc})::int AS verified_current,
      count(*) FILTER (WHERE status='approved' AND life_status='active')::int AS active_all_types,
      count(*) FILTER (WHERE status='pending')::int AS pending
    FROM priests p`);
  const rows = await query(`SELECT parish, state, assignment_location_type, user_added, status, life_status,
      ${vc} AS vc, ${vf.currentUsParishSqlFor('p')} AS primary_sql
    FROM priests p WHERE status='approved'`);
  const cov = vf.usParishCoverage(rows.filter((r) => r.vc));
  const pop = vf.populationCells(rows);
  const sqlPrimary = rows.filter((r) => r.primary_sql).length;
  if (sqlPrimary !== cov.usParish) throw new Error(`SQL primary ${sqlPrimary} != JS usParishCoverage ${cov.usParish}`);
  if (pop.sum !== a.approved) throw new Error(`population cells sum ${pop.sum} != approved ${a.approved}`);
  const territories = rows.filter((r) => r.primary_sql
    && ['PR', 'GU', 'VI', 'AS', 'MP'].includes(String(r.state || '').trim().toUpperCase())).length;
  const out = {
    read_at: new Date().toISOString(),
    primary_current_us_parish: cov.usParish,
    denominator: cov.denominator,
    denominator_label: cov.denominatorLabel,
    primary_pct: cov.usParishPct,
    states_dc_parish: cov.statesDcParish,
    territories_parish: territories,
    us_parish_user_added: cov.usParishUserAdded,
    cells: pop.counts,
    cells_sum: pop.sum,
    verified_current_all: a.verified_current,
    approved_all_records: a.approved,
    active_all_types: a.active_all_types,
    pending: a.pending,
    // Aliases for wave logs that parse the old keys; same numbers.
    approved: a.approved,
    verified_current: a.verified_current,
    active: a.active_all_types,
    us_parish: cov.usParish,
    us_parish_pct: cov.usParishPct,
    // Reconciliation only, never the headline: the superseded wave
    // predicate that excluded the intake class.
    us_parish_superseded_excluding_user_added: cov.usParish - cov.usParishUserAdded,
    sql_primary_equals_js_coverage: true,
    predicate: "approved AND lib currentUsParishSqlFor('p') = verifiedCurrentSqlFor('p') AND US state (50/DC/PR/GU/VI/AS/MP) AND effective type 'parish' (assignment_location_type || locationTypeOf(parish)), regardless of user_added; cells are lib populationCells over approved rows with a vc boolean",
  };
  out.queue = (await query(`SELECT count(*)::int AS n FROM verification_staging
    WHERE published=FALSE AND review_status='pending'
      AND (decision<>'not_found' OR COALESCE(flags,'') ILIKE '%human_review%')`))[0].n;
  console.log(JSON.stringify(out, null, 2));
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + '\n');
  process.exit(0);
})().catch((e) => { console.error('coverage-counts error:', e.message); process.exit(2); });
