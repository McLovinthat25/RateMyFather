'use strict';
// Edge pass 2 flow/state/site (Dec 16, 2026). Mocked/static only:
// no database, network, production data, or submissions.
const fs = require('fs'); const path = require('path');
const R = path.join(__dirname, '..');
const sup = require(path.join(R, 'lib/suppression'));
const oa = require(path.join(R, 'lib/owner-actions'));
const auto = require(path.join(R, 'lib/auto-verify'));
const ov = require(path.join(R, 'lib/owner-verify'));
const rules = require(path.join(R, 'lib/site-rules'));
const copy = require(path.join(R, 'lib/review-copy'));
const { screenBody } = require(path.join(R, 'lib/screening'));
const server = fs.readFileSync(path.join(R, 'server.js'), 'utf8');
const saved = fs.readFileSync(path.join(R, 'public/saved.js'), 'utf8');
let n = 0; const fails = [];
function ok(c, name) { n++; if (!c) fails.push(name); }

// --- suppression tiers ---
const removed = { id: 1, name: 'Sample, Kevin G.', parish: 'St. Mary', city: 'Las Example', state: 'NM', zip: '87101', diocese_code: 'NEW', ordination_year: 2011, status: 'approved', life_status: 'removed' };
for (const [a, b, t] of [
  ['Kevin George Sample', 'Sample, Kevin G.', 'strong'], ['Very Rev. Kevin Sample OFM PhD', 'Sample, Kevin', 'strong'],
  ['Bishop Kevin Sample', 'Sample, Kevin', 'strong'], ['Kevin Sample S.J.', 'Sample, Kevin', 'strong'],
  ['John Mc Donald', 'McDonald, John', 'strong'], ['John MacDonald', 'McDonald, John', 'strong'],
  ['Jose DelaCruz', 'De La Cruz, Jose', 'strong'], ['John VanderBerg', 'Van Der Berg, John', 'strong'],
  ['Kevin\u200b Sample', 'Sample, Kevin', 'strong'], ['Kevin\u00ad Sample', 'Sample, Kevin', 'strong'],
  ['Lukasz Zolwik', 'Łukasz Żółwik', 'strong'], ['Soren Aeble', 'Søren Æble', 'strong'],
  ['Kev\u0456n Sample', 'Sample, Kevin', 'strong'], ['Maryann Smith', 'Smith, Mary-Ann', 'strong'],
  ['Kevin Sample Junior', 'Sample, Kevin Jr.', 'strong'], ['Bishop, John', 'John Bishop', 'strong'],
  ['K. Sample', 'Sample, Kevin G.', 'hold'], ['K.G. Sample', 'Sample, Kevin G.', 'hold'],
  ['KG Sample', 'Sample, Kevin G.', 'hold'], ['Sample', 'Sample, Kevin', 'hold'],
  ['Kevin Sampel', 'Sample, Kevin', 'hold'], ['Kevin Sampl', 'Sample, Kevin', 'hold'],
  ['John Saint John', 'St. John, John', 'hold'], ['Kevin Sample', 'Sample Garcia, Kevin', 'hold'],
  ['Sample, Kevin J.', 'Sample, Kevin G.', null], ['Sample, Kevin G. J.', 'Sample, Kevin G. K.', null],
  ['Sample, Kevin Jr.', 'Sample, Kevin Sr.', null], ['Sample, Kevin II', 'Sample, Kevin III', null],
  ['Kevin Other', 'Sample, Kevin', null], ['Brian Sample', 'Sample, Kevin', null],
]) ok(sup.nameTier(a, b) === t, `nameTier ${a} / ${b} = ${t} (got ${sup.nameTier(a, b)})`);
for (const [nick, full] of [['Mike','Michael'],['Bob','Robert'],['Bill','William'],['Jim','James'],['Joe','Joseph'],
  ['Tom','Thomas'],['Dan','Daniel'],['Chris','Christopher'],['Tony','Anthony'],['Steve','Stephen'],['Steven','Stephen'],
  ['Dave','David'],['Chuck','Charles'],['Rick','Richard'],['Andy','Andrew'],['Kev','Kevin'],['Pepe','Jose'],
  ['Jon','John'],['Sean','John'],['Jack','John'],['Ted','Edward'],['Frank','Francis'],['Pat','Patrick'],
  ['Tim','Timothy'],['Matt','Matthew'],['Nick','Nicholas'],['Larry','Lawrence'],['Jerry','Gerald'],['Hank','Henry']]) {
  ok(sup.nameTier(`${nick} Sample`, `Sample, ${full}`) === 'hold', `diminutive ${nick}/${full}`);
}
for (const [c, t, label] of [
  [{ name: 'Kevin Sample', city: 'Las Example' }, 'strong', 'same city positive'],
  [{ name: 'Kevin Sample', state: 'New Mexico' }, 'strong', 'full state'],
  [{ name: 'Kevin Sample', state: ' nm ' }, 'strong', 'state trim/case'],
  [{ name: 'Kevin Sample', diocese_code: ' new ' }, 'strong', 'code case'],
  [{ name: 'Kevin Sample', zip: '87101-1234', state: 'TX' }, 'strong', 'zip'],
  [{ name: 'Kevin Sample', parish: 'Saint Mary', city: 'Las Example' }, 'strong', 'saint parish + city'],
  [{ name: 'Kevin Sample', ordination_year: 'c. 2011' }, 'strong', 'c. year'],
  [{ name: 'Kevin Sample', state: 'NM', ordination_year: 2012 }, 'hold', 'one-year typo same place'],
  [{ name: 'Kev Sample', state: 'NM' }, 'hold', 'diminutive same state'],
  [{ name: 'K. Sample', city: 'Las Example' }, 'hold', 'initial same city'],
  [{ name: 'Kevin Sample', city: 'Elsewhere' }, 'hold', 'different city only'],
  [{ name: 'Kevin Sample', parish: 'St. Elsewhere' }, 'hold', 'different parish only'],
  [{ name: 'Kevin Sample', parish: 'Saint Mary', state: 'TX' }, null, 'generic parish other state'],
  [{ name: 'Kevin Sample', parish: 'St. Elsewhere', city: 'Austin', state: 'TX' }, null, 'namesake elsewhere'],
  [{ name: 'Kevin Sample', state: 'NM', ordination_year: 1998 }, null, 'conflicting year'],
  [{ name: 'Kev Sample', state: 'TX', city: 'Austin' }, null, 'diminutive elsewhere'],
  [{ name: 'Kevin Sample' }, 'strong', 'no keys'],
]) ok(sup.suppressionAssessment(c, removed) === t, `suppression ${label} (got ${sup.suppressionAssessment(c, removed)})`);
ok(sup.suppressionAssessment({ name: 'Kevin Sample', state: 'TX' }, { name: 'Sample, Kevin' }) === 'hold', 'removed row no keys holds');
ok(sup.isSuppressedLifeStatus('opted_out'), 'opted_out suppressed');

