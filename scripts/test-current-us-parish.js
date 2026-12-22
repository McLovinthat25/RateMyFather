'use strict';
// Current US parish separation (Dec 16, 2026), offline. The DB parity
// (SQL primary == JS coverage, row for row) is a read-only live check,
// recorded in the implementation log; this suite pins the predicate
// structure, the classification precedence, and the surface wiring so
// a refactor cannot quietly re-mix the populations.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const vf = require('../lib/verification-facts');
const { browseSurnameSql } = require('../lib/site-rules');
let failures = 0;
function ok(cond, label) { if (!cond) { failures += 1; console.error('FAIL', label); } }
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const suggestJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'suggest.js'), 'utf8');
const coverage = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'coverage-counts.js'), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error('missing function ' + name);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (!depth) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced ' + name);
}

// --- predicate structure ---
const sqlP = vf.currentUsParishSqlFor('p');
const sqlBare = vf.currentUsParishSqlFor('');
ok(sqlP.includes(vf.verifiedCurrentSqlFor('p')), 'primary contains verified-current predicate');
ok(sqlBare.includes(vf.verifiedCurrentSqlFor('')), 'bare primary contains bare verified-current');
for (const st of vf.US_COVERAGE_STATES) ok(sqlP.includes(`'${st}'`), 'primary state set includes ' + st);
ok(sqlP.includes("upper(btrim(COALESCE(p.state, '')))"), 'primary state normalised as coverage JS');
ok(sqlP.includes("p.assignment_location_type = 'parish'"), 'explicit parish type counts');
ok(sqlP.includes("(p.assignment_location_type IS NULL OR p.assignment_location_type = '')"),
  'derived type only when stored type is empty (explicit wins, coverage rule)');
const derived = vf.derivedParishTypeSql('p.parish');
for (const frag of ['woodside priory', 'tribunal', 'archabbey', 'monastery', 'priory', 'seminary',
  'house of formation', 'Retired', 'Leave of Absence']) {
  ok(derived.toLowerCase().includes(frag.toLowerCase()), 'derived parish SQL mirrors branch: ' + frag);
}
ok(!derived.includes('listingKind'), 'derived parish SQL is not listingKindSql');
// locationTypeOf cases the SQL mirror must agree with (parity is the
// live read; these pin the JS side of each branch).
const typeCases = [
  ['St. Mary Church', 'parish'], ['Holy Rosary Parish & Dominican Priory', 'parish'],
  ['Woodside Priory', 'parish'], ['Pastor', 'parish'],
  ['Mary Mother of the Church Abbey', 'abbey'], ['St. Meinrad Archabbey', 'abbey'],
  ['Monastery of the Holy Spirit', 'monastery'], ["St. Albert's Priory", 'religious_house'],
  ['Metropolitan Tribunal', 'office'], ['Diocese of Phoenix', 'office'],
  ['St. Charles Borromeo Seminary', 'seminary'], ['Mercy Hospital', 'healthcare'],
  ['St. Mary Schools', 'education'], ['Diocese of Little Rock House of Formation', 'religious_house'],
  ['Retired', null], ['Legionaries of Christ', null], ['', null],
];
for (const [name, want] of typeCases) ok(vf.locationTypeOf(name) === want, `locationTypeOf ${name} = ${want}`);

// --- JS twin + classification precedence ---
const today = new Date().toISOString().slice(0, 10);
const vcRow = (over) => ({ vc: true, status: 'approved', life_status: 'active', parish: 'St. Mary Church', state: 'PA', assignment_location_type: null, ...over });
ok(vf.isCurrentUsParishRow(vcRow({})), 'main row is primary');
ok(vf.isCurrentUsParishRow(vcRow({ state: ' pr ' })), 'territory counts in US primary');
ok(!vf.isCurrentUsParishRow(vcRow({ assignment_location_type: 'office' })), 'explicit non-parish wins over church name');
ok(!vf.isCurrentUsParishRow(vcRow({ assignment_location_type: 'junk' })), 'explicit junk type is not parish (coverage rule)');
ok(vf.isCurrentUsParishRow(vcRow({ assignment_location_type: '', parish: 'St. Mary Church' })), 'empty type derives from name');
ok(!vf.isCurrentUsParishRow(vcRow({ vc: false })), 'not verified-current is not primary');
ok(!vf.isCurrentUsParishRow(vcRow({ state: 'IT' })), 'outside US is not primary');
ok(!vf.isCurrentUsParishRow(vcRow({ state: '' })), 'missing state is not primary');
ok(vf.isCurrentUsParishRow({ life_status: 'active', verification_status: 'verified', parish: 'St. Mary Church', state: 'PA', vf_assignment_current: true, vf_current_as_of: today }),
  'JS twin computes verified-current from fields');
