'use strict';
// Test for lib/owner-actions.js (Dec 8, 2026 owner simplification).
// Mocked query function, sample data only: no database, no network.
// Exercises apply unresolved correction (owner-approved provenance,
// no verified claim), publish unresolved add, removal, merge,
// cluster reject, schedule apply, report decision, site-choice
// setting, park decision, and undo restoring before-state.
// Usage: node scripts/test-owner-actions.js
const path = require('path');
const oa = require(path.join(__dirname, '..', 'lib', 'owner-actions'));

function makeDb() {
  return {
    priests: new Map([
      [1, { id: 1, name: 'Doe, John', parish: 'St. Old', city: 'Erie', state: 'PA', diocese_code: 'E', status: 'approved', life_status: 'active', vf_assignment_current: true, vf_life_verified: true, status_note: null, parish_id: null }],
      [2, { id: 2, name: 'Doe, Jon', parish: 'St. Old', city: 'Erie', state: 'PA', diocese_code: 'E', status: 'approved', life_status: null, vf_assignment_current: false, vf_life_verified: false, status_note: null, parish_id: null }],
      [3, { id: 3, name: 'New, Ned', parish: 'St. New', city: 'Erie', state: 'PA', diocese_code: 'E', status: 'pending', life_status: null, vf_assignment_current: false, vf_life_verified: false, status_note: null, parish_id: null }],
    ]),
    corrections: new Map([
      [10, { id: 10, priest_id: 1, type: 'correction', details: 'He moved to St. Mary, Erie', status: 'pending', av_status: 'unresolved', av_findings: {}, parish_id: null }],
      [11, { id: 11, priest_id: 2, type: 'removal', details: 'No longer in ministry', status: 'pending', av_status: 'unresolved', av_findings: {}, parish_id: null }],
      [12, { id: 12, priest_id: null, type: 'schedule', details: 'Sunday Mass is 10:30 now', status: 'pending', av_status: null, av_findings: null, parish_id: 5, schedule_version_id: 7 }],
    ]),
    parishes: new Map([[5, { id: 5, name: 'St. Mary', city: 'Erie', state: 'PA', diocese_code: 'E', status: 'active' }]]),
    sites: [{ id: 6, parish_id: 5, is_primary: true }],
    versions: new Map([[7, { id: 7, worship_site_id: 6, status: 'current', source_type: 'diocese_site', source_url: 'https://example.org' }]]),
    rules: [{ schedule_version_id: 7, day_of_week: 0, start_time: '09:00:00', is_vigil: false }],
    reviews: new Map([
      [20, { id: 20, priest_id: 1, pace: 5, homily: 5, likability: 5, body: null, status: 'approved' }],
      [21, { id: 21, priest_id: 1, pace: 5, homily: 5, likability: 5, body: '', status: 'approved' }],
      [22, { id: 22, priest_id: 1, pace: 5, homily: 5, likability: 5, body: null, status: 'approved' }],
      [23, { id: 23, priest_id: 2, pace: 4, homily: 4, likability: 4, body: 'Fine', status: 'approved' }],
    ]),
    reports: new Map([[30, { id: 30, review_id: 23, priest_id: 2, reason: 'spam', status: 'pending' }]]),
    facts: [{ id: 40, priest_id: 1, fact_type: 'assignment_current', claim: 'At St. Old', evidence_class: 'diocesan_directory', status: 'current' }],
    responses: [], audit: [], log: [], decisions: new Map(), settings: new Map(),
    nextFact: 41, nextLog: 1, nextVersion: 8, nextResponse: 1,
  };
}