// --- input controls / copy / chat / rounding ---
ok(rules.strField('a\u0000b\u202ec\u200bd\u00ade\u2066fé\ng') === 'abcdefé\ng', 'Cf/Cc stripped, accents/newline kept');
ok(rules.strField('\u200b\u202e\u0000') === '', 'control-only body is empty/star-only');
{ const req = { query: { q: 'a\u202eb' }, body: { x: 'a\u0000b', n: 3 } }; rules.normalizeRequestInput(req, {}, () => {});
  ok(req.query.q === 'ab' && req.body.x === 'ab' && req.body.n === 3, 'request input stripped at boundary'); }
for (const p of ['911', 'Childhelp', '1-800-422-4453', 'eparchy', 'official channels', 'cannot investigate or forward'])
  ok(copy.SERIOUS_CONCERN_TEXT.includes(p) && copy.SERIOUS_CONCERN_HTML.includes(p), `serious copy ${p}`);
ok(!server.includes('ABUSE_REPORT_TEXT ='), 'no second serious-copy source');
for (const t of ['serious concern', 'he stole the collection money', 'a cover-up', 'groomer', 'unsafe around children',
  'call the police', 'a crime', 'I have a complaint', 'immediate danger', 'an emergency', 'fraud', 'predator',
  'report abuse', 'an allegation', 'grievance']) ok(copy.isSeriousConcernChat(t), `chat serious: ${t}`);
for (const t of ['priests in Erie', 'what time is Mass', 'a wrong Mass time', 'highest rated homily', 'correction to a listing'])
  ok(!copy.isSeriousConcernChat(t), `chat ordinary: ${t}`);
