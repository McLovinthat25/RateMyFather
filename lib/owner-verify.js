'use strict';
// Owner "Verify priest" done under fact discipline (Batch 4, D-4,
// Dec 8, 2026).
//
// The old owner action set priests.verification_status='verified'
// and stamped verified_at WITHOUT minting any verification_fact,
// which could create a "verified" priest with no fact behind it --
// a direct violation of verification_facts-as-authority, and a
// desync the integrity battery flags. This module replaces it:
//
//   - The owner states WHAT was verified (identity / life_status /
//     assignment_current), the source name, and (required for an
//     assignment claim) the source URL and an assignment-capable
//     evidence class.
//   - The action mints the corresponding verification_fact(s),
//     superseding prior current facts of the same type, recomputes
//     the vf_* cache from the facts, and only then touches the
//     legacy verification_status / verified_at fields.
//   - Identity-only verification mints an identity fact and does
//     NOT set verification_status='verified' or verified_at: it
//     proves who he is, not that he is living or serving anywhere.
//   - An assignment_current fact is refused unless the priest is
//     active and his stored listing is a workplace kind, mirroring
//     the backfill rule (migration 016): a section heading, office,
//     order house, or residence can never carry a current
//     assignment claim.
//   - Every apply snapshots the before-state into
//     auto_verification_log (kind 'owner_verify') with minted /
//     superseded fact ids, so the existing owner Undo
//     (lib/auto-verify.js undoAutoAction) restores it exactly:
//     minted facts withdrawn, superseded facts current again,
//     priest row restored, vf cache recomputed. A moderation_audit
//     row is written for the apply itself.
//
// AUTO_VERIFY mode, moderation, and auth are untouched: this runs
// only on the owner's authenticated click.

const { SUPPRESSED_REASON, isSuppressedLifeStatus } = require('./suppression');
const { isAssignmentCapable, resolveLocationType, roleTitleAssignment, LOCATION_TYPE_LABELS, qualifyingCurrentEvidence } = require('./verification-facts');

const PROCESS = 'owner-verify-2026-12';
const FACT_TYPES = ['identity', 'life_status', 'assignment_current'];
const EVIDENCE_CLASSES = [
  'diocesan_announcement', 'diocesan_directory', 'parish_staff_page',
  'diocesan_newspaper_list', 'jubilarian_list', 'birthday_list',
  'prayer_calendar', 'obituary', 'sweep_other',
];

// Pure validation. `priest` is the stored row (or a fixture shaped
// like it). Returns { ok:true, value } or { ok:false, reason }.
function validateOwnerVerify(input, priest) {
  const factType = String((input && input.fact_type) || '').trim();
  const sourceName = String((input && input.source_name) || '').trim();
  const sourceUrl = String((input && input.source_url) || '').trim();
  const evidenceClass = String((input && input.evidence_class) || '').trim();
  if (!priest) return { ok: false, reason: 'priest not found' };
  if (isSuppressedLifeStatus(priest.life_status)) return { ok: false, reason: SUPPRESSED_REASON };
  if (!FACT_TYPES.includes(factType)) {
    return { ok: false, reason: 'choose what was verified: identity, life status, or current assignment' };
  }
  if (!sourceName) return { ok: false, reason: 'a source name is required; verification without a named source mints no fact' };
  if (sourceUrl && !/^https?:\/\/\S+$/.test(sourceUrl)) {
    return { ok: false, reason: 'source URL must be an http(s) URL' };
  }
  if (!EVIDENCE_CLASSES.includes(evidenceClass)) {
    return { ok: false, reason: 'choose an evidence class for the source' };
  }
  if (factType === 'assignment_current') {
    if (!sourceUrl) return { ok: false, reason: 'a current-assignment claim requires the source URL the owner consulted' };
    if (!isAssignmentCapable(evidenceClass)) {
      return { ok: false, reason: 'that evidence class proves life only, never a current assignment' };
    }
    if (priest.life_status !== 'active') {
      return { ok: false, reason: 'a current assignment can only be confirmed for an active priest; record a life-status fact instead' };
    }
    if (roleTitleAssignment(priest.parish)) {
      return { ok: false, reason: 'the stored listing is a role title, not a place; record the real assignment through staging first' };
    }
    if (!resolveLocationType(priest.parish, priest.assignment_location_type)) {
      return { ok: false, reason: `the stored listing (${priest.parish || 'none'}) is not a specific assignment location, so it cannot carry a current-assignment claim` };
    }
  }
  if (factType === 'life_status' && evidenceClass === 'obituary' && priest.life_status === 'active') {
    return { ok: false, reason: 'an obituary source cannot confirm an active life status; deceased requires an explicit death date through the correction flow' };
  }
  return { ok: true, value: { factType, sourceName, sourceUrl: sourceUrl || null, evidenceClass, locationType: resolveLocationType(priest.parish, priest.assignment_location_type) } };
}

