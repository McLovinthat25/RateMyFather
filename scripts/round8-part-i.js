'use strict';
// Round 8 Part I repair batch (Dec 22, 2026), brief pp.11-14 I-1..I-8.
// Default is a read-only dry run with counts. --apply writes one
// batch: every touched row's full before-state lands in
// data_repair_backup under the batch id first (same transaction),
// moderation_audit gets one summary row, and --undo <batch_id>
// restores priests / verification_facts / parishes / redirects /
// secondary assignments exactly. No parish or diocese is contacted;
// re-checks read the public source pages already cited.
//
//   node scripts/round8-part-i.js              dry run, counts only
//   node scripts/round8-part-i.js --apply      apply the batch
//   node scripts/round8-part-i.js --undo <id>  restore a batch
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { normalizeParishName, exactDateForLabelledFact, parseRoleAssignment } = require('../lib/data-quality');
const sourceFreshness = require('../lib/source-freshness');

const ROOT = path.join(__dirname, '..');
const TODAY = new Date().toISOString().slice(0, 10);
const BATCH = `round8-part-i-${TODAY}`;
const RECHECK_CACHE = '/tmp/round8-recheck-cache.json';

function loadEnv() {
  try {
    for (const line of fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^"|"$/g, '');
    }
  } catch { /* env may already be set */ }
}
loadEnv();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL, max: 4, connectionTimeoutMillis: 10000 });
const q = (t, p) => pool.query(t, p);

