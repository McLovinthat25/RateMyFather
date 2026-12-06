'use strict';
// Test harness for lib/auto-verify.js (Dec 6, 2026).
//
// Runs the pipeline against the LIVE database and the live web, in
// evaluate-only mode for the historical Dec 5, 2026 queue items, and
// in apply mode only against synthetic rows created by this script
// (a stale-assignment clone, a fixture parish, a fixture obituary),
// each of which is undone through the pipeline's own undo path and
// then deleted. Nothing real is applied, approved, or deleted.
//
// Usage:
//   NODE_PATH=/tmp/node_modules node scripts/test-auto-verify.js
const fs = require('fs');
const path = require('path');

function loadUnpooledUrl() {
  const txt = fs.readFileSync(path.join(__dirname, '..', '.env.local'), 'utf8');
  for (const line of txt.split('\n')) {
    const m = line.match(/^DATABASE_URL_UNPOOLED=(.*)$/);
    if (m) {
      const u = new URL(m[1].trim().replace(/^"|"$/g, ''));
      u.searchParams.delete('channel_binding');
      return u.toString();
    }
  }
  throw new Error('DATABASE_URL_UNPOOLED missing');
}
let neonPkg;
try { neonPkg = require('@neondatabase/serverless'); }
catch (e) { neonPkg = require('/tmp/node_modules/@neondatabase/serverless'); }
const { neon } = neonPkg;
const sql = neon(loadUnpooledUrl());
async function query(text, params = []) { return { rows: await sql.query(text, params) }; }

const av = require(path.join(__dirname, '..', 'lib', 'auto-verify'));
const DIOCESE_NAMES = { MIA: 'Archdiocese of Miami' };
const dioceseName = (code) => DIOCESE_NAMES[code] || '';

const created = { priests: [], corrections: [], logs: [] };
let auditMaxBefore = 0;
const results = [];
function report(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail || ''}`);
}

async function insertCorrection(priestId, type, details) {
  const r = (await query(`INSERT INTO corrections (priest_id, type, details) VALUES ($1,$2,$3) RETURNING id`, [priestId, type, details])).rows[0];
  created.corrections.push(r.id);
  return { id: r.id, priest_id: priestId, type, details, parish_id: null, status: 'pending' };
}
async function insertPriest(fields) {
  const cols = Object.keys(fields);
  const r = (await query(`INSERT INTO priests (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')}) RETURNING id`,
    cols.map((c) => fields[c]))).rows[0];
  created.priests.push(r.id);
  return r.id;
}

// Fixture fetch: a fake parish site + fake Bing results, for the
// add-a-priest and deceased apply mechanics. No real person or
// parish is involved.
function fakeRes(url, html, status = 200) {
  return {
    url, status,
    headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'text/html' : null) },
    text: async () => html,
    arrayBuffer: async () => Buffer.from(html, 'utf8'),
  };
}
const BING_FIXTURE = (target, title) => `<html><body><ol><li class="b_algo"><h2><a href="${target}">${title}</a></h2><p>snippet</p></li></ol></body></html>`;
async function fixtureFetch(url) {
  const u = String(url);
  if (u.includes('bing.com/search')) {
    if (u.includes('obituary')) return fakeRes(url, BING_FIXTURE('https://www.dignitymemorial.com/obituaries/testville/fixture', 'Daniel Fixture Obituary'));
    if (u.includes('retire')) return fakeRes(url, BING_FIXTURE('https://diocesefixture.example.org/news/retirements', 'Archdiocese of Miami Clergy Retirements'));
    return fakeRes(url, BING_FIXTURE('https://stfixture.example.org/', 'St. Fixture Catholic Parish'));
  }
  if (u.startsWith('https://stfixture.example.org/')) {
    if (u.includes('staff') || u.includes('clergy')) {
      return fakeRes(url, `<html><head><title>Clergy | St. Fixture Catholic Parish</title></head><body><h1>Our Clergy</h1><p>St. Fixture Catholic Parish, Testville, Florida.</p><p>Pastor: Reverend Marc Testington. Fr. Marc was appointed pastor of St. Fixture in 2024.</p></body></html>`);
    }
    return fakeRes(url, `<html><head><title>St. Fixture Catholic Parish</title></head><body><h1>St. Fixture Catholic Parish</h1><p>Testville, Florida. Welcome to our parish family.</p><a href="/staff">Meet our staff</a></body></html>`);
  }
  if (u.startsWith('https://diocesefixture.example.org/')) {
    return fakeRes(url, `<html><head><title>Clergy Retirements | Archdiocese of Miami</title></head><body><h1>Clergy Retirements</h1><p>Archdiocese of Miami announces clergy retirements. The Reverend Ralph Wozniak, pastor of St. Fixture, will retire effective July 1, 2026, after forty years of priestly ministry in the diocese.</p></body></html>`);
  }
  if (u.includes('dignitymemorial.com')) {
    return fakeRes(url, `<html><body><h1>Daniel Fixture Obituary</h1><p>Father Daniel Fixture, a priest of the Diocese of Testville, died on March 4, 2024. He served as pastor of St. Fixture Catholic Parish. A funeral Mass was celebrated for the repose of his soul. He will be remembered by his parishioners and family for decades of ministry in the diocese and beyond.</p></body></html>`);
  }
  return fakeRes(url, '<html><body>not found</body></html>', 404);
}

