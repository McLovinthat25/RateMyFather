'use strict';
// D-7 (Dec 11): deterministic 500-profile duplicate sample, READ-ONLY.
// Samples approved priests by a stable hash of id (same sample every
// run), then lists, for each sampled priest, other approved priests
// in the same diocese whose surname is identical or one edit away.
// It classifies nothing by itself: proven-same / proven-different
// needs the evidence rules in scripts/duplicate-candidates.js and a
// human read. Never merges, never writes.
// Usage: DATABASE_URL=... node scripts/duplicate-sample.js > sample.json
const { Pool } = require('pg');
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL required (read-only credentials preferred)'); process.exit(2); }
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const surname = (n) => String(n || '').split(',')[0].trim().toLowerCase();
function lev1(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
(async () => {
  const sample = (await pool.query(
    `SELECT id, name, parish, city, state, diocese_code, ordination_year, life_status
     FROM priests WHERE status='approved'
     ORDER BY md5(id::text || 'rmf-d7-sample') LIMIT 500`)).rows;
  const out = [];
  for (const p of sample) {
    const peers = p.diocese_code ? (await pool.query(
      `SELECT id, name, parish, city, state, diocese_code, ordination_year, life_status
       FROM priests WHERE status='approved' AND diocese_code=$1 AND id <> $2`, [p.diocese_code, p.id])).rows : [];
    const near = peers.filter((q) => lev1(surname(p.name), surname(q.name)));
    if (near.length) out.push({ sampled: p, nearSurnameSameDiocese: near });
  }
  console.log(JSON.stringify({ sampled: sample.length, withNearSurnamePeer: out.length, note: 'Candidates only. Classify with duplicate-candidates evidence rules before claiming a duplicate rate.', out }, null, 2));
  await pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