ok(!vf.isCurrentUsParishRow({ life_status: 'retired', verification_status: 'verified', parish: 'St. Mary Church', state: 'PA', vf_assignment_current: true, vf_current_as_of: today }),
  'retired is never primary');

const fixtures = [
  [vcRow({}), 'main_verified_current_us_parish'],
  [vcRow({ assignment_location_type: 'seminary' }), 'verified_current_us_non_parish'],
  [vcRow({ state: 'IT' }), 'verified_current_outside_us'],
  [vcRow({ state: null }), 'verified_current_missing_state'],
  [{ vc: false, life_status: 'retired', state: 'PA' }, 'non_active_historical'],
  [{ vc: false, life_status: 'removed', state: 'PA' }, 'non_active_historical'],
  [{ vc: false, life_status: 'active', state: 'IT' }, 'outside_us_remaining'],
  [{ vc: false, life_status: '', state: '' }, 'missing_state_remaining'],
  [{ vc: false, life_status: 'unknown', state: 'PA' }, 'unverified_stale_unknown_us_remaining'],
  // Precedence: verified-current beats life, non-active beats place.
  [{ vc: false, life_status: 'deceased', state: '' }, 'non_active_historical'],
];
for (const [row, want] of fixtures) ok(vf.classifyPopulationRow(row) === want, `cell ${want}`);
const pop = vf.populationCells(fixtures.map(([r]) => r));
ok(pop.sum === fixtures.length && pop.total === fixtures.length, 'cells sum to rows handed in');
ok(pop.cells.length === 8 && pop.cells[0].key === 'main_verified_current_us_parish', 'main cell first, eight cells');
ok(new Set(pop.cells.map((c) => c.label)).size === 8, 'cell labels distinct');
ok(vf.US_PARISH_DENOMINATOR.count === 19471 && /19,471/.test(vf.US_PARISH_DENOMINATOR.label), 'named denominator');

// --- secondary lookup: own SQL, name only, gone suppressed ---
const lookupSrc = extractFn(server, 'secondaryNameLookupQuery');
ok(!lookupSrc.includes('ACTIVE_WHERE'), 'secondary lookup inherits no browse population');
ok(!lookupSrc.includes("push('false')") && !/AND false\b/.test(lookupSrc), 'secondary lookup has no false gate');
ok(lookupSrc.includes('GONE_LIFE_SQL'), 'secondary lookup suppresses removed/opted-out/laicized');
ok(lookupSrc.includes('NOT (${CURRENT_US_PARISH_SQL})'), 'secondary lookup excludes primary');
ok(!lookupSrc.includes("searchNormField('city')") && !lookupSrc.includes("searchNormField('parish')"),
  'secondary lookup matches the name field only');