// Near-miss parish site: its staff page names a DIFFERENT man of
// the same surname as pastor (Daniel Testington, not Marc). Any
// pipeline that verifies on surname + title alone will wrongly
// confirm Marc Testington here.
async function nearMissFetch(url) {
  const u = String(url);
  if (u.includes('bing.com/search')) {
    return fakeRes(url, BING_FIXTURE('https://stnearmiss.example.org/', 'St. Fixture Catholic Parish'));
  }
  if (u.startsWith('https://stnearmiss.example.org/')) {
    if (u.includes('staff') || u.includes('clergy')) {
      return fakeRes(url, `<html><head><title>Clergy | St. Fixture Catholic Parish</title></head><body><h1>Our Clergy</h1><p>St. Fixture Catholic Parish, Testville, Florida.</p><p>Pastor: Reverend Daniel Testington. Fr. Daniel was appointed pastor of St. Fixture in 2025.</p></body></html>`);
    }
    return fakeRes(url, `<html><head><title>St. Fixture Catholic Parish</title></head><body><h1>St. Fixture Catholic Parish</h1><p>Testville, Florida. Welcome to our parish family.</p><a href="/staff">Meet our staff</a></body></html>`);
  }
  return fakeRes(url, '<html><body>not found</body></html>', 404);
}

