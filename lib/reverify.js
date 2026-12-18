'use strict';
// Re-verification cadence for verified-current assignments
// (owner commission, Dec 6, 2026; audit §9 risk 3 / §10 item 6).
//
// The verified-current badge is a point-in-time claim: 10,558
// assignments were verified at a point in time, and clergy move
// every summer. This module is the sweep that keeps the badge
// honest. It processes verified-current assignments oldest-first
// (by the verification date of the current assignment_current
// fact), in bounded batches, on a seasonal rhythm keyed to the
// post-appointment-season window (appointments typically take
// effect around July 1; the sweep runs Aug 15 – Oct 31 by default).
// The owner can also trigger a batch at any time from /owner.
//
// HARD RULES (the cadence never breaks these):
// - It NEVER silently downgrades a verified-current badge on
//   staleness alone. A stale verification date is not evidence of
//   a move. The cadence surfaces evidence and a proposed action;
//   it never flips vf_assignment_current and never supersedes a
//   fact without evidence meeting the auto-verification pipeline's
//   VERIFIED standard.
// - Identity and assignment stay separate questions: the sweep
//   re-checks the assignment only. It never writes life_status,
//   never mints a life fact, and never touches a review.
// - No bulk data changes. The only fact write the cadence can
//   make, and only in apply mode, is refreshing the existing
//   current assignment_current fact's verification date and
//   provenance when a fresh official source confirms the
//   assignment. No duplicate fact is minted, nothing is
//   superseded, and the refresh is logged with its full
//   before-state in auto_verification_log so the owner can undo
//   it from /owner (see undoAutoAction in lib/auto-verify.js).
//   In research mode (the default) the cadence writes log rows
//   only and touches no fact at all.
//
// Evidence: each assignment is re-checked with the same hierarchy
// as the auto-verification pipeline (lib/auto-verify.js):
// diocese announcements / bulletins first, then the parish's own
// site, then reputable Catholic sources. A search result is never
// evidence; VERIFIED requires a fetched official page whose own
// text names the priest in the role. The check itself is
// verifyAssignment from that module, reused here rather than
// re-implemented.
//
// Outcomes per assignment:
//   CONFIRMED      fresh official source confirms the assignment.
//                  Apply mode: refresh the fact's verified_at and
//                  provenance in place. Research mode: log only.
//   STALE-CONFLICT an official source contradicts the assignment
//                  (e.g. the parish site names a different pastor
//                  and never names this priest). Logged with the
//                  contradicting evidence and listed on /owner as
//                  needing the owner's ruling. Nothing is applied,
//                  in either mode; the assignment fact is untouched.
//   UNRESOLVED     no clear official source found either way.
//                  Logged with findings; the badge is untouched
//                  and the assignment re-queues in a later cycle
//                  (its fact keeps its old verification date, so
//                  it stays near the front of the queue).
//
// Recording: every check writes one auto_verification_log row
// with kind='reverification' (the existing pipeline's log, not a
// parallel system), classification verified / contradicted /
// unresolved, and evidence carrying the fact id, the fact's prior
// verification date, the confirming/contradicting source, the
// pages checked, and plain-language notes. Progress is computed
// live from that log against the current cycle start, so there is
// no second bookkeeping table to drift.
//
// Settings (app_settings; all owner-controlled from /owner):
//   reverify_mode             'research' (default) | 'apply'
//   reverify_seasonal         '1' = auto-run one batch a day while
//                              inside the seasonal window; '0'
//                              (default) = owner-triggered only
//   reverify_paused           '1' = paused (gates manual and
//                              seasonal runs alike)
//   reverify_window_start     'MM-DD', default '08-15'
//   reverify_window_end       'MM-DD', default '10-31'
//   reverify_cycle_started_at ISO timestamp of the current sweep
//                              cycle; a new cycle starts when the
//                              previous one completed, when a new
//                              seasonal window opens, or when the
//                              owner presses "Start new cycle"
//   reverify_last_auto_run    'YYYY-MM-DD' of the last seasonal
//                              auto-run (one batch a day, at most)
//
// The module is dependency-injected (query, fetch, dioceseName)
// like lib/auto-verify.js, so the same code runs inside server.js
// (pg Pool) and in the test harness (Neon serverless adapter).

