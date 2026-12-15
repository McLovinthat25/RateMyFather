'use strict';
// RateMyFather — canonical coverage counts (Dec 15, 2026, wave 3).
// SELECT-only. This replaces the ad-hoc wave counting scripts, whose
// US parish predicate excluded user_added rows, so priests added
// through the pending-intake class and then verified in named US
// parishes raised verified-current but not the parish numerator
// (8,176 after wave 2 was understated by every such priest).
// Definitions live in lib/verification-facts.js (verifiedCurrentSqlFor
// and usParishCoverage) and are not restated here: verified-current
// approved records, effective location type 'parish', US state
// (50/DC/PR/GU/VI/AS/MP), regardless of intake class; office,
// bare-diocese, seminary, healthcare, chaplaincy and house types,
// non-US or missing state, and non-active rows never count. Records,
// not persons. Always report the denominator by its label.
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
      count(*) FILTER (WHERE status='approved' AND life_status='active')::int AS active,
      count(*) FILTER (WHERE status='pending')::int AS pending
    FROM priests p`);
  const rows = await query(`SELECT parish, state, assignment_location_type, user_added, status, life_status
    FROM priests p WHERE status='approved' AND ${vc}`);
  const cov = vf.usParishCoverage(rows);
  const out = {
    read_at: new Date().toISOString(),
    ...a,
    us_parish: cov.usParish,
    states_dc_parish: cov.statesDcParish,
    us_parish_user_added: cov.usParishUserAdded,
    // Reconciliation only, never the headline: the superseded wave
    // predicate that excluded the intake class.
    us_parish_superseded_excluding_user_added: cov.usParish - cov.usParishUserAdded,
    denominator: cov.denominator,
    denominator_label: cov.denominatorLabel,
    us_parish_pct: cov.usParishPct,
    predicate: "approved AND lib verifiedCurrentSqlFor('p'); US parish = lib usParishCoverage (effective type 'parish', state in 50/DC/PR/GU/VI/AS/MP, regardless of user_added)",
  };
  out.queue = (await query(`SELECT count(*)::int AS n FROM verification_staging
    WHERE published=FALSE AND review_status='pending'
      AND (decision<>'not_found' OR COALESCE(flags,'') ILIKE '%human_review%')`))[0].n;
  console.log(JSON.stringify(out, null, 2));
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + '\n');
  process.exit(0);
})().catch((e) => { console.error('coverage-counts error:', e.message); process.exit(2); });
