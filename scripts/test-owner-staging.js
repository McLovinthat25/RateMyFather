'use strict';
// Sample-data test for verification_staging owner review
// (migration 025, Dec 8, 2026). Mocked query, no database, no
// network, no real staging row touched. Exercises: verified_current
// approve with edited fields, stale-evidence refusal then
// verified_as_of publish, ambiguous refusal, save edits, park /
// unpark, reject, not_listed (badge drops, life status kept, no
// absence reason), deceased without/with death date, duplicate
// submit refusal, and undo restoring staging + priest + facts.
// Usage: node scripts/test-owner-staging.js
const path = require('path');
const oa = require(path.join(__dirname, '..', 'lib', 'owner-actions'));

const freshDate = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
const staleDate = new Date(Date.now() - 800 * 86400000).toISOString().slice(0, 10);

function priest(id, extra) {
  return Object.assign({
    id, name: `Sample, Priest${id}`, parish: 'St. Old', city: 'Erie', state: 'PA',
    diocese_code: 'E', status: 'approved', life_status: 'active',
    verification_status: 'verified', verification_source: 'old source',
    status_note: null, death_date: null, verified_at: null, parish_id: 99,
    vf_life_verified: true, vf_assignment_current: true, vf_source_date: staleDate,
  }, extra || {});
}
function staging(id, recordId, extra) {
  return Object.assign({
    id, run_id: 'sample-run', record_id: recordId, name: `Sample, Priest${recordId}`,
    diocese_code: 'E', decision: 'verified_current', new_parish: 'St. New',
    new_city: 'Erie', new_state: 'PA', new_role: 'Pastor', death_date: null,
    source_url: 'https://example.org/directory', source_title: 'Example Diocese Directory',
    source_tier: 1, source_date: freshDate, accessed_date: freshDate,
    quote: 'Sample Priest, Pastor, St. New', match_basis: 'name match',
    confidence: 'medium', flags: null, published: false,
    review_status: 'pending', reviewed_at: null,
  }, extra || {});
}

function makeDb() {
  return {
    priests: new Map([[1, priest(1)], [2, priest(2)], [3, priest(3)], [4, priest(4)], [5, priest(5)], [6, priest(6)], [7, priest(7)], [8, priest(8)], [9, priest(9, { status: 'rejected', life_status: 'removed' })], [10, priest(10)], [11, priest(11)]]),
    verification_staging: new Map([
      [101, staging(101, 1)],
      [102, staging(102, 2, { source_date: staleDate, source_title: 'Clergy appointments announcement', source_url: 'https://example.org/appointments' })],
      [103, staging(103, 3, { decision: 'ambiguous', flags: 'human_review' })],
      [104, staging(104, 4, { decision: 'not_listed', new_parish: null, new_city: null, new_state: null, new_role: null, quote: null })],
      [105, staging(105, 5, { decision: 'deceased', new_parish: null, new_city: null, new_state: null, new_role: null })],
      [106, staging(106, 6, { new_parish: 'Sample Abbey', new_role: null })],
      [107, staging(107, 7, { new_parish: 'United States Province', new_role: null })],
      [108, staging(108, 8, { decision: 'listed_no_assignment', new_parish: null, new_city: null, new_state: null, new_role: null, quote: 'Sample, Priest8' })],
      [109, staging(109, 9)],
      [110, staging(110, 10, { decision: 'on_leave', new_parish: null, new_city: null, new_state: null, new_role: null, quote: 'Sample Priest10 granted a leave of absence' })],
      [111, staging(111, 11, { decision: 'suspended', new_parish: null, new_city: null, new_state: null, new_role: null, quote: null })],
    ]),
    facts: [
      { id: 201, priest_id: 1, fact_type: 'assignment_current', claim: 'At St. Old', source_name: 'old', source_url: null, source_date: staleDate, verified_at: staleDate, evidence_class: 'sweep_other', what_it_proves: 'old', process: 'sample', status: 'current', previous_value: null, correction_note: null },
      { id: 202, priest_id: 4, fact_type: 'assignment_current', claim: 'At St. Old', source_name: 'old', source_url: null, source_date: staleDate, verified_at: staleDate, evidence_class: 'sweep_other', what_it_proves: 'old', process: 'sample', status: 'current', previous_value: null, correction_note: null },
      { id: 203, priest_id: 4, fact_type: 'life_status', claim: 'Living', source_name: 'old', source_url: null, source_date: null, verified_at: staleDate, evidence_class: 'sweep_other', what_it_proves: 'old', process: 'sample', status: 'current', previous_value: null, correction_note: null },
    ],
    log: [], audit: [], nextFact: 300, nextLog: 1,
  };
}