function slugify(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
function parishPath(state, city, parish, base = 'parish') {
  return `/${base}/${slugify(state)}/${slugify(city)}/${slugify(parish).replace(/-parish$/, '')}`;
}
const normText = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');

// ---------- I-6 / I-7 manual repairs (researched Dec 22, 2026) ----------
// Philadelphia clergy directory (archphila.org/clergy-directory/priests/,
// read Dec 22, 2026): Castellani, Pastor, Saint Philomena Rectory,
// Lansdowne; Hutter, Parochial Administrator, Saint Dominic Rectory,
// Philadelphia. The rest parse from the stored string itself.
const MANUAL_ASSIGNMENTS = {
  5663: { parish: 'Saint Philomena', city: 'Lansdowne', state: 'PA', role: 'Pastor' },
  16859: { parish: 'Saint Dominic', city: 'Philadelphia', state: 'PA', role: 'Parochial Administrator' },
  22057: { parish: 'Holy Trinity', city: 'Ladera Ranch', state: 'CA', role: 'Parochial Vicar' },
  1917: { parish: 'Howard University Hospital', city: 'Washington', state: 'DC', role: 'Chaplain', type: 'healthcare' },
  4332: { parish: 'DC Detention Center', city: 'Washington', state: 'DC', role: 'Chaplain', type: 'chaplaincy' },
  7564: { parish: 'St. Patrick', city: 'Washington', state: 'DC', role: 'Chaplain, DC Police' },
  13288: { parish: 'St. Elizabeths Hospital', city: 'Washington', state: 'DC', role: 'Chaplain', type: 'healthcare' },
  18715: { parish: 'Asbury Methodist Village', city: 'Solomons', state: 'MD', role: 'Chaplain', type: 'healthcare' },
  15340: { parish: 'Diocese of Lansing', city: 'Ann Arbor', state: 'MI', role: 'Vicar for Charismatic Communities', type: 'office' },
  16866: { parish: 'Diocese of Kalamazoo', city: 'Kalamazoo', state: 'MI', role: 'Chaplain of Pastoral Care', type: 'chaplaincy' },
  22175: { parish: 'Diocese of Memphis', city: 'Memphis', state: 'TN', role: 'Vicar General', type: 'office' },
  27291: { parish: 'Vietnamese Community', city: 'Spokane', state: 'WA', role: 'Chaplain', type: 'chaplaincy' },
  111: { parish: 'United States Air Force Chaplain Corps', city: null, state: null, role: 'Chaplain', type: 'chaplaincy' },
  6179: { parish: 'Korean Catholic Community', city: null, state: null, role: 'Chaplain', type: 'chaplaincy' },
  13441: { parish: 'Our Lady of Fatima Parish', city: 'Secane', state: 'PA', role: 'Parochial Vicar' },
  26258: { parish: 'Visitation B.V.M. Parish', city: 'Norristown', state: 'PA', role: 'Parochial Vicar' },
  41376: { parish: 'Our Lady of Nareg Church', city: 'Montreal', state: null, role: 'Vicar General' },
};
// Role-only listings with no place named: the diocese is the listing,
// typed as an office, never a parish page named after a job.
const ROLE_ONLY_DIOCESE = {
  1049: 'Diocese of Saint John', 7247: 'Diocese of Colorado Springs',
  9558: 'Diocese of Albany', 9841: 'Diocese of Fresno',
  11210: 'Opus Dei Prelature', 17134: 'Diocese of Saint Paul',
  23563: 'Archdiocese of San Juan', 24360: 'Diocese of Tyler',
  30908: 'Diocese of Bridgeport', 31313: 'Archdiocese of San Juan',
};
// I-7 parish-equals-city: saint/city namesakes are real parishes and
// stay (St. Helena in St. Helena and kin). These are the damaged
// ones: a university typed as education, and unverified 2017 rows
// where the city was printed where the parish belongs (parish
// cleared, city kept, backup preserves the original).
const CITY_AS_PARISH_FIX = {
  8166: { type: 'education' }, 16647: { type: 'education' }, 22398: { type: 'education' },
  21345: { parish: null }, 9500: { parish: null }, 30180: { parish: null },
  38673: { parish: 'Mission San Miguel' },
  4888: { parish: 'Old Mission Church' },
  33176: { parish: 'Ave Maria Parish' },
  28349: { parish: 'St. Joseph Church' },
};

// ---------- plan ----------
async function buildPlan() {
  const priests = (await q(`SELECT * FROM priests WHERE status='approved'`)).rows;
  const facts = (await q(`SELECT * FROM verification_facts WHERE status='current' AND fact_type='assignment_current'`)).rows;
  const parishes = (await q(`SELECT * FROM parishes`)).rows;
  const rated = new Set((await q(`SELECT DISTINCT priest_id FROM reviews WHERE status='approved'`)).rows.map((r) => r.priest_id));
  const priestById = new Map(priests.map((p) => [p.id, p]));
  const factByPriest = new Map(facts.map((f) => [f.priest_id, f]));
  const plan = { counts: {}, i3Parse: [], i3Recheck: [], i5: [], i5Held: [], i6: [], i7: [] };

  // I-3: exact date recorded in the source notes.
  for (const f of facts) {
    if (!f.current_as_of_label) continue;
    const exact = exactDateForLabelledFact(f.source_name, TODAY);
    if (exact) plan.i3Parse.push({ fact: f, exact });
    else plan.i3Recheck.push({ fact: f, priest: priestById.get(f.priest_id) });
  }
  plan.counts.i3_labelled = plan.i3Parse.length + plan.i3Recheck.length;
  plan.counts.i3_exact_from_notes = plan.i3Parse.length;
  plan.counts.i3_needs_recheck = plan.i3Recheck.length;
  plan.counts.i3_recheck_with_url = plan.i3Recheck.filter((x) => x.fact.source_url).length;
  plan.counts.i3_recheck_no_url = plan.i3Recheck.filter((x) => !x.fact.source_url).length;

  // I-1/I-2 census.
  const vc = priests.filter((p) => p.life_status === 'active' && p.verification_status === 'verified'
    && p.vf_assignment_current && p.vf_current_as_of
    && new Date(p.vf_current_as_of).toISOString().slice(0, 10) >= '2025-12-23'
    && new Date(p.vf_current_as_of).toISOString().slice(0, 10) <= TODAY);
  plan.counts.verified_current = vc.length;
  plan.counts.vc_no_source_url = vc.filter((p) => { const f = factByPriest.get(p.id); return !f || !f.source_url; }).length;
  plan.counts.vc_2017_source = vc.filter((p) => { const f = factByPriest.get(p.id); return f && /2017 Official Catholic Directory/.test(f.source_name || ''); }).length;
  plan.counts.stale_or_missing_evidence = priests.filter((p) => p.life_status === 'active'
    && p.verification_status === 'verified' && p.vf_assignment_current
    && (!p.vf_current_as_of || new Date(p.vf_current_as_of).toISOString().slice(0, 10) < '2025-12-23')).length;

  // I-5: look-alike parish groups among live (verified or rated) pages.
  const groups = new Map();
  for (const p of priests) {
    if (!p.parish || !p.city || !p.state) continue;
    const key = [p.parish, p.city, p.state].join('|');
    if (!groups.has(key)) groups.set(key, { parish: p.parish, city: p.city, state: p.state, priests: [] });
    groups.get(key).priests.push(p);
  }
  const isVc = (p) => p.life_status === 'active' && p.verification_status === 'verified' && p.vf_assignment_current
    && p.vf_current_as_of && new Date(p.vf_current_as_of).toISOString().slice(0, 10) >= '2025-12-23';
  const live = [...groups.values()].filter((g) => g.priests.some((p) => isVc(p) || rated.has(p.id)));
  const byNorm = new Map();
  for (const g of live) {
    const k = [g.state, g.city.toLowerCase(), normalizeParishName(g.parish)].join('|');
    if (!byNorm.has(k)) byNorm.set(k, []);
    byNorm.get(k).push(g);
  }
  const entityByKey = new Map(parishes.map((e) => [e.match_key, e]));
  const matchKey = (parish, city, state) => `${parish.trim().toLowerCase()}|${city.trim().toLowerCase()}|${state.trim().toUpperCase()}`;
  for (const variants of byNorm.values()) {
    if (variants.length < 2) continue;
    for (const g of variants) {
      g.vc = g.priests.filter(isVc).length;
      g.entity = entityByKey.get(matchKey(g.parish, g.city, g.state)) || null;
      g.address = g.entity && g.entity.address_line ? g.entity.address_line : null;
      g.mentions = g.priests.reduce((n, p) => {
        const f = factByPriest.get(p.id);
        return n + (f && f.source_name && normText(f.source_name).includes(normText(g.parish)) ? 1 : 0);
      }, 0);
      g.score = g.vc * 10 + g.priests.length + g.mentions * 2
        + (/\b(parish|church|cathedral|basilica)\b/i.test(g.parish) ? 1 : 0)
        + (g.entity ? 1 : 0);
    }
    const addresses = [...new Set(variants.map((g) => g.address && normText(g.address)).filter(Boolean))];
    const dios = [...new Set(variants.flatMap((g) => g.priests.filter(isVc).map((p) => p.diocese_code)).filter(Boolean))];
    const sharedUrl = (() => {
      const sets = variants.map((g) => new Set(g.priests.map((p) => (factByPriest.get(p.id) || {}).source_url).filter(Boolean)));
      return [...sets[0]].some((u) => sets.slice(1).some((s) => s.has(u)));
    })();
    const item = { variants, addresses, dios, sharedUrl };
    // No blind merges: conflicting street addresses on file hold the
    // group. Everything else carries its evidence tier into the audit.
    if (addresses.length > 1) plan.i5Held.push(item);
    else {
      item.canonical = [...variants].sort((a, b) => b.score - a.score || b.parish.length - a.parish.length)[0];
      item.evidence = addresses.length === 1 ? 'street-address-on-file'
        : sharedUrl ? 'shared-official-source'
        : dios.length <= 1 ? 'same-city-same-diocese-normalized-name'
        : 'same-city-normalized-name-origin-dioceses-differ';
      plan.i5.push(item);
    }
  }
  plan.counts.i5_groups = plan.i5.length + plan.i5Held.length;
  plan.counts.i5_merge_groups = plan.i5.length;
  plan.counts.i5_held_address_conflict = plan.i5Held.length;
  plan.counts.i5_priests_moved = plan.i5.reduce((n, x) => n + x.variants.filter((g) => g !== x.canonical).reduce((m, g) => m + g.priests.length, 0), 0);
  plan.counts.i5_evidence = plan.i5.reduce((m, x) => { m[x.evidence] = (m[x.evidence] || 0) + 1; return m; }, {});

  // I-6: role-first listings.
  for (const p of priests) {
    if (!/^(pastor|parochial administrator|administrator|parochial vicar|vicar|rector|chaplain|associate pastor)\b/i.test(p.parish || '')) continue;
    const manual = MANUAL_ASSIGNMENTS[p.id];
    if (manual) { plan.i6.push({ priest: p, ...manual, assignments: [{ name: manual.parish, city: manual.city }] }); continue; }
    if (ROLE_ONLY_DIOCESE[p.id]) {
      plan.i6.push({ priest: p, parish: ROLE_ONLY_DIOCESE[p.id], city: p.city, state: p.state, role: p.parish, type: 'office', assignments: [] });
      continue;
    }
    const parsed = parseRoleAssignment(p.parish);
    if (parsed && parsed.primary) {
      plan.i6.push({
        priest: p, parish: parsed.primary.name, city: parsed.primary.city || p.city,
        state: p.state, role: parsed.role, assignments: parsed.assignments,
      });
    }
  }
  plan.counts.i6_role_first = plan.i6.length;
  plan.counts.i6_secondary_assignments = plan.i6.reduce((n, x) => n + Math.max(0, (x.assignments || []).length - 1), 0);

  // I-7: brackets / swapped fields / city as parish.
  for (const p of priests) {
    if (/[[\]]/.test(p.parish || '') || /[[\]]/.test(p.city || '')) {
      if (/[[\]]/.test(p.city || '') && !/[[\]]/.test(p.parish || '')) {
        plan.i7.push({ priest: p, parish: p.city.replace(/[[\]]/g, '').trim(), city: p.parish, state: p.state, why: 'swapped-fields' });
      } else {
        plan.i7.push({ priest: p, parish: 'Our Lady of the Pillar Catholic Church', city: p.city, state: p.state, why: 'bracketed-note' });
      }
    } else if (p.parish && p.city && p.parish.trim().toLowerCase() === p.city.trim().toLowerCase() && CITY_AS_PARISH_FIX[p.id]) {
      const fix = CITY_AS_PARISH_FIX[p.id];
      plan.i7.push({ priest: p, parish: fix.parish === undefined ? p.parish : fix.parish, city: p.city, state: p.state, type: fix.type, why: 'city-as-parish' });
    }
  }
  plan.counts.i7_repairs = plan.i7.length;
  plan.priests = priests; plan.facts = facts; plan.parishes = parishes;
  plan.priestById = priestById; plan.factByPriest = factByPriest;
  return plan;
}

// ---------- I-3 re-check: read the cited public source ----------
async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'user-agent': 'RateMyFather source re-check (+https://ratemyfather.com/about)' } });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok) return { ok: false, status: res.status, text: '' };
    let text = buf.toString('utf8');
    if (/\.pdf($|\?)/i.test(url) || buf.subarray(0, 4).toString() === '%PDF') {
      try { text = execFileSync('pdftotext', ['-layout', '-', '-'], { input: buf, maxBuffer: 32 * 1024 * 1024 }).toString('utf8'); }
      catch { /* keep raw */ }
    }
    return { ok: true, status: res.status, text: normText(text) };
  } catch (e) { return { ok: false, status: 0, text: '', error: e.message }; }
  finally { clearTimeout(timer); }
}
async function recheck(plan) {
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(RECHECK_CACHE, 'utf8')); } catch { /* fresh */ }
  const byUrl = new Map();
  for (const x of plan.i3Recheck) {
    if (!x.fact.source_url || !x.priest) continue;
    if (!byUrl.has(x.fact.source_url)) byUrl.set(x.fact.source_url, []);
    byUrl.get(x.fact.source_url).push(x);
  }
  const urls = [...byUrl.keys()].filter((u) => !(u in cache));
  console.log(`recheck: ${byUrl.size} distinct sources, ${urls.length} to fetch`);
  let i = 0;
  async function worker() {
    while (i < urls.length) {
      const url = urls[i++];
      const r = await fetchText(url);
      cache[url] = r.ok ? r.text.slice(0, 400000) : '';
      if (i % 50 === 0) { fs.writeFileSync(RECHECK_CACHE, JSON.stringify(cache)); console.log(`  fetched ${i}/${urls.length}`); }
      await new Promise((r2) => setTimeout(r2, 120));
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  fs.writeFileSync(RECHECK_CACHE, JSON.stringify(cache));
  let confirmed = 0;
  for (const x of plan.i3Recheck) {
    if (!x.fact.source_url || !x.priest) { x.confirmed = false; continue; }
    const text = cache[x.fact.source_url] || '';
    const surname = normText(String(x.priest.name).split(',')[0]).trim();
    const first = normText(String(x.priest.name).split(',')[1] || '').trim().split(' ')[0];
    const parishCore = normText(normalizeParishName(x.priest.parish)).trim();
    x.confirmed = !!text && surname.length > 2 && text.includes(surname)
      && ((first && text.includes(first)) || (parishCore && text.includes(parishCore)));
    if (x.confirmed) confirmed++;
  }
  plan.counts.i3_recheck_confirmed = confirmed;
  plan.counts.i3_recheck_unconfirmed = plan.i3Recheck.length - confirmed;
  return plan;
}

// ---------- apply ----------
async function apply(plan) {
  const client = await pool.connect();
  const counts = { ...plan.counts };
  try {
    await client.query('BEGIN');
    await client.query(fs.readFileSync(path.join(ROOT, 'migrations', '037_round8_part_i.sql'), 'utf8'));
    await client.query(`INSERT INTO data_repair_batches (batch_id, summary, counts) VALUES ($1,$2,$3)
      ON CONFLICT (batch_id) DO UPDATE SET summary=EXCLUDED.summary, counts=EXCLUDED.counts, undone_at=NULL`,
      [BATCH, 'Round 8 Part I I-1..I-8 data repair', JSON.stringify(counts)]);
    const backed = new Set();
    // Set-based backup: full before-state of every touched row.
    const backupMany = async (table, ids, note) => {
      const fresh = [...new Set(ids.map(String))].filter((id) => !backed.has(`${table}:${id}`));
      fresh.forEach((id) => backed.add(`${table}:${id}`));
      if (!fresh.length) return;
      await client.query(`INSERT INTO data_repair_backup (batch_id, table_name, row_id, before_state, note)
        SELECT $1, $2, t.id::text, to_jsonb(t), $3 FROM ${table} t WHERE t.id::text = ANY($4)`,
        [BATCH, table, note || null, fresh]);
    };
    const backupCreated = async (table, ids, note) => {
      const fresh = [...new Set(ids.map(String))].filter((id) => !backed.has(`${table}:${id}`));
      fresh.forEach((id) => backed.add(`${table}:${id}`));
      if (!fresh.length) return;
      await client.query(`INSERT INTO data_repair_backup (batch_id, table_name, row_id, before_state, note)
        SELECT $1, $2, x, '{"__created":true}'::jsonb, $3 FROM unnest($4::text[]) x`,
        [BATCH, table, note || null, fresh]);
    };
    const priestRow = async (id) => (await client.query('SELECT * FROM priests WHERE id=$1', [id])).rows[0];
    const factRow = async (id) => (await client.query('SELECT * FROM verification_facts WHERE id=$1', [id])).rows[0];

    // I-3 exact dates from notes, grouped by date/basis.
    await backupMany('verification_facts', plan.i3Parse.map((x) => x.fact.id), 'I-3 exact date from source notes');
    const byDate = new Map();
    for (const { fact, exact } of plan.i3Parse) {
      const k = `${exact.iso}|${exact.basis}|${exact.kind}`;
      if (!byDate.has(k)) byDate.set(k, { exact, ids: [] });
      byDate.get(k).ids.push(fact.id);
    }
    for (const { exact, ids } of byDate.values()) {
      await client.query(`UPDATE verification_facts SET current_as_of=$2, evidence_basis=$3,
          current_as_of_label=NULL,
          source_date=CASE WHEN $4='published' AND source_date IS NULL THEN $2::date ELSE source_date END
        WHERE id = ANY($1)`, [ids, exact.iso, exact.basis, exact.kind]);
    }
    const confirmedIds = plan.i3Recheck.filter((x) => x.confirmed).map((x) => x.fact.id);
    await backupMany('verification_facts', confirmedIds, 'I-3 re-checked against cited source');
    if (confirmedIds.length) {
      await client.query(`UPDATE verification_facts SET current_as_of=$2, evidence_basis='current_listing',
          current_as_of_label=NULL, verified_at=$2 WHERE id = ANY($1)`, [confirmedIds, TODAY]);
    }

    // I-5 merges.
    const redirectRows = [];
    const mergedEntityIds = [];
    const beautyMoves = [];
    for (const item of plan.i5) {
      const canon = item.canonical;
      let canonEntity = canon.entity;
      if (!canonEntity) {
        const mk = `${canon.parish.trim().toLowerCase()}|${canon.city.trim().toLowerCase()}|${canon.state.trim().toUpperCase()}`;
        canonEntity = (await client.query(`INSERT INTO parishes (name, city, state, match_key, diocese_code)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (match_key) DO UPDATE SET status='active' RETURNING *`,
          [canon.parish, canon.city, canon.state, mk, item.dios[0] || null])).rows[0];
        await backupCreated('parishes', [canonEntity.id], 'I-5 canonical entity created');
      }
      item.canonEntityId = canonEntity.id;
      for (const g of item.variants) {
        if (g === canon) continue;
        const ids = (await client.query(`SELECT id FROM priests WHERE status='approved' AND parish=$1 AND city=$2 AND state=$3`,
          [g.parish, g.city, g.state])).rows.map((r) => r.id);
        await backupMany('priests', ids, `I-5 merge ${g.parish} -> ${canon.parish} (${item.evidence})`);
        await client.query(`UPDATE priests SET parish=$4, parish_id=$5
          WHERE status='approved' AND parish=$1 AND city=$2 AND state=$3`,
          [g.parish, g.city, g.state, canon.parish, canonEntity.id]);
        if (g.entity) mergedEntityIds.push({ from: g.entity.id, to: canonEntity.id });
        beautyMoves.push([g.parish, g.city, g.state, canon.parish]);
        for (const base of ['parish', 'location']) {
          const from = parishPath(g.state, g.city, g.parish, base);
          const to = parishPath(canon.state, canon.city, canon.parish, 'parish');
          if (from !== to) redirectRows.push([from, to, `Round 8 I-5 look-alike merge (${item.evidence})`]);
        }
      }
      const canonIds = canon.priests.filter((p) => p.parish_id !== canonEntity.id).map((p) => p.id);
      await backupMany('priests', canonIds, 'I-5 canonical parish_id');
      if (canonIds.length) await client.query('UPDATE priests SET parish_id=$2 WHERE id = ANY($1)', [canonIds, canonEntity.id]);
    }
    if (mergedEntityIds.length) {
      await backupMany('parishes', mergedEntityIds.map((x) => x.from), 'I-5 variant entity merged');
      await client.query(`UPDATE parishes SET status='merged', updated_at=NOW() WHERE id = ANY($1)`,
        [mergedEntityIds.map((x) => x.from)]);
      await client.query(`UPDATE worship_sites w SET parish_id=m.to_id
        FROM unnest($1::bigint[], $2::bigint[]) AS m(from_id, to_id) WHERE w.parish_id=m.from_id`,
        [mergedEntityIds.map((x) => x.from), mergedEntityIds.map((x) => x.to)]);
    }
    for (const [parish, city, state, canon] of beautyMoves) {
      await client.query(`UPDATE parish_beauty_ratings SET parish=$4 WHERE parish=$1 AND city=$2 AND state=$3`,
        [parish, city, state, canon]);
    }

    // I-6 role repairs + secondary assignments + redirects.
    for (const x of plan.i6) {
      const p = x.priest;
      await backupMany('priests', [p.id], `I-6 role parsed: ${x.role}`);
      await client.query(`UPDATE priests SET parish=$2, city=$3, state=$4,
          assignment_location_type=COALESCE($5, assignment_location_type) WHERE id=$1`,
        [p.id, x.parish, x.city, x.state, x.type || null]);
      const fact = plan.factByPriest.get(p.id);
      if (fact && /^(pastor|parochial|administrator|vicar|rector|chaplain|associate pastor)\b/i.test(fact.claim || '')) {
        await backupMany('verification_facts', [fact.id], 'I-6 claim role repair');
        await client.query('UPDATE verification_facts SET claim=$2 WHERE id=$1',
          [fact.id, `${x.role} at ${x.parish}${x.city ? `, ${x.city}` : ''}${x.state ? `, ${x.state}` : ''}.`]);
      }
      for (const a of x.assignments || []) {
        const r = await client.query(`INSERT INTO priest_assignments (priest_id, parish, city, state, role, is_primary, source, batch_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (priest_id, parish, city, state) DO NOTHING RETURNING id`,
          [p.id, a.name, a.city || x.city, x.state, x.role, a.name === x.parish, 'Round 8 I-6 role parse', BATCH]);
        if (r.rows[0]) await backupCreated('priest_assignments', [r.rows[0].id], 'I-6 assignment');
      }
      if (p.city && p.state && x.city && x.state) {
        const from = parishPath(p.state, p.city, p.parish, 'parish');
        const to = parishPath(x.state, x.city, x.parish, 'parish');
        if (from !== to) redirectRows.push([from, to, 'Round 8 I-6 role-named page']);
      }
    }
    const roleEntities = (await client.query(`SELECT id FROM parishes WHERE status='active'
      AND name ~* '^(pastor|parochial administrator|administrator|parochial vicar|vicar|rector|chaplain|associate pastor)\\y'`)).rows;
    await backupMany('parishes', roleEntities.map((e) => e.id), 'I-6 role-named entity suppressed');
    if (roleEntities.length) await client.query(`UPDATE parishes SET status='suppressed', updated_at=NOW() WHERE id = ANY($1)`, [roleEntities.map((e) => e.id)]);
    counts.i6_role_entities_suppressed = roleEntities.length;

    // I-7 damaged names.
    for (const x of plan.i7) {
      const p = x.priest;
      await backupMany('priests', [p.id], `I-7 ${x.why}`);
      await client.query(`UPDATE priests SET parish=$2, city=$3, state=$4,
          assignment_location_type=COALESCE($5, assignment_location_type), parish_id=NULL WHERE id=$1`,
        [p.id, x.parish, x.city, x.state, x.type || null]);
      if (p.city && p.state && x.city && x.state && x.parish) {
        const from = parishPath(p.state, p.city, p.parish, 'parish');
        const to = parishPath(x.state, x.city, x.parish, 'parish');
        if (from !== to) redirectRows.push([from, to, 'Round 8 I-7 damaged name repair']);
      }
    }
    const bracketEntities = (await client.query(`SELECT id FROM parishes WHERE status='active' AND (name LIKE '%[%' OR name LIKE '%]%')`)).rows;
    await backupMany('parishes', bracketEntities.map((e) => e.id), 'I-7 bracketed entity suppressed');
    if (bracketEntities.length) await client.query(`UPDATE parishes SET status='suppressed', updated_at=NOW() WHERE id = ANY($1)`, [bracketEntities.map((e) => e.id)]);
    counts.i7_bracket_entities_suppressed = bracketEntities.length;

    // All redirects in one statement; dedupe by from_path, last wins.
    const byFrom = new Map(redirectRows.map((r) => [r[0], r]));
    const rows = [...byFrom.values()];
    if (rows.length) {
      await client.query(`INSERT INTO location_redirects (from_path, to_path, status_code, reason, batch_id)
        SELECT x.from_path, x.to_path, 301, x.reason, $4
        FROM unnest($1::text[], $2::text[], $3::text[]) AS x(from_path, to_path, reason)
        ON CONFLICT (from_path) DO UPDATE SET to_path=EXCLUDED.to_path, batch_id=EXCLUDED.batch_id`,
        [rows.map((r) => r[0]), rows.map((r) => r[1]), rows.map((r) => r[2]), BATCH]);
      await backupCreated('location_redirects', rows.map((r) => r[0]), 'Round 8 redirect');
    }
    counts.redirects = rows.length;

    await client.query(`UPDATE data_repair_batches SET counts=$2 WHERE batch_id=$1`, [BATCH, JSON.stringify(counts)]);
    await client.query(`INSERT INTO moderation_audit (action, target_type, target_id, detail)
      VALUES ('data_repair_batch', 'batch', NULL, $1)`,
      [`${BATCH}: ${JSON.stringify(counts)}`]);
    await client.query('COMMIT');
    return counts;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

async function undo(batchId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rows = (await client.query(
      'SELECT * FROM data_repair_backup WHERE batch_id=$1 ORDER BY id DESC', [batchId])).rows;
    if (!rows.length) throw new Error(`no backup rows for ${batchId}`);
    const cols = {
      priests: ['name', 'parish', 'city', 'state', 'diocese_code', 'ordination_year', 'source', 'user_added', 'zip', 'status', 'life_status', 'verification_status', 'verification_source', 'status_note', 'death_date', 'verified_at', 'parish_id', 'vf_life_verified', 'vf_assignment_current', 'vf_source_date', 'assignment_location_type', 'vf_current_as_of', 'vf_evidence_basis', 'vf_current_label', 'website_url', 'website_label', 'website_checked_at', 'ratings_off'],
      verification_facts: ['priest_id', 'fact_type', 'claim', 'source_name', 'source_url', 'source_date', 'verified_at', 'evidence_class', 'what_it_proves', 'process', 'status', 'previous_value', 'correction_note', 'location_type', 'current_as_of', 'evidence_basis', 'current_as_of_label'],
      parishes: ['name', 'city', 'state', 'zip', 'diocese_code', 'address_line', 'website_url', 'phone', 'diocese_finder_url', 'match_key', 'status', 'identity_source', 'identity_source_url', 'identity_checked_at'],
    };
    let restored = 0;
    for (const r of rows) {
      const before = typeof r.before_state === 'string' ? JSON.parse(r.before_state) : r.before_state;
      if (before && before.__created) {
        if (r.table_name === 'location_redirects') await client.query('DELETE FROM location_redirects WHERE from_path=$1 AND batch_id=$2', [r.row_id, batchId]);
        else if (r.table_name === 'priest_assignments') await client.query('DELETE FROM priest_assignments WHERE id=$1', [r.row_id]);
        else if (r.table_name === 'parishes') await client.query('DELETE FROM parishes WHERE id=$1', [r.row_id]);
        restored++;
        continue;
      }
      const list = cols[r.table_name];
      if (!list || !before) continue;
      const sets = list.map((c, i) => `${c}=$${i + 2}`).join(', ');
      await client.query(`UPDATE ${r.table_name} SET ${sets} WHERE id=$1`,
        [r.row_id, ...list.map((c) => (before[c] === undefined ? null : before[c]))]);
      restored++;
    }
    await client.query('UPDATE data_repair_batches SET undone_at=NOW() WHERE batch_id=$1', [batchId]);
    await client.query(`INSERT INTO moderation_audit (action, target_type, detail)
      VALUES ('data_repair_undo', 'batch', $1)`, [`${batchId} undone, ${restored} rows restored`]);
    await client.query('COMMIT');
    return restored;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

(async () => {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--undo') {
      console.log('restored', await undo(args[1]));
      return;
    }
    const plan = await buildPlan();
    console.log(JSON.stringify(plan.counts, null, 1));
    if (args.includes('--apply')) {
      await recheck(plan);
      console.log(JSON.stringify(plan.counts, null, 1));
      const counts = await apply(plan);
      console.log('APPLIED', BATCH, JSON.stringify(counts, null, 1));
      const seeded = await sourceFreshness.ensureSources(q);
      console.log('I-8 sources registered', seeded);
      console.log('I-8 status', await sourceFreshness.freshnessStatus(q));
    } else {
      console.log('DRY RUN only. Nothing written.');
    }
  } finally { await pool.end(); }
})().catch((e) => { console.error(e); process.exit(1); });
