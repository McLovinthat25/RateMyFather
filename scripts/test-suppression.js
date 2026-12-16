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
      return { rows: [...db.priests.values()].filter((r) => sup.isSuppressedLifeStatus(r.life_status)) };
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
    ]),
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

  const fs = require('fs');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const auto = fs.readFileSync(path.join(__dirname, '..', 'lib', 'auto-verify.js'), 'utf8');
  check('add-priest insert guarded', server.includes('findSuppressedMatch((t, q) => pool.query(t, q), { name, parish, city, state, zip: zip || null }, null, { strongOnly: true })'));
  check('auto-verify add guarded', (auto.match(/findSuppressedMatch/g) || []).length >= 3);
  check('legal and correction forms ask email for confirmation',
    (server.match(/Email for confirmation \(optional, never published\)/g) || []).length === 2);
  check('owner wording distinguishes opt-out', !server.includes("'Removed from ministry'"));

  console.log(failures ? `\n${failures} FAILURES` : '\nSUPPRESSION TEST PASS');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
