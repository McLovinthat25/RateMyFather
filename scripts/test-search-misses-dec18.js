'use strict';
// Search-miss follow-through Dec 18, 2026: the top zero-result terms
// (30265, alabama, minnesota, hebda, land o lakes fl, a toby, erie)
// were rechecked live. Alabama/Minnesota/Erie/Land O Lakes already
// return current US parish priests and Hebda returns his labelled
// bishop listing below the primary list; the live dead ends were ZIP
// prefixes missing from lib/regions.js (30265 and every other real
// ZIP in an unmapped assigned prefix), filler-word queries
// ("priests in Alabama"), a bare capital state code ("AL"), and a
// suggestion dropdown that offered nothing for a state or ZIP.
// Pure-function and source assertions only, no network, no DB.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const R = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(R, 'server.js'), 'utf8');
const { areaForZip, ZIP_PREFIX_AREAS } = require(path.join(R, 'lib/regions'));
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };

// --- ZIP prefix completion ---
// The exact miss term and the other assigned prefixes that dead-ended.
for (const [zip, city, state] of [
  ['30265', 'Atlanta', 'GA'], // top zero-result term (Newnan, GA)
  ['35126', 'Birmingham', 'AL'], // Gardendale, Birmingham suburb
  ['51301', 'Cincinnati', 'OH'],
  ['51601', 'Hempstead', 'NY'],
  ['51801', 'Albany', 'NY'],
  ['54001', 'Roanoke', 'VA'],
  ['56101', 'West Palm Beach', 'FL'],
  ['70701', 'Santa Rosa', 'CA'],
  ['71701', 'Lancaster', 'PA'],
  ['71801', 'Bronx', 'NY'],
  ['73201', 'New Brunswick', 'NJ'],
  ['84501', 'Poughkeepsie', 'NY'],
  ['85801', 'San Diego', 'CA'],
  ['86501', 'Knoxville', 'TN'],
  ['91901', 'Raleigh', 'NC'],
  ['92901', 'Brooklyn', 'NY'],
  ['97101', 'Portland', 'OR'],
  ['16501', 'Erie', 'PA'], // pre-existing mapping untouched
  ['34638', 'Spring Hill', 'FL'], // Land O Lakes ZIP, pre-existing
]) {
  const a = areaForZip(zip);
  ok(a && a.city === city && a.state === state, `${zip} -> ${city}, ${state} (got ${JSON.stringify(a)})`);
}
// Unassigned, military, and area-code lookalike prefixes stay unmapped:
// the UI says so plainly instead of guessing an area.
for (const zip of ['00001', '09001', '40701', '41201', '41401', '51201', '71301', '96201']) {
  ok(areaForZip(zip) === null, `${zip} stays unmapped`);
}
ok(Object.keys(ZIP_PREFIX_AREAS).length >= 890, 'prefix table completed, not sampled');
for (const [prefix, a] of Object.entries(ZIP_PREFIX_AREAS)) {
  ok(/^\d{3}$/.test(prefix) && a.city && /^[A-Z]{2}$/.test(a.state), `prefix ${prefix} well-formed`);
}

// --- Browse: bare capital state code + filler words ---
ok(server.includes("rawWords.length === 1 && /^[A-Z]{2}$/.test(rawWords[0])"),
  'bare capital state code resolves to the state filter');
ok(server.includes("const FILLER = new Set(['priest', 'priests', 'father', 'fathers', 'fr', 'reverend', 'rev',"),
  'filler words stripped before word matching');
ok(server.includes('kept.length || state || /^\\d{5}$/.test(zip)'),
  'filler stripping only when something searchable remains');
// The secondary name lookup still sees the query as typed, so a man
// named Al / Father Church stays findable in the labelled section.
ok(server.includes('const secondaryRawWords = [...rawWords];'),
  'secondary lookup keeps typed words');
ok(server.indexOf('const secondaryRawWords') < server.indexOf('const FILLER'),
  'secondary capture precedes filler stripping');

// --- Suggest: state and ZIP places ---
ok(server.includes('const zipArea = zipHit ? areaForZip(zipHit) : null;'),
  'suggest resolves a typed ZIP to its area');
ok(server.includes('label: `${STATE_NAMES[code]} (state)`'),
  'suggest offers the state place');
ok(server.includes('label: `${zipArea.city}, ${zipArea.state} area (ZIP ${zipHit})`'),
  'suggest offers the ZIP area place');
ok(server.includes('const priestRows = !words.length ? [] :'),
  'ZIP-only suggest skips the empty word query');
// Place counts use the primary population only, so the dropdown
// number matches the destination page and headline separation holds.
ok((server.match(/search suggest (state|zip) place failed/g) || []).length === 2,
  'state/ZIP place counts fail soft');
const suggestBlock = (server.split("app.get('/api/search/suggest'")[1] || '').slice(0, 9000);
ok(!suggestBlock.includes('assign=all'), 'suggest never mixes populations');

console.log(`search misses dec18: ${n} checks passed`);