const fmtAvg = eval(`(${server.match(/function fmtAvg\(v\) \{[^}]+\}/)[0].replace('function fmtAvg', 'function')})`);
const fmtSaved = eval(`(${saved.match(/function fmt\(v\) \{[^}]+\}/)[0].replace('function fmt', 'function')})`);
for (const [v, e] of [[4.35,'4.4'],[1.15,'1.2'],[4.55,'4.6'],[4.85,'4.9'],[3.5,'3.5'],[5,'5.0'],[2.449,'2.4']]) {
  ok(fmtAvg(v) === e && fmtSaved(v) === e, `rounding ${v}=${e}`);
}
ok(!/\b(avg|value|ravg|overallAvg\(st\)|Number\((?:st|q|church)[^)]*\))\.toFixed\(1\)/.test(server), 'no raw score toFixed in server');
ok(saved.includes('stars-fill w-') && !saved.includes('Math.round(avg)'), 'saved proportional stars');
ok(saved.includes('Not yet rated') && server.includes('${avgLine(st)}'), 'unrated wording cards/saved');

// --- static site predicates and routes ---
for (const [c, label] of [
  [(server.match(/publicReviewSql\(\)/g) || []).length >= 10, 'public review fragment on globals/totals/weekly/about/moderation/chat/report'],
  [server.includes("COALESCE(pub_p.life_status,'') NOT IN (${GONE_LIFE_SQL})"), 'gone priest reviews excluded'],
  [!server.includes("COALESCE(life_status,'') <> 'deceased'"), 'chat near-miss excludes gone'],
  [(server.match(/NOT IN \('deceased','removed','opted_out','laicized'\)/g) || []).length >= 6, 'opted_out in public SQL'],
  [server.includes("'laicized','removed','opted_out','suspended'"), 'opted_out browse'],
  [server.includes("status IN ('pending','approved') AND created_at > NOW() - INTERVAL '24 hours'"), 'spike ignores rejected'],
  [server.includes('/^\\d{7,}$/') || server.includes('\\d{7,}'), 'trivia digit run'],
  [server.includes('screenBody(checked.name).signalCodes'), 'trivia screened'],
  [server.includes('strongOnly: true') && server.includes('zip: zip || null'), 'add strong-only + zip, hold queues'],
  [server.includes('invalidatePublicCaches()') && server.includes('sitemapCache = { at: 0, files: null }'), 'cache invalidation'],
  [server.includes("max-age=3600'") && !server.includes('stale-while-revalidate=3600'), 'short OG/sitemap cache'],
  [server.includes('non_english_review') && server.includes('read or translate it before deciding'), 'owner non-English card'],
  [server.includes('approvable human read, never an allegation'), 'non-English not allegation'],
  [server.includes('ratingField') && server.includes('nothing was truncated'), 'strict ratings/no silent truncation'],
  [fs.readFileSync(path.join(R, 'lib/reverify.js'), 'utf8').includes("NOT IN ('removed','opted_out','laicized')"), 'reverify gone guard'],
]) ok(c, label);
for (const t of ['Fr Smith abuser','Priest predator','He abused kids','Stay away','Smith thief','Monster priest','Hush money','Call 5551234567','evil.com','Creepy'])
  ok((screenBody(t).signalCodes || []).length > 0, `trivia signal ${t}`);
ok(/(?:[a-z0-9-]+\.)+(?:com|org)\b/i.test('a.b.c.com'), 'trivia domain shape');
for (const t of ['Pew Crew', 'Mass Fan 2026', 'Anonymous', 'J.R.']) ok(!(screenBody(t).signalCodes || []).length, `trivia clean ${t}`);
// healthz marker, evaluated from server source
{ const src = server.match(/function deployCommit\(\) \{[\s\S]*?\n\}/)[0];
  const deployCommit = eval(`(${src.replace('function deployCommit', 'function')})`);
  delete process.env.RENDER_GIT_COMMIT; ok(deployCommit() === 'unknown', 'healthz unknown fallback');
  process.env.RENDER_GIT_COMMIT = 'ABCDEF0123456789abcdef0123456789abcdef01';
  ok(deployCommit() === 'abcdef012345', 'healthz 12-char commit');
  process.env.RENDER_GIT_COMMIT = 'not-a-sha; DROP'; ok(deployCommit() === 'unknown', 'healthz invalid rejected');
  delete process.env.RENDER_GIT_COMMIT;
  ok(server.includes("res.setHeader('Cache-Control', 'no-store')") && server.includes('commit: deployCommit()'), 'healthz no-store marker'); }