const av = require('./auto-verify');
const { qualifyingCurrentEvidence, roleTitleAssignment } = require('./verification-facts');

const PROCESS = 'reverification-2026-12';
const MAX_PER_PASS = 8;
const MAX_LIMIT = 20;
const DEFAULT_WINDOW_START = '08-15';
const DEFAULT_WINDOW_END = '10-31';

function todayStr() { return new Date().toISOString().slice(0, 10); }
// A DATE / timestamptz value as 'YYYY-MM-DD'. (Neon and pg hand
// back Date objects, whose String() form is "Tue Dec 01 ..." —
// slicing that gives a weekday, not a date — so always go through
// toISOString.)
function dateStr(v) { return v ? new Date(v).toISOString().slice(0, 10) : null; }

// ---------- settings ----------

async function getSetting(query, key) {
  const r = (await query('SELECT value FROM app_settings WHERE key=$1', [key])).rows[0];
  return r ? r.value : null;
}
async function setSetting(query, key, value) {
  await query(`INSERT INTO app_settings (key, value) VALUES ($1,$2)
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, value]);
}
async function getMode(query) {
  const m = await getSetting(query, 'reverify_mode');
  return m === 'apply' ? 'apply' : 'research';
}
async function isPaused(query) {
  return (await getSetting(query, 'reverify_paused')) === '1';
}
async function isSeasonal(query) {
  return (await getSetting(query, 'reverify_seasonal')) === '1';
}
async function getWindow(query) {
  const start = (await getSetting(query, 'reverify_window_start')) || DEFAULT_WINDOW_START;
  const end = (await getSetting(query, 'reverify_window_end')) || DEFAULT_WINDOW_END;
  return { start, end };
}

// Is a YYYY-MM-DD date inside the MM-DD window? The default
// window (Aug 15 – Oct 31) does not wrap the year boundary; a
// wrapping window (e.g. Nov – Feb) is handled by the OR branch.
function inWindow(dateStr, win) {
  const mmdd = String(dateStr || '').slice(5, 10);
  if (!/^\d{2}-\d{2}$/.test(mmdd)) return false;
  if (win.start <= win.end) return mmdd >= win.start && mmdd <= win.end;
  return mmdd >= win.start || mmdd <= win.end;
}

// ---------- cycle ----------

// The current sweep cycle starts when the first pass runs. A new
// cycle starts when the previous one completed (every checkable
// assignment checked once), when a new seasonal window opens after
// the recorded cycle start, or when the owner resets it.
async function ensureCycle(query) {
  const started = await getSetting(query, 'reverify_cycle_started_at');
  if (!started) {
    const now = new Date().toISOString();
    await setSetting(query, 'reverify_cycle_started_at', now);
    return now;
  }
  const st = await getStatus(query, started);
  if (st.checked >= st.total && st.total > 0) {
    const now = new Date().toISOString();
    await setSetting(query, 'reverify_cycle_started_at', now);
    return now;
  }
  const win = await getWindow(query);
  const year = new Date().getUTCFullYear();
  const winStart = `${year}-${win.start}T00:00:00.000Z`;
  if (started < winStart && inWindow(todayStr(), win)) {
    const now = new Date().toISOString();
    await setSetting(query, 'reverify_cycle_started_at', now);
    return now;
  }
  return started;
}
async function resetCycle(query) {
  const now = new Date().toISOString();
  await setSetting(query, 'reverify_cycle_started_at', now);
  return now;
}

// ---------- queue ----------

// Oldest verified-current fact first. A priest counts as checked
// for this cycle once a re-verification log row exists for him
// since the cycle start, whatever its outcome (a contradicted or
// unresolved assignment is not re-checked until the next cycle;
// its fact keeps its old verification date, so it re-queues near
// the front then).
async function nextBatch(query, cycleStart, limit) {
  const rows = (await query(
    `SELECT f.id AS fact_id, f.verified_at AS fact_verified_at, p.*
     FROM verification_facts f JOIN priests p ON p.id = f.priest_id
     WHERE f.fact_type='assignment_current' AND f.status='current'
       AND p.vf_assignment_current IS TRUE AND COALESCE(p.life_status,'') NOT IN ('removed','opted_out','laicized')
       AND (f.location_type IS NULL OR f.location_type='parish') AND (p.assignment_location_type IS NULL OR p.assignment_location_type='parish')
       AND NOT EXISTS (SELECT 1 FROM auto_verification_log l
         WHERE l.kind='reverification' AND l.priest_id = p.id
           AND l.created_at >= $1::timestamptz)
     ORDER BY f.current_as_of ASC NULLS FIRST, f.verified_at ASC, f.id ASC
     LIMIT $2`,
    [cycleStart, limit])).rows;
  return rows;
}

// The priest's stored parish as an entity-shaped object, mirroring
// storedEntityOf in lib/auto-verify.js (the parish entity when one
// is linked, else the stored listing text itself).
async function storedEntityOf(query, priest) {
  if (priest.parish_id) {
    const ent = (await query('SELECT * FROM parishes WHERE id=$1', [priest.parish_id])).rows[0];
    if (ent) return ent;
  }
  if (!priest.parish) return null;
  return { id: null, name: priest.parish, city: priest.city, state: priest.state, website_url: null, diocese_finder_url: null };
}

async function auditRow(query, action, targetType, targetId, detail) {
  try {
    await query('INSERT INTO moderation_audit (action, target_type, target_id, detail) VALUES ($1,$2,$3,$4)',
      [action, targetType, targetId, detail || null]);
  } catch (e) { console.error('reverify audit failed', e.message); }
}

// ---------- one check ----------

// Re-check one verified-current assignment. Returns
// { priest_id, fact_id, classification, outcome, findings }.
// Writes exactly one auto_verification_log row (kind =
// 'reverification'). In apply mode a CONFIRMED outcome also
// refreshes the existing fact in place (verified_at, source,
// evidence class, process) with the before-state on the log row;
// in research mode no fact is touched.
async function checkOne(query, priest, fact, opts) {
  const mode = opts.mode || 'research';
  const dioceseName = opts.dioceseName || (() => '');
  const ctx = av._internal.makeCtx(opts.fetchImpl);
  const findings = {
    fact_id: fact.id,
    fact_verified_at: dateStr(fact.verified_at),
    checked: ctx.checked,
    confirming: null,
    contradicting: null,
    secondary: null,
    notes: [],
  };
  const done = async (classification, outcome) => {
    findings.outcome = outcome;
    let status = 'researched';
    let beforeState = null;
    let applied = null;
    if (classification === 'verified' && mode === 'apply') {
      // Refresh the existing fact in place: verification date and
      // provenance only. No duplicate fact, no supersession, no
      // vf flag change (the fact stays current, so the cache is
      // already right). The full before-state goes on the log row
      // so the owner can undo the refresh.
      const ev = findings.confirming || {};
      const q = qualifyingCurrentEvidence({ sourceName: ev.org, sourceUrl: ev.url,
        sourceDate: ev.sourceDate, observedDate: todayStr(), evidenceClass: ev.evidenceClass });
      const upd = (await query(
        `UPDATE verification_facts
         SET verified_at = CURRENT_DATE, source_name = $2, source_url = $3,
             source_date = $4, evidence_class = $5,
             what_it_proves = $6, process = $7,
             current_as_of = COALESCE($8, current_as_of),
             evidence_basis = CASE WHEN $8 IS NULL THEN evidence_basis ELSE $9 END,
             current_as_of_label = CASE WHEN $8 IS NULL THEN current_as_of_label ELSE $10 END
         WHERE id = $1 AND status = 'current' RETURNING *`,
        [fact.id, ev.org || fact.source_name, ev.url || fact.source_url,
         ev.sourceDate || null, ev.evidenceClass || fact.evidence_class,
         `Re-verification ${todayStr()}: a fresh official source (${ev.org || 'official source'}) confirms the priest in this role. Previous verification ${findings.fact_verified_at}.`,
         PROCESS, q && q.currentAsOf, q && q.basis, q && q.label])).rows[0];
      if (upd) {
        status = 'applied';
        beforeState = { fact };
        applied = { refreshed_fact_id: fact.id };
        findings.notes.push(`Verification date refreshed to ${todayStr()} from the confirming source; the fact itself was not replaced.`);
        await auditRow(query, 'reverification_confirmed', 'verification_fact', fact.id,
          `re-verified ${priest.name} at ${priest.parish || ''} (${ev.org || 'official source'}); fact ${fact.id} verification date refreshed`);
      } else {
        findings.notes.push('The fact changed under this check (no longer current), so no refresh was applied.');
      }
    }
    const log = (await query(
      `INSERT INTO auto_verification_log (kind, correction_id, priest_id, priest_name, classification, evidence, before_state, applied, status, process)
       VALUES ('reverification', NULL, $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [priest.id, priest.name, classification, JSON.stringify(findings),
       beforeState ? JSON.stringify(beforeState) : null,
       applied ? JSON.stringify(applied) : null, status, PROCESS])).rows[0];
    return { priest_id: priest.id, fact_id: fact.id, classification, outcome, findings, logId: log.id, applied: status === 'applied' };
  };

  const dest = await storedEntityOf(query, priest);
  if (dest && roleTitleAssignment(dest.name)) {
    findings.notes.push('The stored listing is a role title, not a place, so no refresh was applied. It needs the real assignment through staging.');
    return done('unresolved', 'UNRESOLVED');
  }
  if (!dest) {
    findings.notes.push('No stored parish listing to re-check against; nothing was changed. It stays with you.');
    return done('unresolved', 'UNRESOLVED');
  }
  const dioName = dioceseName(priest.diocese_code) || '';
  const res = await av._internal.verifyAssignment(ctx, query, priest, dest, dioName);
  findings.confirming = res.confirming || null;
  findings.contradicting = res.contradicting || null;
  findings.secondary = res.secondary || null;
  if (res.websiteRecorded) findings.notes.push(`Recorded the parish website (${res.websiteRecorded}) on the ${dest.name} parish record, so future checks start from the stored site.`);
  if (res.verdict === 'verified') {
    findings.notes.push(`Confirmed: ${(res.confirming && res.confirming.org) || 'an official source'} still names him in this role.`);
    return done('verified', 'CONFIRMED');
  }
  if (res.verdict === 'contradicted') {
    findings.notes.push('An official source contradicts the stored assignment; see the contradicting evidence. Nothing was changed and the badge is untouched pending your ruling.');
    return done('contradicted', 'STALE-CONFLICT');
  }
  const parishBit = res.parishHost
    ? (res.staffPageRead ? `the ${dest.name} parish site was read` : `the ${dest.name} parish site could not be read`)
    : `no website for ${dest.name} is on record`;
  const dioceseBit = res.dioceseHost ? 'the diocese site was checked' : 'no usable diocese site was found';
  findings.notes.push(`No clear official source found either way: ${parishBit} and ${dioceseBit}; neither names him in this role. The badge is untouched and the assignment re-queues in a later cycle.`);
  return done('unresolved', 'UNRESOLVED');
}

