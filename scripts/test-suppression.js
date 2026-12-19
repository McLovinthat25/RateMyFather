'use strict';
// Voluntary opt-out / removal suppression (Dec 16, 2026). Mocked
// query, sample data only: no database, no network, no real priest.
const path = require('path');
const sup = require(path.join(__dirname, '..', 'lib', 'suppression'));
const oa = require(path.join(__dirname, '..', 'lib', 'owner-actions'));

let failures = 0;
function check(name, cond) {
  if (!cond) { failures++; console.log(`FAIL ${name}`); }
  else console.log(`ok   ${name}`);
}

const removed = { id: 1, name: 'Sample, Kevin G.', parish: 'Diocese of Example', city: 'Las Example', state: 'NM', diocese_code: 'NEW', ordination_year: 2011, status: 'approved', life_status: 'removed' };

check('name order, title and missing initial ignored',
  sup.namesMatch('Rev. Kevin Sample', removed.name));
check('accents and punctuation ignored',
  sup.namesMatch("O'Neil, José", 'Jose Oneil'));
check('conflicting initials do not match',
  !sup.namesMatch('Sample, Kevin J.', removed.name));
check('same name plus state suppresses',
  sup.suppressionMatch({ name: 'Kevin Sample', city: 'Other', state: 'NM' }, removed));
check('same name plus ordination suppresses anywhere',
  sup.suppressionMatch({ name: 'Kevin Sample', state: 'TX', ordination_year: 2011 }, removed));
check('conflicting ordination is a different man',
  !sup.suppressionMatch({ name: 'Kevin Sample', state: 'NM', ordination_year: 1998 }, removed));
check('namesake elsewhere with keys is not suppressed',
  !sup.suppressionMatch({ name: 'Kevin Sample', parish: 'St. Elsewhere', city: 'Austin', state: 'TX' }, removed));
check('name with no identity keys is suppressed',
  sup.suppressionMatch({ name: 'Kevin Sample' }, removed));
check('opted_out recognised before it is an accepted status',
  sup.isSuppressedLifeStatus('opted_out') && !oa.LIFE_STATUSES.includes('opted_out'));

