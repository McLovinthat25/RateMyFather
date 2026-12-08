'use strict';
// Owner page actions (Dec 8, 2026 simplification).
//
// Every decision card on /owner carries a working control. The
// actions here are the write side of those controls. Discipline,
// same as the checker apply path: snapshot the before-state of
// every row touched, write the change, record it in
// owner_action_log (the backup) plus a moderation_audit row, and
// support exact undo from the stored before-state. Already-settled
// items refuse gracefully ({ ok:false, reason:'already-resolved' })
// so a double click never double-applies.
//
// Provenance: an owner-applied unresolved request is recorded as
// owner approved from the submitted request. It mints only an
// affiliation fact with evidence class 'owner_approved', which can
// never support a verified-current claim; a changed assignment
// supersedes the old assignment_current fact so the public badge
// never claims verification for a listing the owner moved by hand.

const LIFE_STATUSES = ['active', 'retired', 'deceased', 'moved', 'moved_out', 'on_leave', 'suspended', 'removed', 'laicized', 'bishop'];
const TABLE_COLS = {
  priests: ['name', 'parish', 'city', 'state', 'diocese_code', 'ordination_year', 'source', 'user_added', 'zip', 'status', 'life_status', 'verification_status', 'verification_source', 'status_note', 'death_date', 'verified_at', 'parish_id', 'vf_life_verified', 'vf_assignment_current'],
  corrections: ['priest_id', 'type', 'details', 'contact', 'status', 'parish_id', 'schedule_version_id', 'av_status', 'av_findings', 'av_checked_at', 'resolved_at'],
  reviews: ['priest_id', 'pace', 'homily', 'likability', 'mass_context', 'body', 'status', 'source_token_hash', 'abuse_flag', 'flag_reason', 'attendance_duration', 'church_beauty', 'browser_token_hash'],
  reports: ['review_id', 'priest_id', 'reason', 'details', 'status', 'resolved_at'],
  legal_notices: ['details', 'contact', 'status', 'resolved_at'],
  verification_facts: ['priest_id', 'fact_type', 'claim', 'source_name', 'source_url', 'source_date', 'verified_at', 'evidence_class', 'what_it_proves', 'process', 'status', 'previous_value', 'correction_note'],
  schedule_versions: ['worship_site_id', 'source_type', 'source_url', 'source_label', 'captured_at', 'checked_at', 'effective_from', 'effective_to', 'season_label', 'status', 'notes', 'crosscheck_status'],
  priest_responses: ['priest_id', 'body', 'correction_id'],
};

function todayStr() { return new Date().toISOString().slice(0, 10); }
function clean(v, max) { const s = String(v == null ? '' : v).trim(); return s ? s.slice(0, max || 300) : null; }
function parseJson(v) { if (!v) return null; if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return null; } } return v; }

async function auditRow(query, action, targetType, targetId, detail) {
  try {
    await query('INSERT INTO moderation_audit (action, target_type, target_id, detail) VALUES ($1,$2,$3,$4)',
      [action, targetType, targetId, detail || null]);
  } catch (e) { console.error('owner action audit failed', e.message); }
}