// ---------- passes ----------

let passInFlight = false;
async function processPass(query, opts = {}) {
  if (passInFlight) return { busy: true, paused: false, processed: 0, results: [] };
  passInFlight = true;
  try { return await processPassInner(query, opts); }
  finally { passInFlight = false; }
}

// One bounded batch: at most `limit` assignments (default 8, cap
// 20), oldest verified-current fact first. Mode comes from opts or
// from the reverify_mode setting ('research' unless the owner set
// 'apply'). A paused cadence processes nothing.
async function processPassInner(query, opts = {}) {
  const mode = opts.mode === 'apply' ? 'apply' : (opts.mode === 'research' ? 'research' : await getMode(query));
  const limit = Math.max(1, Math.min(opts.limit || MAX_PER_PASS, MAX_LIMIT));
  if (await isPaused(query)) return { paused: true, processed: 0, results: [] };
  const cycleStart = await ensureCycle(query);
  const batch = await nextBatch(query, cycleStart, limit);
  const results = [];
  for (const row of batch) {
    const priest = row;
    const fact = { id: row.fact_id, verified_at: row.fact_verified_at };
    // The full fact row is the undo snapshot for a refresh, so
    // load it whole before the check runs.
    const full = (await query('SELECT * FROM verification_facts WHERE id=$1', [fact.id])).rows[0];
    try {
      const r = await checkOne(query, priest, full || fact, { mode, fetchImpl: opts.fetchImpl, dioceseName: opts.dioceseName });
      results.push({ priest_id: r.priest_id, fact_id: r.fact_id, classification: r.classification, outcome: r.outcome, applied: r.applied, logId: r.logId });
    } catch (e) {
      console.error('reverify check failed', priest.id, e.message);
      try {
        await query(
          `INSERT INTO auto_verification_log (kind, correction_id, priest_id, priest_name, classification, evidence, status, process)
           VALUES ('reverification', NULL, $1, $2, 'unresolved', $3, 'researched', $4)`,
          [priest.id, priest.name, JSON.stringify({ fact_id: fact.id, fact_verified_at: dateStr(fact.verified_at), outcome: 'UNRESOLVED', notes: [`Check error: ${e.message}`], checked: [] }), PROCESS]);
      } catch (e2) { /* leave for the next cycle */ }
      results.push({ priest_id: priest.id, fact_id: fact.id, classification: 'error', outcome: 'UNRESOLVED', error: e.message });
    }
  }
  return { paused: false, mode, processed: results.length, cycleStart, results };
}

