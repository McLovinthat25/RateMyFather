'use strict';
// Backfill for migration 016 (Master Directive Part III.1, Dec 3,
// 2026): derives verification_facts rows from the legacy columns
// (verification_status, verification_source, status_note, verified_at,
// source) WITHOUT losing information and WITHOUT guessing:
//   - every priest whose priests.source is 'directory_2017' gets an
//     assignment_historical fact (the 2017 listing itself);
//   - every priest with a non-null verification_status gets facts
//     derived from the stored evidence, classified by
//     lib/verification-facts.js. Life-only evidence classes
//     (birthday_list, prayer_calendar, obituary) produce a life_status
//     fact and NO assignment fact. Jubilarian evidence produces an
//     assignment fact only when the evidence names the stored parish.
//     legacy_unspecified (no source text) is never assignment-capable.
//   - the Dec 3, 2026 corrected rows (verification_status='unknown'
//     with the correction sentence in status_note) keep their
//     correction: previous_value='verified', correction_note set.
// Then the derived cache columns priests.vf_life_verified and
// priests.vf_assignment_current are recomputed from the facts.
//
// Idempotent: facts written by this process are deleted and rewritten
// on each run (process = 'stage2-backfill-2026-12-03'); facts from
// any other process are untouched, and if any exist the vf recompute
// still counts them.
//
// Usage:
//   NODE_PATH=/tmp/rmf-stage2/node_modules node scripts/backfill-verification-facts.js [--schema public] [--dry-run]
// --schema exists for the scratch-schema rehearsal; the scratch
// schema must already contain a copy of priests.
const fs = require('fs');
const path = require('path');
const { classifyEvidence, parishTokenMention, assignmentKindOf, WORKPLACE_KINDS, isAssignmentCapable, LIFE_ONLY_CLASSES } = require(path.join(__dirname, '..', 'lib', 'verification-facts'));

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const SCHEMA = (args.includes('--schema') ? args[args.indexOf('--schema') + 1] : 'public').replace(/[^a-z0-9_]/gi, '');
const DRY = args.includes('--dry-run');
const PROCESS = 'stage2-backfill-2026-12-03';
const BACKFILL_DATE = '2026-12-03';

function loadEnvLocal() {
  const txt = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8');
  for (const line of txt.split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && !process.env[m[1]]) { let v = m[2].trim(); if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1); process.env[m[1]] = v; }
  }
}
let q;
async function initDb() {
  loadEnvLocal();
  const raw = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  const { neon } = require('@neondatabase/serverless');
  const u = new URL(raw); u.searchParams.delete('channel_binding');
  const sql = neon(u.toString());
  q = async (text, params) => sql.query(text, params || []);
  await q('SELECT 1');
}
const T = (name) => `"${SCHEMA}".${name}`;

function firstUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s)"']+/);
  return m ? m[0].replace(/[.,;]+$/, '') : null;
}
function sourceDate(text) {
  const t = String(text || '');
  let m = t.match(/(20\d\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])/);
  if (m) return m[0];
  const months = { january: '01', february: '02', march: '03', april: '04', may: '05', june: '06', july: '07', august: '08', september: '09', october: '10', november: '11', december: '12' };
  m = t.match(/(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(20\d\d)/i);
  if (m) return `${m[3]}-${months[m[1].toLowerCase()]}-${String(m[2]).padStart(2, '0')}`;
  return null;
}
function placeOf(p) { return [p.parish, p.city, p.state].filter(Boolean).join(', '); }

function isoDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
function deriveFacts(p) {
  const facts = [];
  const verifiedAt = isoDate(p.verified_at) || BACKFILL_DATE;
  const dateNote = p.verified_at ? '' : ' The original verification date was not recorded (verified_at was NULL); verified_at on this fact is the Dec 3, 2026 backfill date.';
  // 1. The 2017 directory listing itself: a historical-assignment fact.
  if (p.source === 'directory_2017') {
    facts.push({
      priest_id: p.id, fact_type: 'assignment_historical',
      claim: p.parish ? `Listed in the 2017 Official Catholic Directory at ${placeOf(p)}` : 'Listed in the 2017 Official Catholic Directory',
      source_name: '2017 Official Catholic Directory', source_url: null, source_date: '2017-01-01',
      verified_at: isoDate(p.created_at) || BACKFILL_DATE,
      evidence_class: 'directory_2017',
      what_it_proves: 'Proves the priest was listed at this assignment in the 2017 directory. It does not establish that he is living or that he still serves there.',
      process: PROCESS, status: 'current', previous_value: null, correction_note: null,
    });
  } else if (p.source === 'user_submitted') {
    facts.push({
      priest_id: p.id, fact_type: 'assignment_historical',
      claim: p.parish ? `Profile submitted by a user and approved, listing ${placeOf(p)}` : 'Profile submitted by a user and approved',
      source_name: 'User submission (approved)', source_url: null, source_date: null,
      verified_at: isoDate(p.created_at) || BACKFILL_DATE,
      evidence_class: 'sweep_other',
      what_it_proves: 'Records the listing as submitted and approved. It is not an independent verification.',
      process: PROCESS, status: 'current', previous_value: null, correction_note: null,
    });
  }
  // 2. Sweep-derived facts, only where a verification_status exists.
  const vs = p.verification_status;
  if (!vs) return facts;
  const srcText = String(p.verification_source || '').trim();
  const noteText = String(p.status_note || '').trim();
  const ev = vs === 'verified_2017_only' ? 'directory_2017' : classifyEvidence(srcText, noteText);
  const sourceName = srcText ? srcText.slice(0, 500) : (vs === 'verified_2017_only' ? '2017 Official Catholic Directory' : 'Legacy directory-review record (no source text stored)');
  const base = {
    priest_id: p.id, source_name: sourceName, source_url: firstUrl(srcText),
    source_date: vs === 'verified_2017_only' ? '2017-01-01' : sourceDate(srcText),
    verified_at: verifiedAt, evidence_class: ev, process: PROCESS, status: 'current',
    previous_value: null, correction_note: null,
  };
  const corrMatch = noteText.match(/\[Dec 3, 2026 correction:([\s\S]*?)\]\s*$/);
  const correction = corrMatch ? ('Dec 3, 2026 correction:' + corrMatch[1]).trim() : null;

  if (vs === 'verified') {
    facts.push({ ...base, fact_type: 'identity',
      claim: 'Identity confirmed: the directory-review source refers to this priest',
      what_it_proves: 'The source named in this fact was matched to this directory record during the site directory review.' + dateNote });
    if (p.life_status) {
      const lifeOnly = LIFE_ONLY_CLASSES.has(ev);
      facts.push({ ...base, fact_type: 'life_status',
        claim: `Life status recorded as '${p.life_status}' by the directory review`,
        what_it_proves: (lifeOnly
          ? 'This evidence class (a list source) proves the priest was living as of the source; it does not by itself establish his assignment.'
          : 'The source consulted in the directory review supports the recorded life status.') + dateNote });
    }
    if (p.life_status === 'active') {
      let capable = isAssignmentCapable(ev);
      if (ev === 'jubilarian_list') capable = parishTokenMention(p.parish, srcText + ' ' + noteText);
      if (capable) {
        const kind = assignmentKindOf(p.parish);
        if (WORKPLACE_KINDS.has(kind)) {
          facts.push({ ...base, fact_type: 'assignment_current',
            claim: p.parish ? `Serves at ${placeOf(p)} as of the directory review` : 'Current assignment confirmed by the directory review',
            what_it_proves: 'The source is of a class that states where the priest serves, and the directory review recorded him active at the stored listing.' + dateNote });
        } else {
          facts.push({ ...base, fact_type: 'affiliation',
            claim: p.parish ? `Affiliated with / listed under ${placeOf(p)} per a current source consulted in the directory review` : 'Affiliation confirmed by the directory review',
            what_it_proves: 'The stored listing is not a workplace assignment (it is an order, office, role, or directory section), so this fact records affiliation only; the site makes no current-assignment claim for it.' + dateNote });
        }
      }
    }
  } else if (vs === 'verified_2017_only') {
    facts.push({ ...base, fact_type: 'life_status',
      claim: 'Retired per the 2017 directory listing only; not independently confirmed',
      what_it_proves: 'The only evidence is the 2017 directory listing itself. No independent current source has confirmed this life status.' });
  } else if (vs === 'unknown') {
    const f = { ...base, fact_type: 'life_status',
      claim: correction
        ? 'Confirmed living on life-only evidence; the current assignment is NOT confirmed and remains the 2017 listing'
        : 'Checked in the directory review; life and assignment could not be confirmed from the cited source',
      what_it_proves: 'The cited source supports that the priest was living; it does not establish the assignment shown, which remains the 2017 directory listing.' + dateNote };
    if (correction) { f.previous_value = 'verified'; f.correction_note = correction; }
    facts.push(f);
  }
  return facts;
}