async function logAction(query, action, targetType, targetId, summary, before, after) {
  const rows = (await query(
    `INSERT INTO owner_action_log (action, target_type, target_id, summary, before_state, after_state)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [action, targetType, targetId || null, summary, JSON.stringify(before || {}), JSON.stringify(after || {})])).rows;
  await auditRow(query, action, targetType, targetId, `owner: ${summary}`);
  return rows[0].id;
}

async function getRow(query, table, id) {
  if (id == null) return null;
  return (await query(`SELECT * FROM ${table} WHERE id=$1`, [id])).rows[0] || null;
}

async function updateRow(query, table, id, fields) {
  const cols = Object.keys(fields).filter((c) => TABLE_COLS[table].includes(c));
  if (!cols.length) return;
  const sets = cols.map((c, i) => `${c}=$${i + 2}`).join(', ');
  await query(`UPDATE ${table} SET ${sets} WHERE id=$1`, [id, ...cols.map((c) => fields[c])]);
}

async function recomputeVf(query, priestId) {
  await query(`UPDATE priests p SET
    vf_life_verified = EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='life_status' AND f.status='current' AND f.evidence_class <> 'directory_2017'),
    vf_assignment_current = EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current')
    WHERE p.id = $1`, [priestId]);
}

async function getDecision(query, key) {
  const r = (await query('SELECT value FROM owner_decisions WHERE key=$1', [key])).rows[0];
  return r ? parseJson(r.value) : null;
}
async function setDecisionRaw(query, key, value) {
  if (value == null) { await query('DELETE FROM owner_decisions WHERE key=$1', [key]); return; }
  await query(`INSERT INTO owner_decisions (key, value) VALUES ($1,$2)
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`, [key, JSON.stringify(value)]);
}
async function getSetting(query, key) {
  const r = (await query('SELECT value FROM app_settings WHERE key=$1', [key])).rows[0];
  return r ? r.value : null;
}
async function setSettingRaw(query, key, value) {
  if (value == null) { await query('DELETE FROM app_settings WHERE key=$1', [key]); return; }
  await query(`INSERT INTO app_settings (key, value) VALUES ($1,$2)
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, value]);
}

// Record a standing decision (park, hold, do-not-merge, keep,
// site choice) with backup + audit + undo.
async function recordDecision(query, key, value, summary, targetType, targetId) {
  const before = { decisions: { [key]: await getDecision(query, key) } };
  await setDecisionRaw(query, key, value);
  const logId = await logAction(query, 'owner_decision', targetType || 'decision', targetId || null, summary, before, { decisions: { [key]: value } });
  return { ok: true, logId };
}

async function recordSetting(query, key, value, summary) {
  const before = { settings: { [key]: await getSetting(query, key) } };
  await setSettingRaw(query, key, value);
  const logId = await logAction(query, 'owner_site_choice', 'setting', null, summary, before, { settings: { [key]: value } });
  return { ok: true, logId };
}

// Validate/normalise the editable priest fields from an owner form.
// A chosen parish entity wins over typed destination fields.
async function resolvePriestFields(query, priest, body) {
  const fields = {};
  const name = clean(body.name, 200);
  if (name) fields.name = name;
  let parishId = body.parish_id ? Number(body.parish_id) : null;
  if (parishId) {
    const par = await getRow(query, 'parishes', parishId);
    if (!par) return { ok: false, reason: 'parish-not-found' };
    fields.parish = par.name; fields.city = par.city; fields.state = par.state;
    fields.parish_id = par.id;
    if (par.diocese_code) fields.diocese_code = par.diocese_code;
  } else {
    if ('parish' in body) fields.parish = clean(body.parish, 300);
    if ('city' in body) fields.city = clean(body.city, 120);
    if ('state' in body) {
      const st = clean(body.state, 2);
      if (st && !/^[A-Za-z]{2}$/.test(st)) return { ok: false, reason: 'bad-state' };
      fields.state = st ? st.toUpperCase() : null;
    }
    if (fields.parish !== undefined && fields.parish !== priest.parish) fields.parish_id = null;
  }
  if ('diocese_code' in body && clean(body.diocese_code, 10)) fields.diocese_code = clean(body.diocese_code, 10).toUpperCase();
  if ('life_status' in body && clean(body.life_status, 30)) {
    const ls = clean(body.life_status, 30);
    if (!LIFE_STATUSES.includes(ls)) return { ok: false, reason: 'bad-life-status' };
    fields.life_status = ls;
  }
  return { ok: true, fields, role: clean(body.role, 120) };
}

function appendNote(priest, text) {
  const base = (priest.status_note || '').trim();
  const note = `Owner (${todayStr()}): ${text}`;
  return base ? `${base} ${note}` : note;
}

