'use strict';
// Dec 15, 2026 owner-page bug: Approve on gated staging cards was
// refused by the server and the page said nothing, and editing an
// ambiguous card to a publishable decision could be refused because
// the old life-status select no longer matched. No DB, no network.
const fs = require('fs');
const path = require('path');
const { ownerResultUrl, ownerResultText, ownerReasonCode } = require('../lib/owner-feedback');
const oa = require('../lib/owner-actions');
let failures = 0;
const check = (name, ok) => { console.log(`${ok ? 'ok' : 'FAIL'} - ${name}`); if (!ok) failures++; };

// Click path result -> redirect -> visible banner.
check('success is visible', ownerResultUrl('/owner', { ok: true }) === '/owner?owner_result=done'
  && /saved/.test(ownerResultText({ owner_result: 'done' }).text));
check('ambiguous refusal names the fix', ownerResultUrl('/owner', { ok: false, reason: 'needs-decision' }) === '/owner?owner_result=refused&reason=needs-decision'
  && /Edit fields/.test(ownerResultText({ owner_result: 'refused', reason: 'needs-decision' }).text));
check('missing death date explained', /explicit death date/.test(ownerResultText({ owner_result: 'refused', reason: 'missing-death-date' }).text));
check('server error never claims done', ownerResultUrl('/owner', null, true) === '/owner?owner_result=failed'
  && /did not complete/.test(ownerResultText({ owner_result: 'failed' }).text));
check('hash and query preserved', ownerResultUrl('/owner#owner-corrections', { ok: true }) === '/owner?owner_result=done#owner-corrections'
  && ownerResultUrl('/owner/data-quality?min=50', { ok: true }) === '/owner/data-quality?min=50&owner_result=done');
check('raw input never reaches banner', ownerReasonCode('<script>alert(1)</script>') === 'refused'
  && !ownerResultText({ owner_result: 'refused', reason: '<script>' }).text.includes('<script>'));
check('no result, no banner', ownerResultText({}) === null);

// Edited decision derives life status; old select cannot veto it.
const staging = { decision: 'ambiguous', new_parish: 'St. New', new_city: 'Erie', new_state: 'PA', new_role: 'Pastor', new_location_type: null, death_date: null };
const priest = { id: 1, name: 'Sample, Priest', status: 'approved', life_status: 'moved_out', parish: 'St. Old', city: 'Erie', state: 'PA' };
let r = oa.resolveStagingFields(staging, priest, { decision: 'verified_as_of', parish: 'St. New', city: 'Erie', state: 'PA', role: 'Pastor', location_type: '', life_status: 'moved_out', death_date: '' });
check('edited publishable decision derives active', r.ok && r.fields.life_status === 'active');
r = oa.resolveStagingFields(staging, priest, { decision: 'deceased', parish: '', city: '', state: '', role: '', location_type: '', life_status: 'moved_out', death_date: '2026-01-15' });
check('edited deceased derives deceased', r.ok && r.fields.life_status === 'deceased');
r = oa.resolveStagingFields(staging, priest, { decision: 'not_listed', parish: '', city: '', state: '', role: '', location_type: '', life_status: 'active', death_date: '' });
check('not_listed infers no life status', r.ok && r.fields.life_status === 'moved_out');

// Wiring invariant: after login, no owner POST may redirect bare.
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const afterLogin = server.slice(server.indexOf("app.post('/owner/logout'"));
check('no silent owner redirect after login', !/res\.redirect\('\/owner'\)/.test(afterLogin));
check('owner and data-quality render banner', (server.match(/\$\{ownerBanner\(req\)\}/g) || []).length >= 2);
check('shared route reports refusal and failure', /ownerResultUrl\(back \|\| '\/owner', r, failed\)/.test(server));

check('homepage verified count is plain', /priests verified<\/p>/.test(server) && !/verified current at a US parish here/.test(server));
check('legal hold/action-taken closes card and count', (server.match(/\['parked','hold','action-taken','closed'\]/g) || []).length >= 2);
check('non-closing buttons say item stays', /Check now \(stays unless settled\)/.test(server) && /Save edits \(item stays\)/.test(server) && /Record verification \(item stays\)/.test(server));