let sitesBefore = null;
(async () => {
  const base = (await query(`SELECT (SELECT COUNT(*) FROM priests)::int AS p, (SELECT COUNT(*) FROM verification_facts)::int AS f,
    (SELECT COUNT(*) FROM corrections)::int AS c, (SELECT COUNT(*) FROM auto_verification_log)::int AS l,
    (SELECT COALESCE(MAX(id),0) FROM moderation_audit)::int AS a`)).rows[0];
  auditMaxBefore = base.a;
  console.log('baseline:', JSON.stringify(base));
  sitesBefore = (await query(`SELECT COUNT(*)::int AS n FROM parishes WHERE website_url IS NOT NULL AND website_url <> ''`)).rows[0].n;

  // ---------- Phase C4: two passes never overlap ----------
  // Run first so the queue holds only this one synthetic item.
  const ovId = await insertPriest({ name: 'Overlap, Test', parish: 'St. Nobody', city: 'Nowhere', state: 'FL', source: 'directory_2017', user_added: false, status: 'pending' });
  const corrC4 = await insertCorrection(ovId, 'correction', 'Fr. Test Overlap is now at St. Fixture in Testville.');
  let delayedOnce = false;
  async function delayedFixtureFetch(url) {
    if (!delayedOnce) { delayedOnce = true; await new Promise((r) => setTimeout(r, 600)); }
    return fixtureFetch(url);
  }
  const p1 = av.processQueue(query, { mode: 'research', dioceseName, fetchImpl: delayedFixtureFetch });
  const p2 = await av.processQueue(query, { mode: 'research', dioceseName, fetchImpl: fixtureFetch });
  const r1 = await p1;
  report('C4 concurrent pass reports busy', p2.busy === true && p2.processed === 0,
    `busy=${p2.busy} processed=${p2.processed}`);
  report('C4 first pass still processed', r1.processed >= 1, `processed=${r1.processed}`);

  // ---------- Phase A: evaluate-only on the Dec 5 historical items ----------
  // A1: the Cabrera correction (Dec 3, 2026, queue item 4), verbatim in substance.
  const corrA1 = await insertCorrection(4893, 'correction',
    'Fr. Cabrera is no longer at St. Catherine of Siena, Kendall. The new priest there is Fr. Hector Perez.');
  const a1 = await av.evaluateCorrection(query, corrA1, { mode: 'research', dioceseName });
  report('A1 Cabrera historical', a1.classification === 'verified_no_change',
    `classification=${a1.classification} confirming=${a1.findings.confirming ? a1.findings.confirming.org + ' ' + a1.findings.confirming.url : 'none'} notes=${a1.findings.notes.join(' | ')}`);

  // A2: the Perez half of the same item, as its own correction.
  const corrA2 = await insertCorrection(29875, 'correction',
    'Fr. Hector Perez is now the pastor of St. Catherine of Siena in Miami.');
  const a2 = await av.evaluateCorrection(query, corrA2, { mode: 'research', dioceseName });
  report('A2 Perez historical', a2.classification === 'verified_no_change',
    `classification=${a2.classification} confirming=${a2.findings.confirming ? a2.findings.confirming.org + ' ' + a2.findings.confirming.url : 'none'} notes=${a2.findings.notes.join(' | ')}`);

  // A3/A4: the pace corrections must be out of scope (review content).
  const corrA3 = await insertCorrection(10481, 'correction', 'His pace of Mass should be 3, not 5.');
  const a3 = await av.evaluateCorrection(query, corrA3, { mode: 'research', dioceseName });
  report('A3 pace (Ekiert)', a3.classification === 'out_of_scope' && a3.ctx.checked.length === 0, `classification=${a3.classification} fetches=${a3.ctx.checked.length}`);
  const corrA4 = await insertCorrection(12871, 'correction', 'The pace should be 4.');
  const a4 = await av.evaluateCorrection(query, corrA4, { mode: 'research', dioceseName });
  report('A4 pace (Garcia)', a4.classification === 'out_of_scope' && a4.ctx.checked.length === 0, `classification=${a4.classification} fetches=${a4.ctx.checked.length}`);

  // A5: an add-a-priest that duplicates a directory profile.
  const addId = await insertPriest({ name: 'Rolando Cabrera', parish: 'St. Anthony', city: 'Fort Lauderdale', state: 'FL', source: 'user_submitted', user_added: true, status: 'pending' });
  const addRow = (await query('SELECT * FROM priests WHERE id=$1', [addId])).rows[0];
  const a5 = await av.evaluateAdd(query, addRow, { mode: 'research', dioceseName });
  report('A5 duplicate add', a5.classification === 'unresolved' && !!a5.findings.duplicate, `classification=${a5.classification} duplicate=${a5.findings.duplicate ? a5.findings.duplicate.id : 'none'}`);

  // A6: a death claim with no obituary anywhere must not verify.
  const ghostId = await insertPriest({ name: 'Nonexistent, Zebedee Q.', parish: 'St. Nobody', city: 'Nowhere', state: 'FL', source: 'directory_2017', user_added: false, status: 'pending' });
  const corrA6 = await insertCorrection(ghostId, 'removal', 'Fr. Zebedee died last year, please remove him.');
  const a6 = await av.evaluateCorrection(query, corrA6, { mode: 'research', dioceseName });
  report('A6 unverifiable death', a6.classification === 'unresolved', `classification=${a6.classification}`);

  // ---------- Phase B: apply + undo mechanics on synthetic rows ----------
  // B1: stale-assignment clone of Cabrera + the departure-only
  // historical wording. The new assignment cannot be confirmed
  // without a working general search from this network, so the
  // honest outcomes are: unresolved WITH the departure corroborated
  // at the origin parish's own site (clone untouched), or
  // verified_applied if the destination was discovered (then the
  // undo restores the clone).
  const cloneId = await insertPriest({ name: 'Cabrera Garcia, Rolando', parish: 'St. Catherine of Siena', city: 'Miami', state: 'FL', diocese_code: 'MIA', source: 'directory_2017', user_added: false, status: 'pending' });
  const corrB1 = await insertCorrection(cloneId, 'correction',
    'Fr. Cabrera is no longer at St. Catherine of Siena, Kendall. The new priest there is Fr. Hector Perez.');
  const b1 = await av.evaluateCorrection(query, corrB1, { mode: 'apply', dioceseName });
  const cloneAfter = (await query('SELECT * FROM priests WHERE id=$1', [cloneId])).rows[0];
  if (b1.classification === 'unresolved') {
    report('B1 departure-only unresolved + corroborated',
      !!(b1.findings.originCheck && b1.findings.originCheck.listed === false) && cloneAfter.parish === 'St. Catherine of Siena',
      `classification=${b1.classification} originCheck=${JSON.stringify(b1.findings.originCheck)} parish=${cloneAfter.parish} notes=${b1.findings.notes.join(' | ')}`);
  } else {
    report('B1 departure-only (discovery path applied)', b1.avStatus === 'verified_applied' && cloneAfter.parish === 'St. Anthony',
      `avStatus=${b1.avStatus} parish=${cloneAfter.parish} notes=${b1.findings.notes.join(' | ')}`);
    if (b1.findings.appliedLogId) {
      created.logs.push(b1.findings.appliedLogId);
      await av.undoAutoAction(query, b1.findings.appliedLogId);
      const cloneUndone = (await query('SELECT * FROM priests WHERE id=$1', [cloneId])).rows[0];
      report('B1 clone undo', cloneUndone.parish === 'St. Catherine of Siena', `parish=${cloneUndone.parish}`);
    } else report('B1 clone undo', false, 'no applied log to undo');
  }

  // B1b: same clone, destination NAMED. Deterministic apply + undo
  // against real evidence (St. Anthony's own clergy page).
  const corrB1b = await insertCorrection(cloneId, 'correction',
    'Fr. Cabrera was transferred to St. Anthony in Fort Lauderdale.');
  const b1b = await av.evaluateCorrection(query, corrB1b, { mode: 'apply', dioceseName });
  const cloneAfterB = (await query('SELECT * FROM priests WHERE id=$1', [cloneId])).rows[0];
  const cloneFactsB = (await query(`SELECT fact_type, evidence_class, process FROM verification_facts WHERE priest_id=$1 AND status='current' ORDER BY id`, [cloneId])).rows;
  report('B1b clone apply', b1b.avStatus === 'verified_applied' && cloneAfterB.parish === 'St. Anthony' && cloneAfterB.vf_assignment_current === true,
    `avStatus=${b1b.avStatus} parish=${cloneAfterB.parish} vf_ac=${cloneAfterB.vf_assignment_current} facts=${JSON.stringify(cloneFactsB)} notes=${b1b.findings.notes.join(' | ')}`);
  if (b1b.findings.appliedLogId) {
    created.logs.push(b1b.findings.appliedLogId);
    await av.undoAutoAction(query, b1b.findings.appliedLogId);
    const cloneUndoneB = (await query('SELECT * FROM priests WHERE id=$1', [cloneId])).rows[0];
    const withdrawnB = (await query(`SELECT COUNT(*)::int AS n FROM verification_facts WHERE priest_id=$1 AND status='withdrawn'`, [cloneId])).rows[0].n;
    report('B1b clone undo', cloneUndoneB.parish === 'St. Catherine of Siena' && withdrawnB >= 2, `parish=${cloneUndoneB.parish} withdrawn_facts=${withdrawnB}`);
  } else report('B1b clone undo', false, 'no applied log to undo');

  // B2: fixture add-a-priest, approved by fixture evidence, then undone.
  const fixAddId = await insertPriest({ name: 'Marc Testington', parish: 'St. Fixture', city: 'Testville', state: 'FL', source: 'user_submitted', user_added: true, status: 'pending' });
  const fixAddRow = (await query('SELECT * FROM priests WHERE id=$1', [fixAddId])).rows[0];
  const b2 = await av.evaluateAdd(query, fixAddRow, { mode: 'apply', dioceseName, fetchImpl: fixtureFetch });
  const fixAfter = (await query('SELECT * FROM priests WHERE id=$1', [fixAddId])).rows[0];
  report('B2 fixture add apply', b2.avStatus === 'verified_applied' && fixAfter.status === 'approved',
    `avStatus=${b2.avStatus} status=${fixAfter.status} confirming=${b2.findings.confirming ? b2.findings.confirming.url : 'none'}`);
  if (b2.findings.appliedLogId) {
    created.logs.push(b2.findings.appliedLogId);
    await av.undoAutoAction(query, b2.findings.appliedLogId);
    const fixUndone = (await query('SELECT * FROM priests WHERE id=$1', [fixAddId])).rows[0];
    report('B2 fixture add undo', fixUndone.status === 'pending', `status=${fixUndone.status}`);
  } else report('B2 fixture add undo', false, 'no applied log to undo');

  // ---------- Phase C: refinement cases ----------
  const I = av._internal;

  // C1: a same-surname near-miss must NOT verify. The parish staff
  // page names a different Testington as pastor; the submitted
  // priest is Marc Testington, so an anchored mention is impossible.
  const nmAddId = await insertPriest({ name: 'Marc Testington', parish: 'St. Fixture', city: 'Testville', state: 'FL', source: 'user_submitted', user_added: true, status: 'pending' });
  const nmRow = (await query('SELECT * FROM priests WHERE id=$1', [nmAddId])).rows[0];
  const c1 = await av.evaluateAdd(query, nmRow, { mode: 'research', dioceseName, fetchImpl: nearMissFetch });
  report('C1 same-surname near-miss unresolved', c1.classification === 'unresolved' && !c1.findings.confirming,
    `classification=${c1.classification} confirming=${c1.findings.confirming ? c1.findings.confirming.url : 'none'}`);

  // C5: a staff page that names a different pastor and never names
  // the submitted priest is a contradiction, not an approval. This
  // exercises the listedPastor boundary fix (htmlToText flattens
  // line breaks, so the old line-start-only regex never fired).
  const contraId = await insertPriest({ name: 'Marc Nobody', parish: 'St. Fixture', city: 'Testville', state: 'FL', source: 'user_submitted', user_added: true, status: 'pending' });
  const contraRow = (await query('SELECT * FROM priests WHERE id=$1', [contraId])).rows[0];
  const c5 = await av.evaluateAdd(query, contraRow, { mode: 'research', dioceseName, fetchImpl: nearMissFetch });
  report('C5 different pastor named -> contradicted', c5.classification === 'contradicted' && !!c5.findings.contradicting,
    `classification=${c5.classification} contradicting=${c5.findings.contradicting ? c5.findings.contradicting.snippet : 'none'}`);

  // C2: name matching units — apostrophes, suffixes, anchoring.
  const obParts = I.nameParts("O'Brien, John");
  report('C2a O\u2019Brien name parts', obParts.primarySurname === 'obrien' && obParts.first === 'john',
    `primary=${obParts.primarySurname} first=${obParts.first}`);
  const obPage = { text: 'The pastor is Fr. John O\u2019Brien, who has served here since 2019.', compact: '' };
  const obMen = I.priestMention(obPage.text, obParts);
  report('C2b O\u2019Brien anchored mention', !!(obMen.found && obMen.strong),
    `found=${obMen.found} strong=${obMen.strong}`);
  const obOther = { text: 'Our pastor is Fr. Michael O\u2019Brien, appointed in 2022.', compact: '' };
  const obWeak = I.analyzeMention(obOther, obParts);
  report('C2c different O\u2019Brien is not evidence', obWeak.found === true && obWeak.role == null && obWeak.weak === true,
    `found=${obWeak.found} role=${obWeak.role} weak=${obWeak.weak}`);
  const jrParts = I.nameParts('Smith Jr, John');
  report('C2d suffix stripped', jrParts.primarySurname === 'smith' && jrParts.first === 'john',
    `primary=${jrParts.primarySurname}`);
  const longParts = I.nameParts('Long, Peter');
  const c3a = I.priestMentionCompact('thebelongingtothecitypastorwaselected', longParts);
  report('C3a compact surname-in-word is not evidence', c3a.strong !== true && c3a.role == null,
    `strong=${c3a.strong} role=${c3a.role}`);
  const c3b = I.priestMentionCompact('fatherpeterlonghasbeenappointedpastorofstroseparish', longParts);
  report('C3b compact fused name is evidence', c3b.found === true && c3b.role === 'pastor' && c3b.strong === true,
    `role=${c3b.role} strong=${c3b.strong}`);
  const roseParish = { name: 'St. Rose of Lima', city: 'Testville' };
  report('C3c compact single short parish token is not a match',
    I.parishMentionCompact('theprosewasreadatthemassintestville', roseParish) === false,
    'rose inside prose');
  report('C3d compact two parish tokens match',
    I.parishMentionCompact('stroseoflimaparishintestville', roseParish) === true,
    'rose + lima');

  // B4: retirement apply + undo (fixture diocese announcement).
  const retId = await insertPriest({ name: 'Wozniak, Ralph', parish: 'St. Fixture', city: 'Testville', state: 'FL', diocese_code: 'MIA', source: 'directory_2017', user_added: false, status: 'pending' });
  const retBefore = (await query('SELECT * FROM priests WHERE id=$1', [retId])).rows[0];
  const corrB4 = await insertCorrection(retId, 'correction', 'Fr. Ralph Wozniak has retired.');
  const b4 = await av.evaluateCorrection(query, corrB4, { mode: 'apply', dioceseName, fetchImpl: fixtureFetch });
  const retAfter = (await query('SELECT * FROM priests WHERE id=$1', [retId])).rows[0];
  report('B4 retirement apply', b4.avStatus === 'verified_applied' && retAfter.life_status === 'retired',
    `avStatus=${b4.avStatus} life=${retAfter.life_status} confirming=${b4.findings.confirming ? b4.findings.confirming.url : 'none'}`);
  if (b4.findings.appliedLogId) {
    created.logs.push(b4.findings.appliedLogId);
    await av.undoAutoAction(query, b4.findings.appliedLogId);
    const retUndone = (await query('SELECT * FROM priests WHERE id=$1', [retId])).rows[0];
    const withdrawnR = (await query(`SELECT COUNT(*)::int AS n FROM verification_facts WHERE priest_id=$1 AND status='withdrawn'`, [retId])).rows[0].n;
    report('B4 retirement undo', retUndone.life_status === retBefore.life_status && withdrawnR >= 1,
      `life=${retUndone.life_status} (was ${retBefore.life_status}) withdrawn_facts=${withdrawnR}`);
  } else report('B4 retirement undo', false, 'no applied log to undo');

  // C6: the discovery dividend — when the pipeline reads a parish's
  // own site and the entity has no website stored, the website is
  // recorded on the entity with provenance. The fixture parish is
  // not a real parish and is deleted in cleanup.
  const fixParish = (await query(`INSERT INTO parishes (name, city, state, match_key, website_url, identity_source) VALUES ('St. Fixture','Testville','FL','st. fixture|testville|fl', NULL, NULL) RETURNING id`)).rows[0];
  created.parishes = created.parishes || [];
  created.parishes.push(fixParish.id);
  const recPriestId = await insertPriest({ name: 'Marc Testington', parish: 'St. Fixture', city: 'Testville', state: 'FL', source: 'user_submitted', user_added: true, status: 'pending' });
  const recPriest = (await query('SELECT * FROM priests WHERE id=$1', [recPriestId])).rows[0];
  const recDest = (await query('SELECT * FROM parishes WHERE id=$1', [fixParish.id])).rows[0];
  const ctx6 = av._internal.makeCtx(fixtureFetch);
  const c6 = await av._internal.verifyAssignment(ctx6, query, recPriest, recDest, 'Diocese of Testville');
  const recAfter = (await query('SELECT website_url, identity_source, identity_source_url, identity_checked_at FROM parishes WHERE id=$1', [fixParish.id])).rows[0];
  report('C6 parish website recorded with provenance', c6.verdict === 'verified' && c6.websiteRecorded === 'https://stfixture.example.org'
    && recAfter.website_url === 'https://stfixture.example.org' && /auto-verification/.test(recAfter.identity_source || ''),
    `verdict=${c6.verdict} recorded=${c6.websiteRecorded} url=${recAfter.website_url} source=${recAfter.identity_source}`);

  // B3: fixture deceased removal, deleted by fixture obituary, then undone.
  const fixDeadId = await insertPriest({ name: 'Fixture, Daniel', parish: 'St. Fixture', city: 'Testville', state: 'FL', source: 'directory_2017', user_added: false, status: 'pending' });
  const corrB3 = await insertCorrection(fixDeadId, 'removal', 'Fr. Daniel Fixture died. Please remove his listing.');
  const b3 = await av.evaluateCorrection(query, corrB3, { mode: 'apply', dioceseName, fetchImpl: fixtureFetch });
  const goneRow = (await query('SELECT * FROM priests WHERE id=$1', [fixDeadId])).rows[0];
  report('B3 fixture deceased apply', b3.avStatus === 'verified_applied' && !goneRow, `avStatus=${b3.avStatus} row_deleted=${!goneRow} deathDate=${b3.findings.deathDate || (b3.findings.confirming || {}).sourceDate || ''}`);
  if (b3.findings.appliedLogId) {
    created.logs.push(b3.findings.appliedLogId);
    await av.undoAutoAction(query, b3.findings.appliedLogId);
    const backRow = (await query('SELECT * FROM priests WHERE id=$1', [fixDeadId])).rows[0];
    const corrBack = (await query('SELECT * FROM corrections WHERE id=$1', [corrB3.id])).rows[0];
    report('B3 fixture deceased undo', !!backRow && !!corrBack && corrBack.status === 'pending', `row_back=${!!backRow} correction_back=${!!corrBack && corrBack.status}`);
  } else report('B3 fixture deceased undo', false, 'no applied log to undo');
})().catch((e) => { console.error('HARNESS ERROR', e); process.exitCode = 2; })
  .finally(async () => {
    // Cleanup: remove every synthetic artifact, then reconcile counts.
    try {
      for (const pid of created.priests) {
        await query('DELETE FROM verification_facts WHERE priest_id=$1', [pid]);
        await query('DELETE FROM priests WHERE id=$1', [pid]);
      }
      for (const pid of created.parishes || []) await query('DELETE FROM parishes WHERE id=$1', [pid]);
      for (const cid of created.corrections) await query('DELETE FROM corrections WHERE id=$1', [cid]);
      await query(`DELETE FROM auto_verification_log WHERE priest_id = ANY($1) OR correction_id = ANY($2)`, [created.priests, created.corrections]);
      await query(`DELETE FROM moderation_audit WHERE id > $1 AND action IN ('priest_corrected','correction_resolved','auto_verify_applied','auto_verify_undone','priest_approved','priest_deleted')`, [auditMaxBefore]);
      const after = (await query(`SELECT (SELECT COUNT(*) FROM priests)::int AS p, (SELECT COUNT(*) FROM verification_facts)::int AS f,
        (SELECT COUNT(*) FROM corrections)::int AS c, (SELECT COUNT(*) FROM auto_verification_log)::int AS l`)).rows[0];
      console.log('after cleanup:', JSON.stringify(after));
      const sitesAfter = (await query(`SELECT COUNT(*)::int AS n FROM parishes WHERE website_url IS NOT NULL AND website_url <> ''`)).rows[0].n;
      console.log(`parishes with website: before=${sitesBefore} after=${sitesAfter} (the run must not record a website for the fixture parishes, which are not real entities)`);
      if (sitesBefore !== sitesAfter) { console.error('WEBSITE COUNT CHANGED'); process.exitCode = 1; }
    } catch (e) { console.error('CLEANUP ERROR', e.message); }
    const fails = results.filter((r) => !r.pass);
    console.log(`\n${results.length - fails.length}/${results.length} checks passed`);
    if (fails.length) process.exitCode = 1;
  });
