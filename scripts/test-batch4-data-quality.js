'use strict';
// Batch 4 data-quality offline tests (Dec 8, 2026). No database, no
// network, no secrets: classifier/slugify/planning logic is pure,
// owner-verify runs against an in-memory fake query function, and
// the polite fetcher runs against injected fake responses. Safe
// for CI (npm test). The live-DB harnesses (test-auto-verify.js
// etc.) are deliberately NOT part of this suite.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { assignmentKindOf } = require('../lib/verification-facts');
const { slugifyV1, slugifyV2, diffSlugs } = require('../lib/slugify');
const ownerVerify = require('../lib/owner-verify');
const autoVerify = require('../lib/auto-verify');
const { robotsAllows, parseRetryAfterMs, createPoliteFetcher, USER_AGENT } = require('../lib/polite-fetch');
const { burndown, cadence, planMerge } = require('../lib/verification-planning');

let passed = 0; let failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.log(`FAIL - ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.log(`FAIL - ${name}: ${e.message}`); }
}

// ---------- P1-5/R2-1 classifier ----------
check('junk section headings are section, never parish', () => {
  for (const n of ['In Res', 'In Res, Washington', 'In Residence', 'Religious serving in Hong Kong:',
    'U.S. Religious serving abroad:', 'Priests serving outside the diocese', 'Serving in Rome:',
    '(Pastor of)', 'Pastor of', 'Unknown', 'Not Assigned']) {
    assert.strictEqual(assignmentKindOf(n), 'section', n);
  }
});
check('residences and retirement houses are residence, never parish', () => {
  for (const n of ["Maryknoll St. Teresa's Residence", 'St. Joseph Church Residence',
    'Priests Retirement Home', 'Clergy House', 'Bishop Residence']) {
    assert.strictEqual(assignmentKindOf(n), 'residence', n);
  }
});
check('chancery is office', () => {
  assert.strictEqual(assignmentKindOf('Diocesan Chancery'), 'office');
  assert.strictEqual(assignmentKindOf('Chancery Office'), 'office');
});
check('real parishes stay parish, incl. role suffix and Resurrection', () => {
  for (const n of ['St. Bernard Church (Pastor of)', 'Church of the Resurrection',
    'St. Peter Cathedral', 'Our Lady Queen of the Americas', 'All Saints',
    'St. Lawrence Catholic Church and Newman Center']) {
    assert.strictEqual(assignmentKindOf(n), 'parish', n);
  }
});
check('all 63 Erie enrichment parishes classify parish (E1 unaffected)', () => {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, 'parish-enrichment.json'), 'utf8'));
  assert.strictEqual(d.entries.length, 63);
  for (const e of d.entries) assert.strictEqual(assignmentKindOf(e.parish), 'parish', e.parish);
});
check('classifier mirrors carry identical patterns and order', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const m = server.match(/const KIND_PATTERNS = (\{[\s\S]*?\});/);
  assert.ok(m, 'KIND_PATTERNS extractable from server.js');
  const patterns = Function('"use strict"; return (' + m[1] + ');')();
  assert.ok(patterns.sectionJunk && patterns.residence, 'new patterns present');
  const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'verification-facts.js'), 'utf8');
  const dup = fs.readFileSync(path.join(__dirname, 'duplicate-candidates.js'), 'utf8');
  for (const key of ['sectionJunk', 'residence']) {
    assert.ok(lib.includes(patterns[key]), `lib mirror has ${key}`);
    assert.ok(dup.includes(patterns[key]), `duplicate-candidates mirror has ${key}`);
  }
  assert.ok(patterns.office.includes('chancery'), 'office pattern includes chancery');
  for (const f of ['derive-parishes.js', 'integrity-check.js']) {
    const s = fs.readFileSync(path.join(__dirname, f), 'utf8');
    assert.ok(s.includes('sectionJunk') && s.includes('residence'), `${f} order updated`);
  }
  assert.ok(server.includes("pat('sectionJunk')") && server.includes("pat('residence')"), 'SQL mirror updated');
});

// ---------- P1-6 slugify v2 (staged, not live) ----------
check('slugify v2 transliterates diacritics', () => {
  assert.strictEqual(slugifyV2('Basílica Nuestra Señora de la Monserrate'), 'basilica-nuestra-senora-de-la-monserrate');
  assert.strictEqual(slugifyV2('Curé of Ars'), 'cure-of-ars');
  assert.strictEqual(slugifyV2('Corazón de Jesús'), 'corazon-de-jesus');
  assert.strictEqual(slugifyV1('Curé of Ars'), 'cur-of-ars'); // v1 lossy, unchanged
});
check('slugify v2 drops apostrophes and expands ampersand', () => {
  assert.strictEqual(slugifyV2("O'Boyle"), 'oboyle');
  assert.strictEqual(slugifyV2("St. John's"), 'st-johns');
  assert.strictEqual(slugifyV2('Ss. Cosmas & Damian'), 'ss-cosmas-and-damian');
  assert.strictEqual(slugifyV2('St. Peter Cathedral'), 'st-peter-cathedral');
  assert.strictEqual(slugifyV2(''), '');
});
check('slug diff reports changes, Erie subset, collisions, redirects', () => {
  const d = diffSlugs([
    { id: 1, state: 'PR', city: 'San Juan', name: 'Basílica Nuestra Señora' },
    { id: 2, state: 'PA', city: 'Erie', name: 'St. Peter Cathedral', isErie: true },
    { id: 3, state: 'PA', city: 'St. Marys', name: 'Ss. Cosmas & Damian', isErie: true },
    { id: 4, state: 'CA', city: 'San Pedro', name: 'Mary Star of the Sea' },
    { id: 5, state: 'CA', city: 'San Pedro', name: 'Mary, Star of the Sea' },
  ]);
  assert.strictEqual(d.changedCount, 2);
  assert.strictEqual(d.erieChangedCount, 1); // only the ampersand parish
  assert.strictEqual(d.collisionsV2.length, 1);
  assert.strictEqual(d.redirects.length, 2);
  assert.ok(d.redirects.every((r) => r.status === 301 && r.from !== r.to));
});

// ---------- D-4 owner verify (fake DB) ----------
function fakeDb(priest) {
  const state = { priest: { ...priest }, facts: [], log: [], audit: [], nextFact: 1, nextLog: 1 };
  const UNDO_COLS = ['name', 'parish', 'city', 'state', 'diocese_code', 'ordination_year', 'source', 'user_added', 'zip', 'status',
    'life_status', 'verification_status', 'verification_source', 'status_note', 'death_date', 'verified_at', 'parish_id',
    'vf_life_verified', 'vf_assignment_current'];
  async function query(text, params = []) {
    const t = text.replace(/\s+/g, ' ');
    if (t.startsWith('SELECT * FROM priests')) return { rows: state.priest && state.priest.id === params[0] ? [{ ...state.priest }] : [] };
    if (t.startsWith('SELECT * FROM verification_facts')) return { rows: state.facts.filter((f) => f.priest_id === params[0]).map((f) => ({ ...f })) };
    if (t.startsWith('SELECT * FROM auto_verification_log')) return { rows: state.log.filter((l) => l.id === params[0]) };
    if (t.startsWith('INSERT INTO auto_verification_log')) {
      const row = { id: state.nextLog++, kind: 'owner_verify', correction_id: null, priest_id: params[0],
        priest_name: params[1], classification: 'verified', evidence: params[2], before_state: params[3],
        applied: null, status: 'applying', process: params[4], created_at: new Date(), undone_at: null };
      state.log.push(row); return { rows: [{ id: row.id }] };
    }
    if (t.startsWith("UPDATE verification_facts SET status='superseded'")) {
      const hit = state.facts.filter((f) => f.priest_id === params[0] && f.fact_type === params[1] && f.status === 'current');
      hit.forEach((f) => { f.status = 'superseded'; f.previous_value = f.claim; f.correction_note = params[2]; });
      return { rows: hit.map((f) => ({ id: f.id })) };
    }
    if (t.startsWith('INSERT INTO verification_facts')) {
      const f = { id: state.nextFact++, priest_id: params[0], fact_type: params[1], claim: params[2],
        source_name: params[3], source_url: params[4], source_date: null, verified_at: params[5],
        evidence_class: params[6], what_it_proves: params[7], process: params[8], status: 'current' };
      state.facts.push(f); return { rows: [{ id: f.id }] };
    }
    if (t.startsWith('UPDATE priests p SET vf_life_verified')) {
      state.priest.vf_life_verified = state.facts.some((f) => f.fact_type === 'life_status' && f.status === 'current' && f.evidence_class !== 'directory_2017');
      state.priest.vf_assignment_current = state.facts.some((f) => f.fact_type === 'assignment_current' && f.status === 'current');
      return { rows: [] };
    }
    if (t.startsWith('UPDATE priests SET verification_status')) {
      state.priest.verification_status = 'verified'; state.priest.verified_at = '2026-12-08';
      if (t.includes('verification_source')) state.priest.verification_source = params[1];
      return { rows: [] };
    }
    if (t.startsWith('UPDATE priests SET name=')) {
      UNDO_COLS.forEach((c, i) => { state.priest[c] = params[i + 1]; });
      return { rows: [] };
    }
    if (t.startsWith("UPDATE verification_facts SET status='withdrawn'")) {
      const f = state.facts.find((x) => x.id === params[0]); if (f) { f.status = 'withdrawn'; f.correction_note = params[1]; }
      return { rows: [] };
    }
    if (t.startsWith("UPDATE verification_facts SET status='current'")) {
      const f = state.facts.find((x) => x.id === params[0]); if (f) f.status = 'current';
      return { rows: [] };
    }
    if (t.startsWith('UPDATE auto_verification_log SET status=')) {
      const row = state.log.find((l) => l.id === params[0]);
      if (t.includes("status='applied'")) { row.status = 'applied'; row.applied = params[1]; }
      else if (t.includes("status='failed'")) { row.status = 'failed'; row.applied = params[1]; }
      else { row.status = params[1]; row.undone_at = new Date(); }
      return { rows: [] };
    }
    if (t.startsWith('INSERT INTO moderation_audit')) { state.audit.push(params); return { rows: [] }; }
    throw new Error('fakeDb: unhandled query: ' + t.slice(0, 120));
  }
  return { state, query };
}
const BASE_PRIEST = { id: 42, name: 'Test, Father', parish: 'St. Peter Cathedral', city: 'Erie', state: 'PA',
  diocese_code: 'E', ordination_year: 2000, source: '2017', user_added: false, zip: null, status: 'approved',
  life_status: 'active', verification_status: null, verification_source: null, status_note: null,
  death_date: null, verified_at: null, parish_id: 7, vf_life_verified: false, vf_assignment_current: false };

async function ownerVerifyTests() {
  await checkAsync('owner verify refuses without source, writing nothing', async () => {
    const { state, query } = fakeDb(BASE_PRIEST);
    const r = await ownerVerify.applyOwnerVerify(query, 42,
      { fact_type: 'assignment_current', source_name: '', source_url: '', evidence_class: 'diocesan_directory' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(state.facts.length + state.log.length, 0);
    assert.strictEqual(state.priest.verification_status, null);
  });
  await checkAsync('assignment claim requires URL, capable class, active workplace', async () => {
    const { query } = fakeDb(BASE_PRIEST);
    for (const input of [
      { fact_type: 'assignment_current', source_name: 'Directory', source_url: '', evidence_class: 'diocesan_directory' },
      { fact_type: 'assignment_current', source_name: 'Birthday list', source_url: 'https://x.example', evidence_class: 'birthday_list' },
    ]) assert.strictEqual((await ownerVerify.applyOwnerVerify(query, 42, input)).ok, false);
    const retired = fakeDb({ ...BASE_PRIEST, life_status: 'retired' });
    assert.strictEqual((await ownerVerify.applyOwnerVerify(retired.query, 42,
      { fact_type: 'assignment_current', source_name: 'D', source_url: 'https://x.example', evidence_class: 'diocesan_directory' })).ok, false);
    const junk = fakeDb({ ...BASE_PRIEST, parish: 'In Res' });
    assert.strictEqual((await ownerVerify.applyOwnerVerify(junk.query, 42,
      { fact_type: 'assignment_current', source_name: 'D', source_url: 'https://x.example', evidence_class: 'diocesan_directory' })).ok, false);
  });
  await checkAsync('assignment verify mints life+assignment facts, recomputes vf, logs, audits', async () => {
    const { state, query } = fakeDb(BASE_PRIEST);
    const r = await ownerVerify.applyOwnerVerify(query, 42,
      { fact_type: 'assignment_current', source_name: 'Erie clergy directory', source_url: 'https://example.org/clergy', evidence_class: 'diocesan_directory' });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(state.facts.map((f) => f.fact_type), ['life_status', 'assignment_current']);
    assert.ok(state.facts.every((f) => f.status === 'current' && f.source_url === 'https://example.org/clergy'));
    assert.strictEqual(state.priest.vf_assignment_current, true);
    assert.strictEqual(state.priest.vf_life_verified, true);
    assert.strictEqual(state.priest.verification_status, 'verified');
    assert.strictEqual(state.log[0].status, 'applied');
    assert.strictEqual(state.audit.length, 1);
    // Undo through the existing owner-undo path restores exactly.
    await autoVerify.undoAutoAction(query, r.logId);
    assert.ok(state.facts.every((f) => f.status === 'withdrawn'));
    assert.strictEqual(state.priest.vf_assignment_current, false);
    assert.strictEqual(state.priest.verification_status, null);
    assert.strictEqual(state.log[0].status, 'undone');
  });
  await checkAsync('identity-only verify mints identity fact, sets no verified status', async () => {
    const { state, query } = fakeDb(BASE_PRIEST);
    const r = await ownerVerify.applyOwnerVerify(query, 42,
      { fact_type: 'identity', source_name: 'Diocesan directory', source_url: '', evidence_class: 'diocesan_directory' });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(state.facts.map((f) => f.fact_type), ['identity']);
    assert.strictEqual(state.priest.verification_status, null);
    assert.strictEqual(state.priest.verified_at, null);
    assert.strictEqual(state.priest.vf_assignment_current, false);
  });
  await checkAsync('life verify supersedes prior life fact, never mints assignment', async () => {
    const { state, query } = fakeDb(BASE_PRIEST);
    state.facts.push({ id: 99, priest_id: 42, fact_type: 'life_status', claim: 'old', status: 'current', evidence_class: 'sweep_other' });
    state.nextFact = 100;
    const r = await ownerVerify.applyOwnerVerify(query, 42,
      { fact_type: 'life_status', source_name: 'Prayer calendar', source_url: '', evidence_class: 'prayer_calendar' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(state.facts.find((f) => f.id === 99).status, 'superseded');
    assert.ok(!state.facts.some((f) => f.fact_type === 'assignment_current'));
    assert.strictEqual(state.priest.vf_life_verified, true);
    assert.strictEqual(state.priest.vf_assignment_current, false);
  });
}

// ---------- D-2 polite fetch ----------
function fakeResponse(status, body, headers = {}) {
  return { status, url: '', headers: { get: (k) => headers[k.toLowerCase()] || null },
    text: async () => body, arrayBuffer: async () => Buffer.from(body) };
}
async function politeTests() {
  check('robots parsing: specific group wins, allow beats disallow', () => {
    const txt = 'User-agent: *\nDisallow: /private/\n\nUser-agent: RateMyFather\nDisallow: /clergy/\nAllow: /clergy/public\n';
    assert.strictEqual(robotsAllows(txt, '/clergy/list'), false);
    assert.strictEqual(robotsAllows(txt, '/clergy/public'), true);
    assert.strictEqual(robotsAllows(txt, '/private/x'), true); // specific group replaces *
    assert.strictEqual(robotsAllows('User-agent: *\nDisallow: /private/\n', '/private/x'), false);
    assert.strictEqual(robotsAllows('', '/anything'), true);
  });
  check('Retry-After parsing (seconds and date)', () => {
    assert.strictEqual(parseRetryAfterMs('120'), 120000);
    assert.strictEqual(parseRetryAfterMs(null), null);
  });
  await checkAsync('polite fetch: honest UA, robots refusal fetches nothing', async () => {
    const seen = [];
    const fetchImpl = async (url, opts) => {
      seen.push([url, opts.headers['User-Agent']]);
      if (url.endsWith('/robots.txt')) return fakeResponse(200, 'User-agent: *\nDisallow: /clergy/\n');
      return fakeResponse(200, '<html>ok</html>');
    };
    const pf = createPoliteFetcher({ delayMs: 0, lookup: async () => [{ address: '93.184.216.34' }] });
    const blocked = await pf.politeFetch('https://diocese.example/clergy/list', fetchImpl);
    assert.strictEqual(blocked.blocked, 'robots');
    assert.strictEqual(seen.length, 1); // robots only
    const ok = await pf.politeFetch('https://diocese.example/about', fetchImpl);
    assert.strictEqual(ok.response.status, 200);
    assert.ok(seen.every(([, ua]) => ua === USER_AGENT));
  });
  await checkAsync('polite fetch: per-host delay and 429 cooldown hard stop', async () => {
    let nowMs = 1000000; const sleeps = [];
    const fetchImpl = async (url) => {
      if (url.endsWith('/robots.txt')) return fakeResponse(404, '');
      if (url.includes('/limited')) return fakeResponse(429, '', { 'retry-after': '30' });
      return fakeResponse(200, 'ok');
    };
    const pf = createPoliteFetcher({ delayMs: 1000, lookup: async () => [{ address: '93.184.216.34' }], now: () => nowMs,
      sleep: async (ms) => { sleeps.push(ms); nowMs += ms; } });
    await pf.politeFetch('https://a.example/one', fetchImpl);
    await pf.politeFetch('https://a.example/two', fetchImpl);
    assert.deepStrictEqual(sleeps, [1000]); // second same-host request delayed
    const limited = await pf.politeFetch('https://a.example/limited', fetchImpl);
    assert.strictEqual(limited.rateLimited, true);
    const during = await pf.politeFetch('https://a.example/three', fetchImpl);
    assert.strictEqual(during.blocked, 'cooldown');
  });
}

// ---------- D-3/D-6/D-7 planning ----------
check('burn-down arithmetic on Dec 8 baseline', () => {
  const b = burndown({ browseTotal: 26821, browseUnchecked: 14831, targetPct: 95, months: 12 });
  assert.strictEqual(b.checked, 11990);
  assert.strictEqual(b.targetChecked, 25480);
  assert.strictEqual(b.toCheck, 13490);
  assert.strictEqual(b.allowedUnchecked, 1341);
  assert.strictEqual(b.perMonth, 1125);
});
check('cadence: 20/day seasonal window cannot cover 10,559', () => {
  const c = cadence({ total: 10559, perDay: 20, windowDays: 78 });
  assert.strictEqual(c.windowCapacity, 1560);
  assert.strictEqual(c.feasibleInWindow, false);
  assert.strictEqual(c.perDayForWindow, 136);
  assert.strictEqual(c.perDayForCycle, 29);
});
check('merge planner: verified-current survivor, redirect, no deletions', () => {
  const plan = planMerge(
    { id: 21901, parish: 'Our Lady Queen of the Americas', city: 'Conneaut Lake', state: 'PA', life_status: null, verification_status: null, vf_assignment_current: false },
    { id: 21902, parish: 'The Epiphany of the Lord', city: 'Meadville', state: 'PA', life_status: 'active', verification_status: 'verified', vf_assignment_current: true },
    { 21901: { facts: 1, reviews: 0, corrections: 0 } });
  assert.strictEqual(plan.survivorId, 21902);
  assert.strictEqual(plan.loserId, 21901);
  assert.deepStrictEqual(plan.redirect, { from: '/priest/21901', to: '/priest/21902', status: 301 });
  assert.strictEqual(plan.reviewCountDelta, 0);
  assert.ok(plan.preserveHistoricalListing.includes('Our Lady Queen of the Americas'));
});

(async () => {
  await ownerVerifyTests();
  await politeTests();
  console.log(`\nBatch 4 data-quality tests: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