// Dec 18, 2026 close-out residuals: every button either closes its
// card or says plainly that the item stays / why it refused.
check('check now is per-card', /checkNowBtn\('add', p\.id/.test(server)
  && /checkNowBtn\('correction', r\.id/.test(server)
  && /autoVerify\.processOne/.test(server)
  && /Check now \(stays unless settled\)/.test(server));
check('recovery complete refusal is plain', /recovery-incomplete/.test(server)
  && /did not fully land/.test(ownerResultText({ owner_result: 'refused', reason: 'recovery-incomplete' }).text)
  && /Close as-is/.test(server));
check('parked items all closable', /\/owner\/parked-close/.test(server)
  && /duplicateHoldEntries/.test(server) && /reverifyParkEntries/.test(server)
  && /Reject and close/.test(server));
check('staging not_found listed and closable', /Directory bookkeeping, no action needed/.test(server)
  && /staging-close-not-found/.test(server) && /stagingRejectNotFound/.test(server));
check('caps filter before limiting', /parkedKeys/.test(server) && /clusterOpen/.test(server)
  && /variantOpen/.test(server) && /rvFlaggedOpen/.test(server));
check('data-quality do-not-merge drops D flag', /value->>'decision' = 'not-merge'/.test(server)
  && /row stays unless score drops/.test(server));
check('notes are allowlisted plain words', ownerResultUrl('/owner', { ok: true, note: 'checked-stays' }) === '/owner?owner_result=done&note=checked-stays'
  && /card stays/.test(ownerResultText({ owner_result: 'done', note: 'checked-stays' }).text)
  && ownerResultUrl('/owner', { ok: true, note: '<script>' }) === '/owner?owner_result=done');
check('checker paused/busy refusals plain', /paused/.test(ownerResultText({ owner_result: 'refused', reason: 'checker-paused' }).text)
  && /already running/.test(ownerResultText({ owner_result: 'refused', reason: 'checker-busy' }).text));

// Behavioural: orphan staging row (priest gone) can still be rejected.
(async () => {
  const stagingRow = { id: 7, record_id: 999, name: 'Gone, Priest', decision: 'not_found', published: false, review_status: 'pending' };
  const q = async (sql, params) => {
    if (sql.includes('FROM verification_staging WHERE id=')) return { rows: [stagingRow] };
    if (sql.includes('FROM priests WHERE id=')) return { rows: [] };
    if (sql.includes('UPDATE verification_staging SET review_status=$2')) { stagingRow.review_status = params[1]; return { rows: [{ id: 7 }] }; }
    if (sql.includes('INSERT INTO owner_action_log')) return { rows: [{ id: 1 }] };
    return { rows: [] };
  };
  const r = await oa.stagingDecision(q, 7, 'reject', {});
  check('orphan staging reject closes it', r.ok && stagingRow.review_status === 'rejected');
  const r2 = await oa.stagingDecision(q, 7, 'approve', {});
  check('orphan staging approve refuses plainly', !r2.ok && r2.reason === 'already-resolved');

  // Bulk not-found close + undo restores pending.
  let bulkStatus = 'pending';
  const q2 = async (sql, params) => {
    if (sql.includes("decision = 'not_found'") && sql.includes('SELECT id')) return { rows: bulkStatus === 'pending' ? [{ id: 11 }, { id: 12 }] : [] };
    if (sql.includes("SET review_status='rejected'")) { bulkStatus = 'rejected'; return { rows: [] }; }
    if (sql.includes('INSERT INTO owner_action_log')) return { rows: [{ id: 5 }] };
    if (sql.includes('FROM owner_action_log WHERE id=')) return { rows: [{ id: 5, action: 'staging_not_found_closed_owner', target_type: 'verification_staging', target_id: null, summary: 'x', before_state: { staging_rejected_ids: [11, 12] }, undone_at: null }] };
    if (sql.includes("SET review_status='pending'")) { bulkStatus = 'pending'; return { rows: [] }; }
    return { rows: [], rowCount: 1 };
  };
  const rb = await oa.stagingRejectNotFound(q2);
  check('bulk not-found close', rb.ok && rb.closed === 2 && bulkStatus === 'rejected');
  const ru = await oa.undoOwnerAction(q2, 5);
  check('bulk not-found undo restores', ru.ok && bulkStatus === 'pending');

  // Per-card check: settled item refuses, paused checker refuses.
  const av = require('../lib/auto-verify');
  const qPaused = async (sql) => sql.includes('auto_verify_paused') ? { rows: [{ value: '1' }] } : { rows: [] };
  const rp = await av.processOne(qPaused, { kind: 'correction', id: 3, mode: 'research' });
  check('check now paused refuses plainly', !rp.ok && rp.reason === 'checker-paused');
  const qSettled = async (sql) => {
    if (sql.includes('auto_verify_paused')) return { rows: [{ value: '0' }] };
    if (sql.includes('FROM corrections WHERE id=')) return { rows: [{ id: 3, status: 'resolved' }] };
    return { rows: [] };
  };
  const rs = await av.processOne(qSettled, { kind: 'correction', id: 3, mode: 'research' });
  check('check now settled item refuses plainly', !rs.ok && rs.reason === 'already-resolved');

  console.log(failures ? `\n${failures} FAILURES` : '\nOWNER FEEDBACK PASS');
  process.exit(failures ? 1 : 0);
})();