function todayStr() { return new Date().toISOString().slice(0, 10); }

async function recomputeVf(query, priestId) {
  await query(`UPDATE priests p SET
    vf_life_verified = EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='life_status' AND f.status='current' AND f.evidence_class <> 'directory_2017'),
    vf_assignment_current = EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current'),
    assignment_location_type = CASE WHEN EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current')
      THEN COALESCE((SELECT f.location_type FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current' AND f.location_type IS NOT NULL ORDER BY f.id DESC LIMIT 1), p.assignment_location_type)
      ELSE NULL END
    WHERE p.id = $1`, [priestId]);
}

async function mintFact(query, priestId, fact) {
  // A directory/staff-page listing the owner consulted today is a
  // current listing observed today; an undated announcement is not.
  const q = fact.factType === 'assignment_current' ? qualifyingCurrentEvidence({
    sourceName: fact.sourceName, sourceUrl: fact.sourceUrl, observedDate: todayStr(), evidenceClass: fact.evidenceClass }) : null;
  const rows = (await query(
    `INSERT INTO verification_facts (priest_id, fact_type, claim, source_name, source_url, source_date, verified_at, evidence_class, what_it_proves, process, status, location_type, current_as_of, evidence_basis, current_as_of_label)
     VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9,'current',$10,$11,$12,$13) RETURNING id`,
    [priestId, fact.factType, fact.claim, fact.sourceName, fact.sourceUrl,
     todayStr(), fact.evidenceClass, fact.whatItProves, PROCESS, fact.locationType || null,
     q && q.currentAsOf, q && q.basis, q && q.label])).rows;
  return rows[0].id;
}

async function supersedeFacts(query, priestId, factType, note) {
  const rows = (await query(
    `UPDATE verification_facts SET status='superseded', previous_value = claim, correction_note = $3
     WHERE priest_id=$1 AND fact_type=$2 AND status='current' RETURNING id`,
    [priestId, factType, note])).rows;
  return rows.map((r) => r.id);
}

