// RateMyFather — rating calculation checks (Stage 4 audit, Dec 3, 2026).
// Read-only. Proves, against the live database AND the rendered live
// site, that everywhere an "overall" score is computed or displayed:
//   1. overall = (homily + likability) / 2          (pace excluded)
//   2. ranking shrinkage is (n*avg + 3*C) / (n + 3), C = the global
//      mean of the same measure over approved reviews, applied in the
//      same order on the homepage and browse "highest rated"
//   3. church beauty never enters the priest score (it is checked as
//      its own average with its own count, and is absent from the
//      profile's structured data)
// Display rounding is the site's own: fmtAvg = round to 1 decimal;
// the JSON-LD aggregateRating carries overall rounded to 2 decimals.
//
// Usage:
//   NODE_PATH=<dir with @neondatabase/serverless> node scripts/calculation-checks.js
// Exit code 1 if any check fails.
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const BASE = 'https://ratemyfather.com';
const PRIOR = 3; // RANK_PRIOR_WEIGHT in server.js

function loadEnv() {
  try {
    const txt = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8');
    for (const line of txt.split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch (e) { /* env may already be set */ }
}
async function makeQuery() {
  loadEnv();
  const raw = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!raw) throw new Error('no DATABASE_URL available');
  try {
    const { neon } = require('@neondatabase/serverless');
    const u = new URL(raw); u.searchParams.delete('channel_binding');
    const sql = neon(u.toString());
    return (text, params = []) => sql.query(text, params);
  } catch (e) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
    return async (text, params = []) => (await pool.query(text, params)).rows;
  }
}
const fmtAvg = (v) => (v == null ? null : (Math.round(Number(v) * 10) / 10).toFixed(1));
const shrunk = (n, avg, C) => (n * Number(avg) + PRIOR * C) / (n + PRIOR);

const failures = [];
const notes = [];
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(`${name}: ${detail || ''}`);
}
async function fetchText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'rmf-calculation-checks' } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.text();
}

