'use strict';
// Dec 21, 2026 permanent-fix rulings: every priest issue card has
// a one-click fix that applies the life status AND closes the
// linked item. Behavioural against a fake DB, no network.
const fs = require('fs');
const path = require('path');
const oa = require('../lib/owner-actions');
let failures = 0;
const check = (name, ok) => { console.log(`${ok ? 'ok' : 'FAIL'} - ${name}`); if (!ok) failures++; };

function makeDb() {
  return {
    priests: new Map([
      [1, { id: 1, name: 'Doe, John', parish: 'St. Old', city: 'Erie', state: 'PA', diocese_code: 'E', status: 'approved', life_status: 'active', parish_id: null, status_note: null, death_date: null }],
      [2, { id: 2, name: 'Roe, Jane', parish: 'St. New', city: 'Erie', state: 'PA', diocese_code: 'E', status: 'pending', life_status: 'active', parish_id: null, status_note: null, death_date: null }],
      [3, { id: 3, name: 'Gone, Gary', parish: 'St. Old', city: 'Erie', state: 'PA', diocese_code: 'E', status: 'approved', life_status: 'removed', parish_id: null, status_note: null, death_date: null }],
    ]),
    corrections: new Map([[10, { id: 10, priest_id: 1, type: 'correction', details: 'He died', status: 'pending', av_status: 'unresolved', av_findings: {}, parish_id: null }]]),
    legal_notices: new Map([[30, { id: 30, details: 'Notice', contact: null, status: 'pending', resolved_at: null, target_priest_id: 1 }]]),
    reviews: new Map([[20, { id: 20, priest_id: 1, pace: 5, homily: 5, likability: 5, body: 'x', status: 'pending' }]]),
    reports: new Map([[25, { id: 25, review_id: 20, priest_id: 1, reason: 'wrong', details: '', status: 'pending', resolved_at: null }]]),
    verification_staging: new Map([[50, {
      id: 50, record_id: 1, name: 'Doe, John', decision: 'deceased', flags: 'human_review',
      new_parish: null, new_city: null, new_state: null, new_role: null, death_date: null,
      new_location_type: null, published: false, review_status: 'pending',
      source_url: 'https://example.org/obit', source_title: 'Obituary', quote: 'Doe died',
    }]]),
    decisions: new Map([['correction:10', { decision: 'parked', at: '2026-12-20' }]]),
    log: [], nextLog: 1, facts: [], nextFact: 1,
  };
}
function makeQuery(db) {
  return async (text, params = []) => {
    const t = text.replace(/\s+/g, ' ');
    let m;
    if ((m = t.match(/SELECT \* FROM (\w+) WHERE id=\$1/))) {
      const row = db[m[1]] && db[m[1]].get(params[0]);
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
    if (t.includes('FROM priests WHERE life_status')) {
      return { rows: [...db.priests.values()].filter((r) => ['removed', 'opted_out'].includes(r.life_status)) };
    }
    if (t.includes('UPDATE verification_staging SET review_status=')) {
      const row = db.verification_staging.get(params[0]);
      row.review_status = 'rejected'; row.decision = params[1];
      return { rows: [], rowCount: 1 };
    }
    if (t.includes('UPDATE priests p SET')) return { rows: [] };
    if (t.includes("fact_type='assignment_current' AND status='current' ORDER BY id")) return { rows: [] };
    if (t.includes('UPDATE verification_facts SET status=')) return { rows: [] };
    if (t.includes('INSERT INTO verification_facts')) {
      const id = db.nextFact++;
      db.facts.push({ id, priest_id: params[0] });
      return { rows: [{ id }] };
    }
    if ((m = t.match(/UPDATE (\w+) SET (.+) WHERE id=\$1/))) {
      const row = db[m[1]] && db[m[1]].get(params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      m[2].split(', ').forEach((a) => {
        const [col, ph] = a.split('=');
        if (ph && ph.startsWith('$')) row[col.trim()] = params[Number(ph.slice(1)) - 1];
      });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unrecognised SQL in fake: ${t.slice(0, 140)}`);
  };
}

(async () => {
  const db = makeDb();
  const q = makeQuery(db);

  // Staging deceased with no death date: owner ruling clears it,
  // no date invented.
  let r = await oa.priestRuling(q, 1, 'deceased', { staging_id: 50 });
  check('mark deceased closes staging item', r.ok && r.note === 'ruling-applied'
    && db.priests.get(1).life_status === 'deceased'
    && db.verification_staging.get(50).review_status === 'rejected');
  check('no death date invented', db.priests.get(1).death_date === null);
  check('ruling logged with before-state for undo', db.log.length === 1
    && db.log[0].before_state.rows.priests[0].life_status === 'active'
    && db.log[0].before_state.rows.verification_staging.length === 1);
  r = await oa.priestRuling(q, 1, 'retired', { staging_id: 50 });
  check('stale staging ruling refuses, status unchanged', !r.ok && r.reason === 'already-resolved'
    && db.priests.get(1).life_status === 'deceased');

  // Correction + parked entry clear together, death date stored.
  r = await oa.priestRuling(q, 1, 'deceased', { correction_id: 10, death_date: '2026-12-01' });
  check('mark deceased with date closes correction and parked entry', r.ok
    && db.priests.get(1).death_date === '2026-12-01'
    && db.corrections.get(10).status === 'resolved'
    && !db.decisions.has('correction:10'));

  // Legal + review + report contexts close in the same action.
  r = await oa.priestRuling(q, 1, 'remove', { legal_id: 30, review_id: 20, report_id: 25 });
  check('remove profile closes legal, review, report', r.ok
    && db.priests.get(1).life_status === 'removed'
    && db.legal_notices.get(30).status === 'resolved'
    && db.reviews.get(20).status === 'rejected'
    && db.reports.get(25).status === 'resolved'
    && db.decisions.get('legal:30').decision === 'closed');

  // Pending add ruled retired settles the record itself.
  r = await oa.priestRuling(q, 2, 'retired', { add_id: 2 });
  check('pending add ruled retired is rejected as a record', r.ok
    && db.priests.get(2).life_status === 'retired'
    && db.priests.get(2).status === 'rejected');

  // Removed priest cannot be revived by a ruling; bogus mode refuses.
  r = await oa.priestRuling(q, 3, 'active', {});
  check('removed priest cannot be revived', !r.ok && db.priests.get(3).life_status === 'removed');
  r = await oa.priestRuling(q, 1, 'bogus', {});
  check('bogus ruling mode refuses', !r.ok && r.reason === 'bad-mode');
  r = await oa.priestRuling(q, 2, 'deceased', { death_date: 'not-a-date' });
  check('bad death date refuses', !r.ok && r.reason === 'bad-death-date');

  // Rendering invariants (contextual, Dec 23, 2026): the permanent
  // fix row offers only rulings the item itself supports. A generic
  // review/report/reply/legal card carries no deceased/retired/
  // moved-out/remove buttons; evidence in the item's own words, a
  // staging decision, a removal-category legal notice, or the
  // data-quality age flag is what earns each button.
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  check('ruling route registered', /\/owner\/priest-ruling\/:id/.test(server));
  for (const ctx of ['staging_id', 'correction_id', 'reverify_id', 'legal_id', 'report_id', 'add_id']) {
    check(`permanent fix on ${ctx} cards`, server.includes(`rulingBtns(p, { ${ctx}:`)
      || server.includes(`rulingBtns(priestById(r.target_priest_id), { ${ctx}:`));
  }
  check('permanent fix labelled closes item', /Permanent fix \(closes this item\)/.test(server));
  check('mark deceased button present', /Mark deceased/.test(server));
  check('no blanket ruling row (every call passes modes)',
    !/rulingBtns\([^)]*\{ \w+_id: [^}]+\}\)/.test(server));
  // Dec 23, 2026 reviews-only page: review cards carry no ruling
  // row at all (Approve/Reject only); factual status fixes are
  // auto-handled by the checker and daily jobs, not Mikey.
  check('review cards carry no ruling row',
    !server.includes('rulingBtns(p, { review_id:'));
  check('staging modes come from staged decision',
    server.includes("{ deceased: ['deceased'], retired: ['retired'], moved_out: ['moved-out'], laicized: ['remove'] }[st.decision]"));
  check('legal remove only for removal category or words',
    server.includes("r.category === 'removal' ? ['remove'] : []"));
  check('data-quality fix gated on age flag', /r\.has_a \? `<span class="small"><strong>Permanent fix \(ordained before 1965\)/.test(server));
  check('data-quality row has no remove button',
    !/data-quality[\s\S]{0,4000}mode" value="remove"/.test(server.slice(server.indexOf("app.get('/owner/data-quality'"))));
  // Behaviour of the context matcher itself, extracted from server.js.
  const helperSrc = server.slice(server.indexOf('const contextualRulingModes'),
    server.indexOf('const rulingBtns'));
  const contextualRulingModes = eval(`${helperSrc}; contextualRulingModes`);
  check('generic review earns no ruling',
    contextualRulingModes('Beautiful homily, warm and welcoming.').length === 0);
  check('death words earn deceased only',
    JSON.stringify(contextualRulingModes('He died last spring; see the obituary.')) === '["deceased"]');
  check('retirement words earn retired only',
    JSON.stringify(contextualRulingModes('Now pastor emeritus.')) === '["retired"]');
  check('moved within earns nothing, moved out earns moved-out',
    contextualRulingModes('He moved to St. Mary.').length === 0
    && JSON.stringify(contextualRulingModes('He no longer serves here.')) === '["moved-out"]');
  check('explicit removal ask earns remove',
    JSON.stringify(contextualRulingModes('Please remove the profile.')) === '["remove"]');
  check('duplicate both-current explicit merge choice', /keep that assignment/.test(server)
    && /keep_assignment/.test(server));

  console.log(failures ? `\n${failures} FAILURES` : '\nOWNER PERMANENT FIX PASS');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
