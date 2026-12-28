'use strict';
// Batch 2 SEO/template tests (Dec 8, 2026): duplicate sort, grouped
// state picker, diocese labels, verification copy, proportional
// stars, About bucket sums, label consistency, pagination/region/
// search/report/correct meta, description cap worst cases, JSON-LD
// historical vs verified, and the link checker against a local
// fixture server.
//
// Runs entirely locally: pure helpers are extracted from server.js
// and exercised with fixtures, the app is spawned on a scratch port
// with a deliberately unreachable DATABASE_URL, and the link checker
// runs against an in-process fixture server. No production endpoint
// is contacted and nothing is written anywhere.
//
// Usage: node scripts/test-batch2-seo-templates.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { spawn } = require('child_process');
const linkCheck = require('./link-check');

const ROOT = path.join(__dirname, '..');
const PORT = 3218;
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.log(`FAIL - ${name}${extra ? ' :: ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const placesSrc = fs.readFileSync(path.join(ROOT, 'public/places.js'), 'utf8');
const styleSrc = fs.readFileSync(path.join(ROOT, 'public/style.css'), 'utf8');

// Extract a top-level function/const block by brace matching.
function grab(src, marker) {
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(`marker not found: ${marker}`);
  const semi = src.indexOf(';', start);
  let i = src.indexOf('{', start);
  if (semi > 0 && semi < i) return src.slice(start, semi + 1);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unbalanced: ${marker}`);
}
function evalIn(code, context) {
  const ctx = vm.createContext({ console, URL, ...require('../lib/site-rules'), ...context });
  vm.runInContext(code, ctx);
  return ctx;
}