// Apply edited priest fields as an owner-approved change. Shared by
// correction apply, reverify ruling, and data-quality edit.
// opts: { correction, basis } basis describes provenance in words.
async function applyPriestEdit(query, priest, body, opts) {
  const r = await resolvePriestFields(query, priest, body || {});
  if (!r.ok) return r;
  const fields = r.fields;
  const assignmentChanged = ['parish', 'city', 'state'].some((c) => c in fields && fields[c] !== priest[c]);
  const lifeChanged = 'life_status' in fields && fields.life_status !== priest.life_status;
  const before = { rows: { priests: [priest] } };
  if (opts.correction) before.rows.corrections = [opts.correction];
  let supersededFacts = [];
  if (assignmentChanged || (lifeChanged && fields.life_status !== 'active')) {
    supersededFacts = (await query(
      `SELECT * FROM verification_facts WHERE priest_id=$1 AND fact_type='assignment_current' AND status='current' ORDER BY id`,
      [priest.id])).rows;
    if (supersededFacts.length) before.rows.verification_facts = supersededFacts;
  }
  const destText = [fields.parish !== undefined ? fields.parish : priest.parish,
    fields.city !== undefined ? fields.city : priest.city,
    fields.state !== undefined ? fields.state : priest.state].filter(Boolean).join(', ');
  fields.status_note = appendNote(priest,
    `${opts.basis}${r.role ? ` Role: ${r.role}.` : ''} Listing now: ${destText || 'no listing'}${fields.life_status ? `; life status ${fields.life_status}` : ''}. Not officially verified.`);
  await updateRow(query, 'priests', priest.id, fields);
  const inserted = {};
  if (supersededFacts.length) {
    await query(`UPDATE verification_facts SET status='superseded', previous_value=claim, correction_note=$2
      WHERE priest_id=$1 AND fact_type='assignment_current' AND status='current'`,
      [priest.id, `Superseded by owner (${todayStr()}): listing changed by owner approval; the verified assignment no longer matches the listing.`]);
  }
  const fact = (await query(
    `INSERT INTO verification_facts (priest_id, fact_type, claim, source_name, source_url, source_date, verified_at, evidence_class, what_it_proves, process, status)
     VALUES ($1,'affiliation',$2,'Owner approval',NULL,NULL,CURRENT_DATE,'owner_approved',$3,'owner-actions-2026-12','current') RETURNING id`,
    [priest.id,
     `Owner approved listing: ${destText || 'no listing'}${fields.life_status ? `, life status ${fields.life_status}` : ''}. ${opts.basis}`,
     'Records the owner decision and its basis only. It does not establish official verification of identity, life status, or assignment.'])).rows[0];
  inserted.verification_facts = [fact.id];
  before.inserted = inserted;
  await recomputeVf(query, priest.id);
  return { ok: true, before, fields, destText };
}

