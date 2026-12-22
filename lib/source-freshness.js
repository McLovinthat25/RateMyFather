'use strict';
// Round 8 I-8 (Dec 22, 2026): nothing kept the data fresh. This is
// the mechanism, in code: every official source URL a current
// assignment fact rests on is registered in diocesan_sources, fetched
// read-only at least every 90 days, and every source falls due again
// each August for the full post-appointment-season re-check. Each
// attempt writes source_fetch_log, so the run log shows a fetch (or a
// named failure) for every source inside the window.
//
// Fallback, stated plainly: a fetch failure never refreshes a date.
// It backs off (1, 3, then 7 days), counts consecutive failures, and
// after three the source is flagged needs_recheck. A changed content
// hash also flags needs_recheck: the priests resting on that source
// are the re-verification queue, oldest first. The badge itself needs
// no job to drop: isVerifiedCurrent already requires evidence inside
// 12 months, so a source nobody can re-confirm ages into the neutral
// "Assignment confirmed as of" label by itself.
//
// Politeness: bounded batches, one fetch per host per pass, a delay
// between fetches, a descriptive user agent, no contact with any
// parish or diocese beyond reading the public page already cited.
const crypto = require('crypto');
const { nextSourceDue, addDays } = require('./data-quality');

const MAX_PER_PASS = 25;
const AUGUST_MAX_PER_PASS = 60;
const FETCH_TIMEOUT_MS = 15000;
const MAX_BYTES = 2 * 1024 * 1024;
const USER_AGENT = 'RateMyFather source freshness check (+https://ratemyfather.com/about)';

function todayIso() { return new Date().toISOString().slice(0, 10); }
function hostOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } }
function hashBody(text) { return crypto.createHash('sha256').update(String(text || '')).digest('hex'); }

// Register every diocesan directory/listing source a current
// assignment fact rests on (dated bulletins and announcements are
// evidence with a publication date, not living sources to re-fetch).
// last_fetched_at seeds from the newest date that source was
// actually consulted for a priest (fact verified_at / current_as_of),
// so the first due dates are honest, not a blanket reset to today.
async function ensureSources(query) {
  const rows = (await query(
    `SELECT f.source_url,
            array_agg(DISTINCT p.diocese_code) FILTER (WHERE p.diocese_code IS NOT NULL) AS diocese_codes,
            COUNT(DISTINCT f.priest_id)::int AS priest_count,
            MAX(GREATEST(COALESCE(f.current_as_of, DATE '1970-01-01'),
                         CASE WHEN COALESCE(f.what_it_proves,'') LIKE '%backfill date%'
                              THEN DATE '1970-01-01' ELSE COALESCE(f.verified_at, DATE '1970-01-01') END))::date AS last_seen
       FROM verification_facts f JOIN priests p ON p.id = f.priest_id
      WHERE f.fact_type = 'assignment_current' AND f.status = 'current'
        AND f.source_url ~ '^https?://'
        AND (f.evidence_basis LIKE 'current_listing%'
             OR f.source_name ~* '(directory|finder|roster|clergy list|priests list|parish list)')
      GROUP BY f.source_url`)).rows;
  let inserted = 0;
  for (const r of rows) {
    const last = r.last_seen ? new Date(r.last_seen).toISOString().slice(0, 10) : null;
    const usable = last && last > '1970-01-01' ? last : null;
    const res = await query(
      `INSERT INTO diocesan_sources (source_url, diocese_codes, priest_count, last_fetched_at, next_due)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (source_url) DO UPDATE
         SET diocese_codes = EXCLUDED.diocese_codes,
             priest_count = EXCLUDED.priest_count,
             updated_at = NOW()
       RETURNING (xmax = 0) AS inserted`,
      [r.source_url, r.diocese_codes || [], r.priest_count, usable, nextSourceDue(usable || '1970-01-01')]);
    if (res.rows[0] && res.rows[0].inserted) inserted++;
  }
  return { sources: rows.length, inserted };
}