// --- mocked owner/auto flows ---
function makeDb() {
  return { priests: new Map(), corrections: new Map(), reviews: new Map(), reports: new Map(),
    legal_notices: new Map(), verification_facts: new Map(), priest_responses: new Map(),
    verification_staging: new Map(), schedule_versions: new Map(), parishes: new Map(),
    auto_verification_log: new Map(), log: [], audit: [], decisions: new Map(), settings: new Map(),
    next: 500, writes: 0 };
}
function makeQuery(db) {
  const table = (x) => x === 'owner_action_log' ? db.log : db[x];
  return async (text, params = []) => {
    const t = text.replace(/\s+/g, ' '); let m;
    if (!/^SELECT/i.test(t)) db.writes++;
    if (t.includes("life_status IN ('removed','opted_out')"))
      return { rows: [...db.priests.values()].filter((r) => sup.isSuppressedLifeStatus(r.life_status)).map((r) => ({ ...r })) };
    if ((m = t.match(/SELECT \* FROM (\w+) WHERE id=\$1/))) {
      const c = table(m[1]); const row = c instanceof Map ? c.get(params[0]) : c.find((r) => r.id === params[0]);
      return { rows: row ? [{ ...row }] : [] };
    }
    if (t.includes('FROM verification_staging WHERE record_id')) return { rows: [] };
    if (t.includes('AS reviews') && t.includes('priest_responses')) return { rows: [{ reviews: 0, responses: 0, corrections: 0 }] };
    if ((m = t.match(/SELECT \* FROM (\w+) WHERE priest_id=\$1/)))
      return { rows: [...table(m[1]).values()].filter((r) => r.priest_id === params[0]).map((r) => ({ ...r })) };
    if (t.includes('SELECT value FROM owner_decisions')) { const v = db.decisions.get(params[0]); return { rows: v === undefined ? [] : [{ value: v }] }; }
    if (t.includes('SELECT value FROM app_settings')) { const v = db.settings.get(params[0]); return { rows: v === undefined ? [] : [{ value: v }] }; }
    if (t.includes('INSERT INTO owner_decisions')) { db.decisions.set(params[0], JSON.parse(params[1])); return { rows: [] }; }
    if (t.includes('DELETE FROM owner_decisions')) { db.decisions.delete(params[0]); return { rows: [] }; }
    if (t.includes('INSERT INTO app_settings')) { db.settings.set(params[0], params[1]); return { rows: [] }; }
    if (t.includes('DELETE FROM app_settings')) { db.settings.delete(params[0]); return { rows: [] }; }
    if (t.includes('INSERT INTO owner_action_log')) {
      const id = db.next++; db.log.push({ id, action: params[0], target_type: params[1], target_id: params[2],
        summary: params[3], before_state: JSON.parse(params[4]), after_state: JSON.parse(params[5]), undone_at: null });
      return { rows: [{ id }] };
    }
    if (t.includes('UPDATE owner_action_log SET undone_at')) {
      const l = db.log.find((x) => x.id === params[0]);
      if (!l || l.undone_at) return { rows: [], rowCount: 0 };
      l.undone_at = 'now'; return { rows: [], rowCount: 1 };
    }
    if (t.includes('INSERT INTO moderation_audit')) { db.audit.push(params); return { rows: [] }; }
    if (t.includes('UPDATE priests p SET')) return { rows: [] };
    if (t.includes("UPDATE verification_facts SET status='superseded'")) return { rows: [] };
    if (t.includes('INSERT INTO verification_facts')) { const id = db.next++; db.verification_facts.set(id, { id, priest_id: params[0] }); return { rows: [{ id }] }; }
    if (t.includes('INSERT INTO priest_responses')) { const id = db.next++; db.priest_responses.set(id, { id, priest_id: params[0], body: params[1], correction_id: params[2] }); return { rows: [{ id }] }; }
    if ((m = t.match(/UPDATE (\w+) SET priest_id=\$2 WHERE priest_id=\$1/))) {
      [...table(m[1]).values()].forEach((r) => { if (r.priest_id === params[0]) r.priest_id = params[1]; }); return { rows: [] };
    }
    if ((m = t.match(/UPDATE (\w+) SET status='rejected' WHERE id = ANY/))) {
      params[0].forEach((id) => { const r = table(m[1]).get(id); if (r) r.status = 'rejected'; }); return { rows: [] };
    }
    if ((m = t.match(/DELETE FROM (\w+) WHERE id = ANY/))) { params[0].forEach((id) => table(m[1]).delete(id)); return { rows: [] }; }
    if ((m = t.match(/DELETE FROM (\w+) WHERE id=\$1/))) { table(m[1]).delete(params[0]); return { rows: [] }; }
    if ((m = t.match(/UPDATE (\w+) SET (.+?) WHERE id=\$1(?: AND (\w+)=\$(\d+))?/))) {
      const row = table(m[1]).get(params[0]);
      if (!row || (m[3] && row[m[3]] !== params[Number(m[4]) - 1])) return { rows: [], rowCount: 0 };
      for (const a of m[2].split(', ')) { const [c, ph] = a.split('='); if (ph && ph.startsWith('$')) row[c.trim()] = params[Number(ph.slice(1)) - 1]; }
      return { rows: [], rowCount: 1 };
    }
    if ((m = t.match(/INSERT INTO (\w+) \(([^)]+)\) VALUES/))) {
      const row = {}; m[2].split(', ').forEach((c, i) => { row[c] = params[i]; });
      table(m[1]).set(row.id, row); return { rows: [{ id: row.id }] };
    }
    throw new Error(`unrecognised SQL: ${t.slice(0, 140)}`);
  };
}
const priest = (id, over) => ({ id, name: 'Doe, John', parish: 'St. Mary', city: 'Erie', state: 'PA', diocese_code: 'E',
  status: 'approved', life_status: 'active', status_note: null, parish_id: null, ...(over || {}) });

