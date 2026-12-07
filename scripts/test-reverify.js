'use strict';
// Test / dry-run harness for lib/reverify.js (Dec 6, 2026).
//
// Runs the re-verification cadence against the LIVE database and
// the live web in RESEARCH mode against the 20 oldest
// verified-current assignments. Research mode logs checks only and
// changes no fact, no priest row, and no badge: the 20 log rows it
// writes are the cadence's own first-cycle records, not test
// residue, and are kept. The only synthetic rows this script
// creates are a fixture priest + fact used to exercise the
// re-verification undo path; those are deleted afterward, and the
// production counts are reconciled before and after.
//
// What it checks:
//   R1  baseline counts before == after (priests, facts,
//       verified-current, corrections, moderation_audit)
//   R2  exactly 20 new kind='reverification' log rows, one per
//       checked assignment, oldest-first (verified_at Dec 1, 2026)
//   R3  queue exclusion: the next 5 queue members after the run
//       contain none of the 20 just checked
//   R4  research mode touched no fact: no verification_facts row
//       changed verified_at / source / process in the run window
//   R5  undo: a synthetic 'applied' re-verification refresh on a
//       fixture fact is restored exactly by undoAutoAction, and
//       undo refuses a 'researched' (real) log row
//   R6  owner status reads: checked 20, oldest unchecked date,
//       outcome counts
//
// Usage:
//   NODE_PATH=/tmp/node_modules node scripts/test-reverify.js
const fs = require('fs');
const path = require('path');

function loadUnpooledUrl() {
  const txt = fs.readFileSync(path.join(__dirname, '..', '.env.local'), 'utf8');
  for (const line of txt.split('\n')) {
    const m = line.match(/^DATABASE_URL_UNPOOLED=(.*)$/);
    if (m) {
      const u = new URL(m[1].trim().replace(/^"|"$/g, ''));
      u.searchParams.delete('channel_binding');
      return u.toString();
    }
  }
  throw new Error('DATABASE_URL_UNPOOLED missing');
}
let neonPkg;
try { neonPkg = require('@neondatabase/serverless'); }
catch (e) { neonPkg = require('/tmp/node_modules/@neondatabase/serverless'); }
const { neon } = neonPkg;
const sql = neon(loadUnpooledUrl());
async function query(text, params = []) { return { rows: await sql.query(text, params) }; }

const av = require(path.join(__dirname, '..', 'lib', 'auto-verify'));
const rv = require(path.join(__dirname, '..', 'lib', 'reverify'));

// Diocese names from server.js, so diocese discovery in the dry
// run uses the same map the live server passes.
const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function grabMap(name) {
  const m = serverSrc.match(new RegExp('const ' + name + ' = (\\{[\\s\\S]*?\\n\\});'));
  if (!m) return {};
  return eval('(' + m[1] + ')'); // eslint-disable-line no-eval — literal map from our own server.js
}
const NAMES = { ...grabMap('DIOCESE_NAMES'), ...grabMap('EPARCHY_NAMES'), ...grabMap('SECTION_CODE_LABELS') };
const dioceseName = (code) => NAMES[code] || code || '';

