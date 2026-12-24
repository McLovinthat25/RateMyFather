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

const { classifyEvidence, LOCATION_TYPES, LOCATION_TYPE_LABELS, resolveLocationType, roleTitleAssignment, isFreshDate, qualifyingCurrentEvidence } = require('./verification-facts');
const { screenBody, screenReview } = require('./screening');
const { SUPPRESSED_REASON, isSuppressedLifeStatus, findSuppressedMatch } = require('./suppression');
const { stripUnsafeControls, safeHttpsUrl } = require('./site-rules');
const { assessReviewText } = require('./review-text-policy');

const LIFE_STATUSES = ['active', 'retired', 'deceased', 'moved', 'moved_out', 'on_leave', 'suspended', 'removed', 'laicized', 'bishop'];
const TABLE_COLS = {
  priests: ['name', 'parish', 'city', 'state', 'diocese_code', 'ordination_year', 'source', 'user_added', 'zip', 'status', 'life_status', 'verification_status', 'verification_source', 'status_note', 'death_date', 'verified_at', 'parish_id', 'vf_life_verified', 'vf_assignment_current', 'vf_source_date', 'vf_current_as_of', 'vf_evidence_basis', 'vf_current_label', 'assignment_location_type', 'website_url', 'website_label', 'website_checked_at'],
  corrections: ['priest_id', 'type', 'details', 'contact', 'status', 'parish_id', 'schedule_version_id', 'av_status', 'av_findings', 'av_checked_at', 'resolved_at'],
  reviews: ['priest_id', 'pace', 'homily', 'likability', 'mass_context', 'body', 'status', 'source_token_hash', 'abuse_flag', 'flag_reason', 'attendance_duration', 'church_beauty', 'browser_token_hash'],
  reports: ['review_id', 'priest_id', 'reason', 'details', 'status', 'resolved_at'],
  legal_notices: ['details', 'contact', 'status', 'resolved_at'],
  verification_facts: ['priest_id', 'fact_type', 'claim', 'source_name', 'source_url', 'source_date', 'verified_at', 'evidence_class', 'what_it_proves', 'process', 'status', 'previous_value', 'correction_note', 'location_type', 'current_as_of', 'evidence_basis', 'current_as_of_label'],
  schedule_versions: ['worship_site_id', 'source_type', 'source_url', 'source_label', 'captured_at', 'checked_at', 'effective_from', 'effective_to', 'season_label', 'status', 'notes', 'crosscheck_status'],
  priest_responses: ['priest_id', 'body', 'correction_id'],
  verification_staging: ['run_id', 'record_id', 'name', 'diocese_code', 'decision', 'new_parish', 'new_city', 'new_state', 'new_role', 'death_date', 'source_url', 'source_title', 'source_tier', 'source_date', 'accessed_date', 'quote', 'match_basis', 'confidence', 'flags', 'published', 'review_status', 'reviewed_at', 'new_location_type'],
};

function todayStr() { return new Date().toISOString().slice(0, 10); }
function clean(v, max) { if (!['string', 'number'].includes(typeof v)) return null; const s = stripUnsafeControls(String(v)).trim(); return s ? s.slice(0, max || 300) : null; }
const GONE_LIFE = ['removed', 'opted_out', 'laicized'];
// Public priest fields get the review screen, with honest exceptions
// a word list cannot decide: non-English is a name, not a problem; a
// SHORT name/place whose only signal is a severe or profane word may
// be a real surname or town (Crook; Hell), which the owner queue
// already holds for a human; and an AMBIGUOUS sensitive topic is not
// a claim at all in a label -- a prison or jail chaplaincy, a cancer
// center, a rehab center, police chaplains, criminal justice, and
// the towns and surnames Groom, Lynch and Punch are real listings
// (Dec 16, 2026 audit of every DB field), while the same words in a
// review body still wait for the owner. A claim-length field, a
// strong allegation/discipline label (Laicized; Faculties Suspended),
// contact details, a link, or private data never publishes.
function priestFieldProblem(fields) {
  for (const key of ['name', 'parish', 'city', 'diocese_code']) {
    const v = fields && fields[key];
    if (!v) continue;
    const codes = (screenBody(String(v)).signalCodes || []).filter((c) => !['non_english_review', 'length', 'ambiguous_sensitive_topic'].includes(c));
    if (!codes.length) continue;
    const words = String(v).trim().split(/\s+/).length;
    const hard = codes.some((c) => ['contact_details', 'spam_link', 'personal_data'].includes(c));
    // A short name may BE a severe-looking surname (Crook; Punch),
    // but a sexual, cover-up, discipline, harm, unspecified or
    // threat signal is a claim, never a surname -- "Smith pedophile"
    // is three words and must still refuse (Dec 16, 2026).
    const claimCodes = ['allegation_sexual', 'allegation_cover_up', 'allegation_discipline', 'allegation_harm', 'allegation_unspecified', 'threat'];
    if (!hard && key === 'name' && words <= 3 && !codes.some((c) => claimCodes.includes(c))) continue;
    if (!hard && codes.every((c) => c === 'profanity') && words <= 2) continue;
    return key;
  }
  return null;
}
function normalizeStateField(v) {
  const st = clean(v, 40);
  if (!st) return { ok: true, value: null };
  if (/^[A-Za-z]{2}$/.test(st)) return { ok: true, value: st.toUpperCase() };
  const known = { canada: 'Canada', ghana: 'Ghana', italy: 'Italy' }[st.toLowerCase()];
  return known ? { ok: true, value: known } : { ok: false, reason: 'bad-state' };
}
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

async function updateRow(query, table, id, fields, guard) {
  const cols = Object.keys(fields).filter((c) => TABLE_COLS[table].includes(c));
  if (!cols.length) return null;
  const sets = cols.map((c, i) => `${c}=$${i + 2}`).join(', ');
  // Optional status-conditioned claim: guard = [column, value]. pg
  // reports rowCount 0 when a concurrent decision settled it first.
  const where = guard ? ` AND ${guard[0]}=$${cols.length + 2}` : '';
  return query(`UPDATE ${table} SET ${sets} WHERE id=$1${where}`,
    [id, ...cols.map((c) => fields[c]), ...(guard ? [guard[1]] : [])]);
}
const claimLost = (r) => !!(r && r.rowCount === 0);