(async () => {
  // Reply: every blocked class, blank, gone; clean and borderline owner read.
  for (const [text, label] of [
    ['The reviewer abused children.', 'allegation'], ['Call me at 555-123-4567.', 'phone'],
    ['Write to a@example.com please.', 'email'], ['This is fucking wrong.', 'profanity'],
    ['See evil.example.com for more.', 'link'], ['He lives at 123 Example Street.', 'address'],
    ['I will kill him.', 'threat'], ['', 'blank no raw fallback'], ['  ', 'spaces no raw fallback'],
  ]) {
    const db = makeDb(); db.priests.set(1, priest(1));
    db.corrections.set(10, { id: 10, priest_id: 1, type: 'reply', details: 'RAW he abused children', status: 'pending' });
    const r = await oa.replyDecision(makeQuery(db), 10, 'publish', text);
    ok(!r.ok && db.priest_responses.size === 0 && db.corrections.get(10).status === 'pending', `reply refused ${label}`);
  }
  for (const life of ['removed', 'opted_out', 'laicized']) {
    const db = makeDb(); db.priests.set(1, priest(1, { life_status: life }));
    db.corrections.set(10, { id: 10, priest_id: 1, type: 'reply', details: 'x', status: 'pending' });
    const r = await oa.replyDecision(makeQuery(db), 10, 'publish', 'Thank you for visiting our parish.');
    ok(!r.ok && r.reason === 'priest-not-public' && !db.priest_responses.size, `reply gone ${life}`);
  }
  { const db = makeDb(); db.priests.set(1, priest(1));
    db.corrections.set(10, { id: 10, priest_id: 1, type: 'reply', details: 'raw', status: 'pending' });
    const q = makeQuery(db);
    const r = await oa.replyDecision(q, 10, 'publish', 'Thank you for visiting. <b>All</b> are welcome at Mass.\u202e');
    ok(r.ok && [...db.priest_responses.values()][0].body === 'Thank you for visiting. <b>All</b> are welcome at Mass.', 'reply clean, controls stripped, markup stored for esc()');
    const again = await oa.replyDecision(q, 10, 'publish', 'Thank you again.');
    ok(!again.ok && db.priest_responses.size === 1, 'reply double publish refused'); }

  // Suppressed edit/correction/merge/rename/fields.
  for (const life of ['removed', 'opted_out']) {
    const db = makeDb(); db.priests.set(1, priest(1, { life_status: life }));
    db.corrections.set(10, { id: 10, priest_id: 1, type: 'correction', details: 'moved', status: 'pending', av_status: 'verified' });
    let r = await oa.correctionApplyOwner(makeQuery(db), 10, { life_status: 'active', parish: 'St. New' });
    ok(!r.ok && r.reason === sup.SUPPRESSED_REASON && db.priests.get(1).life_status === life, `correction cannot revive ${life}`);
    r = await oa.priestEditOwner(makeQuery(db), 1, { name: 'Other, Name' });
    ok(!r.ok && db.priests.get(1).name === 'Doe, John', `identity of ${life} not rewritten`);
    r = await oa.priestEditOwner(makeQuery(db), 1, { life_status: 'deceased' });
    ok(!r.ok, `${life} not made public deceased`);
  }
  { const db = makeDb(); db.priests.set(1, priest(1, { life_status: 'removed' })); db.priests.set(2, priest(2, { name: 'Doe, Jon' }));
    db.reviews.set(20, { id: 20, priest_id: 1, status: 'approved', body: 'Kind homily.' });
    const r = await oa.duplicateDecision(makeQuery(db), 1, 2, 'merge', 2);
    ok(!r.ok && db.reviews.get(20).priest_id === 1, 'merge removed loser refused, review not moved'); }
  { const db = makeDb(); db.priests.set(1, { ...removed }); db.priests.set(2, priest(2, { state: 'NM', city: 'Las Example' }));
    const r = await oa.priestEditOwner(makeQuery(db), 2, { name: 'Sample, Kevin' });
    ok(!r.ok && r.reason === sup.SUPPRESSED_REASON, 'rename into suppressed refused'); }
  for (const [body, label] of [
    [{ name: 'Smith, John he abused children' }, 'claim name'],
    [{ parish: 'Predator parish call 555-123-4567' }, 'contact parish'],
    [{ city: 'evil.com' }, 'link city'], [{ state: 'he abused children' }, 'long state'],
  ]) { const db = makeDb(); db.priests.set(1, priest(1));
    const r = await oa.priestEditOwner(makeQuery(db), 1, body); ok(!r.ok, `owner field ${label}`); }
  { const db = makeDb(); db.priests.set(1, priest(1));
    const r = await oa.priestEditOwner(makeQuery(db), 1, { name: 'Crook, John', state: 'pa' });
    ok(r.ok && db.priests.get(1).name === 'Crook, John', 'real short surname not word-list blocked'); }
  ok(!oa.priestFieldProblem({ name: 'José de la Cruz', parish: 'Our Lady of Guadalupe', city: 'Erie' }), 'non-English name field clean');

  // Held review status policy + non-English approvable.
  for (const [life, should] of [['suspended',0],['on_leave',0],['removed',0],['opted_out',0],['laicized',0],['deceased',1],['retired',1],['bishop',1],['active',1]]) {
    const db = makeDb(); db.priests.set(1, priest(1, { life_status: life }));
    db.reviews.set(9, { id: 9, priest_id: 1, status: 'pending', body: 'A kind, clear homily.', abuse_flag: false });
    const r = await oa.reviewDecision(makeQuery(db), 9, 'approve');
    ok(!!r.ok === !!should, `held approve ${life} = ${should}`);
  }
  { const db = makeDb(); db.priests.set(1, priest(1));
    db.reviews.set(9, { id: 9, priest_id: 1, status: 'pending', body: 'La misa fue muy bonita y el sermon fue claro para todos nosotros.', abuse_flag: false });
    const r = await oa.reviewDecision(makeQuery(db), 9, 'approve');
    ok(r.ok, 'non-English held review approvable by owner');
    const again = await oa.reviewDecision(makeQuery(db), 9, 'approve');
    ok(!again.ok, 'approve approved is already-resolved'); }
  ok(!(await oa.reviewDecision(makeQuery(makeDb()), 9, 'whatever')).ok, 'unknown review mode refused');
  // Merge dedup: blocked pending never beats clean approved.
  ok(JSON.stringify(oa.mergeReviewDuplicates([
    { id: 1, status: 'approved', body: null, source_token_hash: 'x' },
    { id: 2, status: 'pending', body: 'He abused children.', source_token_hash: 'x' }])) === '[2]', 'merge dedup blocked last');

  // Stale undo.
  async function undoCase({ action = 'priest_edited_owner', current, snap, reviews, currentReviews }) {
    const db = makeDb(); if (current) db.priests.set(current.id, current);
    (currentReviews || []).forEach((r) => db.reviews.set(r.id, r));
    db.log.push({ id: 7, action, target_type: 'priest', target_id: 1, summary: 'x', undone_at: null,
      before_state: { rows: { ...(snap ? { priests: [snap] } : {}), ...(reviews ? { reviews } : {}) } } });
    const r = await oa.undoOwnerAction(makeQuery(db), 7); return { db, r };
  }
  { const { db, r } = await undoCase({ current: priest(1, { life_status: 'removed' }), snap: priest(1) });
    ok(!r.ok && db.priests.get(1).life_status === 'removed' && db.writes === 0, 'stale undo cannot revive removed'); }
  { const { db, r } = await undoCase({ current: priest(1, { life_status: 'opted_out' }), snap: priest(1) });
    ok(!r.ok && db.priests.get(1).life_status === 'opted_out', 'stale undo cannot revive opted_out'); }
  { const { db, r } = await undoCase({ action: 'removal_applied_owner', current: priest(1, { life_status: 'removed' }), snap: priest(1) });
    ok(r.ok && db.priests.get(1).life_status === 'active', 'undoing removal itself still works'); }
  { const rev = { id: 9, priest_id: 1, status: 'approved', body: 'He abused children.', abuse_flag: false };
    const { db, r } = await undoCase({ action: 'review_rejected_owner', current: priest(1), reviews: [rev], currentReviews: [{ ...rev, status: 'rejected' }] });
    ok(!r.ok && db.reviews.get(9).status === 'rejected' && db.writes === 0, 'undo rescreens blocked review'); }
  { const rev = { id: 9, priest_id: 1, status: 'approved', body: 'Kind homily.', abuse_flag: false };
    const { db, r } = await undoCase({ action: 'review_rejected_owner', current: priest(1, { life_status: 'removed' }), reviews: [rev], currentReviews: [{ ...rev, status: 'rejected' }] });
    ok(!r.ok && db.reviews.get(9).status === 'rejected', 'undo cannot re-approve removed priest review'); }
  { const rev = { id: 9, priest_id: 1, status: 'approved', body: 'Kind homily.', abuse_flag: false };
    const { db, r } = await undoCase({ action: 'review_rejected_owner', current: priest(1), reviews: [rev], currentReviews: [{ ...rev, status: 'rejected' }] });
    ok(r.ok && db.reviews.get(9).status === 'approved', 'clean undo works');
    const again = await oa.undoOwnerAction(makeQuery(db), 7); ok(!again.ok, 'double undo refused'); }

  // Auto-verify / owner-verify suppressed.
  { const db = makeDb(); db.priests.set(1, priest(1, { life_status: 'removed' }));
    db.corrections.set(10, { id: 10, priest_id: 1, type: 'correction', details: 'moved to St. New', status: 'pending', av_status: 'verified', av_findings: {} });
    const r = await auto.applyOwnerCorrection(makeQuery(db), 10);
    ok(!r.ok && r.reason === sup.SUPPRESSED_REASON, 'owner verified correction suppressed');
    const e = await auto.evaluateCorrection(makeQuery(db), db.corrections.get(10), { mode: 'apply' });
    ok(e.classification === 'out_of_scope', 'evaluate correction suppressed out of scope'); }
  { const autoSrc = fs.readFileSync(path.join(R, 'lib/auto-verify.js'), 'utf8');
    ok((autoSrc.match(/Lowest layer \(edge pass 2\)/g) || []).length === 3, 'assignment/retirement/death lowest guards');
    ok(autoSrc.includes('Stale auto-undo cannot revive'), 'auto undo guard'); }
  ok(!ov.validateOwnerVerify({ fact_type: 'identity', source_name: 'x', evidence_class: 'sweep_other' },
    priest(1, { life_status: 'opted_out' })).ok, 'owner verify suppressed');
  // Legal reopen is real.
  { const db = makeDb(); db.legal_notices.set(3, { id: 3, status: 'resolved', details: 'x' });
    const r = await oa.legalDecision(makeQuery(db), 3, 'reopen');
    ok(r.ok && db.legal_notices.get(3).status === 'pending', 'legal reopen'); }

  console.log(fails.length ? `FAILURES:\n${fails.join('\n')}` : `test-edge-cases-2-flow: ${n} checks passed`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