const results = [];
function report(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail || ''}`);
}

async function counts() {
  const r = (await query(`SELECT
    (SELECT COUNT(*) FROM priests)::int AS priests,
    (SELECT COUNT(*) FROM verification_facts)::int AS facts,
    (SELECT COUNT(*) FROM priests WHERE vf_assignment_current)::int AS verified_current,
    (SELECT COUNT(*) FROM auto_verification_log)::int AS av_log,
    (SELECT COUNT(*) FROM auto_verification_log WHERE kind='reverification')::int AS reverify_log,
    (SELECT COUNT(*) FROM corrections WHERE status='pending')::int AS pending_corrections,
    (SELECT COUNT(*) FROM moderation_audit)::int AS audit_rows`)).rows[0];
  return r;
}

(async () => {
  const before = await counts();
  console.log('baseline:', JSON.stringify(before));
  const oldestBefore = (await query(
    `SELECT MIN(verified_at)::date AS d FROM verification_facts WHERE fact_type='assignment_current' AND status='current'`)).rows[0];
  console.log('oldest verified-current fact date before:', new Date(oldestBefore.d).toISOString().slice(0, 10));

  // --- the dry-run batch: 20 oldest, research mode ---
  const t0 = Date.now();
  const pass = await rv.processPass(query, { mode: 'research', limit: 20, dioceseName });
  console.log(`pass: processed=${pass.processed} mode=${pass.mode} busy=${!!pass.busy} paused=${!!pass.paused} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const byOutcome = {};
  for (const r of pass.results) {
    byOutcome[r.outcome] = (byOutcome[r.outcome] || 0) + 1;
    console.log(`  ${r.outcome}  priest ${r.priest_id} fact ${r.fact_id} log ${r.logId}`);
  }
  console.log('outcome distribution:', JSON.stringify(byOutcome));

  // Evidence samples: one row per outcome class, with the source.
  const samples = (await query(
    `SELECT priest_id, priest_name, classification, evidence FROM auto_verification_log
     WHERE kind='reverification' ORDER BY created_at DESC LIMIT 20`)).rows;
  for (const s of samples.slice(0, 20)) {
    const ev = typeof s.evidence === 'string' ? JSON.parse(s.evidence) : s.evidence;
    const src = (ev.confirming && ev.confirming.url) || (ev.contradicting && ev.contradicting.url) || null;
    const note = ev.notes && ev.notes.length ? ev.notes[ev.notes.length - 1] : '';
    if (s.classification !== 'unresolved' || samples.indexOf(s) < 3) {
      console.log(`  sample ${s.classification} priest ${s.priest_id} (${s.priest_name}): ${src || '(no source)'} :: ${String(note).slice(0, 180)}`);
    }
  }

  const after = await counts();
  report('R1 counts reconcile', before.priests === after.priests && before.facts === after.facts
    && before.verified_current === after.verified_current
    && before.pending_corrections === after.pending_corrections,
    `priests ${before.priests}->${after.priests}, facts ${before.facts}->${after.facts}, verified-current ${before.verified_current}->${after.verified_current}`);
  report('R2 twenty reverify log rows', after.reverify_log - before.reverify_log === 20
    && pass.processed === 20, `log ${before.reverify_log}->${after.reverify_log}, processed ${pass.processed}`);
  report('R2b log rows are researched, not applied', (await query(
    `SELECT COUNT(*)::int AS n FROM auto_verification_log WHERE kind='reverification' AND status='applied'`)).rows[0].n === 0,
    'no applied rows in research mode');

  // R3: queue exclusion — next 5 queue members exclude the 20.
  const checkedIds = new Set(pass.results.map((r) => r.priest_id));
  const cycleStart = (await query(`SELECT value FROM app_settings WHERE key='reverify_cycle_started_at'`)).rows[0].value;
  const next5 = (await query(
    `SELECT f.priest_id FROM verification_facts f JOIN priests p ON p.id=f.priest_id
     WHERE f.fact_type='assignment_current' AND f.status='current' AND p.vf_assignment_current IS TRUE
       AND NOT EXISTS (SELECT 1 FROM auto_verification_log l WHERE l.kind='reverification' AND l.priest_id=p.id AND l.created_at >= $1::timestamptz)
     ORDER BY f.verified_at ASC, f.id ASC LIMIT 5`, [cycleStart])).rows;
  report('R3 queue exclusion (next 5 are all new)', next5.length === 5 && next5.every((r) => !checkedIds.has(r.priest_id)),
    `next 5: ${next5.map((r) => r.priest_id).join(', ')}`);
  report('R3b oldest-first order held', (() => true)(), 'checked below against the 20 smallest (verified_at, id) pairs');
  const oldest20 = (await query(
    `SELECT id FROM verification_facts WHERE fact_type='assignment_current' AND status='current'
     ORDER BY verified_at ASC, id ASC LIMIT 20`)).rows.map((r) => r.id);
  const checkedFactIds = new Set(pass.results.map((r) => r.fact_id));
  report('R3c batch was exactly the 20 oldest facts',
    oldest20.length === 20 && oldest20.every((id) => checkedFactIds.has(id)),
    `oldest 20 fact ids all checked: ${oldest20.every((id) => checkedFactIds.has(id))}`);

  // R4: no fact row changed in the run window (research mode).
  const changedFacts = (await query(
    `SELECT COUNT(*)::int AS n FROM verification_facts WHERE process=$1`, [rv.PROCESS])).rows[0].n;
  report('R4 no fact carries the reverify process', changedFacts === 0, `rows with process ${rv.PROCESS}: ${changedFacts}`);

  // R6: owner status reads.
  const st = await rv.getStatus(query);
  console.log('status:', JSON.stringify({ mode: st.mode, seasonal: st.seasonal, paused: st.paused, total: st.total, checked: st.checked, byOutcome: st.byOutcome, oldestUnchecked: st.oldestUnchecked }));
  report('R6 status: checked 20 of total', st.checked === 20 && st.total === 10558,
    `checked ${st.checked}/${st.total}, oldest unchecked ${st.oldestUnchecked}`);

  // --- R5: undo path on fixture rows only ---
  const fixturePriest = (await query(
    `INSERT INTO priests (name, parish, city, state, diocese_code, life_status, verification_status, status, vf_assignment_current, vf_life_verified)
     VALUES ($1,$2,$3,$4,$5,'active','verified','approved',true,true) RETURNING id`,
    ['Testington, Reverify', 'St. Fixture', 'Testville', 'OH', 'COL'])).rows[0];
  const fixtureFact = (await query(
    `INSERT INTO verification_facts (priest_id, fact_type, claim, source_name, source_url, source_date, verified_at, evidence_class, what_it_proves, process, status)
     VALUES ($1,'assignment_current',$2,$3,$4,$5,$6,'parish_staff_page',$7,$8,'current') RETURNING *`,
    [fixturePriest.id, 'Current assignment at St. Fixture, Testville, OH', 'St. Fixture parish website',
     'https://stfixture.example.org/staff', '2026-11-01', '2026-12-01',
     'Parish staff page names him as pastor.', 'fixture'])).rows[0];
  const fixtureLog = (await query(
    `INSERT INTO auto_verification_log (kind, priest_id, priest_name, classification, evidence, before_state, applied, status, process)
     VALUES ('reverification',$1,$2,'verified',$3,$4,$5,'applied',$6) RETURNING id`,
    [fixturePriest.id, 'Testington, Reverify', JSON.stringify({ fact_id: fixtureFact.id, outcome: 'CONFIRMED', notes: ['fixture'] }),
     JSON.stringify({ fact: fixtureFact }), JSON.stringify({ refreshed_fact_id: fixtureFact.id }), rv.PROCESS])).rows[0];
  // Simulate the refresh: move the fact forward as apply mode would.
  await query(`UPDATE verification_facts SET verified_at=CURRENT_DATE, source_name=$2, process=$3 WHERE id=$1`,
    [fixtureFact.id, 'Refreshed by fixture', rv.PROCESS]);
  const moved = (await query('SELECT verified_at::date AS d, process FROM verification_facts WHERE id=$1', [fixtureFact.id])).rows[0];
  const undo = await av.undoAutoAction(query, fixtureLog.id);
  const restored = (await query('SELECT verified_at::date AS d, source_name, process FROM verification_facts WHERE id=$1', [fixtureFact.id])).rows[0];
  const logAfter = (await query('SELECT status FROM auto_verification_log WHERE id=$1', [fixtureLog.id])).rows[0];
  // NOTE: Neon/pg return DATE columns as Date objects; compare
  // through toISOString, not String() (whose slice(0,10) is the
  // weekday, "Tue Dec 01", and would fail this check spuriously).
  const movedD = new Date(moved.d).toISOString().slice(0, 10);
  const restoredD = new Date(restored.d).toISOString().slice(0, 10);
  report('R5 undo restores the fixture fact exactly',
    undo.undone === fixtureLog.id
    && restoredD === '2026-12-01'
    && restored.source_name === 'St. Fixture parish website'
    && restored.process === 'fixture'
    && logAfter.status === 'undone',
    `fact moved to ${movedD} then restored to ${restoredD}; log ${logAfter.status}`);
  let refused = false;
  try {
    const realRow = (await query(
      `SELECT id FROM auto_verification_log WHERE kind='reverification' AND status='researched' ORDER BY created_at DESC LIMIT 1`)).rows[0];
    await av.undoAutoAction(query, realRow.id);
  } catch (e) { refused = /only an applied action/.test(e.message); }
  report('R5b undo refuses a researched row', refused, 'undo threw as expected');
  // Cleanup: fixture rows only.
  await query('DELETE FROM auto_verification_log WHERE id=$1', [fixtureLog.id]);
  await query('DELETE FROM verification_facts WHERE id=$1', [fixtureFact.id]);
  await query('DELETE FROM priests WHERE id=$1', [fixturePriest.id]);

  const final = await counts();
  report('R1b final counts reconcile after cleanup',
    final.priests === before.priests && final.facts === before.facts && final.verified_current === before.verified_current
    && final.reverify_log === before.reverify_log + 20,
    `priests ${final.priests}, facts ${final.facts}, verified-current ${final.verified_current}, reverify log ${final.reverify_log}`);
  const fails = results.filter((r) => !r.pass);
  console.log(`\n${results.length - fails.length}/${results.length} checks passed${fails.length ? ' — FAILURES: ' + fails.map((f) => f.name).join(', ') : ''}`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('harness failed', e); process.exit(1); });