async function recomputeVf(query, priestId) {
  await query(`UPDATE priests p SET
    vf_life_verified = EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='life_status' AND f.status='current' AND f.evidence_class <> 'directory_2017'),
    vf_assignment_current = EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current'),
    assignment_location_type = CASE WHEN EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current')
      THEN COALESCE((SELECT f.location_type FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current' AND f.location_type IS NOT NULL ORDER BY f.id DESC LIMIT 1), p.assignment_location_type)
      ELSE NULL END,
    -- Dates too, not just booleans: the fact triggers refresh only
    -- the NEW priest on a move, so a merge loser would keep cached
    -- verified dates forever without this.
    vf_source_date = (SELECT MAX(f.source_date) FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current'),
    vf_current_as_of = (SELECT f.current_as_of FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current' ORDER BY f.current_as_of DESC NULLS LAST, f.id DESC LIMIT 1),
    vf_evidence_basis = (SELECT f.evidence_basis FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current' ORDER BY f.current_as_of DESC NULLS LAST, f.id DESC LIMIT 1),
    vf_current_label = (SELECT f.current_as_of_label FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current' ORDER BY f.current_as_of DESC NULLS LAST, f.id DESC LIMIT 1)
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

// Clear a standing decision without a log row of its own; used
// after a logged close action settles the parked item, so Activity
// holds one entry for the close, not two.
async function clearDecision(query, key) { await setDecisionRaw(query, key, null); }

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
      const st = normalizeStateField(body.state);
      if (!st.ok) return st;
      fields.state = st.value;
    }
    if (fields.parish !== undefined && fields.parish !== priest.parish) fields.parish_id = null;
  }
  if ('diocese_code' in body && clean(body.diocese_code, 10)) fields.diocese_code = clean(body.diocese_code, 10); // codes can be mixed-case (FgM)
  if ('life_status' in body && clean(body.life_status, 30)) {
    const ls = clean(body.life_status, 30);
    if (!LIFE_STATUSES.includes(ls)) return { ok: false, reason: 'bad-life-status' };
    fields.life_status = ls;
  }
  if ('death_date' in body && clean(body.death_date, 10)) {
    const dd = clean(body.death_date, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dd) || isNaN(new Date(`${dd}T00:00:00Z`).getTime())) {
      return { ok: false, reason: 'bad-death-date' };
    }
    fields.death_date = dd;
  }
  if (priestFieldProblem(fields)) return { ok: false, reason: 'screened-field' };
  // R6-1: a role title is never an assignment name, typed or picked.
  if (roleTitleAssignment(fields.parish)) return { ok: false, reason: 'role-title-assignment' };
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
  // Lowest owner layer (edge pass 2): correction, reverify, direct
  // edit, publish and removal all pass here. A suppressed row is
  // never revived and its identity/place never rewritten away (that
  // would erase the suppression list); a pending row, or a rename,
  // that would recreate a suppressed man is refused. An approved
  // merge survivor keeping his own name is not blocked by his loser.
  if (isSuppressedLifeStatus(priest.life_status)) {
    const finalLife = 'life_status' in fields ? fields.life_status : priest.life_status;
    const identityChanged = ['name', 'parish', 'city', 'state', 'diocese_code', 'parish_id']
      .some((c) => c in fields && fields[c] !== priest[c]);
    if (!isSuppressedLifeStatus(finalLife) || identityChanged) return { ok: false, reason: SUPPRESSED_REASON };
  } else if ((priest.status !== 'approved'
      && !['deceased', 'retired', 'removed', 'laicized'].includes(fields.life_status))
    || (fields.name && fields.name !== priest.name)) {
    if (await findSuppressedMatch(query, { ...priest, ...fields }, priest.id)) return { ok: false, reason: SUPPRESSED_REASON };
  }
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

// An Apply button must not close a request by re-saving the
// listing exactly as it already stands: the edit forms are
// prefilled with the current listing, so an untouched Apply
// would otherwise record "applied the requested change" while
// changing nothing. A role entered by hand counts as a change
// (it is recorded in the owner note); otherwise the owner is
// pointed at Reject / Close / Keep, which say what they do.
async function priestEditIsNoChange(query, priest, body) {
  const r = await resolvePriestFields(query, priest, body || {});
  if (!r.ok) return r;
  const changed = !!r.role || Object.entries(r.fields)
    .some(([c, v]) => (v == null ? null : v) !== (priest[c] == null ? null : priest[c]));
  return { ok: true, noChange: !changed };
}

// Apply a correction (any checker state) with owner-edited fields.
async function correctionApplyOwner(query, correctionId, body) {
  const corr = await getRow(query, 'corrections', correctionId);
  if (!corr) return { ok: false, reason: 'not-found' };
  if (corr.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  if (!corr.priest_id || corr.parish_id || corr.type === 'reply' || corr.type === 'schedule') return { ok: false, reason: 'out-of-scope' };
  const priest = await getRow(query, 'priests', corr.priest_id);
  if (!priest) return { ok: false, reason: 'not-found' };
  const nc = await priestEditIsNoChange(query, priest, body);
  if (!nc.ok) return nc;
  if (nc.noChange) return { ok: false, reason: 'no-change-entered' };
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
  if (!['reject', 'close'].includes(mode)) return { ok: false, reason: 'bad-mode' };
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
  // Voluntary opt-out / removal suppression (Dec 16, 2026): a
  // removed row is never published, and a pending row that would
  // recreate a removed or opted-out man (normalised name plus an
  // identity key) is refused before any write, so a missed
  // duplicate check upstream cannot bring him back.
  if (isSuppressedLifeStatus(priest.life_status)) return { ok: false, reason: SUPPRESSED_REASON };
  const edited = await resolvePriestFields(query, priest, body || {});
  if (!edited.ok) return edited;
  if (roleTitleAssignment(edited.fields.parish !== undefined ? edited.fields.parish : priest.parish)) return { ok: false, reason: 'role-title-assignment' };
  // "Publish" must not clear the card by recording him removed /
  // laicized: Reject is the decline that keeps him unpublished.
  if (GONE_LIFE.includes(edited.fields.life_status)) return { ok: false, reason: 'priest-not-public' };
  if (await findSuppressedMatch(query, { ...priest, ...edited.fields }, priest.id)) {
    return { ok: false, reason: SUPPRESSED_REASON };
  }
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
  if (!['reject-review', 'keep'].includes(mode)) return { ok: false, reason: 'bad-mode' };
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
  if (!['keep', 'reject'].includes(mode)) return { ok: false, reason: 'bad-mode' };
  const priest = await getRow(query, 'priests', priestId);
  if (!priest) return { ok: false, reason: 'not-found' };
  const key = `cluster:${priestId}:${pace}/${homily}/${likability}`;
  const reviews = (await query(
    `SELECT * FROM reviews WHERE priest_id=$1 AND status='approved' AND (body IS NULL OR btrim(body)='')
     AND pace=$2 AND homily=$3 AND likability=$4 ORDER BY id`, [priestId, pace, homily, likability])).rows;
  if (!reviews.length) return { ok: false, reason: 'already-resolved' };
  if (mode === 'keep') {
    // Record exactly which reviews were kept: a later identical
    // review is a new cluster and must resurface, not hide
    // forever behind this ruling (the render filter checks ids).
    return recordDecision(query, key, { decision: 'keep', at: todayStr(), review_ids: reviews.map((r) => r.id) },
      `kept identical reviews of ${priest.name} (${pace}/${homily}/${likability})`, 'priest', priest.id);
  }
  const before = { rows: { reviews }, decisions: { [key]: await getDecision(query, key) } };
  await query(`UPDATE reviews SET status='rejected' WHERE id = ANY($1)`, [reviews.map((r) => r.id)]);
  await setDecisionRaw(query, key, { decision: 'rejected', at: todayStr(), review_ids: reviews.map((r) => r.id) });
  const logId = await logAction(query, 'review_cluster_rejected_owner', 'priest', priest.id,
    `rejected ${reviews.length} identical reviews of ${priest.name} (${pace}/${homily}/${likability})`, before, {});
  return { ok: true, logId };
}

// Reviews that would break the one-live-review-per-source invariant
// if two profiles were merged (the Poloche class, Dec 13, 2026: one
// source had reviewed both then-separate profiles, and the merge
// double-counted it). Stated rule: for each shared source or browser
// token, keep a written review over a star-only one, then the
// earlier review, then the lower id; reject the rest at merge time.
function mergeReviewDuplicates(reviews) {
  const live = reviews.filter((r) => r.status !== 'rejected');
  const rank = (r) => [
    (r.abuse_flag || screenReview(r.body || '', r.mass_context || '').blocked) ? 1 : 0,
    r.status === 'approved' ? 0 : 1,
    r.body && String(r.body).trim() ? 0 : 1,
    r.created_at ? new Date(r.created_at).getTime() : Number.MAX_SAFE_INTEGER,
    Number(r.id),
  ];
  const reject = new Set();
  for (const col of ['source_token_hash', 'browser_token_hash']) {
    const byToken = new Map();
    for (const r of live) {
      if (!r[col]) continue;
      if (!byToken.has(r[col])) byToken.set(r[col], []);
      byToken.get(r[col]).push(r);
    }
    for (const group of byToken.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => {
        const ra = rank(a); const rb = rank(b);
        return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2] || ra[3] - rb[3] || ra[4] - rb[4];
      });
      group.slice(1).forEach((r) => reject.add(r.id));
    }
  }
  return [...reject].sort((a, b) => a - b);
}

// Duplicate pair: merge (survivor keeps listing; reviews, responses,
// corrections, reports and facts move), do-not-merge, or hold.
async function duplicateDecision(query, aId, bId, mode, survivorId, overrides) {
  if (!['merge', 'hold', 'not-merge'].includes(mode)) return { ok: false, reason: 'bad-mode' };
  // One transaction where the caller can provide one (server does):
  // a mid-merge failure must never leave facts moved with the loser
  // still approved and no log row.
  if (mode === 'merge' && typeof query.withTransaction === 'function' && !query._inTransaction) {
    return query.withTransaction((q) => duplicateDecision(q, aId, bId, mode, survivorId, overrides));
  }
  if (!Number.isSafeInteger(Number(aId)) || !Number.isSafeInteger(Number(bId)) || Number(aId) === Number(bId)) {
    return { ok: false, reason: 'same-or-bad-id' };
  }
  const a = await getRow(query, 'priests', aId);
  const b = await getRow(query, 'priests', bId);
  if (!a || !b) return { ok: false, reason: 'not-found' };
  const key = `duplicate:${Math.min(aId, bId)}:${Math.max(aId, bId)}`;
  if (mode === 'hold' || mode === 'not-merge') {
    const prior = await getDecision(query, key);
    if (prior && prior.decision === 'merged') return { ok: false, reason: 'already-merged' };
    if (a.status !== 'approved' || b.status !== 'approved') return { ok: false, reason: 'already-resolved' };
    const r = await recordDecision(query, key, { decision: mode, at: todayStr() },
      `${mode === 'hold' ? 'held' : 'ruled do not merge'}: ${a.name} / ${b.name}`, 'priest', a.id);
    if (mode === 'not-merge') r.note = 'not-merge-ruled';
    return r;
  }
  const survivor = Number(survivorId) === Number(b.id) ? b : a;
  const loser = survivor.id === a.id ? b : a;
  if (loser.status !== 'approved' || survivor.status !== 'approved') return { ok: false, reason: 'already-resolved' };
  if (GONE_LIFE.includes(loser.life_status) || GONE_LIFE.includes(survivor.life_status)) return { ok: false, reason: SUPPRESSED_REASON };
  if (overrides && priestFieldProblem({ name: clean(overrides.name, 200), diocese_code: clean(overrides.diocese_code, 10) })) return { ok: false, reason: 'screened-field' };
  const priorDecision = await getDecision(query, key);
  if (priorDecision && priorDecision.decision === 'merged') return { ok: false, reason: 'already-merged' };
  const moved = {};
  const before = { rows: { priests: [a, b] }, decisions: { [key]: await getDecision(query, key) } };
  for (const table of ['reviews', 'priest_responses', 'corrections', 'reports', 'verification_facts']) {
    const rows = (await query(`SELECT * FROM ${table} WHERE priest_id=$1 ORDER BY id`, [loser.id])).rows;
    if (rows.length) { before.rows[table] = rows; moved[table] = rows.map((r) => r.id); }
  }
  // Same-source check before any review moves: the survivor's own
  // reviews are snapshotted too, because the rule can reject one of
  // them, and undo must restore both profiles exactly.
  const survivorReviews = (await query(`SELECT * FROM reviews WHERE priest_id=$1 ORDER BY id`, [survivor.id])).rows;
  const allReviews = [...survivorReviews, ...(before.rows.reviews || [])];
  if (allReviews.length) before.rows.reviews = allReviews;
  const duplicateReviewIds = mergeReviewDuplicates(allReviews);
  const survivorFacts = (await query(`SELECT * FROM verification_facts WHERE priest_id=$1 ORDER BY id`, [survivor.id])).rows;
  const loserFacts = before.rows.verification_facts || [];
  if (survivorFacts.length || loserFacts.length) before.rows.verification_facts = [...survivorFacts, ...loserFacts];
  const currentOf = (rows, t) => rows.filter((f) => f.fact_type === t && f.status === 'current');
  const bothCurrent = currentOf(survivorFacts, 'assignment_current').length
    && currentOf(loserFacts, 'assignment_current').length;
  // Explicit owner choice (Dec 21, 2026): merging into a named
  // survivor while keeping that survivor's assignment IS the
  // explicit choice, so the card can always clear. The loser's
  // current-assignment fact is superseded below, never left as a
  // second current claim, and undo restores it from the snapshot.
  const keepAssignment = overrides && Number(overrides.keep_assignment) === Number(survivor.id);
  if (bothCurrent && !keepAssignment) {
    return { ok: false, reason: 'both-have-current-assignment-needs-explicit-choice' };
  }
  // Duplicate staging never survives a merge as a live queue item:
  // ambiguous/human-review/not-found rows for the pair are rejected
  // in the same log/undo; other survivor rows stay.
  const stagingRows = (await query(
    `SELECT * FROM verification_staging WHERE record_id = ANY($1) AND published=FALSE AND review_status IN ('pending','parked')
      AND (record_id=$2 OR decision IN ('ambiguous','human_review','not_found')) ORDER BY id`,
    [[survivor.id, loser.id], loser.id])).rows;
  if (stagingRows.length) before.rows.verification_staging = stagingRows;
  for (const table of Object.keys(moved)) {
    await query(`UPDATE ${table} SET priest_id=$2 WHERE priest_id=$1`, [loser.id, survivor.id]);
  }
  if (duplicateReviewIds.length) {
    await query(`UPDATE reviews SET status='rejected' WHERE id = ANY($1)`, [duplicateReviewIds]);
  }
  // At most one current identity / life_status fact: where the
  // survivor already has one, the loser's copy is superseded, never
  // left as a second current claim. Historical facts all stay.
  if (bothCurrent && keepAssignment) {
    const ids = currentOf(loserFacts, 'assignment_current').map((f) => f.id);
    if (ids.length) await query(`UPDATE verification_facts SET status='superseded', correction_note=$2 WHERE id = ANY($1)`,
      [ids, `Superseded at merge (${todayStr()}): owner merged into ${survivor.name} keeping the surviving assignment.`]);
  }
  for (const t of ['identity', 'life_status']) {
    if (currentOf(survivorFacts, t).length) {
      const ids = currentOf(loserFacts, t).map((f) => f.id);
      if (ids.length) await query(`UPDATE verification_facts SET status='superseded', correction_note=$2 WHERE id = ANY($1)`,
        [ids, `Superseded at merge (${todayStr()}): duplicate current ${t} fact; the surviving profile already carries one.`]);
    }
  }
  if (stagingRows.length) {
    await query(`UPDATE verification_staging SET review_status='rejected', reviewed_at=NOW() WHERE id = ANY($1)`,
      [stagingRows.map((r) => r.id)]);
  }
  await updateRow(query, 'priests', loser.id, {
    status: 'rejected', life_status: 'removed',
    status_note: appendNote(loser, `merged into ${survivor.name} (${survivor.parish || ''}, ${survivor.city || ''}) by owner decision; reviews and records moved to the surviving profile.`),
  });
  const ov = overrides || {};
  const survivorFields = {
    status_note: appendNote(survivor, `duplicate profile ${loser.name} (${loser.parish || ''}, ${loser.city || ''}) merged into this profile by owner decision.${clean(ov.note, 500) ? ` ${clean(ov.note, 500)}` : ''}`),
  };
  if (clean(ov.name, 200)) survivorFields.name = clean(ov.name, 200);
  if (clean(ov.diocese_code, 10)) survivorFields.diocese_code = clean(ov.diocese_code, 10);
  const ovOrd = Number(ov.ordination_year);
  if (Number.isSafeInteger(ovOrd) && ovOrd >= 1900 && ovOrd <= 2100) survivorFields.ordination_year = ovOrd;
  else if (!survivor.ordination_year && loser.ordination_year) survivorFields.ordination_year = loser.ordination_year;
  await updateRow(query, 'priests', survivor.id, survivorFields);
  await recomputeVf(query, survivor.id);
  await recomputeVf(query, loser.id);
  await setDecisionRaw(query, key, { decision: 'merged', at: todayStr(), survivor_id: survivor.id, loser_id: loser.id });
  const logId = await logAction(query, 'duplicate_merged_owner', 'priest', survivor.id,
    `merged ${loser.name} into ${survivor.name}; moved ${Object.entries(moved).map(([t, ids]) => `${ids.length} ${t}`).join(', ') || 'no records'}${duplicateReviewIds.length ? `; rejected ${duplicateReviewIds.length} same-source duplicate review(s) so no source counts twice` : ''}`,
    before, { moved, rejected_duplicate_review_ids: duplicateReviewIds });
  return { ok: true, logId, note: 'merged-row-may-stay' };
}

// Legal notice: close, hold for counsel, or mark action taken.
async function legalDecision(query, legalId, mode) {
  if (!['close', 'hold', 'action-taken', 'reopen'].includes(mode)) return { ok: false, reason: 'bad-mode' };
  const legal = await getRow(query, 'legal_notices', legalId);
  if (!legal) return { ok: false, reason: 'not-found' };
  if (legal.status !== 'pending' && mode !== 'reopen') return { ok: false, reason: 'already-resolved' };
  const key = `legal:${legalId}`;
  if (mode === 'reopen') {
    // Hold / action-taken leave the notice itself pending and
    // only record a standing decision, so Reopen from the parked
    // list must clear that decision; requiring a non-pending
    // notice made Reopen refuse forever on exactly those items.
    const prior = await getDecision(query, key);
    if (legal.status === 'pending' && !prior) return { ok: false, reason: 'already-resolved' };
    const before = { rows: { legal_notices: [legal] }, decisions: { [key]: prior } };
    await updateRow(query, 'legal_notices', legal.id, { status: 'pending', resolved_at: null });
    await setDecisionRaw(query, key, null);
    const logId = await logAction(query, 'legal_reopened_owner', 'legal_notice', legal.id,
      `reopened legal notice${prior && prior.decision ? ` (was ${prior.decision})` : ''}`, before, {});
    return { ok: true, logId, note: 'legal-reopened' };
  }
  if (mode === 'hold' || mode === 'action-taken') {
    // Legal hold / acknowledgement are real fields, not just a
    // decision record (Dec 21, 2026): hold sets legal_hold so
    // retention preserves the notice; action-taken stamps
    // acknowledged_at if not already set.
    try {
      if (mode === 'hold') await query('UPDATE legal_notices SET legal_hold=true WHERE id=$1', [legal.id]);
      else await query('UPDATE legal_notices SET acknowledged_at=COALESCE(acknowledged_at,NOW()) WHERE id=$1', [legal.id]);
    } catch (e) { /* pre-migration deployments: decision record still lands */ }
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
  if (corr.type !== 'reply') return { ok: false, reason: 'not-a-reply' };
  if (mode === 'close') return correctionClose(query, correctionId, 'close');
  if (mode !== 'publish') return { ok: false, reason: 'bad-mode' };
  // Replies follow the same content rules as reviews (edge pass 2):
  // edited text is required (never a raw-submission fallback), a
  // blocked/refused screen has no publish path, and a gone or
  // unapproved profile receives no public response. Borderline and
  // non-English stay the owner's read, as with held reviews.
  const text = clean(bodyText, 5000);
  if (!text) return { ok: false, reason: 'reply-text-required' };
  const screened = screenBody(text);
  if (screened.blocked || screened.outcome === 'refuse') return { ok: false, reason: 'blocked-content-never-approved' };
  const priest = corr.priest_id ? await getRow(query, 'priests', corr.priest_id) : null;
  if (!priest || priest.status !== 'approved' || GONE_LIFE.includes(priest.life_status)) {
    return { ok: false, reason: 'priest-not-public' };
  }
  const before = { rows: { corrections: [corr] }, inserted: {} };
  // Claim the pending correction first, so concurrent publishes
  // cannot insert two public responses; restore it if insert fails.
  if (claimLost(await updateRow(query, 'corrections', corr.id,
    { status: 'resolved', resolved_at: new Date().toISOString() }, ['status', 'pending']))) {
    return { ok: false, reason: 'already-resolved' };
  }
  let resp;
  try {
    resp = (await query('INSERT INTO priest_responses (priest_id, body, correction_id) VALUES ($1,$2,$3) RETURNING id',
      [corr.priest_id, text, corr.id])).rows[0];
  } catch (e) {
    await updateRow(query, 'corrections', corr.id, { status: 'pending', resolved_at: null });
    throw e;
  }
  before.inserted.priest_responses = [resp.id];
  const logId = await logAction(query, 'reply_published_owner', 'correction', corr.id,
    `published right of reply${priest ? ` for ${priest.name}` : ''}`, before, {});
  return { ok: true, logId };
}

// Generic review decision with backup/undo (approve/reject/delete
// from cards; delete keeps the row in the backup for undo).
async function reviewDecision(query, reviewId, mode) {
  if (!['approve', 'reject', 'delete'].includes(mode)) return { ok: false, reason: 'bad-mode' };
  const review = await getRow(query, 'reviews', reviewId);
  if (!review) return { ok: false, reason: 'not-found' };
  // T-6 (Dec 11): no approve path for an allegation review, enforced
  // here server-side, not just by hiding the button. Reject and
  // delete stay available.
  const screened = screenReview(review.body || '', review.mass_context || '');
  if (mode === 'approve' && (review.abuse_flag || screened.abuseFlag)) {
    return { ok: false, reason: 'allegation-never-approved' };
  }
  if (mode === 'approve' && screened.outcome === 'refuse') {
    return { ok: false, reason: `refused-content-${screened.reason}` };
  }
  // Private personal information likewise has no approve path.
  if (mode === 'approve' && screened.blocked) {
    return { ok: false, reason: 'blocked-content-never-approved' };
  }
  if (mode === 'approve' && review.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  // Edge-case pass: a review held before its priest was removed or
  // opted out must not become approved afterward (site-wide review
  // counts read approved reviews, and removal means gone).
  const priest = await getRow(query, 'priests', review.priest_id);
  if (mode === 'approve' && (!priest || priest.status !== 'approved'
    || GONE_LIFE.includes(priest.life_status))) {
    return { ok: false, reason: 'priest-not-public' };
  }
  // Status changed since submission: suspended/on-leave profiles
  // take no newly approved reviews (a review surfacing then reads
  // as comment on the suspension). Deceased/retired/bishop profiles
  // stay public by policy, so a genuine pre-existing held review
  // remains the owner's call; the card names the status.
  if (mode === 'approve' && ['suspended', 'on_leave'].includes(priest.life_status)) {
    return { ok: false, reason: 'priest-not-ratable' };
  }
  const before = { rows: { reviews: [review] } };
  // Dec 24, 2026 text policy: approving a review approves its stars.
  // Harsh, thin, retaliatory, or character-focused words are withheld
  // whole in the same atomic claim, so a distracted Approve tap can
  // never publish them. The before-state keeps the original text in
  // the owner backup for audit and undo to pending.
  const textPolicy = mode === 'approve' ? assessReviewText(review.body || '', review) : null;
  const stripText = !!(textPolicy && textPolicy.stripText);
  if (mode === 'delete') await query('DELETE FROM reviews WHERE id=$1', [review.id]);
  else if (claimLost(await updateRow(query, 'reviews', review.id,
    mode === 'approve'
      ? { status: 'approved', body: stripText ? null : review.body,
          flag_reason: stripText ? [review.flag_reason, `text_withheld:${textPolicy.reason}`].filter(Boolean).join('+') : review.flag_reason }
      : { status: 'rejected' }, ['status', review.status]))) {
    return { ok: false, reason: 'already-resolved' };
  }
  const logId = await logAction(query, `review_${mode === 'approve' ? 'approved' : mode === 'delete' ? 'deleted' : 'rejected'}_owner`,
    'review', review.id, `${mode} review${priest ? ` of ${priest.name}` : ''}${stripText ? `; stars kept, ${textPolicy.label} withheld` : ''}`, before, {});
  return { ok: true, logId, note: stripText ? 'stars-approved-text-withheld' : undefined };
}

// Reverify stale-conflict ruling.
async function reverifyRuling(query, logId, mode, body) {
  if (!['keep', 'park', 'apply'].includes(mode)) return { ok: false, reason: 'bad-mode' };
  const log = await getRow(query, 'auto_verification_log', logId);
  if (!log) return { ok: false, reason: 'not-found' };
  const priest = log.priest_id ? await getRow(query, 'priests', log.priest_id) : null;
  const key = `reverify:${logId}`;
  if (mode === 'keep' || mode === 'park') {
    const prior = await getDecision(query, key);
    if (prior && (prior.decision === 'applied' || (mode === 'park' && prior.decision === 'keep'))) {
      return { ok: false, reason: 'already-resolved' };
    }
    return recordDecision(query, key, { decision: mode, at: todayStr() },
      `${mode === 'keep' ? 'kept current listing' : 'parked stale-conflict'}${priest ? ` for ${priest.name}` : ''}`, 'priest', log.priest_id);
  }
  if (!priest) return { ok: false, reason: 'not-found' };
  const nc = await priestEditIsNoChange(query, priest, body);
  if (!nc.ok) return nc;
  if (nc.noChange) return { ok: false, reason: 'no-change-entered' };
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
  return { ok: true, logId, note: 'edited-row-may-stay' };
}

// Permanent one-click ruling (Dec 21, 2026, owner request): every
// issue card carries a fix that actually clears it. Marking a man
// deceased / retired / moved out / removed (or back to active)
// applies the life status as an owner ruling, closes the linked
// queue item (staging, correction, stale-conflict, legal notice,
// or a pending add) in the same action, and clears any parked
// entry for it. Backup + audit + undo ride the same log as every
// owner action. An owner ruling is recorded as owner approved,
// never as officially verified, and no death date is invented:
// the date is stored only when the owner enters one.
const RULING_MODES = {
  deceased: 'deceased', retired: 'retired', 'moved-out': 'moved_out',
  'on-leave': 'on_leave', suspended: 'suspended', laicized: 'laicized',
  remove: 'removed', active: 'active', bishop: 'bishop',
};
async function priestRuling(query, priestId, mode, body) {
  const life = RULING_MODES[mode];
  if (!life) return { ok: false, reason: 'bad-mode' };
  const b = body || {};
  const priest = await getRow(query, 'priests', priestId);
  if (!priest) return { ok: false, reason: 'not-found' };
  if (isSuppressedLifeStatus(priest.life_status) && !isSuppressedLifeStatus(life)) {
    return { ok: false, reason: SUPPRESSED_REASON };
  }
  // Resolve the linked queue item first so a stale card refuses
  // before any write instead of half-applying.
  const ctx = {};
  if (b.staging_id) {
    ctx.staging = await getRow(query, 'verification_staging', Number(b.staging_id));
    if (!ctx.staging || ctx.staging.published
      || !['pending', 'parked'].includes(ctx.staging.review_status || 'pending')) {
      return { ok: false, reason: 'already-resolved' };
    }
  }
  if (b.correction_id) {
    ctx.correction = await getRow(query, 'corrections', Number(b.correction_id));
    if (!ctx.correction || ctx.correction.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  }
  if (b.legal_id) {
    ctx.legal = await getRow(query, 'legal_notices', Number(b.legal_id));
    if (!ctx.legal || ctx.legal.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  }
  if (b.review_id) {
    ctx.review = await getRow(query, 'reviews', Number(b.review_id));
    if (!ctx.review || ctx.review.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  }
  if (b.report_id) {
    ctx.report = await getRow(query, 'reports', Number(b.report_id));
    if (!ctx.report || ctx.report.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  }
  const editBody = { life_status: life };
  if (life === 'deceased' && clean(b.death_date, 10)) editBody.death_date = clean(b.death_date, 10);
  const r = await applyPriestEdit(query, priest, editBody, {
    basis: `owner permanent ruling: marked ${life.replace('_', ' ')} from the owner queue.`,
  });
  if (!r.ok) return r;
  const before = r.before;
  before.rows = before.rows || {};
  before.decisions = {};
  const closed = [];
  if (priest.status === 'pending') {
    // A submitted add ruled deceased/retired/removed is settled as
    // a record too, so its card cannot come back.
    await updateRow(query, 'priests', priest.id, { status: 'rejected' });
    closed.push('submitted add rejected');
  }
  if (ctx.staging) {
    before.rows.verification_staging = [ctx.staging];
    await query(
      `UPDATE verification_staging SET review_status='rejected', reviewed_at=NOW(), decision=$2 WHERE id=$1`,
      [ctx.staging.id, life === 'removed' ? ctx.staging.decision : life]);
    closed.push('directory verification item closed');
  }
  if (ctx.correction) {
    before.rows.corrections = [ctx.correction];
    await updateRow(query, 'corrections', ctx.correction.id,
      { status: 'resolved', resolved_at: new Date().toISOString() });
    closed.push('correction closed');
    const key = `correction:${ctx.correction.id}`;
    before.decisions[key] = await getDecision(query, key);
    await setDecisionRaw(query, key, null);
  }
  if (ctx.legal) {
    before.rows.legal_notices = [ctx.legal];
    await updateRow(query, 'legal_notices', ctx.legal.id,
      { status: 'resolved', resolved_at: new Date().toISOString() });
    closed.push('legal notice closed');
    const key = `legal:${ctx.legal.id}`;
    before.decisions[key] = await getDecision(query, key);
    await setDecisionRaw(query, key, { decision: 'closed', at: todayStr() });
  }
  if (ctx.review) {
    before.rows.reviews = [ctx.review];
    await updateRow(query, 'reviews', ctx.review.id, { status: 'rejected' });
    closed.push('held review rejected');
    const key = `review:${ctx.review.id}`;
    before.decisions[key] = await getDecision(query, key);
    await setDecisionRaw(query, key, null);
  }
  if (ctx.report) {
    before.rows.reports = [ctx.report];
    await updateRow(query, 'reports', ctx.report.id,
      { status: 'resolved', resolved_at: new Date().toISOString() });
    closed.push('report closed');
    const key = `report:${ctx.report.id}`;
    before.decisions[key] = await getDecision(query, key);
    await setDecisionRaw(query, key, null);
  }
  if (b.reverify_id) {
    const key = `reverify:${Number(b.reverify_id)}`;
    before.decisions[key] = await getDecision(query, key);
    await setDecisionRaw(query, key, { decision: 'applied', at: todayStr() });
    closed.push('stale-conflict closed');
  }
  if (b.add_id) {
    const key = `add:${Number(b.add_id)}`;
    before.decisions[key] = await getDecision(query, key);
    await setDecisionRaw(query, key, null);
  }
  const logId = await logAction(query, 'priest_ruling_owner', 'priest', priest.id,
    `marked ${priest.name} ${life.replace('_', ' ')}${editBody.death_date ? ` (died ${editBody.death_date})` : ''}${closed.length ? `; ${closed.join('; ')}` : ''}`,
    before, { life_status: life, closed });
  return { ok: true, logId, note: 'ruling-applied', closed };
}

// ---------- verification staging review (migration 025) ----------
//
// Unpublished verification_staging review rows (the Round 3 pilot's
// medium/low/ambiguous/human_review rows plus held high rows) are
// decided from /owner. Same discipline as every owner action:
// before-state backup in owner_action_log, moderation_audit row,
// exact undo. The staging row is claimed with a conditional UPDATE
// first, so a double submit (or a second tab) is refused as
// already-resolved instead of double-applying; if the apply then
// fails, the claim is rolled back to the before-state.
//
// Publishing applies the decision honestly under the
// verification_facts model:
//   verified_current  assignment_current + life_status facts, only
//                     with evidence (source URL + quote) dated
//                     within 12 months, an active priest, and a
//                     workplace listing; stale/undated evidence is
//                     refused here and must be published as
//                     verified_as_of instead.
//   verified_as_of /
//   moved             assignment_current + life_status facts with
//                     the source date as recorded; the 12-month
//                     badge gate (vf_source_date) decides whether
//                     any surface may say "current".
//   retired / bishop  life_status fact (+ assignment_historical /
//                     affiliation for the edited listing); any
//                     current assignment fact is superseded, so no
//                     verified-current claim survives.
//   deceased          life_status fact with an explicit death
//                     date required; assignment fact superseded;
//                     the row is kept (excluded from browse/search
//                     by life_status) and undoable, never deleted.
//   listed_no_assignment
//                     affiliation fact stating only that the name
//                     was listed in the named source with no
//                     assignment shown there; no assignment or
//                     life status is inferred, no reason recorded,
//                     and any current assignment fact is left as
//                     its own evidence stands.
//   not_listed        affiliation fact stating only that the name
//                     was not in the named source on its date; no
//                     reason for the absence is recorded, no life
//                     status is inferred, and any current
//                     assignment fact is superseded so the badge
//                     drops.
//   on_leave / suspended / laicized / moved_out
//                     status-only life_status fact from a named
//                     opened source (URL + quote required, as for
//                     every publishable decision except not_listed).
//                     No reason or allegation text is recorded in
//                     the claim, any current assignment fact is
//                     superseded, and assignment fields submitted
//                     with the form are ignored: the historical
//                     listing stands, never a new assignment.
//   ambiguous /
//   human_review /
//   not_found         not publishable as-is; the owner edits the
//                     decision to a publishable one first.
// Evidence class is 'sweep_other' (as the pilot publish used),
// except a deceased row whose source classifies as an obituary.

const STAGING_STATUS_ONLY = ['on_leave', 'suspended', 'laicized', 'moved_out'];
const STAGING_PUBLISHABLE = ['verified_current', 'verified_as_of', 'moved', 'retired', 'deceased', 'bishop', 'not_listed', 'listed_no_assignment', ...STAGING_STATUS_ONLY];
const STAGING_EDITABLE_DECISIONS = [...STAGING_PUBLISHABLE, 'ambiguous', 'human_review', 'not_found'];
const STAGING_LIFE_BY_DECISION = {
  verified_current: 'active', verified_as_of: 'active', moved: 'active',
  retired: 'retired', deceased: 'deceased', bishop: 'bishop',
  on_leave: 'on_leave', suspended: 'suspended', laicized: 'laicized', moved_out: 'moved_out',
};

function stagingDateStr(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
function stagingIsFresh(sourceDate) { return isFreshDate(stagingDateStr(sourceDate)); }
// Dec 11, 2026: an undated current official listing accessed within
// 12 months qualifies (tenure is irrelevant); an old appointment,
// bulletin or directory edition read today does not.
function stagingQualifying(staging) {
  return qualifyingCurrentEvidence({
    sourceName: staging.source_title, sourceUrl: staging.source_url,
    extraText: staging.match_basis || '', sourceDate: stagingDateStr(staging.source_date),
    observedDate: stagingDateStr(staging.accessed_date) || todayStr(), evidenceClass: 'sweep_other',
  });
}
function stagingQualifiesCurrent(staging) {
  const q = stagingQualifying(staging);
  return !!q && isFreshDate(q.currentAsOf);
}

// Normalise the editable staging fields from the owner form,
// falling back to the staged values. Returns { ok, fields } where
// fields uses staging column names plus life_status.
function resolveStagingFields(staging, priest, body) {
  const b = body || {};
  const decision = clean(b.decision, 40) || staging.decision;
  if (!STAGING_EDITABLE_DECISIONS.includes(decision)) return { ok: false, reason: 'bad-decision' };
  const fields = { decision };
  fields.new_parish = 'parish' in b ? clean(b.parish, 300) : staging.new_parish;
  fields.new_city = 'city' in b ? clean(b.city, 120) : staging.new_city;
  if ('state' in b) {
    const st = normalizeStateField(b.state);
    if (!st.ok) return st;
    fields.new_state = st.value;
  } else fields.new_state = staging.new_state;
  fields.new_role = 'role' in b ? clean(b.role, 120) : staging.new_role;
  const wantType = 'location_type' in b ? clean(b.location_type, 30) : staging.new_location_type;
  if (wantType && !LOCATION_TYPES.includes(wantType)) return { ok: false, reason: 'bad-location-type' };
  fields.new_location_type = fields.new_parish ? resolveLocationType(fields.new_parish, wantType) : null;
  if (fields.new_parish && wantType && !fields.new_location_type) return { ok: false, reason: 'location-type-mismatch' };
  if ('death_date' in b && clean(b.death_date, 10)) {
    const dd = stagingDateStr(clean(b.death_date, 10));
    if (!dd) return { ok: false, reason: 'bad-death-date' };
    fields.death_date = dd;
  } else fields.death_date = stagingDateStr(staging.death_date);
  if (STAGING_STATUS_ONLY.includes(decision)) {
    fields.new_parish = null; fields.new_city = null; fields.new_state = null;
    fields.new_role = null; fields.new_location_type = null; fields.death_date = null;
  }
  // R6-1: staging can neither save nor publish a role as the place.
  if (roleTitleAssignment(fields.new_parish)) return { ok: false, reason: 'role-title-assignment' };
  const derivedLife = STAGING_LIFE_BY_DECISION[decision] || null;
  // The decision the owner chose sets the life status (Dec 15, 2026).
  // Before this, editing an ambiguous moved_out card to a publishable
  // decision still submitted the old life-status select, and the
  // server silently refused the whole approval as a mismatch. A
  // publishable decision derives its life status; not_listed and
  // listed_no_assignment infer nothing, so the recorded life status
  // stands whatever the select said.
  const life = derivedLife
    || ((decision === 'not_listed' || decision === 'listed_no_assignment')
      ? ((priest && priest.life_status) || null)
      : (clean(b.life_status, 30) || (priest && priest.life_status) || null));
  if (life && !LIFE_STATUSES.includes(life)) return { ok: false, reason: 'bad-life-status' };
  fields.life_status = life;
  return { ok: true, fields };
}

async function claimStaging(query, staging, toStatus, published) {
  const rows = (await query(
    `UPDATE verification_staging SET review_status=$2, published=$3, reviewed_at=NOW()
      WHERE id=$1 AND published=FALSE AND review_status IN ('pending','parked') RETURNING id`,
    [staging.id, toStatus, published])).rows;
  return rows.length > 0;
}

async function mintStagingFact(query, priestId, fact) {
  const rows = (await query(
    `INSERT INTO verification_facts (priest_id, fact_type, claim, source_name, source_url, source_date, verified_at, evidence_class, what_it_proves, process, status, location_type, current_as_of, evidence_basis, current_as_of_label)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'owner-staging-review-2026-12','current',$10,$11,$12,$13) RETURNING id`,
    [priestId, fact.factType, fact.claim, fact.sourceName, fact.sourceUrl,
     fact.sourceDate, fact.verifiedAt, fact.evidenceClass, fact.whatItProves, fact.locationType || null, fact.currentAsOf || null, fact.evidenceBasis || null, fact.currentLabel || null])).rows;
  return rows[0].id;
}

async function supersedeStagingFacts(query, priestId, factTypes, note) {
  const rows = (await query(
    `SELECT * FROM verification_facts WHERE priest_id=$1 AND fact_type = ANY($2) AND status='current' ORDER BY id`,
    [priestId, factTypes])).rows;
  if (rows.length) {
    await query(
      `UPDATE verification_facts SET status='superseded', previous_value=claim, correction_note=$3
        WHERE priest_id=$1 AND fact_type = ANY($2) AND status='current'`,
      [priestId, factTypes, note]);
  }
  return rows;
}

// One entry point for the staging card controls.
// mode: approve | save | reject | park | unpark
async function stagingDecision(query, stagingId, mode, body) {
  const staging = await getRow(query, 'verification_staging', stagingId);
  if (!staging) return { ok: false, reason: 'not-found' };
  const status = staging.review_status || (staging.published ? 'published' : 'pending');
  if (staging.published || status === 'published' || status === 'rejected') {
    return { ok: false, reason: 'already-resolved' };
  }
  const priest = await getRow(query, 'priests', staging.record_id);
  // A staging row whose priest record is gone is an orphan: park,
  // reject, and unpark must still work so it can be closed, while
  // save/approve (below) refuse because there is nothing to publish.
  if (!priest && !['park', 'reject', 'unpark'].includes(mode)) return { ok: false, reason: 'not-found' };
  const label = priest
    ? `${priest.name}${priest.parish ? `, ${priest.parish}` : ''}${priest.city ? `, ${priest.city}` : ''}`
    : `${staging.name || 'a priest'} (record no longer exists)`;

  if (mode === 'park' || mode === 'reject' || mode === 'unpark') {
    if (mode === 'park' && status !== 'pending') return { ok: false, reason: 'already-resolved' };
    if (mode === 'unpark' && status !== 'parked') return { ok: false, reason: 'already-resolved' };
    const to = mode === 'park' ? 'parked' : mode === 'reject' ? 'rejected' : 'pending';
    const before = { rows: { verification_staging: [staging] } };
    let claimed;
    if (mode === 'unpark') {
      claimed = (await query(
        `UPDATE verification_staging SET review_status='pending', reviewed_at=NOW()
          WHERE id=$1 AND published=FALSE AND review_status='parked' RETURNING id`, [staging.id])).rows.length > 0;
    } else {
      claimed = await claimStaging(query, staging, to, false);
    }
    if (!claimed) return { ok: false, reason: 'already-resolved' };
    const verb = mode === 'park' ? 'parked' : mode === 'reject' ? 'rejected' : 'unparked';
    const logId = await logAction(query, `staging_${verb}_owner`, 'verification_staging', staging.id,
      `${verb} directory verification staging item for ${label} (decision ${staging.decision})`, before, { review_status: to });
    return { ok: true, logId };
  }

  const r = resolveStagingFields(staging, priest, body || {});
  if (!r.ok) return r;
  const f = r.fields;

  if (mode === 'save') {
    if (status !== 'pending' && status !== 'parked') return { ok: false, reason: 'already-resolved' };
    const before = { rows: { verification_staging: [staging] } };
    const rows = (await query(
      `UPDATE verification_staging SET decision=$2, new_parish=$3, new_city=$4, new_state=$5, new_role=$6, death_date=$7, new_location_type=$8
        WHERE id=$1 AND published=FALSE AND review_status IN ('pending','parked') RETURNING id`,
      [staging.id, f.decision, f.new_parish, f.new_city, f.new_state, f.new_role, f.death_date, f.new_location_type])).rows;
    if (!rows.length) return { ok: false, reason: 'already-resolved' };
    const logId = await logAction(query, 'staging_edited_owner', 'verification_staging', staging.id,
      `edited directory verification staging item for ${label}: decision ${f.decision}, listing ${[f.new_parish, f.new_city, f.new_state].filter(Boolean).join(', ') || 'none'}${f.new_role ? `, role ${f.new_role}` : ''}`,
      before, { fields: f });
    return { ok: true, logId, note: f.decision === 'not_found' && !/human_review/.test(String(staging.flags || '')) ? 'saved-not-found' : 'saved-stays' };
  }

  if (mode !== 'approve') return { ok: false, reason: 'bad-mode' };

  // ---- approve / publish: validate honestly before any write ----
  // Approved records only (Dec 13, 2026): the Round 3 pilot published
  // a staging row onto a rejected merge loser 22 minutes after the
  // merge, resurrecting it active/verified. A pending or rejected
  // record must be settled as a record first; staging never revives it.
  if (priest.status !== 'approved') return { ok: false, reason: 'record-not-approved' };
  // Approved is not enough (Dec 16, 2026): a voluntary opt-out
  // keeps status 'approved' with life_status 'removed', so staging
  // must refuse the row itself or a future verification row would
  // revive a man who asked to be removed. Only the row itself is
  // checked here, never other removed rows: a merge survivor
  // legitimately shares a name and place with his removed loser.
  if (isSuppressedLifeStatus(priest.life_status)) return { ok: false, reason: SUPPRESSED_REASON };
  if (!STAGING_PUBLISHABLE.includes(f.decision)) return { ok: false, reason: 'needs-decision' };
  if (priestFieldProblem({ parish: f.new_parish, city: f.new_city })) return { ok: false, reason: 'screened-field' };
  const sourceUrl = clean(staging.source_url, 1000);
  const quote = clean(staging.quote, 2000);
  const sourceName = clean(staging.source_title, 300) || 'Directory verification source';
  const sourceDate = stagingDateStr(staging.source_date);
  const accessed = stagingDateStr(staging.accessed_date) || todayStr();
  if (!sourceUrl || !/^https?:\/\/\S+$/.test(sourceUrl)) return { ok: false, reason: 'missing-evidence' };
  if (f.decision !== 'not_listed' && !quote) return { ok: false, reason: 'missing-evidence' };
  const isAssignment = ['verified_current', 'verified_as_of', 'moved'].includes(f.decision);
  if (isAssignment) {
    if (!f.new_parish || !f.new_city || !f.new_state) return { ok: false, reason: 'missing-assignment' };
    if (!f.new_location_type) return { ok: false, reason: 'not-a-workplace' };
  }
  const qualifying = stagingQualifying(staging);
  if (f.decision === 'verified_current' && !(qualifying && isFreshDate(qualifying.currentAsOf))) {
    return { ok: false, reason: 'stale-evidence' };
  }
  if (f.decision === 'deceased' && !f.death_date) return { ok: false, reason: 'missing-death-date' };

  const before = { rows: { priests: [priest], verification_staging: [staging] }, inserted: {} };
  if (!(await claimStaging(query, staging, 'published', true))) {
    return { ok: false, reason: 'already-resolved' };
  }
  try {
    const note = `Superseded by owner staging review (${todayStr()}): ${f.decision} per ${sourceName} (${sourceUrl}).`;
    const supersededTypes = f.decision === 'not_listed'
      ? ['assignment_current']
      : f.decision === 'listed_no_assignment'
        ? []
        : ['assignment_current', 'life_status'];
    const superseded = await supersedeStagingFacts(query, priest.id, supersededTypes, note);
    if (superseded.length) before.rows.verification_facts = superseded;
    const evidenceClass = f.decision === 'deceased' && classifyEvidence(sourceName, quote) === 'obituary'
      ? 'obituary' : 'sweep_other';
    const base = { sourceName, sourceUrl, sourceDate, verifiedAt: accessed, evidenceClass };
    const minted = [];
    const place = [f.new_parish, f.new_city, f.new_state].filter(Boolean).join(', ');
    const typeLabel = f.new_location_type ? LOCATION_TYPE_LABELS[f.new_location_type] : null;
    const typedPlace = place && f.new_location_type && f.new_location_type !== 'parish' ? `${place} (${typeLabel.toLowerCase()})` : place;
    const roleText = f.new_role || (f.new_location_type && f.new_location_type !== 'parish' ? 'Listed' : 'Serving');
    if (isAssignment) {
      minted.push(await mintStagingFact(query, priest.id, { ...base, factType: 'life_status',
        claim: f.new_location_type === 'parish' ? `Living and in active ministry, confirmed by ${sourceName}.` : `Living, confirmed by ${sourceName}.`,
        whatItProves: 'Establishes that the priest is living; the assignment itself is established by the assignment_current fact from the same source.' }));
      minted.push(await mintStagingFact(query, priest.id, { ...base, factType: 'assignment_current', locationType: f.new_location_type, currentAsOf: qualifying && qualifying.currentAsOf, evidenceBasis: qualifying && qualifying.basis, currentLabel: qualifying && qualifying.label,
        claim: f.decision === 'verified_as_of'
          ? `Assignment confirmed as of ${sourceDate || accessed}: ${roleText} at ${typedPlace}.`
          : `${roleText} at ${typedPlace}.`,
        whatItProves: f.decision === 'verified_current'
          ? `The evidence (${qualifying ? qualifying.basis : 'dated'}, current as of ${qualifying ? qualifying.currentAsOf : sourceDate}) names him in this role at this assignment.`
          : `The source names him in this role at this assignment as of ${sourceDate || 'the date consulted, which the source does not date'}. It does not by itself establish that the assignment is current today.` }));
    } else if (f.decision === 'retired' || f.decision === 'bishop') {
      minted.push(await mintStagingFact(query, priest.id, { ...base, factType: 'life_status',
        claim: f.decision === 'retired' ? `Retired, per ${sourceName}.` : `Bishop, per ${sourceName}.`,
        whatItProves: f.decision === 'retired'
          ? 'Establishes retirement as stated by the source. He holds no current parish assignment.'
          : 'Establishes that he is a bishop as stated by the source. He holds no current parish assignment.' }));
      if (f.new_parish) {
        minted.push(await mintStagingFact(query, priest.id, { ...base,
          factType: f.decision === 'retired' ? 'assignment_historical' : 'affiliation',
          locationType: f.new_location_type, claim: `${roleText} at ${typedPlace}.`,
          whatItProves: 'Records the listing named by the source. It does not establish a current parish assignment.' }));
      }
    } else if (f.decision === 'deceased') {
      minted.push(await mintStagingFact(query, priest.id, { ...base, factType: 'life_status',
        claim: `Deceased, died ${f.death_date}, per ${sourceName}.`,
        whatItProves: 'Establishes the death and its date as stated by the source.' }));
    } else if (STAGING_STATUS_ONLY.includes(f.decision)) {
      const statusText = { on_leave: 'On leave', suspended: 'Suspended', laicized: 'Laicized', moved_out: 'Moved out of the diocese' }[f.decision];
      minted.push(await mintStagingFact(query, priest.id, { ...base, factType: 'life_status',
        claim: `${statusText}, per ${sourceName}.`,
        whatItProves: 'Establishes only this recorded status as stated by the source. No reason is recorded, and it does not establish a current assignment.' }));
    } else if (f.decision === 'listed_no_assignment') {
      minted.push(await mintStagingFact(query, priest.id, { ...base, factType: 'affiliation',
        claim: `Listed in ${sourceName} as of ${sourceDate || accessed}; no assignment shown in that source.`,
        whatItProves: 'Establishes only that the name was listed in that source on that date and that the source showed no assignment for him. It does not establish a current assignment, and no reason is recorded.' }));
    } else { // not_listed
      // Life-status facts stay current: absence from one source
      // does not disprove a recorded life status. Only the
      // assignment claim fell, above.
      minted.push(await mintStagingFact(query, priest.id, { ...base, factType: 'affiliation',
        claim: `Not listed in ${sourceName} as of ${sourceDate || accessed}.`,
        whatItProves: 'Establishes only that the name was not in that source on that date. It does not establish that he moved, retired, or died, and no reason for the absence is recorded.' }));
    }
    before.inserted.verification_facts = minted;

    const priestFields = {
      verification_source: `${sourceName} (${sourceUrl}), consulted ${accessed}`,
      verified_at: todayStr(),
      status_note: appendNote(priest,
        `directory verification staging item ${staging.id} published by owner as ${f.decision} per ${sourceName} (${sourceUrl})${sourceDate ? `, source dated ${sourceDate}` : ', source undated'}${f.new_role ? `; role ${f.new_role}` : ''}.`),
    };
    if (isAssignment || f.decision === 'retired' || f.decision === 'bishop') {
      if (f.new_parish) priestFields.parish = f.new_parish;
      if (f.new_city) priestFields.city = f.new_city;
      if (f.new_state) priestFields.state = f.new_state;
      if (priestFields.parish && priestFields.parish !== priest.parish) priestFields.parish_id = null;
      if (f.new_parish) priestFields.assignment_location_type = f.new_location_type;
      if (f.new_location_type && f.new_location_type !== 'parish') priestFields.parish_id = null;
    }
    if (f.decision !== 'not_listed' && f.decision !== 'listed_no_assignment') {
      priestFields.life_status = f.life_status;
      priestFields.verification_status = 'verified';
    }
    if (f.decision === 'deceased') priestFields.death_date = f.death_date;
    await updateRow(query, 'priests', priest.id, priestFields);
    // Persist the owner's edited fields on the staging row too, so
    // the settled row shows what was actually published.
    await query(
      `UPDATE verification_staging SET decision=$2, new_parish=$3, new_city=$4, new_state=$5, new_role=$6, death_date=$7, new_location_type=$8 WHERE id=$1`,
      [staging.id, f.decision, f.new_parish, f.new_city, f.new_state, f.new_role, f.death_date, f.new_location_type]);
    await recomputeVf(query, priest.id);
    const logId = await logAction(query, 'staging_published_owner', 'verification_staging', staging.id,
      `published directory verification for ${label} as ${f.decision}${place ? `: ${place}` : ''}${f.new_role ? ` (${f.new_role})` : ''} per ${sourceName}`,
      before, { fields: f, minted_fact_ids: minted });
    return { ok: true, logId, minted };
  } catch (e) {
    // Roll the claim back so the item returns to the queue; any
    // facts minted before the failure are in the before-state of
    // no log row, so withdraw them by process + priest + recency
    // is unsafe -- instead surface the error with the claim
    // restored and let the owner retry; minted ids are reported.
    try {
      await query(
        `UPDATE verification_staging SET review_status=$2, published=FALSE, reviewed_at=$3 WHERE id=$1`,
        [staging.id, status, staging.reviewed_at || null]);
    } catch (e2) { /* claim stays published; error below surfaces */ }
    throw e;
  }
}


// Bulk close for bare not_found staging rows (Dec 18, 2026): they
// carry no evidence, so they never enter the decision queue, but
// they must still be closable instead of piling up invisibly.
// Human-review-flagged not_found rows are excluded; those stay in
// the queue for a human read. Backup is the id list; undo restores
// exactly those rows to pending.
async function stagingRejectNotFound(query) {
  const rows = (await query(
    `SELECT id FROM verification_staging
      WHERE published = FALSE AND review_status = 'pending' AND decision = 'not_found'
        AND COALESCE(flags, '') NOT ILIKE '%human_review%' ORDER BY id`)).rows;
  if (!rows.length) return { ok: false, reason: 'already-resolved' };
  const ids = rows.map((r) => r.id);
  await query(
    `UPDATE verification_staging SET review_status='rejected', reviewed_at=NOW()
      WHERE id = ANY($1) AND published = FALSE AND review_status = 'pending'`, [ids]);
  const logId = await logAction(query, 'staging_not_found_closed_owner', 'verification_staging', null,
    `closed ${ids.length} not-found directory verification staging item(s) with no evidence`,
    { staging_rejected_ids: ids }, { closed: ids.length });
  return { ok: true, logId, closed: ids.length, note: 'not-found-closed' };
}

// Stale undo guard (edge pass 2), checked before any write: an old
// snapshot must not revive a priest removed/opted out since, erase
// his suppressed identity, or re-approve blocked text or a review
// for a gone/suspended priest. Deliberately undoing the removal
// itself, or a merge (its rejected loser), stays possible -- that
// is the owner reversing that very decision, not a stale card.
async function undoRefusal(query, log, before) {
  const rows = before.rows || {};
  const snapPriests = new Map((rows.priests || []).map((p) => [Number(p.id), p]));
  for (const snap of rows.priests || []) {
    const current = await getRow(query, 'priests', snap.id);
    if (!current) {
      if (!isSuppressedLifeStatus(snap.life_status)
        && await findSuppressedMatch(query, snap, snap.id)) return SUPPRESSED_REASON;
      continue;
    }
    if (!isSuppressedLifeStatus(current.life_status)) continue;
    const ownRemoval = log.action === 'removal_applied_owner'
      || (log.action === 'duplicate_merged_owner' && current.status === 'rejected');
    const identityChanged = ['name', 'parish', 'city', 'state', 'diocese_code']
      .some((c) => c in snap && snap[c] !== current[c]);
    if (!ownRemoval && (!isSuppressedLifeStatus(snap.life_status) || identityChanged)) return SUPPRESSED_REASON;
  }
  for (const r of rows.reviews || []) {
    if (r.status !== 'approved') continue;
    if (r.abuse_flag || screenReview(r.body || '', r.mass_context || '').blocked) return 'blocked-content-never-approved';
    if (assessReviewText(r.body || '', r).stripText) return 'review-text-policy';
    const priest = snapPriests.get(Number(r.priest_id)) || await getRow(query, 'priests', r.priest_id);
    if (!priest || priest.status !== 'approved' || GONE_LIFE.includes(priest.life_status)
      || ['suspended', 'on_leave'].includes(priest.life_status)) return 'priest-not-public';
  }
  for (const r of rows.priest_responses || []) {
    if (screenBody(r.body || '').blocked) return 'blocked-content-never-approved';
    const priest = snapPriests.get(Number(r.priest_id)) || await getRow(query, 'priests', r.priest_id);
    if (!priest || priest.status !== 'approved' || GONE_LIFE.includes(priest.life_status)) return 'priest-not-public';
  }
  return null;
}

// Undo one owner action from its before-state.
async function undoOwnerAction(query, actionId) {
  const log = await getRow(query, 'owner_action_log', actionId);
  if (!log) return { ok: false, reason: 'not-found' };
  if (log.undone_at) return { ok: false, reason: 'already-undone' };
  const before = parseJson(log.before_state) || {};
  const refusal = await undoRefusal(query, log, before);
  if (refusal) return { ok: false, reason: refusal };
  // Atomic claim: a concurrent undo of the same log loses here.
  if (claimLost(await query('UPDATE owner_action_log SET undone_at=NOW() WHERE id=$1 AND undone_at IS NULL', [log.id]))) {
    return { ok: false, reason: 'already-undone' };
  }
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
  if (before.staging_rejected_ids && before.staging_rejected_ids.length) {
    await query(`UPDATE verification_staging SET review_status='pending', reviewed_at=NULL
      WHERE id = ANY($1) AND published = FALSE AND review_status = 'rejected'`,
      [before.staging_rejected_ids]);
  }
  for (const [key, value] of Object.entries(before.decisions || {})) await setDecisionRaw(query, key, value);
  for (const [key, value] of Object.entries(before.settings || {})) await setSettingRaw(query, key, value);
  const priestIds = new Set();
  ((before.rows || {}).priests || []).forEach((p) => priestIds.add(p.id));
  for (const id of priestIds) { try { await recomputeVf(query, id); } catch (e) { /* row may be gone */ } }
  await auditRow(query, 'owner_action_undone', log.target_type, log.target_id, `owner undid: ${log.summary}`);
  return { ok: true, logId: log.id };
}

// Priest official website (Dec 17, 2026): owner-only write, https
// only, snapshot + owner_action_log + audit via logAction, exact undo
// through undoOwnerAction (website columns are in TABLE_COLS.priests).
// Removed/opted-out/laicized priests refuse; clearing is url=null.
async function priestWebsiteSet(query, priestId, url, label) {
  const before = await getRow(query, 'priests', priestId);
  if (!before) return { ok: false, reason: 'not-found' };
  if (GONE_LIFE.includes(before.life_status)) return { ok: false, reason: 'gone' };
  const safe = url ? safeHttpsUrl(url) : null;
  if (url && !safe) return { ok: false, reason: 'bad-url' };
  const cleanLabel = safe ? (clean(label, 120) || new URL(safe).hostname) : null;
  await query('UPDATE priests SET website_url=$2, website_label=$3, website_checked_at=CURRENT_DATE WHERE id=$1',
    [priestId, safe, cleanLabel]);
  const after = await getRow(query, 'priests', priestId);
  const logId = await logAction(query, 'priest_website_set', 'priest', priestId,
    safe ? `set official website ${safe} for ${before.name}` : `cleared official website for ${before.name}`,
    { rows: { priests: [before] } }, { rows: { priests: [after] } });
  return { ok: true, logId, website_url: safe, website_label: cleanLabel };
}

module.exports = {
  priestWebsiteSet,
  LIFE_STATUSES, parseScheduleLines, formatScheduleLines, priestFieldProblem,
  getDecision, recordDecision, clearDecision, recordSetting,
  correctionApplyOwner, correctionClose, priestPublishOwner, priestRejectOwner,
  removalApply, scheduleApply, reportDecision, clusterDecision,
  duplicateDecision, mergeReviewDuplicates, legalDecision, replyDecision, reviewDecision,
  reverifyRuling, priestEditOwner, priestRuling, undoOwnerAction,
  stagingDecision, stagingRejectNotFound, resolveStagingFields, stagingIsFresh, stagingQualifying, stagingQualifiesCurrent, STAGING_PUBLISHABLE, STAGING_STATUS_ONLY,
};