// Seasonal auto-run: one batch a day, only when the owner enabled
// the seasonal cadence, the cadence is not paused, today is inside
// the seasonal window, no auto-run has happened today, and the
// cycle is not complete. Returns { ran: false, reason } when any
// gate stops it, else the pass result.
async function maybeSeasonalRun(query, opts = {}) {
  if (!(await isSeasonal(query))) return { ran: false, reason: 'seasonal cadence off' };
  if (await isPaused(query)) return { ran: false, reason: 'paused' };
  const win = await getWindow(query);
  if (!inWindow(todayStr(), win)) return { ran: false, reason: 'outside seasonal window' };
  const last = await getSetting(query, 'reverify_last_auto_run');
  if (last === todayStr()) return { ran: false, reason: 'already ran today' };
  const cycleStart = await ensureCycle(query);
  const st = await getStatus(query, cycleStart);
  if (st.checked >= st.total && st.total > 0) return { ran: false, reason: 'cycle complete' };
  const r = await processPass(query, opts);
  if (!r.busy && !r.paused) await setSetting(query, 'reverify_last_auto_run', todayStr());
  return { ran: true, ...r };
}

// ---------- owner status ----------

// Progress and flagged items for the /owner Re-verification
// section, computed live from the log and the facts so the numbers
// cannot drift from the underlying records.
async function getStatus(query, cycleStartOverride) {
  const cycleStart = cycleStartOverride || (await getSetting(query, 'reverify_cycle_started_at'));
  const totalRow = (await query(
    `SELECT COUNT(*)::int AS n FROM verification_facts f JOIN priests p ON p.id=f.priest_id
     WHERE f.fact_type='assignment_current' AND f.status='current' AND p.vf_assignment_current IS TRUE AND COALESCE(p.life_status,'') NOT IN ('removed','opted_out','laicized')
       AND (f.location_type IS NULL OR f.location_type='parish') AND (p.assignment_location_type IS NULL OR p.assignment_location_type='parish')`)).rows[0];
  const total = totalRow.n;
  if (!cycleStart) {
    return {
      mode: await getMode(query), seasonal: await isSeasonal(query), paused: await isPaused(query),
      window: await getWindow(query), cycleStart: null, total, checked: 0,
      byOutcome: {}, oldestUnchecked: null, flagged: [], recent: [],
    };
  }
  const checkedRows = (await query(
    `SELECT priest_id, classification FROM auto_verification_log
     WHERE kind='reverification' AND created_at >= $1::timestamptz`, [cycleStart])).rows;
  const byOutcome = {};
  for (const r of checkedRows) byOutcome[r.classification] = (byOutcome[r.classification] || 0) + 1;
  const oldest = (await query(
    `SELECT MIN(f.verified_at)::date AS d FROM verification_facts f JOIN priests p ON p.id=f.priest_id
     WHERE f.fact_type='assignment_current' AND f.status='current' AND p.vf_assignment_current IS TRUE AND COALESCE(p.life_status,'') NOT IN ('removed','opted_out','laicized')
       AND (f.location_type IS NULL OR f.location_type='parish') AND (p.assignment_location_type IS NULL OR p.assignment_location_type='parish')
       AND NOT EXISTS (SELECT 1 FROM auto_verification_log l
         WHERE l.kind='reverification' AND l.priest_id = p.id AND l.created_at >= $1::timestamptz)`,
    [cycleStart])).rows[0];
  // Open stale-conflicts are a decision queue, not cycle trivia:
  // the latest contradicted log per priest stays flagged across
  // cycle resets (Start new cycle must not silently clear cards
  // the owner never ruled on) until a later check confirms him
  // or the owner rules. Decided rows are excluded in SQL, before
  // the cap, so settled rows cannot hide open ones behind it.
  const flagged = (await query(
    `SELECT l.id, l.priest_id, l.priest_name, l.classification, l.evidence, l.created_at
     FROM auto_verification_log l
     WHERE l.kind='reverification' AND l.classification='contradicted'
       AND NOT EXISTS (SELECT 1 FROM auto_verification_log n
         WHERE n.kind='reverification' AND n.priest_id = l.priest_id
           AND n.classification='contradicted' AND n.id > l.id)
       AND NOT EXISTS (SELECT 1 FROM auto_verification_log v
         WHERE v.kind='reverification' AND v.priest_id = l.priest_id
           AND v.classification='verified' AND v.id > l.id)
       AND NOT EXISTS (SELECT 1 FROM owner_decisions d
         WHERE d.key = 'reverify:' || l.id::text
           AND d.value->>'decision' IN ('keep','park','applied','parked'))
     ORDER BY l.created_at DESC LIMIT 100`)).rows;
  const recent = (await query(
    `SELECT id, priest_id, priest_name, classification, evidence, status, undone_at, created_at
     FROM auto_verification_log
     WHERE kind='reverification' AND created_at >= $1::timestamptz
     ORDER BY created_at DESC LIMIT 10`, [cycleStart])).rows;
  return {
    mode: await getMode(query), seasonal: await isSeasonal(query), paused: await isPaused(query),
    window: await getWindow(query), cycleStart, total,
    checked: new Set(checkedRows.map((r) => r.priest_id)).size,
    byOutcome,
    oldestUnchecked: oldest && oldest.d ? dateStr(oldest.d) : null,
    flagged, recent,
  };
}

module.exports = {
  PROCESS, MAX_PER_PASS, MAX_LIMIT,
  processPass, maybeSeasonalRun, getStatus, getMode, isPaused, isSeasonal, getWindow,
  inWindow, ensureCycle, resetCycle, checkOne,
};