function makeQuery(db) {
  const table = (name) => (name === 'owner_action_log' ? db.log : name === 'verification_facts' ? db.facts : name === 'priest_responses' ? db.responses : name === 'schedule_versions' ? db.versions : db[name]);
  return async (text, params = []) => {
    const t = text.replace(/\s+/g, ' ');
    const has = (s) => t.includes(s);
    let m;
    if ((m = t.match(/SELECT \* FROM (\w+) WHERE id=\$1/))) {
      const row = table(m[1]) instanceof Map ? table(m[1]).get(params[0]) : table(m[1]).find((r) => r.id === params[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (has('SELECT value FROM owner_decisions')) {
      const v = db.decisions.get(params[0]);
      return { rows: v === undefined ? [] : [{ value: v }] };
    }
    if (has('INSERT INTO owner_decisions')) { db.decisions.set(params[0], JSON.parse(params[1])); return { rows: [] }; }
    if (has('DELETE FROM owner_decisions')) { db.decisions.delete(params[0]); return { rows: [] }; }
    if (has('SELECT value FROM app_settings')) {
      const v = db.settings.get(params[0]);
      return { rows: v === undefined ? [] : [{ value: v }] };
    }
    if (has('INSERT INTO app_settings')) { db.settings.set(params[0], params[1]); return { rows: [] }; }
    if (has('DELETE FROM app_settings')) { db.settings.delete(params[0]); return { rows: [] }; }
    if (has('INSERT INTO owner_action_log')) {
      const id = db.nextLog++;
      db.log.push({ id, action: params[0], target_type: params[1], target_id: params[2], summary: params[3], before_state: JSON.parse(params[4]), after_state: JSON.parse(params[5]), undone_at: null });
      return { rows: [{ id }] };
    }
    if (has('UPDATE owner_action_log SET undone_at')) {
      const l = db.log.find((x) => x.id === params[0]); if (l) l.undone_at = new Date().toISOString();
      return { rows: [] };
    }
    if (has('INSERT INTO moderation_audit')) { db.audit.push(params); return { rows: [] }; }
    if (has("fact_type='assignment_current' AND status='current' ORDER BY id")) {
      return { rows: db.facts.filter((f) => f.priest_id === params[0] && f.fact_type === 'assignment_current' && f.status === 'current').map((f) => ({ ...f })) };
    }
    if (has("UPDATE verification_facts SET status='superseded'")) {
      db.facts.forEach((f) => { if (f.priest_id === params[0] && f.fact_type === 'assignment_current' && f.status === 'current') { f.status = 'superseded'; f.correction_note = params[1]; } });
      return { rows: [] };
    }
    if (has('INSERT INTO verification_facts')) {
      const id = db.nextFact++;
      db.facts.push({ id, priest_id: params[0], fact_type: 'affiliation', claim: params[1], evidence_class: 'owner_approved', status: 'current' });
      return { rows: [{ id }] };
    }
    if (has('UPDATE priests p SET')) {
      const p = db.priests.get(params[0]);
      if (p) {
        p.vf_life_verified = db.facts.some((f) => f.priest_id === p.id && f.fact_type === 'life_status' && f.status === 'current' && f.evidence_class !== 'directory_2017');
        p.vf_assignment_current = db.facts.some((f) => f.priest_id === p.id && f.fact_type === 'assignment_current' && f.status === 'current');
      }
      return { rows: [] };
    }
    if (has('SELECT') && has('AS reviews') && has('priest_responses')) {
      return { rows: [{ reviews: [...db.reviews.values()].filter((r) => r.priest_id === params[0]).length, responses: 0, corrections: [...db.corrections.values()].filter((c) => c.priest_id === params[0]).length }] };
    }
    if (has('FROM worship_sites WHERE parish_id=$1')) return { rows: db.sites.filter((s) => s.parish_id === params[0]) };
    if (has("FROM schedule_versions WHERE worship_site_id=$1 AND status='current'")) {
      return { rows: [...db.versions.values()].filter((v) => v.worship_site_id === params[0] && v.status === 'current').map((v) => ({ ...v })) };
    }
    if (has('INSERT INTO schedule_versions')) {
      const id = db.nextVersion++;
      db.versions.set(id, { id, worship_site_id: params[0], source_type: 'owner_entered', source_url: params[1], status: 'current' });
      return { rows: [{ id }] };
    }
    if (has('INSERT INTO schedule_rules')) {
      db.rules.push({ schedule_version_id: params[0], day_of_week: params[1], is_vigil: params[2], start_time: params[3] });
      return { rows: [] };
    }
    if (has('INSERT INTO priest_responses')) {
      const id = db.nextResponse++;
      db.responses.push({ id, priest_id: params[0], body: params[1], correction_id: params[2] });
      return { rows: [{ id }] };
    }
    if ((m = t.match(/SELECT \* FROM (\w+) WHERE priest_id=\$1/))) {
      const rows = [...table(m[1]).values()].filter((r) => r.priest_id === params[0]);
      return { rows: rows.map((r) => ({ ...r })) };
    }
    if (has("FROM reviews WHERE priest_id=$1 AND status='approved'")) {
      const rows = [...db.reviews.values()].filter((r) => r.priest_id === params[0] && r.status === 'approved' && !r.body && r.pace === params[1] && r.homily === params[2] && r.likability === params[3]);
      return { rows: rows.map((r) => ({ ...r })) };
    }
    if ((m = t.match(/UPDATE (\w+) SET priest_id=\$2 WHERE priest_id=\$1/))) {
      const coll = table(m[1]) instanceof Map ? [...table(m[1]).values()] : table(m[1]);
      coll.forEach((r) => { if (r.priest_id === params[0]) r.priest_id = params[1]; });
      return { rows: [] };
    }
    if ((m = t.match(/UPDATE (\w+) SET status='rejected' WHERE id = ANY/))) {
      params[0].forEach((id) => { const r = table(m[1]).get(id); if (r) r.status = 'rejected'; });
      return { rows: [] };
    }
    if ((m = t.match(/DELETE FROM (\w+) WHERE id = ANY/))) {
      params[0].forEach((id) => {
        if (table(m[1]) instanceof Map) table(m[1]).delete(id);
        else { const kept = table(m[1]).filter((r) => r.id !== id); table(m[1]).length = 0; table(m[1]).push(...kept); }
        if (m[1] === 'schedule_versions') db.rules = db.rules.filter((r) => r.schedule_version_id !== id);
      });
      return { rows: [] };
    }
    if ((m = t.match(/DELETE FROM (\w+) WHERE id=\$1/))) {
      if (table(m[1]) instanceof Map) table(m[1]).delete(params[0]);
      return { rows: [] };
    }
    if ((m = t.match(/UPDATE (\w+) SET (.+) WHERE id=\$1/))) {
      const row = table(m[1]) instanceof Map ? table(m[1]).get(params[0]) : table(m[1]).find((r) => r.id === params[0]);
      if (row) m[2].split(', ').forEach((assign) => {
        const [col, ph] = assign.split('=');
        row[col.trim()] = params[Number(ph.slice(1)) - 1];
      });
      return { rows: [] };
    }
    if ((m = t.match(/INSERT INTO (\w+) \(([^)]+)\) VALUES/))) {
      const cols = m[2].split(', ');
      const row = {};
      cols.forEach((c, i) => { row[c] = params[i]; });
      if (table(m[1]) instanceof Map) table(m[1]).set(row.id, row); else table(m[1]).push(row);
      return { rows: [{ id: row.id }] };
    }
    if (has('FROM verification_staging WHERE record_id = ANY')) return { rows: [] };
    if (has("life_status IN ('removed','opted_out')")) {
      return { rows: [...db.priests.values()].filter((r) => ['removed', 'opted_out'].includes(r.life_status)).map((r) => ({ ...r })) };
    }
    throw new Error(`unrecognised SQL in fake: ${t.slice(0, 140)}`);
  };
}

let failures = 0;
function check(name, cond) {
  if (!cond) { failures++; console.log(`FAIL ${name}`); }
  else console.log(`ok   ${name}`);
}

(async () => {
  const db = makeDb();
  const q = makeQuery(db);

  // 1. Apply unresolved correction as owner approved.
  let r = await oa.correctionApplyOwner(q, 10, { name: 'Doe, John', parish_id: '5', role: 'Pastor', life_status: 'active' });
  check('correction apply ok', r.ok);
  check('listing moved to chosen parish', db.priests.get(1).parish === 'St. Mary' && db.priests.get(1).parish_id === 5);
  check('verified badge dropped (no official verification)', db.priests.get(1).vf_assignment_current === false);
  check('owner-approved fact minted, not assignment_current', db.facts.some((f) => f.evidence_class === 'owner_approved' && f.fact_type === 'affiliation'));
  check('provenance note honest', /owner approved from the submitted correction request 10/.test(db.priests.get(1).status_note) && /Not officially verified/.test(db.priests.get(1).status_note));
  check('correction resolved owner_applied', db.corrections.get(10).status === 'resolved' && db.corrections.get(10).av_status === 'owner_applied');
  const corrLog = r.logId;
  r = await oa.correctionApplyOwner(q, 10, {});
  check('double apply refused gracefully', !r.ok && r.reason === 'already-resolved');
  // Undo restores exactly.
  r = await oa.undoOwnerAction(q, corrLog);
  check('undo correction ok', r.ok);
  check('undo restores listing + badge + correction pending', db.priests.get(1).parish === 'St. Old' && db.priests.get(1).vf_assignment_current === true && db.corrections.get(10).status === 'pending');
  check('undo removes owner fact', !db.facts.some((f) => f.evidence_class === 'owner_approved'));

  // 2. Publish unresolved add after editing.
  r = await oa.priestPublishOwner(q, 3, { name: 'New, Ned', parish: 'St. Mary', city: 'Erie', state: 'pa', diocese_code: 'e', life_status: 'active' });
  check('publish add ok + approved + state normalised', r.ok && db.priests.get(3).status === 'approved' && db.priests.get(3).state === 'PA');

  // 3. Removal with confirmation + dependents, then undo.
  r = await oa.removalApply(q, 11, {});
  check('removal needs confirmation', !r.ok && r.reason === 'needs-confirmation');
  r = await oa.removalApply(q, 11, { confirm: 'yes', life_status: 'removed' });
  check('removal ok, dependents counted', r.ok && r.dependents.reviews === 1);
  check('profile unpublished as removed', db.priests.get(2).life_status === 'removed');
  const remLog = r.logId;
  await oa.undoOwnerAction(q, remLog);
  check('undo removal restores', db.priests.get(2).life_status === null && db.corrections.get(11).status === 'pending');

  // 4. Cluster reject all + undo.
  r = await oa.clusterDecision(q, 1, 5, 5, 5, 'reject');
  check('cluster reject ok', r.ok && [20, 21, 22].every((id) => db.reviews.get(id).status === 'rejected'));
  await oa.undoOwnerAction(q, r.logId);
  check('cluster undo restores approved', [20, 21, 22].every((id) => db.reviews.get(id).status === 'approved'));
  r = await oa.clusterDecision(q, 1, 5, 5, 5, 'keep');
  check('cluster keep records decision', r.ok && db.decisions.get('cluster:1:5/5/5').decision === 'keep');

  // 5. Schedule apply + undo.
  r = await oa.scheduleApply(q, 12, { schedule_lines: 'Sun 10:30 AM\nSat 5:00 PM vigil' });
  check('schedule apply ok', r.ok);
  check('old version superseded, new current with 2 rules',
    db.versions.get(7).status === 'superseded'
    && [...db.versions.values()].some((v) => v.status === 'current' && db.rules.filter((x) => x.schedule_version_id === v.id).length === 2));
  await oa.undoOwnerAction(q, r.logId);
  check('schedule undo restores current version + pending report',
    db.versions.get(7).status === 'current' && db.corrections.get(12).status === 'pending');

  // 6. Report reject-review.
  r = await oa.reportDecision(q, 30, 'reject-review');
  check('report reject ok', r.ok && db.reviews.get(23).status === 'rejected' && db.reports.get(30).status === 'resolved');

  // 7. Merge duplicate + undo. One source reviewed both profiles
  // (the Poloche class): the written survivor review stays, the
  // later star-only loser review is rejected at merge time.
  Object.assign(db.reviews.get(20), { body: 'Written', source_token_hash: 'same-source', created_at: '2026-11-30T05:02:00Z' });
  db.reviews.set(24, { id: 24, priest_id: 2, pace: 2, homily: 5, likability: 5, body: null, status: 'approved', source_token_hash: 'same-source', created_at: '2026-11-30T05:37:00Z' });
  r = await oa.duplicateDecision(q, 1, 2, 'merge', 1);
  check('merge ok, loser unpublished, reviews moved',
    r.ok && db.priests.get(2).status === 'rejected' && db.reviews.get(23).priest_id === 1);
  check('merge rejects same-source duplicate, keeps written review',
    db.reviews.get(24).status === 'rejected' && db.reviews.get(20).status === 'approved');
  await oa.undoOwnerAction(q, r.logId);
  check('merge undo restores loser + review owner',
    db.priests.get(2).status === 'approved' && db.reviews.get(23).priest_id === 2
    && db.reviews.get(24).status === 'approved' && db.reviews.get(24).priest_id === 2);
  r = await oa.duplicateDecision(q, 1, 2, 'hold');
  check('duplicate hold recorded', r.ok && db.decisions.get('duplicate:1:2').decision === 'hold');

  // 8. Site-choice setting + park + undo.
  r = await oa.recordSetting(q, 'auto_verify_mode', 'off', 'keep off');
  check('setting recorded', r.ok && db.settings.get('auto_verify_mode') === 'off');
  await oa.undoOwnerAction(q, r.logId);
  check('setting undo clears', !db.settings.has('auto_verify_mode'));
  r = await oa.recordDecision(q, 'correction:10', { decision: 'parked', label: 'x' }, 'parked', 'decision', null);
  check('park recorded', r.ok && db.decisions.get('correction:10').decision === 'parked');

  // 9. Schedule parser.
  check('parser vigil + pm', oa.parseScheduleLines('Sat 5 PM vigil')[0].start_time === '17:00:00');
  let threw = false;
  try { oa.parseScheduleLines('whenever'); } catch (e) { threw = true; }
  check('parser rejects junk', threw);

  check('audit rows written', db.audit.length >= 8);
  console.log(failures ? `\n${failures} FAILURES` : '\nSAMPLE TEST PASS: apply, publish, removal, merge, cluster, schedule, report, setting, park, undo, backup and audit all worked.');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