(async () => {
  const q = await makeQuery();
  const means = (await q(`SELECT AVG(pace) pace, AVG(homily) homily, AVG(likability) likability FROM reviews WHERE status='approved'`))[0];
  const C = { pace: Number(means.pace), homily: Number(means.homily), likability: Number(means.likability) };
  C.overall = (C.homily + C.likability) / 2;
  console.log(`Global means (approved reviews): pace=${C.pace} homily=${C.homily} likability=${C.likability} overall C=${C.overall}`);

  const rated = await q(`SELECT priest_id, COUNT(*)::int n, AVG(pace) pace, AVG(homily) homily,
      AVG(likability) likability, AVG(church_beauty) cb, COUNT(church_beauty)::int cbn
    FROM reviews WHERE status='approved' GROUP BY priest_id ORDER BY priest_id`);
  console.log(`Rated priests: ${rated.length}`);
  const byId = new Map(rated.map((r) => [r.priest_id, r]));
  const expectedOverall = (r) => (Number(r.homily) + Number(r.likability)) / 2;
  const expectedRank = (r) => shrunk(r.n, expectedOverall(r), C.overall);

  // --- Live profile pages: headline overall, category bars, counts,
  //     church beauty box, JSON-LD aggregateRating -------------------
  let profileChecked = 0;
  for (const r of rated) {
    const html = await fetchText(`${BASE}/priest/${r.priest_id}`);
    const text = html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const head = text.match(/Ratings\s+([\d.]+)\s+out of 5/);
    check(`profile ${r.priest_id} headline overall`, !!head && head[1] === fmtAvg(expectedOverall(r)),
      `displayed=${head && head[1]} expected=${fmtAvg(expectedOverall(r))} (pace-inclusive would be ${fmtAvg((Number(r.pace) + Number(r.homily) + Number(r.likability)) / 3)})`);
    const bars = {};
    for (const [label, key] of [['Pace of Mass', 'pace'], ['Homily', 'homily'], ['Likability', 'likability']]) {
      const m = text.match(new RegExp(label + '\\s+([\\d.]+)'));
      bars[key] = m && m[1];
    }
    check(`profile ${r.priest_id} category bars`, bars.pace === fmtAvg(r.pace) && bars.homily === fmtAvg(r.homily) && bars.likability === fmtAvg(r.likability),
      JSON.stringify(bars));
    const cnt = text.match(new RegExp(`Based on ${r.n} review`));
    check(`profile ${r.priest_id} review count`, !!cnt, '');
    if (r.cbn) {
      const cbm = text.match(/([\d.]+)\s+out of 5\s+for church beauty, from (\d+) review/);
      check(`profile ${r.priest_id} church beauty separate`, !!cbm && cbm[1] === fmtAvg(r.cb) && Number(cbm[2]) === r.cbn,
        `displayed=${cbm && cbm[0]} expected=${fmtAvg(r.cb)} from ${r.cbn}`);
    }
    const ld = html.match(/application\/ld\+json">([\s\S]*?)<\/script>/);
    if (ld) {
      const data = JSON.parse(ld[1]);
      const person = (Array.isArray(data) ? data : [data]).find((d) => d['@type'] === 'Person');
      const agg = person && person.aggregateRating;
      check(`profile ${r.priest_id} JSON-LD aggregateRating`, !!agg && agg.ratingValue === Number(expectedOverall(r).toFixed(2)) && agg.reviewCount === r.n,
        `ld=${JSON.stringify(agg)} expected=${expectedOverall(r).toFixed(2)}/${r.n}`);
      check(`profile ${r.priest_id} JSON-LD has no church beauty`, !!person && !/beauty/i.test(JSON.stringify(person)), '');
    }
    profileChecked++;
  }
  notes.push(`profiles checked live: ${profileChecked}`);

  // --- Homepage highest rated: order must equal shrunk ranking -----
  const home = await fetchText(`${BASE}/`);
  const homeIds = [...home.matchAll(/href="\/priest\/(\d+)"/g)].map((m) => Number(m[1]));
  const seen = [];
  for (const id of homeIds) if (byId.has(id) && !seen.includes(id)) seen.push(id);
  const ranks = seen.map((id) => expectedRank(byId.get(id)));
  const ordered = ranks.every((v, i) => i === 0 || ranks[i - 1] >= v - 1e-9);
  check('homepage highest-rated order = shrunk order', ordered && seen.length >= 3,
    `ids=${seen.join(',')} shrunk=${ranks.map((v) => v.toFixed(4)).join(',')}`);
  const topExpected = [...rated].sort((a, b) => expectedRank(b) - expectedRank(a) || b.n - a.n || a.priest_id - b.priest_id).slice(0, seen.length).map((r) => r.priest_id);
  check('homepage highest-rated set = DB top by shrunk score', JSON.stringify(seen) === JSON.stringify(topExpected),
    `live=${seen.join(',')} expected=${topExpected.join(',')}`);

  // --- Browse highest rated (default sort for filter views is
  //     shrunk per category; the unfiltered "top" ordering uses the
  //     overall rank_score). Check the first page is non-increasing
  //     in shrunk overall for the cards that carry scores. ----------
  const browse = await fetchText(`${BASE}/browse?sort=top`);
  const bIds = [...new Set([...browse.matchAll(/href="\/priest\/(\d+)"/g)].map((m) => Number(m[1])))].filter((id) => byId.has(id));
  const bRanks = bIds.map((id) => expectedRank(byId.get(id)));
  check('browse sort=top first page non-increasing shrunk overall',
    bRanks.every((v, i) => i === 0 || bRanks[i - 1] >= v - 1e-9),
    `ids=${bIds.slice(0, 10).join(',')} shrunk=${bRanks.slice(0, 10).map((v) => v.toFixed(3)).join(',')}`);

  console.log(notes.join('\n'));
  if (failures.length) { console.log(`\n${failures.length} FAILURE(S)`); process.exit(1); }
  console.log('\nAll calculation checks passed.');
})().catch((e) => { console.error(e); process.exit(2); });