(async () => {
  await initDb();
  const priests = await q(`SELECT id, name, parish, city, state, source, life_status, verification_status, verification_source, status_note, verified_at, created_at FROM ${T('priests')} ORDER BY id`);
  console.log(`schema=${SCHEMA} priests=${priests.length} dry=${DRY}`);
  const all = [];
  for (const p of priests) all.push(...deriveFacts(p));
  const byType = {}, byClass = {};
  for (const f of all) { byType[f.fact_type] = (byType[f.fact_type] || 0) + 1; byClass[f.evidence_class] = (byClass[f.evidence_class] || 0) + 1; }
  console.log('facts total', all.length); console.log('by type', byType); console.log('by class', byClass);
  const verifiedIds = new Set(priests.filter((p) => p.verification_status).map((p) => p.id));
  const accounted = new Set(all.filter((f) => f.fact_type !== 'assignment_historical').map((f) => f.priest_id));
  const missing = [...verifiedIds].filter((id) => !accounted.has(id));
  console.log('previously-checked priests', verifiedIds.size, 'accounted for by sweep facts', accounted.size, 'missing', missing.length, missing.slice(0, 10));
  if (DRY) { console.log(JSON.stringify({ byType, byClass, missing })); return; }
  // Create the facts table in the target schema if absent (production
  // gets it from migration 016; the scratch schema gets it here).
  // Explicit DDL mirroring migrations/016_verification_facts.sql
  // (kept explicit so the scratch rehearsal needs no SQL parsing).
  await q(`CREATE TABLE IF NOT EXISTS ${T('verification_facts')} (
    id SERIAL PRIMARY KEY,
    priest_id INTEGER NOT NULL REFERENCES ${T('priests')}(id),
    fact_type TEXT NOT NULL CHECK (fact_type IN ('identity', 'life_status', 'assignment_current', 'assignment_historical', 'affiliation')),
    claim TEXT NOT NULL,
    source_name TEXT NOT NULL,
    source_url TEXT,
    source_date DATE,
    verified_at DATE NOT NULL,
    evidence_class TEXT NOT NULL CHECK (evidence_class IN ('diocesan_announcement', 'diocesan_directory', 'parish_staff_page', 'diocesan_newspaper_list', 'jubilarian_list', 'birthday_list', 'prayer_calendar', 'obituary', 'directory_2017', 'sweep_other', 'legacy_unspecified')),
    what_it_proves TEXT NOT NULL,
    process TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'superseded', 'withdrawn')),
    previous_value TEXT,
    correction_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS verification_facts_priest_idx ON ${T('verification_facts')} (priest_id, status)`);
  await q(`ALTER TABLE ${T('priests')} ADD COLUMN IF NOT EXISTS vf_life_verified BOOLEAN NOT NULL DEFAULT FALSE`);
  await q(`ALTER TABLE ${T('priests')} ADD COLUMN IF NOT EXISTS vf_assignment_current BOOLEAN NOT NULL DEFAULT FALSE`);
  await q(`DELETE FROM ${T('verification_facts')} WHERE process=$1`, [PROCESS]);
  const cols = ['priest_id', 'fact_type', 'claim', 'source_name', 'source_url', 'source_date', 'verified_at', 'evidence_class', 'what_it_proves', 'process', 'status', 'previous_value', 'correction_note'];
  const B = 200;
  for (let i = 0; i < all.length; i += B) {
    const batch = all.slice(i, i + B);
    const params = []; const tuples = [];
    batch.forEach((f, j) => { const off = j * cols.length; tuples.push(`(${cols.map((_, k) => '$' + (off + k + 1)).join(',')})`); cols.forEach((c) => params.push(f[c] === undefined ? null : f[c])); });
    await q(`INSERT INTO ${T('verification_facts')} (${cols.join(',')}) VALUES ${tuples.join(',')}`, params);
    if (i % 5000 === 0) console.log('inserted', Math.min(i + B, all.length), '/', all.length);
  }
  await q(`UPDATE ${T('priests')} p SET
    vf_life_verified = EXISTS (SELECT 1 FROM ${T('verification_facts')} f WHERE f.priest_id = p.id AND f.fact_type='life_status' AND f.status='current' AND f.evidence_class <> 'directory_2017'),
    vf_assignment_current = EXISTS (SELECT 1 FROM ${T('verification_facts')} f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current')`);
  const cache = await q(`SELECT COUNT(*) FILTER (WHERE vf_assignment_current)::int AS ac, COUNT(*) FILTER (WHERE vf_life_verified)::int AS lv FROM ${T('priests')}`);
  console.log('derived cache:', cache[0]);
  const aak = await q(`SELECT fact_type, evidence_class, claim, previous_value FROM ${T('verification_facts')} WHERE priest_id=1 ORDER BY id`);
  console.log('Aakula id=1 facts:', JSON.stringify(aak, null, 1));
})().catch((e) => { console.error('backfill failed:', e); process.exit(1); });
