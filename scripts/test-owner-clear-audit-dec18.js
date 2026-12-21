'use strict';
// Dec 18, 2026 owner clear-audit: buttons that implied a clear
// they could not deliver. Behavioural where a handler decides,
// source invariants where rendering decides. No DB, no network.
const fs = require('fs');
const path = require('path');
const oa = require('../lib/owner-actions');
const { ownerResultText } = require('../lib/owner-feedback');
let failures = 0;
const check = (name, ok) => { console.log(`${ok ? 'ok' : 'FAIL'} - ${name}`); if (!ok) failures++; };

function makeDb() {
  return {
    priests: new Map([
      [1, { id: 1, name: 'Doe, John', parish: 'St. Old', city: 'Erie', state: 'PA', diocese_code: 'E', status: 'approved', life_status: 'active', parish_id: null, status_note: null }],
      [2, { id: 2, name: 'Doe, Jon', parish: 'St. Old', city: 'Erie', state: 'PA', diocese_code: 'E', status: 'approved', life_status: 'active', parish_id: null, status_note: null }],
    ]),
    corrections: new Map([
      [10, { id: 10, priest_id: 1, type: 'correction', details: 'He moved', status: 'pending', av_status: 'unresolved', av_findings: {}, parish_id: null }],
      [11, { id: 11, priest_id: 1, type: 'reply', details: 'My words', status: 'pending', av_status: null, av_findings: {}, parish_id: null }],
    ]),
    legal_notices: new Map([[30, { id: 30, details: 'Notice text', contact: null, status: 'pending', resolved_at: null }]]),
    reviews: new Map([
      [20, { id: 20, priest_id: 1, pace: 5, homily: 5, likability: 5, body: null, status: 'approved' }],
      [21, { id: 21, priest_id: 1, pace: 5, homily: 5, likability: 5, body: '', status: 'approved' }],
      [22, { id: 22, priest_id: 1, pace: 5, homily: 5, likability: 5, body: null, status: 'approved' }],
    ]),
    auto_verification_log: new Map([[40, { id: 40, priest_id: 1, kind: 'reverification', classification: 'contradicted', evidence: {}, status: 'researched' }]]),
    verification_staging: new Map([[50, {
      id: 50, record_id: 1, name: 'Doe, John', decision: 'ambiguous', flags: 'human_review',
      new_parish: 'St. Old', new_city: 'Erie', new_state: 'PA', new_role: null,
      death_date: null, new_location_type: null, published: false, review_status: 'pending',
      source_url: 'https://example.org/dir', source_title: 'Directory', quote: 'Doe listed',
    }]]),
    decisions: new Map(), log: [], nextLog: 1, facts: [], nextFact: 1,
  };
}
function makeQuery(db) {
  const table = (n) => db[n];
  return async (text, params = []) => {
    const t = text.replace(/\s+/g, ' ');
    let m;
    if ((m = t.match(/SELECT \* FROM (\w+) WHERE id=\$1/))) {
      const row = table(m[1]) && table(m[1]).get(params[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (t.includes('SELECT value FROM owner_decisions')) {
      const v = db.decisions.get(params[0]);
      return { rows: v === undefined ? [] : [{ value: v }] };
    }
    if (t.includes('INSERT INTO owner_decisions')) { db.decisions.set(params[0], JSON.parse(params[1])); return { rows: [] }; }
    if (t.includes('DELETE FROM owner_decisions')) { db.decisions.delete(params[0]); return { rows: [] }; }
    if (t.includes('INSERT INTO owner_action_log')) {
      const id = db.nextLog++;
      db.log.push({ id, action: params[0], summary: params[3], before_state: JSON.parse(params[4]) });
      return { rows: [{ id }] };
    }
    if (t.includes('INSERT INTO moderation_audit')) return { rows: [] };
    if (t.includes("FROM reviews WHERE priest_id=$1 AND status='approved'")) {
      return { rows: [...db.reviews.values()].filter((r) => r.priest_id === params[0] && r.status === 'approved' && !r.body
        && r.pace === params[1] && r.homily === params[2] && r.likability === params[3]).map((r) => ({ ...r })) };
    }
    if (t.includes("life_status IN ('removed','opted_out')") || t.includes('FROM priests WHERE life_status')) {
      return { rows: [...db.priests.values()].filter((r) => ['removed', 'opted_out'].includes(r.life_status)) };
    }
    if (t.includes('UPDATE verification_staging SET decision=')) {
      const row = db.verification_staging.get(params[0]);
      if (!row || row.published || !['pending', 'parked'].includes(row.review_status)) return { rows: [] };
      row.decision = params[1]; row.new_parish = params[2]; row.new_city = params[3]; row.new_state = params[4];
      return { rows: [{ id: row.id }] };
    }
    if (t.includes('UPDATE priests p SET')) return { rows: [] };
    if (t.includes("fact_type='assignment_current' AND status='current' ORDER BY id")) return { rows: [] };
    if (t.includes('INSERT INTO verification_facts')) {
      const id = db.nextFact++;
      db.facts.push({ id, priest_id: params[0] });
      return { rows: [{ id }] };
    }
    if ((m = t.match(/UPDATE (\w+) SET (.+) WHERE id=\$1/))) {
      const row = table(m[1]) && table(m[1]).get(params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      // status-conditioned claim guard
      const guard = m[2].match(/AND (\w+)=\$(\d+)$/);
      const assigns = m[2].replace(/ AND \w+=\$\d+$/, '');
      if (guard && row[guard[1]] !== params[Number(guard[2]) - 1]) return { rows: [], rowCount: 0 };
      assigns.split(', ').forEach((a) => {
        const [col, ph] = a.split('=');
        row[col.trim()] = params[Number(ph.slice(1)) - 1];
      });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unrecognised SQL in fake: ${t.slice(0, 140)}`);
  };
}

(async () => {
  const db = makeDb();
  const q = makeQuery(db);
  const currentFields = { name: 'Doe, John', parish: 'St. Old', city: 'Erie', state: 'PA', diocese_code: 'E', role: '', life_status: 'active' };

  // Legal hold -> Reopen (was: refused forever, status stayed pending)
  let r = await oa.legalDecision(q, 30, 'hold');
  check('legal hold records decision, notice pending', r.ok && db.legal_notices.get(30).status === 'pending'
    && db.decisions.get('legal:30').decision === 'hold');
  r = await oa.legalDecision(q, 30, 'reopen');
  check('legal reopen from hold clears decision', r.ok && r.note === 'legal-reopened' && !db.decisions.has('legal:30'));
  r = await oa.legalDecision(q, 30, 'reopen');
  check('legal reopen with nothing held refuses', !r.ok && r.reason === 'already-resolved');
  r = await oa.legalDecision(q, 30, 'action-taken');
  check('legal action-taken records', r.ok && db.decisions.get('legal:30').decision === 'action-taken');
  r = await oa.legalDecision(q, 30, 'close');
  check('legal close from action-taken resolves', r.ok && db.legal_notices.get(30).status === 'resolved');
  r = await oa.legalDecision(q, 30, 'reopen');
  check('legal reopen from closed restores pending', r.ok && db.legal_notices.get(30).status === 'pending' && !db.decisions.has('legal:30'));
  r = await oa.legalDecision(q, 30, 'bogus');
  check('legal bogus mode refuses, does not close', !r.ok && r.reason === 'bad-mode' && db.legal_notices.get(30).status === 'pending');

  // Untouched Apply must not close a correction / stale-conflict
  r = await oa.correctionApplyOwner(q, 10, { ...currentFields });
  check('correction untouched apply refuses no-change', !r.ok && r.reason === 'no-change-entered'
    && db.corrections.get(10).status === 'pending');
  check('no-change refusal is plain', /Reject, Close, or Keep/.test(ownerResultText({ owner_result: 'refused', reason: 'no-change-entered' }).text));
  r = await oa.correctionApplyOwner(q, 11, { ...currentFields, parish: 'St. New' });
  check('correction apply cannot close a reply', !r.ok && r.reason === 'out-of-scope' && db.corrections.get(11).status === 'pending');
  r = await oa.reverifyRuling(q, 40, 'apply', { ...currentFields });
  check('reverify untouched apply refuses no-change', !r.ok && r.reason === 'no-change-entered' && !db.decisions.has('reverify:40'));
  r = await oa.reverifyRuling(q, 40, 'bogus', {});
  check('reverify bogus mode refuses, does not park/apply', !r.ok && r.reason === 'bad-mode' && !db.decisions.has('reverify:40'));

  // Cluster keep records ids; bogus mode never rejects
  r = await oa.clusterDecision(q, 1, 5, 5, 5, 'bogus');
  check('cluster bogus mode refuses, reviews stay', !r.ok && r.reason === 'bad-mode'
    && [...db.reviews.values()].every((x) => x.status === 'approved'));
  r = await oa.clusterDecision(q, 1, 5, 5, 5, 'keep');
  check('cluster keep records review ids', r.ok
    && JSON.stringify(db.decisions.get('cluster:1:5/5/5').review_ids) === '[20,21,22]');

  // Standing rulings cannot be overwritten by stale forms
  db.decisions.set('duplicate:1:2', { decision: 'merged', at: '2026-12-18' });
  r = await oa.duplicateDecision(q, 1, 2, 'not-merge', null, {});
  check('duplicate not-merge cannot overwrite merged', !r.ok && r.reason === 'already-merged'
    && db.decisions.get('duplicate:1:2').decision === 'merged');
  r = await oa.duplicateDecision(q, 1, 2, 'bogus', 1, {});
  check('duplicate bogus mode refuses, never merges', !r.ok && r.reason === 'bad-mode');
  db.decisions.set('reverify:40', { decision: 'applied', at: '2026-12-18' });
  r = await oa.reverifyRuling(q, 40, 'park', {});
  check('reverify park cannot overwrite applied', !r.ok && r.reason === 'already-resolved'
    && db.decisions.get('reverify:40').decision === 'applied');
  r = await oa.reportDecision(q, 99, 'bogus');
  check('report bogus mode refuses, never keeps/closes', !r.ok && r.reason === 'bad-mode');
  r = await oa.correctionClose(q, 10, 'bogus');
  check('correction bogus close mode refuses', !r.ok && r.reason === 'bad-mode' && db.corrections.get(10).status === 'pending');

  // Staging save as not_found with human_review flag stays in queue
  r = await oa.stagingDecision(q, 50, 'save', { decision: 'not_found', parish: '', city: '', state: '', role: '', location_type: '', life_status: '', death_date: '' });
  check('staging human-review not_found save says item stays', r.ok && r.note === 'saved-stays');

  // Rendering / route invariants
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const reverify = fs.readFileSync(path.join(__dirname, '..', 'lib', 'reverify.js'), 'utf8');
  check('needs-you counts genuine only, not bookkeeping', /clusterOpen\.length \+ variantOpen\.length/.test(server)
    && /rvFlaggedOpen\.length \+ stagingPendingTotal;/.test(server)
    && !/countCards\(/.test(server));
  check('capped subqueues never read all clear', /needCount > 0 \|\| cappedSubqueues/.test(server)
    && /more may sit beyond the caps/.test(server));
  check('parked/blocked staying labelled in overview', /stayingNote/.test(server) && /stay.*labelled in Parked below/.test(server));
  check('review approve only when server would accept', /const approveOk = !isBlocked/.test(server)
    && /approveOk \? dec\('approve'/.test(server));
  check('verified add button gated like handler', /status='researched'/.test(server)
    && /parishDestOk\(avDest\.name\)/.test(server) && /avEv\.confirming\.url/.test(server));
  check('verified correction button gated like handler', /f\.confirming\.org/.test(server)
    && /deps\.reviews > 0/.test(server));
  check('staging approve blocker labelled, dead button dropped', /approveBlocker/.test(server)
    && /Approve unavailable/.test(server));
  check('duplicate both-current merge offers explicit assignment choice', /variantCurrent/.test(server)
    && /keep that assignment/.test(server) && /keep_assignment/.test(server));
  check('legal packet stays labelled with reopen', /Kept unpublished — your ruling/.test(server)
    && /legal-reopen-ruling/.test(server));
  check('no destructive mode defaults in routes', !/mode\) \? req\.body\.mode : 'reject'/.test(server)
    && !/mode === 'keep' \? 'keep' : 'reject'/.test(server)
    && !/mode\) \? \(req\.body \|\| \{\}\)\.mode : 'close'/.test(server));
  check('park keys validated, standing rulings guarded', /PARK_KEY_RE/.test(server)
    && /prior\.decision !== 'parked'/.test(server));
  check('parked-close clears unknown stale entry', /Unknown or malformed parked entry/.test(server));
  check('cluster ruling covers ids only', /ARRAY_AGG\(id ORDER BY id\) AS review_ids/.test(server)
    && /clusterDecided/.test(server));
  check('duplicate decided excluded before cap', /d\.key = 'duplicate:' \|\| a\.id::text/.test(server));
  check('reverify flagged survives cycle, decided excluded in SQL',
    /latest contradicted log per priest stays flagged across/.test(reverify)
    && /d\.key = 'reverify:' \|\| l\.id::text/.test(reverify)
    && !/classification='contradicted' AND created_at >=/.test(reverify));
  check('report close label matches review state', /review stays held/.test(server)
    && /review stays rejected/.test(server));
  check('schedule/reply/removal dead apply forms dropped', /No worship site is attached/.test(server)
    && /const replyOk =/.test(server) && /nothing to remove/.test(server));
  check('tool run labels state mode', /research only/.test(server) && /open cards stay/.test(server));

  console.log(failures ? `\n${failures} FAILURES` : '\nOWNER CLEAR AUDIT PASS');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
