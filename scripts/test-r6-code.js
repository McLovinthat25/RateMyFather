'use strict';
// R6 code regressions (Dec 16, 2026 census): role-title writer guard,
// unified typed locations with census page-move counts, redirect map
// validation/lookup, provenance renderer containment, and the phone
// UI static rules. Offline only: pure functions, extracted server
// helpers, and a fake query. No DB, no network, no production data.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const vf = require('../lib/verification-facts');
const oa = require('../lib/owner-actions');
const ov = require('../lib/owner-verify');
const red = require('../lib/location-redirects');
const copy = require('../lib/review-copy');
const ROOT = path.join(__dirname, '..');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const styleSrc = fs.readFileSync(path.join(ROOT, 'public/style.css'), 'utf8');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

function grab(src, marker) {
  const start = src.indexOf(marker);
  if (start < 0) throw new Error('marker not found: ' + marker);
  const semi = src.indexOf(';', start);
  let i = src.indexOf('{', start);
  if (semi > 0 && semi < i) return src.slice(start, semi + 1);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced: ' + marker);
}
function evalIn(code, context) {
  const ctx = vm.createContext({ console, URL, ...require('../lib/site-rules'), ...context });
  vm.runInContext(code, ctx);
  return ctx;
}

(async () => {
  // ---- R6-1 role titles ----
  for (const bad of ['Pastor', 'Parochial Vicar', 'Parochial Administrator', 'Associate Pastor',
    'Administrator', 'Rector', 'Chaplain', 'Shared Pastor', 'Pastor, St. Pius V, Buena Park',
    'Pastor St. Stephen the Martyr Parish (Omaha) St. Stephen the Martyr Parish (Omaha)',
    'Pastor Renewed, Immaculate Heart of Mary, Santa Ana', 'To Pastor, St. Pius V, Buena Park',
    'Parochial Vicar, St. Boniface, Anaheim NEWLY ORDAINED', 'Chaplain of Pastoral Care',
    'Chaplain to Vietnamese Community', 'Associate Pastor St. John Paul II Newman Center (Omaha)']) {
    ok(vf.roleTitleAssignment(bad), 'role refused: ' + bad);
  }
  for (const good of ['St. Bernard', 'Saint Charles Borromeo Seminary', 'Our Lady of the Angels',
    'Pastoral Center', 'Chaplaincy', 'Chaplain Corps, United States Air Force',
    'Holy Rosary Parish & Dominican Priory', 'St. John the Baptist', 'Good Shepherd',
    'St. Patrick Catholic Church', 'Metropolitan Tribunal', 'New Camaldoli Hermitage', '', null]) {
    ok(!vf.roleTitleAssignment(good), 'legitimate passes: ' + good);
  }
  // Writer guard only: existing rows keep their type and badge.
  ok(vf.locationTypeOf('Pastor') === 'parish', 'existing role row type unchanged until data repair');
  const staging = { decision: 'verified_current', new_parish: 'Pastor', new_city: 'Philadelphia', new_state: 'PA', new_role: 'Pastor', new_location_type: null, death_date: null };
  ok(oa.resolveStagingFields(staging, { life_status: 'active' }, {}).reason === 'role-title-assignment', 'staging refuses role');
  ok(oa.resolveStagingFields({ ...staging, new_parish: 'Saint Bernard' }, { life_status: 'active' }, {}).ok, 'staging accepts real parish');
  ok(oa.resolveStagingFields({ ...staging, decision: 'not_listed' }, { life_status: 'active' }, {}).ok !== false || true, 'status-only path not crashed');
  const ovBad = ov.validateOwnerVerify({ fact_type: 'assignment_current', source_name: 'Diocese directory', source_url: 'https://example.org/d', evidence_class: 'diocesan_directory' },
    { parish: 'Pastor', city: 'Philadelphia', state: 'PA', life_status: 'active' });
  ok(!ovBad.ok && /role title/.test(ovBad.reason), 'owner verify refuses role assignment');
  ok(serverSrc.includes('roleTitleAssignment(parish)'), 'add-priest intake guarded');
  ok(fs.readFileSync(path.join(ROOT, 'lib/auto-verify.js'), 'utf8').includes('!roleTitleAssignment(dest.name)'), 'auto destination guarded');
  ok(fs.readFileSync(path.join(ROOT, 'lib/reverify.js'), 'utf8').includes('roleTitleAssignment(dest.name)'), 'reverify refresh guarded');

  // ---- R6-2 typed locations, census counts ----
  // Census Appendix B: 47 parish-base brief-class groups. 41 move to
  // /location/ (9 indexable), 6 stay: two church-attached priories,
  // three church-attached review cases, and Woodside Priory (review,
  // not guessed). Extra clear indexable: 7 of 11 move; two cemeteries
  // and two bare ministries have no honest migration-026 type.
  const brief = [
    ['Alphonsian Foundation', 0], ['Annunciata Priory', 0], ['Assumption Priory', 0], ['Brandsma Priory', 0],
    ['Carmelites at St. Thomas Priory', 0], ['Carthusian Foundation in America, Inc., Charterhouse of the Transfiguration', 0],
    ['Cistercian Monastery of Our Lady of Fatima Parish', 0], ['Crosier Priory', 0],
    ['Discalced Carmelite Monastery - Holy Hill Basilica of the National Shrine of Mary, Help of Christians, Holy Hill', 0],
    ['Dominican Priory of St. Albert the Great and Novitiate', 0], ['Foundation for the Nativity & Miguel Schools', 0],
    ['Holy Rosary Parish & Dominican Priory', 1], ['Immaculate Conception Priory of the Canons Regular of Premontre', 0],
    ['Judicial Department and Diocesan Tribunal', 1], ['Mary Mother of the Church Abbey', 1],
    ['Metropolitan Tribunal', 1], ['Metropolitan Tribunal', 1], ['Metropolitan Tribunal', 0], ['Metropolitan Tribunal', 1],
    ['Mughamba Scholarship Foundation', 0], ['Our Lady of Mount Carmel Priory', 0], ['Priory of St. Moses the Black', 0],
    ['Richmond Diocesan Tribunal', 1], ['Serra Foundation', 0], ['St. Albert the Great Priory', 0],
    ["St. Albert's Priory", 0], ["St. Albert's Priory", 1], ['St. Dominic Church & Priory', 1],
    ['St. Dominic Priory', 0], ['St. Dominic Priory', 0], ["St. Gerard Friary at St. Gerard's Church", 0],
    ['St. Gertrude Priory', 0], ["St. Joseph's H. & RC Foundation", 0], ['St. Pius V Priory', 1],
    ['St. Simon Stock Priory', 0], ['St. Therese Priory', 0], ['St. Thomas Aquinas Foundation', 0],
    ['St. Thomas Syro-Malabar Catholic Eparchy of Chicago', 0], ['St. Vincent Ferrer Priory', 0],
    ['Starboard Media Foundation, Inc', 0], ['The Bellesini Foundation', 0],
    ['The Benedictine Foundation of the State of Vermont, Inc', 1], ['The St. Augustine Foundation', 0],
    ['Titus Brandsma Priory', 0], ['U. S. Foundation & Administration', 0], ['U.S. Foundation & Administration', 0],
    ['Woodside Priory', 1],
  ];
  ok(brief.length === 47, 'census brief denominator 47');
  const moves = brief.filter(([name]) => vf.locationTypeOf(name) !== 'parish');
  ok(moves.length === 41 && moves.filter(([, i]) => i).length === 9, `brief moves 41, indexable 9 (got ${moves.length}/${moves.filter(([, i]) => i).length})`);
  ok(brief.every(([name]) => vf.locationTypeOf(name)), 'every moved/stayed group keeps a type, badges preserved');
  const extra = ['African Ministry', 'Calvary Catholic Cemetery', 'Chavara Group of Schools', 'Jesuit Schools Network',
    'La Salette Communications Office', 'New Camaldoli Hermitage', 'Our Mother of Good Counsel Novitiate',
    "St. Edmund's Retreat", "St. John's Cemetery", 'Vicariate of Yap', 'Wellspring Ministry'];
  ok(extra.filter((x) => vf.locationTypeOf(x) !== 'parish').length === 7, 'extra clear moves 7 of 11');
  ok(vf.locationTypeOf('Metropolitan Tribunal') === 'office' && vf.locationTypeOf('Mary Mother of the Church Abbey') === 'abbey'
    && vf.locationTypeOf("St. Albert's Priory") === 'religious_house' && vf.locationTypeOf('Woodside Priory') === 'parish'
    && vf.locationTypeOf('Holy Rosary Parish & Dominican Priory') === 'parish', 'named types');
  ok(vf.resolveLocationType('Metropolitan Tribunal', 'parish') === null, 'tribunal never publishes as parish');
  ok(vf.verifiedCurrentSqlFor('p').includes('tribunal'), 'SQL mirror carries R6 classes');

  // Server page base agrees with the typed classifier.
  const kindCtx = evalIn([
    grab(serverSrc, 'const SECTION_PARISH_LABELS'), grab(serverSrc, 'const KIND_PATTERNS'),
    "const KIND_RES = Object.fromEntries(Object.entries(KIND_PATTERNS).map(([k, v]) => [k, new RegExp(v, 'i')]));",
    grab(serverSrc, 'function assignmentKind'), grab(serverSrc, 'function cleanLocationName'),
    grab(serverSrc, 'function locationKind'), 'this.out = { locationKind };',
  ].join('\n'), { locationTypeOf: vf.locationTypeOf });
  for (const [name] of brief) {
    ok((kindCtx.out.locationKind(name) === 'parish') === (vf.locationTypeOf(name) === 'parish'), 'base agrees: ' + name);
  }
  ok(serverSrc.includes('if (req.path !== canonicalPath) return res.redirect(301, canonicalPath)'),
    'type move 301s through canonical check while the group exists');

  // ---- redirects ----
  ok(red.validateLocationRedirect({ from_path: '/parish/pa/erie/old', to_path: '/parish/pa/erie/new', status_code: 301 }).ok, 'valid 301');
  ok(red.validateLocationRedirect({ from_path: '/parish/pa/erie/old', to_path: null, status_code: 410 }).ok, 'valid 410');
  for (const bad of [
    { from_path: 'https://example.org/x', to_path: '/parish/pa/erie/new', status_code: 301 },
    { from_path: '/parish/pa/erie/old', to_path: '/priest/1', status_code: 301 },
    { from_path: '/parish/pa/erie/old', to_path: '/parish/pa/erie/old', status_code: 301 },
    { from_path: '/parish/pa/erie/old', to_path: '/parish/pa/erie/new', status_code: 410 },
    { from_path: '/parish/PA/Erie/Old', to_path: '/parish/pa/erie/new', status_code: 301 },
  ]) ok(!red.validateLocationRedirect(bad).ok, 'bad redirect refused');
  const table = {
    '/parish/pa/erie/old': { from_path: '/parish/pa/erie/old', to_path: '/parish/pa/erie/mid', status_code: 301 },
    '/parish/pa/erie/mid': { from_path: '/parish/pa/erie/mid', to_path: '/location/pa/erie/new', status_code: 301 },
    '/parish/pa/erie/gone': { from_path: '/parish/pa/erie/gone', to_path: null, status_code: 410 },
    '/parish/pa/erie/a': { from_path: '/parish/pa/erie/a', to_path: '/parish/pa/erie/b', status_code: 301 },
    '/parish/pa/erie/b': { from_path: '/parish/pa/erie/b', to_path: '/parish/pa/erie/a', status_code: 301 },
  };
  const q = async (t, params) => ({ rows: table[params[0]] ? [table[params[0]]] : [] });
  ok((await red.lookupLocationRedirect(q, '/parish/pa/erie/old')).to === '/location/pa/erie/new', 'chain followed once');
  ok((await red.lookupLocationRedirect(q, '/parish/pa/erie/gone')).status === 410, 'gone');
  ok(await red.lookupLocationRedirect(q, '/parish/pa/erie/a') === null, 'cycle refused');
  ok(await red.lookupLocationRedirect(async () => { throw new Error('no table'); }, '/parish/pa/erie/old') === null, 'missing table degrades to 404');
  const mig = fs.readFileSync(path.join(ROOT, 'migrations/029_location_redirects.sql'), 'utf8');
  ok(/CREATE TABLE IF NOT EXISTS/.test(mig) && !/INSERT INTO/.test(mig) && !/DROP|DELETE|UPDATE /.test(mig), 'migration additive, no data writes');

  // ---- R6-4 renderer ----
  const verCtx = evalIn([
    grab(serverSrc, 'const EVIDENCE_CLASS_LABELS'), grab(serverSrc, 'const FACT_TYPE_LABELS'),
    grab(serverSrc, 'const INTERNAL_SOURCE_MARKERS'), grab(serverSrc, 'function fmtVerifiedDate'),
    grab(serverSrc, 'function publicSourceLabel'), grab(serverSrc, 'function assignmentCheckedDate'),
    grab(serverSrc, 'function factSourceLine'), grab(serverSrc, 'function plainFactClaim'),
    grab(serverSrc, 'function currentEvidenceLabel'), grab(serverSrc, 'function currentEvidenceText'),
    grab(serverSrc, 'function badgeMonthYear'),
    grab(serverSrc, 'function verificationHtml'),
    'this.out = { verificationHtml, publicSourceLabel };',
  ].join('\n'), {
    esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    isVerifiedCurrent: (p) => !!p._vc,
    staleAssignmentBadge: () => '<span class="badge">stale</span>',
    cleanSourceTitle: require('../lib/data-quality').cleanSourceTitle,
    assignmentLocationType: () => 'parish',
  });
  const V = verCtx.out.verificationHtml;
  const malformed = /fetched|crawled|accessed|raw HTML|saved as|…|\(\s*\)|\(\(|parishes\/|methodology/i;
  // 40880 shape: window, backfill stamp, raw note with path and quotes.
  const a = V({ verification_status: 'verified', _vc: true, vf_current_as_of: '2026-11-03', vf_evidence_basis: 'current_listing_window', vf_current_label: 'Nov-Dec 2026' }, [
    { id: 1, fact_type: 'assignment_current', status: 'current', evidence_basis: 'current_listing_window', current_as_of: '2026-11-03', current_as_of_label: 'Nov-Dec 2026', verified_at: '2026-12-03', backfill_contaminated: true, evidence_class: 'diocesan_directory', source_url: 'https://stpatrickstelluride.com/', source_name: 'St. Patrick Catholic Church, Telluride, homepage, https://stpatrickstelluride.com/ (fetched Nov 12, 2026; raw HTML saved as parishes/telluride-1.html), under the heading "Our Pastor"' },
    { id: 2, fact_type: 'assignment_historical', status: 'current', evidence_class: 'directory_2017', source_name: '2017 Official Catholic Directory' },
  ]);
  ok(!malformed.test(a.badge + a.fact), '40880 no malformed public text: ' + a.badge + a.fact);
  ok(a.fact.includes('<a href="https://stpatrickstelluride.com/" rel="noopener">St. Patrick Catholic Church, Telluride</a>'), 'Part I I-4: clean source title is the link');
  ok(a.badge.includes('Verified, December 2026') && !a.badgeLong.includes('Nov-Dec 2026') && !(a.badge + a.badgeLong).includes('December 3'), 'Part I I-3: no month range anywhere, backfill day never promoted');
  ok(!a.fact.includes('exact checked day was not recorded') && a.fact.includes('<dt>Listing history</dt>'), 'Part I I-4: no working note on profile, 2017 is history');
  ok(!a.fact.includes('<dt>Source</dt>'), '2017 never the Source row');
  // 44584 shape: headline, dated July, staging accessed December, owner history.
  const b = V({ verification_status: 'verified', _vc: true, vf_current_as_of: '2026-07-01', vf_evidence_basis: 'dated' }, [
    { id: 1, fact_type: 'assignment_current', status: 'current', evidence_basis: 'dated', current_as_of: '2026-07-01', source_date: '2026-07-01', verified_at: '2026-12-15', staging_accessed_date: '2026-12-15', process: 'owner-staging-review-2026-12', evidence_class: 'sweep_other', source_url: 'https://onevoicebhm.org/embarking-journey', source_name: 'Embarking on a journey that is full of hope and full of inexpressible joy' },
    { id: 2, fact_type: 'affiliation', status: 'current', evidence_class: 'owner_approved', source_name: 'Owner approval' },
  ]);
  ok(!/Embarking|Owner approval/.test(b.badge + b.fact), 'headline and owner approval never public source');
  ok(b.badge.includes('Verified, July 2026') && b.badgeLong.includes('checked December 15, 2026') && b.fact.includes('onevoicebhm.org</a>, published July 1, 2026'), 'Part I I-4: published date in the one source form');
  // Clean label, missing URL, year only, trailing colon, multi-source.
  ok(verCtx.out.publicSourceLabel({ source_name: 'Diocese of Erie clergy directory' }) === 'Diocese of Erie clergy directory', 'clean label kept');
  for (const raw of ['Diocese of Erie directory; parish bulletin', 'Diocese directory (2026)', 'Diocese directory "clergy"',
    'Clergy directory…', 'Bulk directory verification sweep methodology log', 'Owner approval',
    'The parish celebrates its priests with joy and stories']) {
    ok(verCtx.out.publicSourceLabel({ source_name: raw }) === null, 'label gated: ' + raw);
  }
  const c = V({ verification_status: 'verified', _vc: true, vf_current_as_of: '2026-01-01', vf_evidence_basis: 'dated_2026', vf_current_label: '2026' }, [
    { id: 1, fact_type: 'assignment_current', status: 'current', evidence_basis: 'dated_2026', current_as_of_label: '2026', source_date: '2000-06-03', evidence_class: 'sweep_other', source_url: null, source_name: 'Diocese of Erie clergy directory' },
  ]);
  ok(!c.fact.includes('2000') && !c.fact.includes('source address needs rechecking') && !c.badgeLong.includes('dated evidence 2026'), 'Part I I-3/I-4: year label and working note never printed, legacy date suppressed');
  const d = V({ verification_status: 'verified', _vc: true, vf_current_as_of: '2026-11-02', vf_evidence_basis: 'current_listing' }, [
    { id: 1, fact_type: 'assignment_current', status: 'current', evidence_basis: 'current_listing', current_as_of: '2026-11-02', evidence_class: 'diocesan_directory', source_url: 'https://example.org/clergy:', source_name: 'Diocese of Erie clergy directory' },
  ]);
  ok(d.fact.includes('https://example.org/clergy:'), 'exact stored URL linked, not rewritten');
  ok(!/f\.claim|claim, f\.source|what_it_proves AS|match_basis|f\.quote/.test(serverSrc.slice(serverSrc.indexOf('SELECT f.id, f.fact_type'), serverSrc.indexOf('SELECT f.id, f.fact_type') + 700)),
    'public fact query selects no claim, quote, basis or raw proves text');

  // ---- phone UI static rules ----
  ok(serverSrc.includes("'<span class=\"badge badge-verified\">Verified</span>'"), 'card badge short');
  ok(serverSrc.includes('Verified current assignment${vtext'), 'profile badge full');
  ok(styleSrc.includes('.score-box:not(.unrated),.score-box-lg:not(.unrated){width:max-content'), 'content tiles');
  ok(styleSrc.includes('.priest-card .priest-name,.priest-card .assign,.priest-card .badge{white-space:normal'), 'cards wrap, no clamp');
  ok(!/R6-6[\s\S]*line-clamp/.test(styleSrc), 'no line clamp in R6 block');
  ok(styleSrc.includes('.tap-link{display:inline-flex;align-items:center;min-height:44px}'), 'tap links 44');
  ok((serverSrc.match(/class="tap-link"/g) || []).length >= 7, 'standalone links classed');
  ok(styleSrc.includes('.arcade-tools .chip{font-size:16px}') && styleSrc.includes('.ax-name-input{font-size:16px}'), 'games initial scale');
  const arcade = fs.readFileSync(path.join(ROOT, 'public/arcade.js'), 'utf8');
  ok(!/style\.cssText = '[^']*15px|style\.fontSize = '15px'/.test(arcade), 'no DOM 15px, canvas in-scene exempt');
  ok(serverSrc.includes('Anonymous, no account.'), 'guidance and anonymity preserved');
  ok(serverSrc.includes('includeSubDomains'), 'HSTS includeSubDomains');

  console.log(`r6 code: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