async function fetchSource(url, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await doFetch(url, {
      signal: ctrl.signal, redirect: 'follow',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/pdf,text/plain,*/*' },
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.subarray(0, MAX_BYTES).toString('utf8');
    return { ok: res.ok, httpStatus: res.status, hash: hashBody(text), bytes: buf.length };
  } finally { clearTimeout(timer); }
}

// One bounded pass over due sources. Returns counts; every attempt
// is in source_fetch_log before the pass returns.
async function processDueSources(query, opts = {}) {
  const today = opts.today || todayIso();
  const august = today.slice(5, 7) === '08';
  const limit = Math.max(1, Math.min(opts.limit || (august ? AUGUST_MAX_PER_PASS : MAX_PER_PASS), 100));
  const due = (await query(
    `SELECT * FROM diocesan_sources WHERE next_due <= $1::date
      ORDER BY needs_recheck DESC, next_due ASC, priest_count DESC LIMIT $2`,
    [today, limit * 4])).rows;
  const seenHosts = new Set();
  const batch = [];
  for (const s of due) {
    const h = hostOf(s.source_url);
    if (h && seenHosts.has(h)) continue;
    seenHosts.add(h);
    batch.push(s);
    if (batch.length >= limit) break;
  }
  const results = [];
  for (const s of batch) {
    let outcome;
    try {
      const r = await fetchSource(s.source_url, opts.fetchImpl);
      const changed = !!(s.content_hash && r.hash && s.content_hash !== r.hash);
      outcome = {
        status: r.ok ? (changed ? 'changed' : 'ok') : 'http_error',
        httpStatus: r.httpStatus, hash: r.hash, changed,
        detail: `${r.bytes} bytes`,
      };
    } catch (e) {
      outcome = { status: 'fetch_error', httpStatus: null, hash: null, changed: false, detail: String(e.message || e).slice(0, 200) };
    }
    const ok = outcome.status === 'ok' || outcome.status === 'changed';
    const failures = ok ? 0 : (Number(s.consecutive_failures) || 0) + 1;
    const backoff = failures >= 3 ? 7 : failures === 2 ? 3 : 1;
    await query(
      `INSERT INTO source_fetch_log (source_id, source_url, status, http_status, content_hash, changed, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [s.id, s.source_url, outcome.status, outcome.httpStatus, outcome.hash, outcome.changed, outcome.detail]);
    await query(
      `UPDATE diocesan_sources SET
         last_fetched_at = CASE WHEN $2 THEN $3::date ELSE last_fetched_at END,
         last_status = $4, last_http_status = $5,
         content_hash = COALESCE($6, content_hash),
         changed_at = CASE WHEN $7 THEN NOW() ELSE changed_at END,
         needs_recheck = CASE WHEN $7 OR $8 >= 3 THEN TRUE ELSE needs_recheck END,
         consecutive_failures = $8,
         next_due = $9::date, updated_at = NOW()
       WHERE id = $1`,
      [s.id, ok, today, outcome.status, outcome.httpStatus, outcome.hash,
       outcome.changed, failures, ok ? nextSourceDue(today) : addDays(today, backoff)]);
    results.push({ source_id: s.id, url: s.source_url, status: outcome.status, changed: outcome.changed });
    if (opts.delayMs !== 0) await new Promise((r) => setTimeout(r, opts.delayMs == null ? 400 : opts.delayMs));
  }
  return { today, august, due: due.length, processed: results.length, results };
}

// The I-8 run-log view: how many registered sources have a fetch
// attempt inside 90 days, how many are overdue, flagged, or failing.
async function freshnessStatus(query, today) {
  const t = today || todayIso();
  const r = (await query(
    `SELECT COUNT(*)::int AS sources,
            COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM source_fetch_log l
              WHERE l.source_id = diocesan_sources.id AND l.fetched_at >= NOW() - INTERVAL '90 days'))::int AS fetched_90d,
            COUNT(*) FILTER (WHERE last_fetched_at >= $1::date - 90)::int AS last_fetched_90d,
            COUNT(*) FILTER (WHERE next_due <= $1::date)::int AS due_now,
            COUNT(*) FILTER (WHERE needs_recheck)::int AS needs_recheck,
            COUNT(*) FILTER (WHERE consecutive_failures >= 3)::int AS failing,
            MIN(last_fetched_at)::text AS oldest_fetch,
            MAX(last_fetched_at)::text AS newest_fetch
       FROM diocesan_sources`, [t])).rows[0];
  return r;
}

module.exports = { ensureSources, processDueSources, freshnessStatus, fetchSource, hashBody, MAX_PER_PASS, AUGUST_MAX_PER_PASS };