function makeQuery(db, writes) {
  return async (text, params = []) => {
    const t = text.replace(/\s+/g, ' ');
    let m;
    if ((m = t.match(/SELECT \* FROM (\w+) WHERE id=\$1/))) {
      const row = db[m[1]].get(params[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (t.includes("life_status IN ('removed','opted_out')")) {
      // Emulate the owner_decisions EXISTS in findSuppressedMatch:
      // merge_loser_of_candidate is true only where a recorded merge
      // names this row the loser and params[0] the survivor.
      const decisions = [...(db.decisions || new Map()).values()];
      return { rows: [...db.priests.values()].filter((r) => sup.isSuppressedLifeStatus(r.life_status))
        .map((r) => ({ ...r, merge_loser_of_candidate: decisions.some((d) => d && d.decision === 'merged'
          && Number(d.loser_id) === Number(r.id) && String(d.survivor_id) === String(params[0])) })) };
    }
    writes.push(t);
    throw new Error(`unexpected write in suppression test: ${t.slice(0, 100)}`);
  };
}

(async () => {
  const writes = [];
  const staging = (id, recordId, decision) => ({ id, record_id: recordId, decision: decision || 'verified_current', new_parish: 'St. New', new_city: 'Las Example', new_state: 'NM', new_role: 'Pastor', source_url: 'https://example.org/d', source_title: 'Example Directory', source_date: '2026-12-01', accessed_date: '2026-12-01', quote: 'Kevin Sample, Pastor', published: false, review_status: 'pending' });
  const db = {
    priests: new Map([
      [1, removed],
      [2, { id: 2, name: 'Kevin Sample', parish: 'St. New', city: 'Las Example', state: 'NM', status: 'pending', life_status: null }],
      // Merge survivor sharing name and place with a removed loser.
      [3, { id: 3, name: 'Sample, Kevin G.', parish: 'St. New', city: 'Las Example', state: 'NM', status: 'approved', life_status: 'active' }],
      [4, { id: 4, name: 'Other, Ned', status: 'pending', life_status: 'removed' }],
      // Recorded merge pair (Dec 18, 2026 exemption): loser 5 is
      // rejected+removed, survivor 6 is approved and public.
      [5, { id: 5, name: 'Merge, Mary', parish: 'St. Merge', city: 'Mergeville', state: 'NM', diocese_code: 'NEW', ordination_year: 2005, status: 'rejected', life_status: 'removed' }],
      [6, { id: 6, name: 'Merge, Mary', parish: 'St. Merge', city: 'Mergeville', state: 'NM', diocese_code: 'NEW', ordination_year: 2005, status: 'approved', life_status: 'active' }],
      [7, { id: 7, name: 'Mary Merge', parish: 'St. Merge', city: 'Mergeville', state: 'NM', status: 'pending', life_status: null }],
    ]),
    decisions: new Map([['duplicate:5:6', { decision: 'merged', loser_id: 5, survivor_id: 6 }]]),
    verification_staging: new Map([[101, staging(101, 1)], [103, staging(103, 3, 'ambiguous')]]),
  };
  const q = makeQuery(db, writes);

  let r = await oa.stagingDecision(q, 101, 'approve', {});
  check('staging never revives approved removed row', !r.ok && r.reason === sup.SUPPRESSED_REASON);
  r = await oa.stagingDecision(q, 103, 'approve', {});
  check('merge survivor not blocked by removed loser', !r.ok && r.reason === 'needs-decision');
  r = await oa.priestPublishOwner(q, 2, { life_status: 'active' });
  check('pending recreation refused', !r.ok && r.reason === sup.SUPPRESSED_REASON);
  r = await oa.priestPublishOwner(q, 4, { life_status: 'active' });
  check('removed pending row refused', !r.ok && r.reason === sup.SUPPRESSED_REASON);
  check('no writes on any refusal', writes.length === 0);

  // Merge-loser exemption is pair-specific (Dec 18, 2026).
  check('survivor not suppressed by own merge loser',
    (await sup.findSuppressedMatch(q, { ...db.priests.get(6) }, 6)) === null);
  check('pending recreation still suppressed by merge loser',
    !!(await sup.findSuppressedMatch(q, { ...db.priests.get(7) }, 7)));
  check('public add (no row id) gets no exemption',
    !!(await sup.findSuppressedMatch(q, { name: 'Mary Merge', parish: 'St. Merge', city: 'Mergeville', state: 'NM' }, null, { strongOnly: true })));
  check('another approved row is not the survivor, still suppressed',
    !!(await sup.findSuppressedMatch(q, { id: 3, name: 'Merge, Mary', parish: 'St. Merge', city: 'Mergeville', state: 'NM' }, 3)));
  check('opt-out row never exempt even with merge flag',
    !sup.isMergeLoserExempt({ status: 'approved', merge_loser_of_candidate: true })
    && !sup.isMergeLoserExempt({ status: 'rejected', merge_loser_of_candidate: false })
    && sup.isMergeLoserExempt({ status: 'rejected', merge_loser_of_candidate: true }));
  check('no writes on exemption checks', writes.length === 0);

  const fs = require('fs');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const auto = fs.readFileSync(path.join(__dirname, '..', 'lib', 'auto-verify.js'), 'utf8');
  check('add-priest insert guarded', server.includes('findSuppressedMatch((t, q) => pool.query(t, q), { name, parish, city, state, zip: zip || null }, null, { strongOnly: true })'));
  check('auto-verify add guarded', (auto.match(/findSuppressedMatch/g) || []).length >= 3);
  check('legal and correction forms ask email for confirmation',
    server.includes('Email for confirmation (optional, never published)') && server.includes('Email for acknowledgement (never published'));
  check('owner wording distinguishes opt-out', !server.includes("'Removed from ministry'"));

  console.log(failures ? `\n${failures} FAILURES` : '\nSUPPRESSION TEST PASS');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