// Apply one owner verification. `query(text, params)` is injected
// (pg Pool in server.js, a fake in offline tests). Returns
// { ok:true, logId, minted, superseded } or { ok:false, reason }
// with NO writes performed when validation fails.
async function applyOwnerVerify(query, priestId, input) {
  const priest = (await query('SELECT * FROM priests WHERE id=$1', [priestId])).rows[0] || null;
  const v = validateOwnerVerify(input, priest);
  if (!v.ok) return v;
  const { factType, sourceName, sourceUrl, evidenceClass, locationType } = v.value;

  const factsBefore = (await query(
    'SELECT * FROM verification_facts WHERE priest_id=$1 ORDER BY id', [priestId])).rows;
  const before = { priest, facts: factsBefore };
  const logId = (await query(
    `INSERT INTO auto_verification_log (kind, correction_id, priest_id, priest_name, classification, evidence, before_state, status, process)
     VALUES ('owner_verify', NULL, $1, $2, 'verified', $3, $4, 'applying', $5) RETURNING id`,
    [priest.id, priest.name,
     JSON.stringify({ confirming: { org: sourceName, url: sourceUrl, fact_type: factType, evidence_class: evidenceClass } }),
     JSON.stringify(before), PROCESS])).rows[0].id;

  try {
    const note = `Superseded by owner verification (${todayStr()}): ${sourceName}${sourceUrl ? `, ${sourceUrl}` : ''}.`;
    const superseded = [];
    const minted = [];
    const place = [priest.parish, priest.city, priest.state].filter(Boolean).join(', ');

    if (factType === 'identity') {
      minted.push(await mintFact(query, priest.id, {
        factType: 'identity',
        claim: `Identity confirmed by the owner from ${sourceName}.`,
        sourceName, sourceUrl, evidenceClass,
        whatItProves: 'Establishes identity only. It does not establish that the priest is living or where he serves.',
      }));
      // No verification_status / verified_at change: identity alone
      // is not a verified assignment or life status.
    } else if (factType === 'life_status') {
      superseded.push(...await supersedeFacts(query, priest.id, 'life_status', note));
      minted.push(await mintFact(query, priest.id, {
        factType: 'life_status',
        claim: `Life status (${priest.life_status || 'recorded'}) confirmed by the owner from ${sourceName}.`,
        sourceName, sourceUrl, evidenceClass,
        whatItProves: 'Establishes the recorded life status as of the date consulted. It does not by itself establish a current assignment.',
      }));
      await query(
        `UPDATE priests SET verification_status='verified', verified_at=CURRENT_DATE WHERE id=$1`,
        [priest.id]);
    } else { // assignment_current
      superseded.push(...await supersedeFacts(query, priest.id, 'assignment_current', note));
      superseded.push(...await supersedeFacts(query, priest.id, 'life_status', note));
      minted.push(await mintFact(query, priest.id, {
        factType: 'life_status',
        claim: `Living and in active ministry, confirmed by the owner from ${sourceName}.`,
        sourceName, sourceUrl, evidenceClass,
        whatItProves: 'Establishes that the priest is living and serving; the assignment itself is established by the assignment_current fact from the same source.',
      }));
      minted.push(await mintFact(query, priest.id, {
        factType: 'assignment_current', locationType,
        claim: `${locationType === 'parish' ? 'Serving' : 'Listed'} at ${place}${locationType !== 'parish' ? ` (${LOCATION_TYPE_LABELS[locationType].toLowerCase()})` : ''}, confirmed by the owner from ${sourceName}.`,
        sourceName, sourceUrl, evidenceClass,
        whatItProves: 'The source names him at this assignment as of the date consulted. It does not by itself establish anything about earlier assignments.',
      }));
      await query(
        `UPDATE priests SET verification_status='verified', verified_at=CURRENT_DATE,
           verification_source=$2, assignment_location_type=$3 WHERE id=$1`,
        [priest.id, `${sourceName} (${sourceUrl}), consulted ${todayStr()}`, locationType]);
    }

    await recomputeVf(query, priest.id);
    const applied = { minted_fact_ids: minted, superseded_fact_ids: superseded, fact_type: factType };
    await query(
      `UPDATE auto_verification_log SET status='applied', applied=$2, updated_at=NOW() WHERE id=$1`,
      [logId, JSON.stringify(applied)]);
    try {
      await query(
        'INSERT INTO moderation_audit (action, target_type, target_id, detail) VALUES ($1,$2,$3,$4)',
        ['priest_verified', 'priest', priest.id,
         `owner verified ${factType} from ${sourceName}${sourceUrl ? ` (${sourceUrl})` : ''}; minted fact(s) ${minted.join(', ')}`]);
    } catch (e) { console.error('owner-verify audit failed', e.message); }
    return { ok: true, logId, minted, superseded };
  } catch (e) {
    try {
      await query(
        `UPDATE auto_verification_log SET status='failed', applied=$2, updated_at=NOW() WHERE id=$1`,
        [logId, JSON.stringify({ error: String(e && e.message || e) })]);
    } catch (e2) { /* log row may not exist in a fake; surface original */ }
    throw e;
  }
}

module.exports = { PROCESS, FACT_TYPES, EVIDENCE_CLASSES, validateOwnerVerify, applyOwnerVerify };