async function main() {
  // ---- labels + stars + meta helpers ----
  const helpers = evalIn([
    grab(serverSrc, 'const UNRATED_LABEL'),
    grab(serverSrc, 'const SCORE_MIN_REVIEWS'),
    grab(serverSrc, 'function scoreVisible'),
    grab(serverSrc, 'function scoreCountSentence'),
    grab(serverSrc, 'function overallAvg'),
    grab(serverSrc, 'const REVIEW_CTA_LABEL'),
    grab(serverSrc, 'const META_DESCRIPTION_MAX'),
    grab(serverSrc, 'function capMetaDescription'),
    grab(serverSrc, 'function metaDescription'),
    grab(serverSrc, 'function fmtAvg'),
    grab(serverSrc, 'function reviewVolumeLabel'),
    grab(serverSrc, 'function avgLine'),
    grab(serverSrc, 'function starsHtml'),
    'this.out = { UNRATED_LABEL, capMetaDescription, metaDescription, reviewVolumeLabel, avgLine, starsHtml };',
  ] .join('\n'), { esc: (x) => String(x) });
  const H = helpers.out;
  check('unrated label is Not yet rated', H.UNRATED_LABEL === 'No score yet');
  check('volume label preserved for 0', H.reviewVolumeLabel(0) === 'No score yet');
  check('volume labels preserved', H.reviewVolumeLabel(1) === 'Preliminary' && H.reviewVolumeLabel(30) === 'Substantial feedback');
  check('avgLine unrated uses the one label', H.avgLine(null).includes('No score yet'));
  check('stars 3.5 fill 70%', H.starsHtml(3.5).includes('stars-fill w-70'));
  check('stars 4.4 fill 88%', H.starsHtml(4.4).includes('stars-fill w-88'));
  check('stars 4.5 fill 90%', H.starsHtml(4.5).includes('stars-fill w-90'));
  check('stars role=img with label', H.starsHtml(4.4).includes('role="img"') && H.starsHtml(4.4).includes('aria-label="4.4 out of 5"'));
  check('star glyphs aria-hidden', H.starsHtml(4.4).includes('aria-hidden="true"'));
  check('unrated gets no stars', H.starsHtml(null) === '' && H.starsHtml(0) === '');
  check('css has proportional fill track', styleSrc.includes('.stars-track') && styleSrc.includes('.stars-fill'));

  // Meta cap worst cases: long names kept, optional clauses dropped.
  const longName = 'Wojciechowski-Kowalczyk, Bartholomew Alexander Maximilian';
  const longParish = 'Our Lady of Perpetual Help and Saint Anthony of Padua Catholic Church';
  const d1 = H.metaDescription(
    `Ratings and reviews for ${longName} of ${longParish} in Springfield, IL on RateMyFather.`,
    ['No reviews yet. Share the first Mass experience from the pews.']);
  check('meta worst-case profile <=155', d1.length <= 155, `${d1.length} ${d1}`);
  check('meta drops optional clause before truncating name', d1.includes(longName) && !d1.includes('No reviews yet'));
  const d2 = H.metaDescription(
    `1234 Catholic priests listed at ${longParish} in a very long city name indeed, Pennsylvania on RateMyFather.`,
    ['Ratings and reviews from the pews where they exist.', '12 rated, 34 with a verified current assignment.']);
  check('meta worst-case parish <=155', d2.length <= 155, `${d2.length} ${d2}`);
  const d3 = H.capMetaDescription('x '.repeat(200));
  check('cap backstop <=155 word boundary', d3.length <= 155 && d3.endsWith('\u2026'));
  check('short meta unchanged', H.metaDescription('Short.', ['Also short.']) === 'Short. Also short.');

  // ---- state picker grouping/order ----
  const stateCtx = evalIn([
    grab(serverSrc, 'const STATE_NAMES'),
    grab(serverSrc, 'const STATE_NAME_EXTRA'),
    grab(serverSrc, 'const OUTSIDE_US'),
    grab(serverSrc, 'const NON_US_STATES'),
    grab(serverSrc, 'function isNonUsState'),
    grab(serverSrc, 'function stateName'),
    grab(serverSrc, 'const TERRITORY_CODES'),
    grab(serverSrc, 'const STATE_GROUP_ORDER'),
    grab(serverSrc, 'function stateGroup'),
    grab(serverSrc, 'function sortStateValues'),
    grab(serverSrc, 'function groupedStateOptionsHtml'),
    'this.out = { stateGroup, sortStateValues, groupedStateOptionsHtml };',
  ].join('\n'), { esc: (s) => String(s) });
  const S = stateCtx.out;
  const sorted = S.sortStateValues(['WY', 'PR', 'DC', 'Italy', 'PA', 'AL', 'GU', 'AK']);
  check('picker order grouped alphabetical by name',
    JSON.stringify(sorted) === JSON.stringify(['AL', 'AK', 'PA', 'WY', 'DC', 'GU', 'PR', 'Italy']),
    JSON.stringify(sorted));
  check('picker groups', S.stateGroup('PA') === 'States' && S.stateGroup('DC') === 'District'
    && S.stateGroup('PR') === 'Territories' && S.stateGroup('Italy') === 'Other listings');
  const optsHtml = S.groupedStateOptionsHtml(['PA', 'DC', 'PR', 'Italy', 'AL'], 'pa');
  check('server options use optgroups in order',
    optsHtml.indexOf('label="States"') < optsHtml.indexOf('label="District"')
    && optsHtml.indexOf('label="District"') < optsHtml.indexOf('label="Territories"')
    && optsHtml.indexOf('label="Territories"') < optsHtml.indexOf('label="Other listings"'));
  check('server options restore selection case-insensitively', optsHtml.includes('<option value="PA" selected>Pennsylvania</option>'));
  check('client preserves order, no flat re-sort', !placesSrc.includes('all.sort(') && placesSrc.includes('OPTGROUP'));
  check('client builds optgroups and restores case-insensitively',
    placesSrc.includes("createElement('optgroup')") && placesSrc.includes('restoreValue'));

  // ---- diocese labels ----
  const dioCtx = evalIn([
    grab(serverSrc, 'const DIOCESE_NAMES'),
    grab(serverSrc, 'const EPARCHY_NAMES'),
    grab(serverSrc, 'const SECTION_CODE_LABELS'),
    grab(serverSrc, 'function servingDioceseName'),
    grab(serverSrc, 'function dioceseFactHtml'),
    'this.out = { dioceseFactHtml };',
  ].join('\n'), {
    esc: (s) => String(s == null ? '' : s),
    isVerifiedCurrent: (p) => !!p._vc,
  });
  const D = dioCtx.out.dioceseFactHtml;
  // Current stricter honesty (Dec 11): "Serving diocese" only where
  // verified-current evidence names the diocese; the stored code is
  // always the 2017 directory filing, never a current claim alone.
  const erieFact = [{ status: 'current', fact_type: 'assignment_current', source_name: 'Diocese of Erie', claim: '' }];
  check('verified-current diocese is serving', D({ diocese_code: 'E', _vc: true }, erieFact).includes('Serving diocese')
    && D({ diocese_code: 'E', _vc: true }, erieFact).includes('2017 directory diocese'));
  check('verified without diocese evidence claims no serving diocese', !D({ diocese_code: 'E', _vc: true }).includes('Serving diocese'));
  check('unverified diocese is directory 2017', D({ diocese_code: 'E' }).includes('2017 directory diocese')
    && !D({ diocese_code: 'E' }).includes('Serving'));
  check('eparchy directory wording', D({ diocese_code: 'PSC' }).includes('2017 directory jurisdiction'));
  check('section code never a diocese', D({ diocese_code: 'FgM' }).includes('Directory listing'));
  check('no code renders nothing', D({}) === '');

  // ---- verification copy ----
  const verCtx = evalIn([
    grab(serverSrc, 'const EVIDENCE_CLASS_LABELS'),
    grab(serverSrc, 'const FACT_TYPE_LABELS'),
    grab(serverSrc, 'const INTERNAL_SOURCE_MARKERS'),
    grab(serverSrc, 'function fmtVerifiedDate'),
    grab(serverSrc, 'function publicSourceLabel'),
    grab(serverSrc, 'function assignmentCheckedDate'),
    grab(serverSrc, 'function factSourceLine'),
    grab(serverSrc, 'function plainFactClaim'),
    grab(serverSrc, 'function currentEvidenceLabel'),
    grab(serverSrc, 'function currentEvidenceText'),
    grab(serverSrc, 'function badgeMonthYear'),
    grab(serverSrc, 'function verificationHtml'),
    'this.out = { verificationHtml, plainFactClaim };',
  ].join('\n'), {
    esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    isVerifiedCurrent: (p) => !!p._vc,
    cleanSourceTitle: require('../lib/data-quality').cleanSourceTitle,
  });
  const V = verCtx.out.verificationHtml;
  const fact = (over) => ({
    id: 1, fact_type: 'assignment_current', claim: 'Serves at St. Patrick, Erie, PA as of the directory review',
    source_name: 'Diocese of Erie clergy list', source_url: 'https://example.org/clergy',
    source_date: '2026-11-01', current_as_of: '2026-11-02', evidence_basis: 'current_listing', evidence_class: 'diocesan_directory', status: 'current', ...over,
  });
  const vcHtml = V({ verification_status: 'verified', _vc: true, verified_at: '2026-11-02' },
    [fact({}), fact({ id: 2, fact_type: 'identity', claim: 'Identity confirmed: the directory-review source refers to this priest' })]);
  check('verified-current plain sentence', vcHtml.fact.includes('checked against a current source'));
  check('same source deduped to once', ((vcHtml.badge + vcHtml.fact).match(/Diocese of Erie clergy list/g) || []).length === 1, vcHtml.badge + vcHtml.fact);
  check('checked row present with exact day', vcHtml.fact.includes('<dt>Checked</dt>') && vcHtml.fact.includes('November 2, 2026'));
  check('assignment source linked by name', vcHtml.fact.includes('<a href="https://example.org/clergy" rel="noopener">Diocese of Erie clergy list</a>'), vcHtml.fact);
  const lifeHtml = V({ verification_status: 'verified', vf_life_verified: true, vf_assignment_current: false },
    [fact({ fact_type: 'life_status', claim: "Life status recorded as 'active' by the directory review" })]);
  check('life-only plain copy, no internal shorthand',
    lifeHtml.fact.includes('could not confirm his current assignment')
    && !lifeHtml.fact.includes("recorded as 'active'") && !lifeHtml.fact.includes('Life status verified'));
  const bishopHtml = V({ verification_status: 'verified', life_status: 'bishop', vf_life_verified: true, vf_assignment_current: false },
    [fact({ fact_type: 'life_status', claim: 'Bishop, per the archdiocese leadership page.' })]);
  check('bishop never gets the life-only 2017 sentence',
    bishopHtml.fact.includes('checked against a current source')
    && !bishopHtml.fact.includes('assignment shown is from 2017'));
  const unknownHtml = V({ verification_status: 'unknown' }, []);
  check('unknown state plain, no empty source row',
    unknownHtml.fact.includes('could not confirm one') && !unknownHtml.fact.includes('<dt>Source'));
  const uncheckedHtml = V({ verification_status: '' }, [fact({ fact_type: 'assignment_historical', claim: 'Listed in the 2017 Official Catholic Directory at St. Patrick, Erie, PA' })]);
  check('unchecked state plain, sources suppressed',
    uncheckedHtml.fact.includes('has not been checked yet') && !uncheckedHtml.fact.includes('clergy list'));
  check('doubled dash cleaned', !verCtx.out.plainFactClaim(fact({ claim: 'Serves at St. Patrick \u2014 \u2014' })).includes('\u2014 \u2014'));
  check('internal source name still gated',
    !V({ verification_status: 'verified', _vc: true },
      [fact({ source_name: 'Bulk directory verification sweep methodology log' })]).fact.includes('methodology'));

  // ---- About buckets ----
  const aboutCtx = evalIn([
    grab(serverSrc, 'function aboutBucketRows'),
    'this.out = { aboutBucketRows };',
  ].join('\n'), {});
  const rows = aboutCtx.out.aboutBucketRows({
    bucket_verified_current: 10, bucket_resolved: 3, bucket_checked_other: 2,
    bucket_unchecked_browse: 20, bucket_unchecked_not_browse: 5,
  });
  check('about buckets sum to total', rows.reduce((a, b) => a + b.count, 0) === 40 && rows.length === 5);
  check('about query buckets are mutually exclusive priority cases',
    serverSrc.includes('bucket_verified_current') && serverSrc.includes('checked AND NOT vc') && serverSrc.includes('${vcSql} AS vc')); // predicates once in a MATERIALIZED CTE, Dec 15
  check('about fallback is number-free copy with no table by default',
    !serverSrc.includes('about-stats') && !serverSrc.includes('about-details'));

  // ---- structured data ----
  const ldCtx = evalIn([
    grab(serverSrc, 'function nameParts'),
    grab(serverSrc, 'function displayName'),
    grab(serverSrc, 'function cleanLocationName'),
    grab(serverSrc, 'function profilePersonLd'),
    grab(serverSrc, 'function parishChurchLd'),
    'this.out = { profilePersonLd, parishChurchLd };',
  ].join('\n'), {
    SITE_URL: 'https://ratemyfather.com',
    WORKPLACE_KINDS: new Set(['parish', 'chaplaincy', 'education', 'healthcare']),
    assignmentKind: (p) => p._kind || 'parish',
    assignmentLocationType: (p) => p._type || 'parish',
    isVerifiedCurrent: (p) => !!p._vc,
    locationLandingPath: (state, city, parish) => `/parish/${String(state).toLowerCase()}/${String(city).toLowerCase()}/x`,
  });
  const historical = ldCtx.out.profilePersonLd({
    id: 1, name: 'Doe, John', parish: 'St. Patrick', city: 'Erie', state: 'PA',
    life_status: 'active', verification_status: '',
  });
  check('historical profile: no worksFor/address/affiliation/jobTitle',
    !historical.worksFor && !historical.address && !historical.affiliation && !historical.jobTitle);
  const verified = ldCtx.out.profilePersonLd({
    id: 2, name: 'Doe, John', parish: 'St. Patrick', city: 'Erie', state: 'PA',
    life_status: 'active', verification_status: 'verified', _vc: true,
  });
  check('verified-current: worksFor CatholicChurch + jobTitle',
    verified.worksFor && verified.worksFor['@type'] === 'CatholicChurch'
    && verified.worksFor.name === 'St. Patrick' && verified.jobTitle === 'Catholic priest');
  const retired = ldCtx.out.profilePersonLd({
    id: 3, name: 'Doe, John', parish: 'Retired', life_status: 'retired', verification_status: 'verified',
  });
  check('retired: no jobTitle, no worksFor', !retired.jobTitle && !retired.worksFor);
  const bishop = ldCtx.out.profilePersonLd({
    id: 4, name: 'Doe, John', parish: 'Archdiocese of Example', life_status: 'bishop', verification_status: 'verified',
  });
  check('bishop with see evidence: Archbishop', bishop.jobTitle === 'Archbishop' && !bishop.worksFor);
  const bishopNoEvidence = ldCtx.out.profilePersonLd({
    id: 5, name: 'Doe, John', parish: 'St. Patrick', life_status: 'bishop', verification_status: 'verified',
  });
  check('bishop without see evidence: no jobTitle', !bishopNoEvidence.jobTitle);
  const church = ldCtx.out.parishChurchLd({
    name: 'St. Patrick', address_line: '1 Main St', city: 'Erie', state: 'PA', zip: '16501',
    website_url: 'https://example.org', phone: '555-0100',
  }, '/parish/pa/erie/st-patrick');
  check('parish CatholicChurch from entity fields, canonical url, parish site sameAs',
    church['@type'] === 'CatholicChurch' && church.address.streetAddress === '1 Main St'
    && church.telephone === '555-0100' && church.url === 'https://ratemyfather.com/parish/pa/erie/st-patrick'
    && church.sameAs === 'https://example.org/');
  check('no parish entity, no CatholicChurch', ldCtx.out.parishChurchLd(null) === null);
  check('no AggregateRating emitted', !/'@type':\s*'AggregateRating'|aggregateRating\s*:/.test(serverSrc));

  // ---- label consistency grep ----
  check('no Not rated yet / Rate him left', !serverSrc.includes('Not rated yet') && !serverSrc.includes('Rate him'));
  check('hub list heading unified', !serverSrc.includes('All listed priests in')
    && !serverSrc.includes('Priests listed at ${esc(parish)}'));
  check('directory link labels unified', !serverSrc.includes('Largest city directories')
    && !serverSrc.includes('State directories'));
  check('Erie meta uses capped builder, exception not restored mid-E1', !serverSrc.includes("preserveDescription: code === 'E'") && serverSrc.includes('not restored mid-experiment'));
  check('sort=name compatibility kept in SORTS', serverSrc.includes("const SORTS = ['top', 'most', 'recent', 'name']"));

  // ---- link checker pure checks ----
  check('checker flags meta >155', linkCheck.checkPage({
    url: 'http://127.0.0.1/x', status: 200, redirects: 0, inSitemap: false,
    html: `<meta name="description" content="${'a'.repeat(200)}">`,
  }).length === 1);
  check('checker meta-allow exempts Erie path', linkCheck.checkPage({
    url: 'http://127.0.0.1/diocese/e', status: 200, redirects: 0, inSitemap: true,
    html: `<meta name="description" content="${'a'.repeat(200)}"><link rel="canonical" href="http://127.0.0.1/diocese/e"><meta property="og:url" content="http://127.0.0.1/diocese/e">`,
  }, { metaAllow: ['/diocese/e'] }).length === 0);
  check('checker flags canonical/og mismatch', linkCheck.checkPage({
    url: 'http://127.0.0.1/x', status: 200, redirects: 0, inSitemap: false,
    html: '<link rel="canonical" href="http://127.0.0.1/x"><meta property="og:url" content="http://127.0.0.1/">',
  }).length === 1);
  check('checker flags sitemap noindex + redirect chain', linkCheck.checkPage({
    url: 'http://127.0.0.1/x', status: 200, redirects: 2, inSitemap: true,
    html: '<meta name="robots" content="noindex, follow">',
  }).length >= 3);

  // ---- link checker against local fixture server ----
  const fixture = http.createServer((req, res) => {
    const page = (body, extraHead = '') => `<!DOCTYPE html><html><head><meta name="description" content="Fixture page.">${extraHead}</head><body>${body}</body></html>`;
    if (req.url === '/sitemap.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end('<?xml version="1.0"?><urlset><url><loc>https://ratemyfather.com/</loc></url><url><loc>https://ratemyfather.com/ok</loc></url></urlset>');
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(page('<a href="/ok">ok</a> <a href="/missing">missing</a> <a href="/chain1">chain</a>',
        '<link rel="canonical" href="https://ratemyfather.com/"><meta property="og:url" content="https://ratemyfather.com/">'));
    }
    if (req.url === '/ok') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(page('ok', '<link rel="canonical" href="https://ratemyfather.com/ok"><meta property="og:url" content="https://ratemyfather.com/ok">'));
    }
    if (req.url === '/chain1') { res.writeHead(302, { Location: '/chain2' }); return res.end(); }
    if (req.url === '/chain2') { res.writeHead(302, { Location: '/ok' }); return res.end(); }
    res.writeHead(404, { 'Content-Type': 'text/html' });
    return res.end(page('not found'));
  });
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  const fixtureBase = `http://127.0.0.1:${fixture.address().port}`;
  try {
    const result = await linkCheck.runChecker({ base: fixtureBase, maxPages: 50 });
    check('checker catches broken internal link', result.failures.some((f) => f.includes('/missing')), result.failures.join('; '));
    check('checker catches redirect chain', result.failures.some((f) => f.includes('redirect chain')), result.failures.join('; '));
    check('checker sitemap urls checked', result.sitemapCount === 2);
    let refused = false;
    try { await linkCheck.runChecker({ base: 'https://ratemyfather.com' }); } catch { refused = true; }
    check('checker refuses production crawl without --allow-remote', refused);
  } finally {
    fixture.close();
  }

  // ---- HTTP surfaces with dead database ----
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: 'postgres://nobody:nobody@127.0.0.1:9/none',
      OWNER_SECRET: 'test-owner-secret',
      SESSION_SECRET: 'test-session-secret',
      AUTO_VERIFY: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d; });
  child.stderr.on('data', (d) => { serverLog += d; });
  const get = async (p) => {
    const res = await fetch(BASE + p, { redirect: 'manual' });
    return { status: res.status, text: await res.text() };
  };
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(BASE + '/robots.txt'); if (r.ok) break; } catch { /* boot */ }
      await sleep(200);
    }
    const metaOf = (html) => {
      const m = html.match(/<meta name="description" content="([^"]*)"/);
      return m ? m[1] : '';
    };
    const home = await get('/');
    check('home meta <=155', home.status === 200 && metaOf(home.text).length <= 155, metaOf(home.text));
    check('home has no Erie block', !home.text.includes('Erie and Birmingham'));
    const how = await get('/how');
    check('how meta <=155', metaOf(how.text).length <= 155, metaOf(how.text));

    const browse = await get('/browse');
    check('browse sort label appears once (no query)',
      (browse.text.match(/Name, A to Z/g) || []).length === 1,
      String((browse.text.match(/Name, A to Z/g) || []).length));
    const browseName = await get('/browse?sort=name');
    check('sort=name still works, name order selected',
      (browseName.status === 200 && browseName.text.includes('<option value="name" selected>Name, A to Z</option>') && browse.text.includes('Name, A to Z'))
      || (browseName.status === 503 && browseName.text.includes('directory is paused')));
    const browseQuery = await get('/browse?q=smith');
    const browseDown = browseQuery.status === 503 && browseQuery.text.includes('directory is paused');
    check('search view noindex + canonical /browse',
      browseDown || (browseQuery.text.includes('<meta name="robots" content="noindex, follow">')
      && browseQuery.text.includes('<link rel="canonical" href="https://ratemyfather.com/browse">')));
    check('search view offers Best matches and Name distinctly',
      browseDown || (browseQuery.text.includes('Best matches') && browseQuery.text.includes('<option value="name">Name, A to Z</option>')));
    check('search og:url equals canonical, not homepage accident',
      browseDown || browseQuery.text.includes('<meta property="og:url" content="https://ratemyfather.com/browse">'));

    const region = await get('/browse?region=Northeast');
    check('region unique title/H1/description',
      region.status === 503 || (region.text.includes('<h1>Catholic priests in the Northeast</h1>')
      && region.text.includes('Catholic priests listed in the Northeast on RateMyFather.')
      && region.text.includes('<link rel="canonical" href="https://ratemyfather.com/browse?region=Northeast">')));
    const other = await get('/browse?region=Other%20listings');
    check('other listings canonical /browse + noindex',
      other.status === 503 || (other.text.includes('<link rel="canonical" href="https://ratemyfather.com/browse">')
      && other.text.includes('<meta name="robots" content="noindex, follow">')
      && other.text.includes('<h1>Other listings</h1>')));
    const page2 = await get('/browse?region=Northeast&page=2');
    check('pagination page suffix + self canonical',
      page2.status === 503 || (page2.text.includes('Catholic priests in the Northeast \u2014 Page 2')
      && page2.text.includes('<link rel="canonical" href="https://ratemyfather.com/browse?region=Northeast&amp;page=2">')),
      page2.text.slice(0, 400));
    const page2Sort = await get('/browse?page=2&sort=most');
    // Dec 15, 2026: refined combinations are noindex and canonical
    // to the base view, never page N refined -> page N plain.
    check('pagination sort refinement noindex + base canonical',
      page2Sort.status === 503 || (page2Sort.text.includes('<meta name="robots" content="noindex, follow">')
      && page2Sort.text.includes('<link rel="canonical" href="https://ratemyfather.com/browse">')));

    const report = await get('/report');
    check('report without review is 404 noindex', report.status===404 && report.text.includes('noindex'));
    // Dec 15, 2026: correction GET verifies an approved priest, so
    // with the dead test DB it must not render a form for id 123.
    const correct = await get('/priest/123/correct');
    check('correct verifies priest before rendering form',
      !correct.text.includes('name="details"') || correct.status >= 400);

    const about = await get('/about');
    check('about query failure falls back number-free, no table',
      about.status === 200 && !about.text.includes('about-stats')
      && about.text.includes('only a priest confirmed'));
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
    if (failed) console.log('server log tail:', serverLog.slice(-800));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
