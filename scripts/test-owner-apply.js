'use strict';
// Test for the owner apply flow (Dec 7, 2026): lib/auto-verify.js
// applyOwnerCorrection / applyOwnerAdd.
//
// Runs entirely against a mocked query function: no database, no
// network, no writes anywhere. It verifies the guards (already
// resolved, not verified, no destination, dependents, out of scope),
// the happy paths (assignment, retirement, death, add), the
// before-state backup and owner provenance on the log and audit
// rows, and that an owner-applied assignment undoes exactly through
// the pipeline's own undo path.
//
// Usage: node scripts/test-owner-apply.js
const path = require('path');
const av = require(path.join(__dirname, '..', 'lib', 'auto-verify'));

const OWNER_PROCESS = 'owner-apply-2026-12';
const EV = { org: 'Diocese of Test', url: 'https://diocese.example/clergy', evidenceClass: 'diocesan_announcement', role: 'pastor' };

function makeDb() {
  const db = {
    priests: new Map(),
    corrections: new Map(),
    facts: [],
    logs: [],
    audit: [],
    reviews: [],
    responses: [],
    parishes: [],
    nextFact: 1,
    nextLog: 1,
    statements: [],
  };
  return db;
}

// Minimal fake for the query function the lib expects. It matches
// on distinctive SQL fragments and keeps the in-memory tables
// consistent enough for the apply/undo paths. Anything it does not
// recognise throws, so a new SQL shape fails loudly instead of
// silently passing.
function makeQuery(db) {
  const q = async (text, params = []) => {
    db.statements.push(text.replace(/\s+/g, ' ').slice(0, 110));
    const has = (s) => text.includes(s);
    // --- selects ---
    if (has('SELECT * FROM corrections WHERE id=$1')) {
      const c = db.corrections.get(params[0]);
      return { rows: c ? [{ ...c, av_findings: c.av_findings }] : [] };
    }
    if (has('SELECT * FROM priests WHERE id=$1')) {
      const p = db.priests.get(params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    if (has('SELECT 1 FROM priests WHERE id=$1')) {
      return { rows: db.priests.has(params[0]) ? [{ '?column?': 1 }] : [] };
    }
    if (has('(SELECT COUNT(*) FROM reviews WHERE priest_id=$1)') && has('priest_responses')) {
      return { rows: [{ reviews: db.reviews.filter((r) => r.priest_id === params[0]).length, responses: db.responses.filter((r) => r.priest_id === params[0]).length }] };
    }
    if (has("SELECT * FROM parishes WHERE status='active'")) {
      const rows = db.parishes.filter((p) => p.status === 'active' && (!params[0] || p.state === params[0]));
      return { rows: rows.map((p) => ({ ...p })) };
    }
    if (has('SELECT * FROM verification_facts WHERE priest_id=$1 ORDER BY id')) {
      return { rows: db.facts.filter((f) => f.priest_id === params[0]).map((f) => ({ ...f })) };
    }
    if (has('SELECT * FROM auto_verification_log WHERE id=$1')) {
      const l = db.logs.find((x) => x.id === params[0]);
      return { rows: l ? [{ ...l }] : [] };
    }
    if (has("FROM auto_verification_log WHERE kind='add_priest'")) {
      const rows = db.logs.filter((l) => l.kind === 'add_priest' && l.priest_id === params[0] && l.status === 'researched');
      rows.sort((a, b) => b.id - a.id);
      return { rows: rows.slice(0, 1).map((l) => ({ ...l })) };
    }
    if (has('SELECT * FROM corrections WHERE priest_id=$1')) {
      return { rows: [...db.corrections.values()].filter((c) => c.priest_id === params[0]).map((c) => ({ ...c })) };
    }
    if (has('SELECT id, priest_id, status FROM verification_facts WHERE id = ANY')) {
      return { rows: db.facts.filter((f) => params[0].includes(f.id)).map((f) => ({ id: f.id, priest_id: f.priest_id, status: f.status })) };
    }
    if (has('SELECT setval(')) return { rows: [{ setval: 1 }] };
    // --- inserts ---
    if (has('INSERT INTO auto_verification_log')) {
      const log = { id: db.nextLog++, kind: params[0], correction_id: params[1], priest_id: params[2], priest_name: params[3], classification: 'verified', evidence: JSON.parse(params[4]), before_state: JSON.parse(params[5]), status: 'applying', process: params[6] };
      db.logs.push(log);
      return { rows: [{ id: log.id }] };
    }
    if (has('INSERT INTO verification_facts (priest_id, fact_type, claim, source_name, source_url, source_date, verified_at, evidence_class, what_it_proves, process, status, location_type, current_as_of, evidence_basis, current_as_of_label)')) {
      const f = { id: db.nextFact++, priest_id: params[0], fact_type: params[1], claim: params[2], source_name: params[3], source_url: params[4], source_date: params[5], verified_at: params[6], evidence_class: params[7], what_it_proves: params[8], process: params[9], status: 'current', previous_value: null, correction_note: null, location_type: params[10], current_as_of: params[11], evidence_basis: params[12], current_as_of_label: params[13] };
      db.facts.push(f);
      return { rows: [{ id: f.id }] };
    }
    if (has('INSERT INTO verification_facts (')) {
      // Restore path: dynamic column list.
      const cols = text.match(/INSERT INTO verification_facts \(([^)]+)\)/)[1].split(',').map((s) => s.trim());
      const f = {};
      cols.forEach((c, i) => { f[c] = params[i]; });
      if (!db.facts.find((x) => x.id === f.id)) db.facts.push(f);
      return { rows: [] };
    }
    if (has('INSERT INTO priests (')) {
      const cols = text.match(/INSERT INTO priests \(([^)]+)\)/)[1].split(',').map((s) => s.trim());
      const row = {};
      cols.forEach((c, i) => { row[c] = params[i]; });
      db.priests.set(row.id, row);
      return { rows: [] };
    }
    if (has('INSERT INTO corrections (')) {
      const cols = text.match(/INSERT INTO corrections \(([^)]+)\)/)[1].split(',').map((s) => s.trim());
      const row = {};
      cols.forEach((c, i) => { row[c] = params[i]; });
      db.corrections.set(row.id, row);
      return { rows: [] };
    }
    if (has('INSERT INTO moderation_audit')) {
      db.audit.push({ action: params[0], target_type: params[1], target_id: params[2], detail: params[3] });
      return { rows: [] };
    }
    // --- updates ---
    if (has("UPDATE verification_facts SET status='superseded'")) {
      const out = [];
      for (const f of db.facts) {
        if (f.priest_id === params[0] && f.fact_type === params[1] && f.status === 'current') {
          f.status = 'superseded'; f.previous_value = f.claim; f.correction_note = params[2];
          out.push({ id: f.id });
        }
      }
      return { rows: out };
    }
    if (has("UPDATE priests SET parish=$2, city=$3, state=$4, parish_id=$5, life_status='active'")) {
      const p = db.priests.get(params[0]);
      Object.assign(p, { parish: params[1], city: params[2], state: params[3], parish_id: params[4], life_status: 'active', verification_status: 'verified', verification_source: params[5], status_note: params[6], verified_at: '2026-12-07', assignment_location_type: 'parish' });
      return { rows: [] };
    }
    if (has("UPDATE priests SET life_status='retired'")) {
      const p = db.priests.get(params[0]);
      Object.assign(p, { life_status: 'retired', verification_status: 'verified', verification_source: params[1], status_note: params[2], verified_at: '2026-12-07' });
      return { rows: [] };
    }
    if (has("UPDATE priests SET status='approved', parish=$2")) {
      const p = db.priests.get(params[0]);
      Object.assign(p, { status: 'approved', parish: params[1], city: params[2], state: params[3], parish_id: params[4], life_status: 'active', verification_status: 'verified', verification_source: params[5], status_note: params[6], verified_at: '2026-12-07' });
      return { rows: [] };
    }
    if (has('vf_life_verified = EXISTS')) {
      const p = db.priests.get(params[0]);
      p.vf_life_verified = db.facts.some((f) => f.priest_id === params[0] && f.fact_type === 'life_status' && f.status === 'current' && f.evidence_class !== 'directory_2017');
      const cur = db.facts.filter((f) => f.priest_id === params[0] && f.fact_type === 'assignment_current' && f.status === 'current');
      p.vf_assignment_current = cur.length > 0;
      p.assignment_location_type = cur.length ? (([...cur].reverse().find((f) => f.location_type) || {}).location_type || p.assignment_location_type || null) : null;
      return { rows: [] };
    }
    if (has('UPDATE priests SET name=$2')) {
      // restoreFromBefore priest restore: params [id, ...UNDO_PRIEST_COLS]
      const cols = ['name', 'parish', 'city', 'state', 'diocese_code', 'ordination_year', 'source', 'user_added', 'zip', 'status', 'life_status', 'verification_status', 'verification_source', 'status_note', 'death_date', 'verified_at', 'parish_id', 'vf_life_verified', 'vf_assignment_current', 'vf_source_date', 'vf_current_as_of', 'vf_evidence_basis', 'vf_current_label', 'assignment_location_type'];
      const p = db.priests.get(params[0]);
      cols.forEach((c, i) => { p[c] = params[i + 1]; });
      return { rows: [] };
    }
    if (has("UPDATE verification_facts SET status='withdrawn'")) {
      const f = db.facts.find((x) => x.id === params[0]);
      if (f) { f.status = 'withdrawn'; f.correction_note = params[1]; }
      return { rows: [] };
    }
    if (has("UPDATE verification_facts SET status='current' WHERE id=$1")) {
      const f = db.facts.find((x) => x.id === params[0]);
      if (f) f.status = 'current';
      return { rows: [] };
    }
    if (has('UPDATE verification_facts SET priest_id=$2')) {
      // re-verification fact refresh restore; not exercised here.
      return { rows: [] };
    }
    if (has('UPDATE auto_verification_log SET status=$2, applied=$3')) {
      const l = db.logs.find((x) => x.id === params[0]);
      l.status = params[1];
      if (params[2] != null) l.applied = JSON.parse(params[2]);
      return { rows: [] };
    }
    if (has('UPDATE auto_verification_log SET before_state=$2')) {
      const l = db.logs.find((x) => x.id === params[0]);
      l.before_state = JSON.parse(params[1]);
      return { rows: [] };
    }
    if (has('UPDATE auto_verification_log SET status=$2, undone_at=NOW()')) {
      const l = db.logs.find((x) => x.id === params[0]);
      l.status = params[1]; l.undone_at = '2026-12-07';
      return { rows: [] };
    }
    if (has("UPDATE corrections SET status='resolved', av_status='verified_applied'")) {
      const c = db.corrections.get(params[0]);
      if (c && c.status === 'pending') {
        c.status = 'resolved'; c.av_status = 'verified_applied';
        c.av_findings = { ...(c.av_findings || {}), ...JSON.parse(params[1]) };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (has("UPDATE corrections SET status='pending', av_status='unresolved'")) {
      const c = db.corrections.get(params[0]);
      if (c) {
        c.status = 'pending'; c.av_status = 'unresolved';
        c.av_findings = { ...(c.av_findings || {}), ...JSON.parse(params[1]) };
      }
      return { rows: [] };
    }
    if (has('UPDATE corrections SET av_status=')) {
      return { rows: [] };
    }
    if (has('DELETE FROM verification_facts WHERE priest_id=$1')) {
      db.facts = db.facts.filter((f) => f.priest_id !== params[0]);
      return { rows: [] };
    }
    if (has('DELETE FROM priests WHERE id=$1')) {
      db.priests.delete(params[0]);
      return { rows: [] };
    }
    if (has("life_status IN ('removed','opted_out')")) {
      return { rows: [...db.priests.values()].filter((r) => ['removed', 'opted_out'].includes(r.life_status)).map((r) => ({ ...r })) };
    }
    throw new Error(`fake query cannot handle: ${text.slice(0, 120)}`);
  };
  return q;
}

function priestRow(over) {
  return { id: 100, name: 'Test, Father', parish: 'St. Rose of Lima', city: 'New York', state: 'NY', diocese_code: 'NY', ordination_year: 1990, source: '2017', user_added: false, zip: null, status: 'approved', life_status: null, verification_status: null, verification_source: null, status_note: null, death_date: null, verified_at: null, parish_id: 10, vf_life_verified: false, vf_assignment_current: false, created_at: '2026-01-01', ...over };
}
function correctionRow(over) {
  return { id: 50, priest_id: 100, type: 'correction', details: 'I am now serving at St. Mary in Albany', status: 'pending', av_status: 'verified', av_findings: { confirming: EV, changeKind: 'assignment', dest: { id: 20, name: 'St. Mary', city: 'Albany', state: 'NY' }, notes: [] }, parish_id: null, created_at: '2026-12-06', ...over };
}

const results = [];
function report(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail || ''}`);
}

async function main() {
  // 1. Assignment happy path, then undo.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(100, priestRow());
    db.facts.push({ id: 1, priest_id: 100, fact_type: 'assignment_current', claim: 'Serving at St. Rose of Lima, New York.', source_name: '2017 directory', source_url: null, source_date: null, verified_at: '2017-01-01', evidence_class: 'directory_2017', what_it_proves: '', process: 'seed', status: 'current', previous_value: null, correction_note: null });
    db.nextFact = 2;
    db.corrections.set(50, correctionRow());
    const r = await av.applyOwnerCorrection(q, 50);
    const p = db.priests.get(100);
    const c = db.corrections.get(50);
    const log = db.logs.find((l) => l.id === r.logId);
    report('1a assignment applies', r.ok && r.kind === 'assignment' && p.parish === 'St. Mary' && p.city === 'Albany' && p.verification_status === 'verified',
      `ok=${r.ok} what=${r.what}`);
    report('1b correction marked applied', c.status === 'resolved' && c.av_status === 'verified_applied' && c.av_findings.applied_by_owner && c.av_findings.applied_log_id === r.logId,
      `status=${c.status} av=${c.av_status}`);
    report('1c owner provenance on log', log && log.status === 'applied' && log.process === OWNER_PROCESS && log.before_state.priest.parish === 'St. Rose of Lima',
      `process=${log && log.process} before=${log && log.before_state.priest.parish}`);
    report('1d owner audit rows', db.audit.some((a) => a.action === 'priest_corrected' && a.detail.startsWith('owner applied')) && db.audit.some((a) => a.action === 'correction_applied'),
      db.audit.map((a) => a.action).join(','));
    report('1e facts minted with owner process', db.facts.filter((f) => f.status === 'current' && f.process === OWNER_PROCESS).length === 2 && db.facts.find((f) => f.id === 1).status === 'superseded' && p.vf_assignment_current === true,
      `current-owner-facts=${db.facts.filter((f) => f.status === 'current' && f.process === OWNER_PROCESS).length}`);
    const u = await av.undoAutoAction(q, r.logId);
    const p2 = db.priests.get(100);
    const c2 = db.corrections.get(50);
    report('1f undo restores exactly', u.undone === r.logId && p2.parish === 'St. Rose of Lima' && p2.city === 'New York' && db.facts.filter((f) => f.process === OWNER_PROCESS && f.status === 'withdrawn').length === 2 && db.facts.find((f) => f.id === 1).status === 'current' && c2.status === 'pending' && c2.av_status === 'unresolved',
      `parish=${p2.parish} corr=${c2.status}/${c2.av_status}`);
  }

  // 2. Legacy findings: no dest/changeKind, one parish named.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(100, priestRow());
    db.parishes.push({ id: 20, name: 'St. Mary', city: 'Albany', state: 'NY', status: 'active', diocese_code: 'ALB' });
    db.corrections.set(50, correctionRow({ av_findings: { confirming: EV, notes: [] } }));
    const r = await av.applyOwnerCorrection(q, 50);
    report('2 legacy findings resolve dest', r.ok && db.priests.get(100).parish === 'St. Mary', `ok=${r.ok} reason=${r.reason || ''}`);
  }

  // 3. Ambiguous: two parishes named, no dest in findings.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(100, priestRow());
    db.parishes.push({ id: 21, name: 'St. John Chrysostom', city: 'Bronx', state: 'NY', status: 'active', diocese_code: 'NY' });
    db.parishes.push({ id: 22, name: 'St. Thomas Aquinas', city: 'Bronx', state: 'NY', status: 'active', diocese_code: 'NY' });
    db.corrections.set(50, correctionRow({ details: 'I am currently the Pastor of St. John Chrysostom and St. Thomas Aquinas Churches in the Bronx NY', av_findings: { confirming: EV, notes: [] } }));
    const before = db.statements.length;
    const r = await av.applyOwnerCorrection(q, 50);
    const writes = db.statements.slice(before).filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s));
    report('3 ambiguous refuses, no writes', !r.ok && r.reason === 'no-destination' && writes.length === 0 && db.priests.get(100).parish === 'St. Rose of Lima',
      `reason=${r.reason} writes=${writes.length}`);
  }

  // 4. Already resolved.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(100, priestRow());
    db.corrections.set(50, correctionRow({ status: 'resolved', av_status: 'verified_applied' }));
    const n = db.statements.length;
    const r = await av.applyOwnerCorrection(q, 50);
    const writes = db.statements.slice(n).filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s));
    report('4 already-resolved is a graceful no-op', !r.ok && r.reason === 'already-resolved' && writes.length === 0, `reason=${r.reason}`);
  }

  // 5. Not verified.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(100, priestRow());
    db.corrections.set(50, correctionRow({ av_status: 'unresolved' }));
    const r = await av.applyOwnerCorrection(q, 50);
    report('5 unverified refuses', !r.ok && r.reason === 'not-verified' && db.logs.length === 0, `reason=${r.reason}`);
  }

  // 6. Out of scope: reply.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(100, priestRow());
    db.corrections.set(50, correctionRow({ type: 'reply', av_status: 'verified' }));
    const r = await av.applyOwnerCorrection(q, 50);
    report('6 reply is out of scope', !r.ok && r.reason === 'out-of-scope', `reason=${r.reason}`);
  }

  // 7. Death with dependents refuses; priest stays.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(100, priestRow());
    db.reviews.push({ priest_id: 100 });
    db.corrections.set(50, correctionRow({ details: 'Father Test died on 2026-01-15', av_findings: { confirming: EV, changeKind: 'death', deathDate: '2026-01-15', notes: [] } }));
    const r = await av.applyOwnerCorrection(q, 50);
    report('7 death with dependents refuses', !r.ok && r.reason === 'dependents' && db.priests.has(100), `reason=${r.reason}`);
  }

  // 8. Death without dependents applies and undoes.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(100, priestRow());
    db.facts.push({ id: 1, priest_id: 100, fact_type: 'assignment_current', claim: 'Serving at St. Rose of Lima.', source_name: '2017 directory', source_url: null, source_date: null, verified_at: '2017-01-01', evidence_class: 'directory_2017', what_it_proves: '', process: 'seed', status: 'current', previous_value: null, correction_note: null });
    db.nextFact = 2;
    db.corrections.set(50, correctionRow({ details: 'Father Test died on 2026-01-15', av_findings: { confirming: EV, changeKind: 'death', deathDate: '2026-01-15', notes: [] } }));
    const r = await av.applyOwnerCorrection(q, 50);
    report('8a death applies with backup', r.ok && r.kind === 'death' && !db.priests.has(100) && db.logs.find((l) => l.id === r.logId).before_state.priest.parish === 'St. Rose of Lima',
      `ok=${r.ok} what=${r.what}`);
    const u = await av.undoAutoAction(q, r.logId);
    report('8b death undo restores priest', u.undone === r.logId && db.priests.has(100) && db.priests.get(100).parish === 'St. Rose of Lima' && db.facts.some((f) => f.id === 1),
      `restored=${db.priests.has(100)}`);
  }

  // 9. Retirement.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(100, priestRow());
    db.corrections.set(50, correctionRow({ details: 'Father Test has retired', av_findings: { confirming: EV, changeKind: 'retirement', notes: [] } }));
    const r = await av.applyOwnerCorrection(q, 50);
    report('9 retirement applies', r.ok && r.kind === 'retirement' && db.priests.get(100).life_status === 'retired' && db.corrections.get(50).av_status === 'verified_applied',
      `ok=${r.ok} life=${db.priests.get(100).life_status}`);
  }

  // 10. Add happy path.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(200, priestRow({ id: 200, name: 'New, Father', parish: 'St. Mary', city: 'Albany', state: 'NY', status: 'pending', user_added: true, parish_id: null }));
    db.logs.push({ id: 1, kind: 'add_priest', correction_id: null, priest_id: 200, priest_name: 'New, Father', classification: 'verified', evidence: { confirming: EV, changeKind: 'add', dest: { id: 20, name: 'St. Mary', city: 'Albany', state: 'NY' }, notes: [] }, before_state: null, status: 'researched', process: 'auto-verification-2026-12' });
    db.nextLog = 2;
    const r = await av.applyOwnerAdd(q, 200);
    const p = db.priests.get(200);
    const log = db.logs.find((l) => l.id === r.logId);
    report('10 add publishes with verification', r.ok && r.kind === 'add' && p.status === 'approved' && p.verification_status === 'verified' && p.parish === 'St. Mary' && log.process === OWNER_PROCESS && db.facts.filter((f) => f.priest_id === 200 && f.status === 'current').length === 3,
      `ok=${r.ok} status=${p.status} facts=${db.facts.filter((f) => f.priest_id === 200).length}`);
  }

  // 11. Add never verified refuses.
  {
    const db = makeDb();
    const q = makeQuery(db);
    db.priests.set(200, priestRow({ id: 200, name: 'New, Father', parish: 'St. Mary', city: 'Albany', state: 'NY', status: 'pending', user_added: true, parish_id: null }));
    const r = await av.applyOwnerAdd(q, 200);
    report('11 unverified add refuses', !r.ok && r.reason === 'not-verified' && db.priests.get(200).status === 'pending', `reason=${r.reason}`);
  }

  // 12. Missing correction.
  {
    const db = makeDb();
    const q = makeQuery(db);
    const r = await av.applyOwnerCorrection(q, 999);
    report('12 missing correction refuses', !r.ok && r.reason === 'not-found', `reason=${r.reason}`);
  }

  // 13. Parish checker cannot disguise or overwrite typed cache.
  {
    const db = makeDb(); const q = makeQuery(db);
    db.priests.set(100, priestRow({ parish: 'Sample Abbey', parish_id: null, assignment_location_type: 'abbey', vf_assignment_current: true }));
    db.facts.push({ id: 1, priest_id: 100, fact_type: 'assignment_current', claim: 'Listed at Sample Abbey (abbey).', source_name: 'Abbey', source_url: 'https://example.org', source_date: '2026-12-01', verified_at: '2026-12-01', evidence_class: 'sweep_other', what_it_proves: '', process: 'staging', status: 'current', previous_value: null, correction_note: null, location_type: 'abbey' });
    db.nextFact = 2; db.corrections.set(50, correctionRow());
    const r = await av.applyOwnerCorrection(q, 50);
    report('13a parish apply replaces abbey cache and types fact', r.ok && db.priests.get(100).assignment_location_type === 'parish' && db.facts.some((f) => f.status === 'current' && f.fact_type === 'assignment_current' && f.location_type === 'parish'));
    await av.undoAutoAction(q, r.logId);
    report('13b undo restores abbey cache', db.priests.get(100).parish === 'Sample Abbey' && db.priests.get(100).assignment_location_type === 'abbey');
    db.corrections.set(51, correctionRow({ id: 51, av_findings: { confirming: EV, changeKind: 'assignment', dest: { id: null, name: 'Other Monastery', city: 'Albany', state: 'NY' }, notes: [] } }));
    const bad = await av.applyOwnerCorrection(q, 51);
    report('13c non-parish destination refused', !bad.ok && bad.reason === 'no-destination' && db.priests.get(100).parish === 'Sample Abbey');
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? ` — FAILING: ${failed.map((f) => f.name).join(', ')}` : ''}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