// Apply a correction (any checker state) with owner-edited fields.
async function correctionApplyOwner(query, correctionId, body) {
  const corr = await getRow(query, 'corrections', correctionId);
  if (!corr) return { ok: false, reason: 'not-found' };
  if (corr.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  if (!corr.priest_id) return { ok: false, reason: 'out-of-scope' };
  const priest = await getRow(query, 'priests', corr.priest_id);
  if (!priest) return { ok: false, reason: 'not-found' };
  const basis = corr.av_status === 'verified'
    ? `applied the verified correction request ${corr.id} with owner-confirmed fields.`
    : `owner approved from the submitted correction request ${corr.id} (checker state: ${corr.av_status || 'not checked'}).`;
  const r = await applyPriestEdit(query, priest, body, { correction: corr, basis });
  if (!r.ok) return r;
  const findings = { ...(parseJson(corr.av_findings) || {}), owner_applied: todayStr(), owner_basis: basis };
  await updateRow(query, 'corrections', corr.id, {
    status: 'resolved', resolved_at: new Date().toISOString(),
    av_status: corr.av_status === 'verified' ? 'verified_applied' : 'owner_applied',
    av_findings: JSON.stringify(findings),
  });
  const logId = await logAction(query, 'correction_applied_owner', 'correction', corr.id,
    `applied correction for ${priest.name}: listing now ${r.destText || 'no listing'} (${basis})`, r.before, { fields: r.fields });
  return { ok: true, logId };
}

// Reject or close a correction without applying.
async function correctionClose(query, correctionId, mode) {
  const corr = await getRow(query, 'corrections', correctionId);
  if (!corr) return { ok: false, reason: 'not-found' };
  if (corr.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  const before = { rows: { corrections: [corr] } };
  const findings = { ...(parseJson(corr.av_findings) || {}), owner_closed: todayStr(), owner_close_mode: mode };
  await updateRow(query, 'corrections', corr.id, {
    status: 'resolved', resolved_at: new Date().toISOString(), av_findings: JSON.stringify(findings),
  });
  const priest = corr.priest_id ? await getRow(query, 'priests', corr.priest_id) : null;
  const logId = await logAction(query, mode === 'reject' ? 'correction_rejected_owner' : 'correction_closed_owner',
    'correction', corr.id,
    `${mode === 'reject' ? 'rejected' : 'closed without applying'} ${corr.type} request${priest ? ` for ${priest.name}` : ''}`, before, {});
  return { ok: true, logId };
}

// Publish a pending add with owner-edited fields (owner approved),
// or reject it / keep it unpublished (parked decision).
async function priestPublishOwner(query, priestId, body) {
  const priest = await getRow(query, 'priests', priestId);
  if (!priest) return { ok: false, reason: 'not-found' };
  if (priest.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  const r = await applyPriestEdit(query, priest, body, { basis: 'owner approved from the submitted add-a-priest request.' });
  if (!r.ok) return r;
  await updateRow(query, 'priests', priest.id, { status: 'approved' });
  const logId = await logAction(query, 'priest_published_owner', 'priest', priest.id,
    `published ${r.fields.name || priest.name} as owner approved (not officially verified)`, r.before, { fields: r.fields });
  return { ok: true, logId };
}

async function priestRejectOwner(query, priestId) {
  const priest = await getRow(query, 'priests', priestId);
  if (!priest) return { ok: false, reason: 'not-found' };
  if (priest.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  const before = { rows: { priests: [priest] } };
  await updateRow(query, 'priests', priest.id, { status: 'rejected' });
  const logId = await logAction(query, 'priest_rejected_owner', 'priest', priest.id,
    `rejected submitted priest ${priest.name}`, before, {});
  return { ok: true, logId };
}

// Apply a removal: unpublish the profile (life status removed /
// deceased / laicized as chosen; profile serves 410 for removed
// and laicized), dependents counted and recorded, fully undoable.
// The directory row is never hard-deleted here.
async function removalApply(query, correctionId, body) {
  const corr = await getRow(query, 'corrections', correctionId);
  if (!corr) return { ok: false, reason: 'not-found' };
  if (corr.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  const priest = corr.priest_id ? await getRow(query, 'priests', corr.priest_id) : null;
  if (!priest) return { ok: false, reason: 'not-found' };
  if (!body || body.confirm !== 'yes') return { ok: false, reason: 'needs-confirmation' };
  const status = ['removed', 'deceased', 'laicized', 'retired'].includes(body.life_status) ? body.life_status : 'removed';
  const deps = (await query(`SELECT
    (SELECT COUNT(*) FROM reviews WHERE priest_id=$1)::int AS reviews,
    (SELECT COUNT(*) FROM priest_responses WHERE priest_id=$1)::int AS responses,
    (SELECT COUNT(*) FROM corrections WHERE priest_id=$1)::int AS corrections`, [priest.id])).rows[0];
  const r = await applyPriestEdit(query, priest, { life_status: status }, {
    correction: corr,
    basis: `owner applied removal request ${corr.id}; profile unpublished as ${status}. Dependents on record: ${deps.reviews} review(s), ${deps.responses} response(s), ${deps.corrections} correction(s), kept on record and restored by undo.`,
  });
  if (!r.ok) return r;
  const findings = { ...(parseJson(corr.av_findings) || {}), owner_applied: todayStr(), removal_status: status, dependents: deps };
  await updateRow(query, 'corrections', corr.id, {
    status: 'resolved', resolved_at: new Date().toISOString(), av_findings: JSON.stringify(findings),
  });
  const logId = await logAction(query, 'removal_applied_owner', 'correction', corr.id,
    `removed ${priest.name} from the public directory as ${status} (${deps.reviews} reviews kept on record)`, r.before, { dependents: deps });
  return { ok: true, logId, dependents: deps };
}

// Mass schedule editing. Lines: "Sun 9:00 AM", "Sat 5:00 PM vigil",
// "Mon 12:10 PM". Returns rules or throws with a plain message.
const DAY_WORDS = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };
function parseScheduleLines(text) {
  const rules = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z]+)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(vigil)?$/i);
    if (!m || !(m[1].toLowerCase() in DAY_WORDS)) throw new Error(`Could not read schedule line: "${line}". Use lines like "Sun 9:00 AM" or "Sat 5:00 PM vigil".`);
    let hour = Number(m[2]);
    const min = Number(m[3] || 0);
    const ap = (m[4] || '').toLowerCase();
    if (ap === 'pm' && hour < 12) hour += 12;
    if (ap === 'am' && hour === 12) hour = 0;
    if (hour > 23 || min > 59) throw new Error(`Time out of range in line: "${line}".`);
    rules.push({
      day_of_week: DAY_WORDS[m[1].toLowerCase()],
      start_time: `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00`,
      is_vigil: !!m[5],
    });
  }
  if (!rules.length) throw new Error('Enter at least one Mass time, one per line.');
  return rules;
}
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function formatScheduleLines(rules) {
  return (rules || []).map((r) => {
    const [h, m] = String(r.start_time).split(':').map(Number);
    const ap = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${DAY_NAMES[r.day_of_week]} ${h12}:${String(m).padStart(2, '0')} ${ap}${r.is_vigil ? ' vigil' : ''}`;
  }).join('\n');
}

async function scheduleApply(query, correctionId, body) {
  const corr = await getRow(query, 'corrections', correctionId);
  if (!corr) return { ok: false, reason: 'not-found' };
  if (corr.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  if (!corr.parish_id) return { ok: false, reason: 'out-of-scope' };
  const parish = await getRow(query, 'parishes', corr.parish_id);
  if (!parish) return { ok: false, reason: 'not-found' };
  let rules;
  try { rules = parseScheduleLines(body && body.schedule_lines); }
  catch (e) { return { ok: false, reason: 'bad-schedule', message: e.message }; }
  const site = (await query('SELECT * FROM worship_sites WHERE parish_id=$1 ORDER BY is_primary DESC, id ASC LIMIT 1', [parish.id])).rows[0];
  if (!site) return { ok: false, reason: 'no-worship-site' };
  const current = (await query(`SELECT * FROM schedule_versions WHERE worship_site_id=$1 AND status='current'`, [site.id])).rows[0] || null;
  const before = { rows: { corrections: [corr] }, inserted: {} };
  if (current) before.rows.schedule_versions = [current];
  if (current) await updateRow(query, 'schedule_versions', current.id, { status: 'superseded' });
  const version = (await query(
    `INSERT INTO schedule_versions (worship_site_id, source_type, source_url, source_label, captured_at, checked_at, status, notes)
     VALUES ($1,'owner_entered',$2,$3,NOW(),CURRENT_DATE,'current',$4) RETURNING id`,
    [site.id, clean(body.source_url, 500) || 'https://ratemyfather.com/owner',
     `Owner entered from Mass times report ${corr.id}`,
     `Owner applied schedule from report ${corr.id} on ${todayStr()}.`])).rows[0];
  before.inserted.schedule_versions = [version.id];
  for (const r of rules) {
    await query(`INSERT INTO schedule_rules (schedule_version_id, service_type, day_of_week, is_vigil, start_time)
      VALUES ($1,'mass',$2,$3,$4)`, [version.id, r.day_of_week, r.is_vigil, r.start_time]);
  }
  await updateRow(query, 'corrections', corr.id, { status: 'resolved', resolved_at: new Date().toISOString() });
  const logId = await logAction(query, 'schedule_applied_owner', 'correction', corr.id,
    `applied Mass schedule for ${parish.name}, ${parish.city}: ${rules.length} time(s)`, before, { version_id: version.id, rules });
  return { ok: true, logId };
}

// Report about a review: reject the review and close, or keep and close.
async function reportDecision(query, reportId, mode) {
  const report = await getRow(query, 'reports', reportId);
  if (!report) return { ok: false, reason: 'not-found' };
  if (report.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  const before = { rows: { reports: [report] } };
  const review = report.review_id ? await getRow(query, 'reviews', report.review_id) : null;
  if (review) before.rows.reviews = [review];
  if (mode === 'reject-review' && review) await updateRow(query, 'reviews', review.id, { status: 'rejected' });
  await updateRow(query, 'reports', report.id, { status: 'resolved', resolved_at: new Date().toISOString() });
  const priest = report.priest_id ? await getRow(query, 'priests', report.priest_id) : null;
  const logId = await logAction(query, mode === 'reject-review' ? 'report_review_rejected_owner' : 'report_closed_owner',
    'report', report.id,
    `${mode === 'reject-review' ? 'rejected the reported review and closed the report' : 'kept the review and closed the report'}${priest ? ` (${priest.name})` : ''}`,
    before, {});
  return { ok: true, logId };
}

// Identical-review cluster: reject all / keep all (standing decision).
async function clusterDecision(query, priestId, pace, homily, likability, mode) {
  const priest = await getRow(query, 'priests', priestId);
  if (!priest) return { ok: false, reason: 'not-found' };
  const key = `cluster:${priestId}:${pace}/${homily}/${likability}`;
  if (mode === 'keep') {
    return recordDecision(query, key, { decision: 'keep', at: todayStr() },
      `kept identical reviews of ${priest.name} (${pace}/${homily}/${likability})`, 'priest', priest.id);
  }
  const reviews = (await query(
    `SELECT * FROM reviews WHERE priest_id=$1 AND status='approved' AND (body IS NULL OR btrim(body)='')
     AND pace=$2 AND homily=$3 AND likability=$4 ORDER BY id`, [priestId, pace, homily, likability])).rows;
  if (!reviews.length) return { ok: false, reason: 'already-resolved' };
  const before = { rows: { reviews }, decisions: { [key]: await getDecision(query, key) } };
  await query(`UPDATE reviews SET status='rejected' WHERE id = ANY($1)`, [reviews.map((r) => r.id)]);
  await setDecisionRaw(query, key, { decision: 'rejected', at: todayStr(), review_ids: reviews.map((r) => r.id) });
  const logId = await logAction(query, 'review_cluster_rejected_owner', 'priest', priest.id,
    `rejected ${reviews.length} identical reviews of ${priest.name} (${pace}/${homily}/${likability})`, before, {});
  return { ok: true, logId };
}

// Duplicate pair: merge (survivor keeps listing; reviews, responses,
// corrections, reports and facts move), do-not-merge, or hold.
async function duplicateDecision(query, aId, bId, mode, survivorId) {
  const a = await getRow(query, 'priests', aId);
  const b = await getRow(query, 'priests', bId);
  if (!a || !b) return { ok: false, reason: 'not-found' };
  const key = `duplicate:${Math.min(aId, bId)}:${Math.max(aId, bId)}`;
  if (mode === 'hold' || mode === 'not-merge') {
    return recordDecision(query, key, { decision: mode, at: todayStr() },
      `${mode === 'hold' ? 'held' : 'ruled do not merge'}: ${a.name} / ${b.name}`, 'priest', a.id);
  }
  const survivor = Number(survivorId) === Number(b.id) ? b : a;
  const loser = survivor.id === a.id ? b : a;
  if (loser.status !== 'approved') return { ok: false, reason: 'already-resolved' };
  const moved = {};
  const before = { rows: { priests: [a, b] }, decisions: { [key]: await getDecision(query, key) } };
  for (const table of ['reviews', 'priest_responses', 'corrections', 'reports', 'verification_facts']) {
    const rows = (await query(`SELECT * FROM ${table} WHERE priest_id=$1 ORDER BY id`, [loser.id])).rows;
    if (rows.length) { before.rows[table] = rows; moved[table] = rows.map((r) => r.id); }
  }
  for (const table of Object.keys(moved)) {
    await query(`UPDATE ${table} SET priest_id=$2 WHERE priest_id=$1`, [loser.id, survivor.id]);
  }
  await updateRow(query, 'priests', loser.id, {
    status: 'rejected', life_status: 'removed',
    status_note: appendNote(loser, `merged into ${survivor.name} (${survivor.parish || ''}, ${survivor.city || ''}) by owner decision; reviews and records moved to the surviving profile.`),
  });
  await updateRow(query, 'priests', survivor.id, {
    status_note: appendNote(survivor, `duplicate profile ${loser.name} (${loser.parish || ''}, ${loser.city || ''}) merged into this profile by owner decision.`),
  });
  await recomputeVf(query, survivor.id);
  await setDecisionRaw(query, key, { decision: 'merged', at: todayStr(), survivor_id: survivor.id, loser_id: loser.id });
  const logId = await logAction(query, 'duplicate_merged_owner', 'priest', survivor.id,
    `merged ${loser.name} into ${survivor.name}; moved ${Object.entries(moved).map(([t, ids]) => `${ids.length} ${t}`).join(', ') || 'no records'}`,
    before, { moved });
  return { ok: true, logId };
}

// Legal notice: close, hold for counsel, or mark action taken.
async function legalDecision(query, legalId, mode) {
  const legal = await getRow(query, 'legal_notices', legalId);
  if (!legal) return { ok: false, reason: 'not-found' };
  if (legal.status !== 'pending' && mode !== 'reopen') return { ok: false, reason: 'already-resolved' };
  const key = `legal:${legalId}`;
  if (mode === 'hold' || mode === 'action-taken') {
    return recordDecision(query, key, { decision: mode, at: todayStr() },
      mode === 'hold' ? 'held legal notice for counsel' : 'marked legal notice action taken', 'legal_notice', legal.id);
  }
  const before = { rows: { legal_notices: [legal] }, decisions: { [key]: await getDecision(query, key) } };
  await updateRow(query, 'legal_notices', legal.id, { status: 'resolved', resolved_at: new Date().toISOString() });
  await setDecisionRaw(query, key, { decision: 'closed', at: todayStr() });
  const logId = await logAction(query, 'legal_closed_owner', 'legal_notice', legal.id, 'closed legal notice', before, {});
  return { ok: true, logId };
}

// Right of reply: publish edited text, or close without publishing.
async function replyDecision(query, correctionId, mode, bodyText) {
  const corr = await getRow(query, 'corrections', correctionId);
  if (!corr) return { ok: false, reason: 'not-found' };
  if (corr.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  if (mode === 'close') return correctionClose(query, correctionId, 'close');
  const text = clean(bodyText, 5000) || corr.details;
  const before = { rows: { corrections: [corr] }, inserted: {} };
  const resp = (await query('INSERT INTO priest_responses (priest_id, body, correction_id) VALUES ($1,$2,$3) RETURNING id',
    [corr.priest_id, text, corr.id])).rows[0];
  before.inserted.priest_responses = [resp.id];
  await updateRow(query, 'corrections', corr.id, { status: 'resolved', resolved_at: new Date().toISOString() });
  const priest = corr.priest_id ? await getRow(query, 'priests', corr.priest_id) : null;
  const logId = await logAction(query, 'reply_published_owner', 'correction', corr.id,
    `published right of reply${priest ? ` for ${priest.name}` : ''}`, before, {});
  return { ok: true, logId };
}

// Generic review decision with backup/undo (approve/reject/delete
// from cards; delete keeps the row in the backup for undo).
async function reviewDecision(query, reviewId, mode) {
  const review = await getRow(query, 'reviews', reviewId);
  if (!review) return { ok: false, reason: 'not-found' };
  const before = { rows: { reviews: [review] } };
  if (mode === 'delete') await query('DELETE FROM reviews WHERE id=$1', [review.id]);
  else await updateRow(query, 'reviews', review.id, { status: mode === 'approve' ? 'approved' : 'rejected' });
  const priest = await getRow(query, 'priests', review.priest_id);
  const logId = await logAction(query, `review_${mode === 'approve' ? 'approved' : mode === 'delete' ? 'deleted' : 'rejected'}_owner`,
    'review', review.id, `${mode} review${priest ? ` of ${priest.name}` : ''}`, before, {});
  return { ok: true, logId };
}

// Reverify stale-conflict ruling.
async function reverifyRuling(query, logId, mode, body) {
  const log = await getRow(query, 'auto_verification_log', logId);
  if (!log) return { ok: false, reason: 'not-found' };
  const priest = log.priest_id ? await getRow(query, 'priests', log.priest_id) : null;
  const key = `reverify:${logId}`;
  if (mode === 'keep' || mode === 'park') {
    return recordDecision(query, key, { decision: mode, at: todayStr() },
      `${mode === 'keep' ? 'kept current listing' : 'parked stale-conflict'}${priest ? ` for ${priest.name}` : ''}`, 'priest', log.priest_id);
  }
  if (!priest) return { ok: false, reason: 'not-found' };
  const ev = parseJson(log.evidence) || {};
  const src = ev.contradicting && ev.contradicting.url ? ` Contradicting source: ${ev.contradicting.org || ''} ${ev.contradicting.url}.` : '';
  const r = await applyPriestEdit(query, priest, body, {
    basis: `owner ruled on stale-conflict re-verification ${logId} and applied the official-source position as entered.${src}`,
  });
  if (!r.ok) return r;
  r.before.decisions = { [key]: await getDecision(query, key) };
  await setDecisionRaw(query, key, { decision: 'applied', at: todayStr() });
  const actionId = await logAction(query, 'reverify_ruled_owner', 'priest', priest.id,
    `applied official-source ruling for ${priest.name}: listing now ${r.destText || 'no listing'}`, r.before, { fields: r.fields });
  return { ok: true, logId: actionId };
}

// Data-quality direct edit (same owner-approved discipline).
async function priestEditOwner(query, priestId, body) {
  const priest = await getRow(query, 'priests', priestId);
  if (!priest) return { ok: false, reason: 'not-found' };
  const r = await applyPriestEdit(query, priest, body, { basis: 'owner edited the listing from the data-quality queue.' });
  if (!r.ok) return r;
  const logId = await logAction(query, 'priest_edited_owner', 'priest', priest.id,
    `edited listing for ${priest.name}: now ${r.destText || 'no listing'}`, r.before, { fields: r.fields });
  return { ok: true, logId };
}

// Undo one owner action from its before-state.
async function undoOwnerAction(query, actionId) {
  const log = await getRow(query, 'owner_action_log', actionId);
  if (!log) return { ok: false, reason: 'not-found' };
  if (log.undone_at) return { ok: false, reason: 'already-undone' };
  const before = parseJson(log.before_state) || {};
  // Delete inserted rows first (schedule rules cascade with version).
  for (const [table, ids] of Object.entries(before.inserted || {})) {
    if (ids && ids.length) await query(`DELETE FROM ${table} WHERE id = ANY($1)`, [ids]);
  }
  // Restore snapshotted rows field-for-field; re-insert if deleted.
  for (const [table, rows] of Object.entries(before.rows || {})) {
    for (const row of rows || []) {
      const existing = await getRow(query, table, row.id);
      const fields = {};
      for (const c of TABLE_COLS[table] || []) if (c in row) fields[c] = row[c];
      if (existing) await updateRow(query, table, row.id, fields);
      else {
        const cols = ['id', ...Object.keys(fields)];
        await query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
          [row.id, ...Object.keys(fields).map((c) => fields[c])]);
      }
    }
  }
  for (const [key, value] of Object.entries(before.decisions || {})) await setDecisionRaw(query, key, value);
  for (const [key, value] of Object.entries(before.settings || {})) await setSettingRaw(query, key, value);
  const priestIds = new Set();
  ((before.rows || {}).priests || []).forEach((p) => priestIds.add(p.id));
  for (const id of priestIds) { try { await recomputeVf(query, id); } catch (e) { /* row may be gone */ } }
  await query('UPDATE owner_action_log SET undone_at=NOW() WHERE id=$1', [log.id]);
  await auditRow(query, 'owner_action_undone', log.target_type, log.target_id, `owner undid: ${log.summary}`);
  return { ok: true, logId: log.id };
}

module.exports = {
  LIFE_STATUSES, parseScheduleLines, formatScheduleLines,
  getDecision, recordDecision, recordSetting,
  correctionApplyOwner, correctionClose, priestPublishOwner, priestRejectOwner,
  removalApply, scheduleApply, reportDecision, clusterDecision,
  duplicateDecision, legalDecision, replyDecision, reviewDecision,
  reverifyRuling, priestEditOwner, undoOwnerAction,
};