const ctx = {
  searchNormWord: (w) => w.replace(/[.,]/g, '').toLowerCase(),
  searchLikeEscape: (s) => s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_'),
  searchRegexEscape: (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  searchNormField: (c) => c,
  browseSurnameSql,
  GONE_LIFE_SQL: `'removed','opted_out','laicized'`,
  CURRENT_US_PARISH_SQL: 'PRIMARY_SQL',
};
vm.createContext(ctx);
vm.runInContext(lookupSrc + '\nthis.q = secondaryNameLookupQuery;', ctx);
const q1 = ctx.q(['John', 'Smith', 'Erie'], 10);
ok(q1 && q1.tokens.join(' ') === 'john smith erie', 'extra place word kept as a scored token, not a gate');
ok(q1.sql.includes('>= 2') && q1.sql.includes("NOT IN ('removed','opted_out','laicized')"), 'scored qualify + gone suppression in SQL');
const q2 = ctx.q(['Li'], 10);
ok(q2 && !q2.sql.includes('ILIKE $1)'), 'two-letter surname is exact-only, no substring');
ok(ctx.q(['the'], 10) === null, 'stopword-only query has no lookup');

// --- canReview: retired and deceased closed, unverified open ---
const reviewCtx = { INACTIVE_LIFE_SET: new Set(['deceased', 'retired', 'laicized', 'removed', 'opted_out', 'suspended', 'on_leave', 'bishop']) };
vm.createContext(reviewCtx);
vm.runInContext(extractFn(server, 'canReview') + '\nthis.canReview = canReview;', reviewCtx);
ok(reviewCtx.canReview({ life_status: 'retired' }) === false, 'retired ratings closed');
ok(reviewCtx.canReview({ life_status: 'deceased' }) === false, 'deceased ratings closed');
ok(reviewCtx.canReview({ life_status: 'active' }) === true, 'active ratings open');
ok(reviewCtx.canReview({ life_status: null }) === true, 'unverified ratings stay open, labelled');

// --- population labels ---
const labelCtx = {
  isCurrentUsParish: (p) => !!p.primary,
  isVerifiedCurrent: (p) => !!p.vc,
  publicLifeLabel: (v) => String(v).replace(/_/g, ' '),
  staleAssignmentBadge: () => '',
  esc: (s) => s,
};
vm.createContext(labelCtx);
vm.runInContext(extractFn(server, 'nonActiveLife') + extractFn(server, 'secondaryPopulationLabel')
  + extractFn(server, 'populationBadge')
  + '\nthis.label = secondaryPopulationLabel; this.badge = populationBadge;', labelCtx);
ok(labelCtx.label({ primary: true, vc: true }) === 'Current US parish priest', 'primary label');
ok(/outside the current US parish directory/.test(labelCtx.label({ vc: true })), 'verified non-primary never called unverified');
ok(/Retired/.test(labelCtx.label({ life_status: 'retired' })), 'retired label');
ok(/Deceased/.test(labelCtx.label({ life_status: 'deceased' })), 'deceased label (findable, labelled)');
ok(labelCtx.label({ user_added: true }) === 'Not yet verified', 'unverified user-added labelled');
ok(labelCtx.badge({ user_added: true }).includes('Not yet verified'), 'unverified user-added badged');

// --- surface wiring ---
ok(server.includes("const assignParam = assignExplicit || (secondaryImplied ? 'listing' : 'current');"),
  'browse defaults primary, text/category/rated included');
ok(!server.includes("? 'all' : 'current'"), 'old search-drops-to-all default gone');
ok(server.includes('Other and historical listings matching this name'), 'secondary section labelled');
ok(server.includes('secondaryShown = secondary.rows.filter'), 'secondary deduped against main cards');
ok(server.includes('secondary.total === 0'), 'search miss only when main and secondary are both zero');
ok(server.includes('otherPriests'), 'autocomplete secondary group');
ok(suggestJs.includes('Current US parish priests') && suggestJs.includes('Other and historical listings'),
  'autocomplete groups labelled');
ok((server.match(/CURRENT_US_PARISH_SQL_P/g) || []).length >= 6, 'primary predicate across rankings/landing/home');
ok(server.includes('const INDEXABLE_PROFILE_SQL = `((${CURRENT_US_PARISH_SQL_P}) OR EXISTS'),
  'sitemap profiles: primary plus rated-secondary exception');
ok(server.includes('const profileNoindex = !(st && st.n > 0) && !isCurrentUsParish(p);'),
  'profile noindex matches sitemap rule');
ok(server.includes('populationCells(popRows)'), 'About/owner use shared cells helper');
ok(!server.includes('data-cell='), 'About succinct: no population cells table (Dec 22)');
ok(coverage.includes('populationCells(rows)') && coverage.includes('sqlPrimary !== cov.usParish'),
  'coverage-counts emits cells and asserts SQL/JS parity');
ok(server.includes('new reviews are closed') && !server.includes('Retired priests\n// stay ratable'),
  'retired-closed copy updated');

if (failures) { console.error(`test-current-us-parish: ${failures} failure(s)`); process.exit(1); }
console.log('test-current-us-parish: ok');