function makeQuery(db) {
  const coll = (name) => (name === 'verification_facts' ? db.facts : name === 'owner_action_log' ? db.log : db[name]);
  const find = (name, id) => {
    const c = coll(name);
    return c instanceof Map ? c.get(id) : c.find((r) => r.id === id);
  };
  return async (text, params = []) => {
    const t = text.replace(/\s+/g, ' ');
    let m;
    if ((m = t.match(/SELECT \* FROM (\w+) WHERE id=\$1/))) {
      const row = find(m[1], params[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (t.includes('INSERT INTO owner_action_log')) {
      const id = db.nextLog++;
      db.log.push({ id, action: params[0], target_type: params[1], target_id: params[2], summary: params[3], before_state: JSON.parse(params[4]), after_state: JSON.parse(params[5]), undone_at: null });
      return { rows: [{ id }] };
    }
    if (t.includes('UPDATE owner_action_log SET undone_at')) {
      const l = find('owner_action_log', params[0]); if (l) l.undone_at = new Date().toISOString();
      return { rows: [] };
    }
    if (t.includes('INSERT INTO moderation_audit')) { db.audit.push(params); return { rows: [] }; }
    // Staging claim (approve/reject/park): conditional on unsettled.
    if (t.includes("UPDATE verification_staging SET review_status=$2, published=$3")) {
      const row = find('verification_staging', params[0]);
      if (!row || row.published || !['pending', 'parked'].includes(row.review_status)) return { rows: [] };
      row.review_status = params[1]; row.published = params[2]; row.reviewed_at = new Date().toISOString();
      return { rows: [{ id: row.id }] };
    }
    if (t.includes("UPDATE verification_staging SET review_status='pending'")) {
      const row = find('verification_staging', params[0]);
      if (!row || row.published || row.review_status !== 'parked') return { rows: [] };
      row.review_status = 'pending'; row.reviewed_at = new Date().toISOString();
      return { rows: [{ id: row.id }] };
    }
    if (t.includes('UPDATE verification_staging SET decision=$2')) {
      const row = find('verification_staging', params[0]);
      const conditional = t.includes("review_status IN ('pending','parked')");
      if (!row || (conditional && (row.published || !['pending', 'parked'].includes(row.review_status)))) return { rows: [] };
      row.decision = params[1]; row.new_parish = params[2]; row.new_city = params[3];
      row.new_state = params[4]; row.new_role = params[5]; row.death_date = params[6]; row.new_location_type = params[7];
      return { rows: [{ id: row.id }] };
    }
    if (t.includes('UPDATE verification_staging SET review_status=$2, published=FALSE')) {
      const row = find('verification_staging', params[0]);
      if (row) { row.review_status = params[1]; row.published = false; row.reviewed_at = params[2]; }
      return { rows: [] };
    }
    if (t.includes('FROM verification_facts WHERE priest_id=$1 AND fact_type = ANY($2)')) {
      return { rows: db.facts.filter((f) => f.priest_id === params[0] && params[1].includes(f.fact_type) && f.status === 'current').map((f) => ({ ...f })) };
    }
    if (t.includes("UPDATE verification_facts SET status='superseded'")) {
      db.facts.forEach((f) => {
        if (f.priest_id === params[0] && params[1].includes(f.fact_type) && f.status === 'current') {
          f.status = 'superseded'; f.previous_value = f.claim; f.correction_note = params[2];
        }
      });
      return { rows: [] };
    }
    if (t.includes('INSERT INTO verification_facts')) {
      const id = db.nextFact++;
      db.facts.push({
        id, priest_id: params[0], fact_type: params[1], claim: params[2], source_name: params[3],
        source_url: params[4], source_date: params[5], verified_at: params[6],
        evidence_class: params[7], what_it_proves: params[8], process: 'owner-staging-review-2026-12',
        status: 'current', previous_value: null, correction_note: null, location_type: params[9], current_as_of: params[10], evidence_basis: params[11], current_as_of_label: params[12],
      });
      return { rows: [{ id }] };
    }
    if (t.includes('UPDATE priests p SET')) {
      const p = find('priests', params[0]);
      if (p) {
        p.vf_life_verified = db.facts.some((f) => f.priest_id === p.id && f.fact_type === 'life_status' && f.status === 'current' && f.evidence_class !== 'directory_2017');
        p.vf_assignment_current = db.facts.some((f) => f.priest_id === p.id && f.fact_type === 'assignment_current' && f.status === 'current');
        const dates = db.facts.filter((f) => f.priest_id === p.id && f.fact_type === 'assignment_current' && f.status === 'current' && f.source_date).map((f) => f.source_date).sort();
        p.vf_source_date = dates.length ? dates[dates.length - 1] : null;
      }
      return { rows: [] };
    }
    if ((m = t.match(/DELETE FROM (\w+) WHERE id = ANY/))) {
      params[0].forEach((id) => {
        const c = coll(m[1]);
        if (c instanceof Map) c.delete(id);
        else { const kept = c.filter((r) => r.id !== id); c.length = 0; c.push(...kept); }
      });
      return { rows: [] };
    }
    if ((m = t.match(/UPDATE (\w+) SET (.+) WHERE id=\$1/))) {
      const row = find(m[1], params[0]);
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
      const c = coll(m[1]);
      if (c instanceof Map) c.set(row.id, row); else c.push(row);
      return { rows: [{ id: row.id }] };
    }
    throw new Error(`unrecognised SQL in fake: ${t.slice(0, 160)}`);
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
  const form = (over) => Object.assign({
    decision: 'verified_current', parish: 'St. New', city: 'Erie', state: 'pa',
    role: 'Pastor', life_status: 'active', death_date: '',
  }, over || {});

  // 1. verified_current approve with an edited parish.
  let r = await oa.stagingDecision(q, 101, 'approve', form({ parish: 'St. Edited' }));
  check('approve verified_current ok', r.ok);
  check('staging published + settled', db.verification_staging.get(101).published === true && db.verification_staging.get(101).review_status === 'published');
  check('edited parish applied, parish_id cleared', db.priests.get(1).parish === 'St. Edited' && db.priests.get(1).parish_id === null && db.priests.get(1).state === 'PA');
  check('assignment + life facts minted fresh', db.facts.some((f) => f.priest_id === 1 && f.fact_type === 'assignment_current' && f.status === 'current' && f.source_date === freshDate && /St\. Edited/.test(f.claim)));
  check('old assignment fact superseded', db.facts.find((f) => f.id === 201).status === 'superseded');
  check('vf cache fresh', db.priests.get(1).vf_assignment_current === true && db.priests.get(1).vf_source_date === freshDate);
  const approveLog = r.logId;
  r = await oa.stagingDecision(q, 101, 'approve', form());
  check('duplicate submit refused', !r.ok && r.reason === 'already-resolved');
  // Undo restores staging, priest, and facts exactly.
  r = await oa.undoOwnerAction(q, approveLog);
  check('undo approve ok', r.ok);
  check('undo restores staging pending unpublished', db.verification_staging.get(101).published === false && db.verification_staging.get(101).review_status === 'pending' && db.verification_staging.get(101).new_parish === 'St. New');
  check('undo restores priest + old fact current', db.priests.get(1).parish === 'St. Old' && db.facts.find((f) => f.id === 201).status === 'current' && db.priests.get(1).vf_assignment_current === true);
  check('undo removes minted facts', !db.facts.some((f) => f.priest_id === 1 && f.process === 'owner-staging-review-2026-12'));

  // 2. Stale evidence cannot publish as verified_current; as_of can.
  r = await oa.stagingDecision(q, 102, 'approve', form());
  check('stale verified_current refused, no writes', !r.ok && r.reason === 'stale-evidence' && db.verification_staging.get(102).review_status === 'pending');
  r = await oa.stagingDecision(q, 102, 'save', form({ decision: 'verified_as_of', parish: 'St. Saved' }));
  check('save edits persists decision + parish', r.ok && db.verification_staging.get(102).decision === 'verified_as_of' && db.verification_staging.get(102).new_parish === 'St. Saved');
  r = await oa.stagingDecision(q, 102, 'approve', form({ decision: 'verified_as_of', parish: 'St. Saved' }));
  check('verified_as_of publish ok with stale source date kept', r.ok && db.facts.some((f) => f.priest_id === 2 && f.fact_type === 'assignment_current' && f.source_date === staleDate && /confirmed as of/.test(f.claim)));

  // 3. Ambiguous cannot publish; park, unpark, then reject.
  r = await oa.stagingDecision(q, 103, 'approve', form({ decision: 'ambiguous' }));
  check('ambiguous approve refused', !r.ok && r.reason === 'needs-decision');
  r = await oa.stagingDecision(q, 103, 'park', {});
  check('park persists', r.ok && db.verification_staging.get(103).review_status === 'parked');
  r = await oa.stagingDecision(q, 103, 'park', {});
  check('double park refused', !r.ok && r.reason === 'already-resolved');
  r = await oa.stagingDecision(q, 103, 'unpark', {});
  check('unpark returns to pending', r.ok && db.verification_staging.get(103).review_status === 'pending');
  r = await oa.stagingDecision(q, 103, 'reject', {});
  check('reject persists unpublished', r.ok && db.verification_staging.get(103).review_status === 'rejected' && db.verification_staging.get(103).published === false);
  const rejectLog = r.logId;
  await oa.undoOwnerAction(q, rejectLog);
  check('undo reject restores pending', db.verification_staging.get(103).review_status === 'pending');

  // 4. not_listed: badge drops, life status/fact kept, no reason.
  r = await oa.stagingDecision(q, 104, 'approve', { decision: 'not_listed', parish: '', city: '', state: '', role: '', life_status: 'active', death_date: '' });
  check('not_listed publish ok', r.ok);
  check('not_listed drops assignment claim only', db.priests.get(4).vf_assignment_current === false && db.priests.get(4).life_status === 'active' && db.facts.find((f) => f.id === 203).status === 'current');
  const nlFact = db.facts.find((f) => f.priest_id === 4 && f.fact_type === 'affiliation');
  check('not_listed fact records no absence reason', !!nlFact && /Not listed in/.test(nlFact.claim) && /no reason for the absence is recorded/.test(nlFact.what_it_proves));

  // 5. Deceased needs an explicit death date.
  r = await oa.stagingDecision(q, 105, 'approve', { decision: 'deceased', parish: '', city: '', state: '', role: '', life_status: 'deceased', death_date: '' });
  check('deceased without date refused', !r.ok && r.reason === 'missing-death-date' && db.priests.get(5).life_status === 'active');
  r = await oa.stagingDecision(q, 105, 'approve', { decision: 'deceased', parish: '', city: '', state: '', role: '', life_status: 'deceased', death_date: '2026-01-15' });
  check('deceased with date publishes, row kept', r.ok && db.priests.get(5).life_status === 'deceased' && db.priests.get(5).death_date === '2026-01-15' && db.priests.get(5).vf_assignment_current === false);

  // 6. Typed locations: abbey publishes as abbey, province never.
  r = await oa.stagingDecision(q, 106, 'approve', form({ parish: 'Sample Abbey', role: '' }));
  check('abbey assignment publishes typed, not parish', r.ok && db.priests.get(6).assignment_location_type === 'abbey' && db.priests.get(6).parish_id === null && db.facts.some((f) => f.priest_id === 6 && f.fact_type === 'assignment_current' && f.location_type === 'abbey' && /Listed at Sample Abbey.*\(abbey\)/.test(f.claim)));
  const abbeyLog = r.logId;
  await oa.undoOwnerAction(q, abbeyLog);
  check('undo abbey restores queue', db.verification_staging.get(106).review_status === 'pending' && !db.facts.some((f) => f.priest_id === 6));
  r = await oa.stagingDecision(q, 107, 'approve', form({ parish: 'United States Province', role: '' }));
  check('abstract province refused', !r.ok && r.reason === 'not-a-workplace');
  r = await oa.stagingDecision(q, 106, 'approve', form({ parish: 'Sample Abbey', role: '', location_type: 'parish' }));
  check('abbey disguised as parish refused', !r.ok && r.reason === 'location-type-mismatch');

  // 7. Listed with no assignment shown: affiliation only, life kept.
  r = await oa.stagingDecision(q, 108, 'approve', { decision: 'listed_no_assignment', parish: '', city: '', state: '', role: '', life_status: 'active', death_date: '' });
  check('listed_no_assignment publishes affiliation only', r.ok && db.priests.get(8).life_status === 'active' && db.facts.some((f) => f.priest_id === 8 && f.fact_type === 'affiliation' && /no assignment shown/.test(f.claim)));
  const vf = require(path.join(__dirname, '..', 'lib', 'verification-facts'));
  check('explicit non-parish type wins over default parish', vf.resolveLocationType('Villa Tevere', 'religious_house') === 'religious_house' && vf.resolveLocationType('St. Mary Church', 'religious_house') === null);

  // 8. Approved records only: staging never revives a rejected
  // merge loser (the Lucas class, Dec 13, 2026).
  r = await oa.stagingDecision(q, 109, 'approve', form());
  check('rejected record publish refused, no writes',
    !r.ok && r.reason === 'record-not-approved'
    && db.verification_staging.get(109).review_status === 'pending'
    && db.priests.get(9).life_status === 'removed'
    && !db.facts.some((f) => f.priest_id === 9));

  // 9. Status-only decisions: source + quote required, no reason
  // in the claim, assignment fields ignored, badge dropped.
  r = await oa.stagingDecision(q, 111, 'approve', { decision: 'suspended' });
  check('status-only without quote refused', !r.ok && r.reason === 'missing-evidence' && db.priests.get(11).life_status === 'active');
  r = await oa.stagingDecision(q, 110, 'approve', form({ decision: 'on_leave', parish: 'St. Should Not Apply' }));
  check('on_leave publishes status only, listing untouched', r.ok && db.priests.get(10).life_status === 'on_leave' && db.priests.get(10).parish === 'St. Old' && db.priests.get(10).vf_assignment_current === false && db.facts.some((f) => f.priest_id === 10 && f.fact_type === 'life_status' && /^On leave, per /.test(f.claim) && /No reason is recorded/.test(f.what_it_proves)) && !db.facts.some((f) => f.priest_id === 10 && f.fact_type === 'assignment_current' && f.status === 'current'));
  check('status-only set is exactly the four', JSON.stringify(oa.STAGING_STATUS_ONLY) === JSON.stringify(['on_leave', 'suspended', 'laicized', 'moved_out']));
  check('house of formation beats bare diocese; bare diocese still office; bare order still null', vf.locationTypeOf('Diocese of Little Rock House of Formation') === 'religious_house' && vf.locationTypeOf('Diocese of Phoenix') === 'office' && vf.locationTypeOf('Legionaries of Christ') === null);

  check('backup log + audit rows written', db.log.length >= 8 && db.audit.length >= 8);
  console.log(failures ? `\n${failures} FAILURES` : '\nSAMPLE TEST PASS: staging approve, stale refusal, save, park/unpark, reject, not_listed, deceased, duplicate refusal, backup/audit and undo all worked.');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
