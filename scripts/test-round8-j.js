'use strict';
// Round 8 Part J (Dec 22, 2026): search engines J-1..J-7.
// Pure-helper assertions for lib/seo.js plus source-level checks
// that the sitemap, cache, profile facts and homepage structured
// data stay wired. Live crawl/timing is verified at ship time.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const seo = require('../lib/seo');
let failures = 0;
function ok(cond, label) { if (!cond) { failures++; console.error('FAIL:', label); } }
function has(hay, needle, label) { ok(hay.includes(needle), label + ' (missing: ' + needle.slice(0, 90) + ')'); }
function lacks(hay, needle, label) { ok(!hay.includes(needle), label + ' (found: ' + needle.slice(0, 90) + ')'); }

// J-7: one title rule, site name only within 60 characters.
ok(seo.profileTitle('Fr. Thomas C. Boudreau', 'St. Timothy', 'Norwood', 'MA')
  === 'Fr. Thomas C. Boudreau, St. Timothy, Norwood MA', 'J-7 long title drops site name, keeps parish');
ok(seo.profileTitle('Fr. John Smith', 'St. Mary', 'Erie', 'PA')
  === 'Fr. John Smith, St. Mary, Erie PA | RateMyFather', 'J-7 short title carries site name');
ok(seo.profileTitle('Fr. Joseph Fleming', 'Immaculate Conception Parish', 'Deer Lodge', 'MT').length > 60
  && !seo.profileTitle('Fr. Joseph Fleming', 'Immaculate Conception Parish', 'Deer Lodge', 'MT').includes('RateMyFather'),
  'J-7 over-60 base stands alone');
ok(seo.profileTitle('Fr. John Smith', '', 'Erie', 'PA') === 'Fr. John Smith, Erie PA | RateMyFather', 'J-7 no parish');
for (const t of [seo.profileTitle('Fr. A B', 'St. C', 'Erie', 'PA')]) {
  ok(!t.includes('RateMyFather') || t.length <= 60, 'J-7 site name never past 60');
}
has(server, 'seo.profileTitle(displayName(p), locName, p.city, p.state)', 'J-7 wired on profile');
lacks(server, 'titleForms.find', 'J-7 old profile title forms gone');

// J-3: descriptions by review count.
let d = seo.profileDescription({ name: 'Fr. John Smith', parish: 'St. Mary', city: 'Erie', state: 'PA', n: 0, verifiedCurrent: true, canReview: true });
ok(d === 'Fr. John Smith serves at St. Mary in Erie, PA. Share your experience of Mass, anonymously.', 'J-3 zero reviews exact: ' + d);
d = seo.profileDescription({ name: 'Fr. John Smith', parish: 'St. Mary', city: 'Erie', state: 'PA', n: 0, verifiedCurrent: false, canReview: false });
ok(d.startsWith('Fr. John Smith is listed at St. Mary in Erie, PA.'), 'J-3 unverified never claims serves: ' + d);
ok(!/ratings and reviews/i.test(d), 'J-3 zero reviews promises nothing');
d = seo.profileDescription({ name: 'Fr. John Smith', parish: 'St. Mary', city: 'Erie', state: 'PA', n: 1 });
ok(d === '1 visitor has shared an experience of Mass with Fr. John Smith at St. Mary, Erie, PA.', 'J-3 one review: ' + d);
d = seo.profileDescription({ name: 'Fr. John Smith', parish: 'St. Mary', city: 'Erie', state: 'PA', n: 2 });
ok(d === '2 visitors have shared an experience of Mass with Fr. John Smith at St. Mary, Erie, PA.', 'J-3 two reviews: ' + d);
d = seo.profileDescription({ name: 'Fr. John Smith', parish: 'St. Mary', city: 'Erie', state: 'PA', n: 5, scoreVisible: true, avg: '4.2', homily: '4.0', likability: '4.4', pace: '3.0', canReview: true });
ok(d.required.includes('averaging 4.2 out of 5'), 'J-3 three-plus keeps score wording');
d = seo.profileDescription({ name: 'Fr. John Smith', n: 3, scoreVisible: false, canReview: true });
ok(!/out of 5/.test(d.required), 'J-3 three reviews, two sources: no number');
lacks(server, 'Ratings and reviews for ${displayName(p)}', 'J-3 old promise gone from profile');

// J-5: one location pattern, no internal language.
ok(seo.locationDescription(22, 'Erie, PA')
  === '22 Catholic priests in Erie, PA. Find your parish priest and read what parishioners shared about Mass.', 'J-5 city pattern');
ok(seo.locationDescription(1, 'St. Mary, Erie, PA', 'at').startsWith('1 Catholic priest at St. Mary'), 'J-5 parish singular');
for (const bad of ['kept separate', 'listings']) {
  const descLines = [...server.matchAll(/description:\s*(?:metaDescription\()?`([^`]*)`|description:\s*'([^']*)'/g)]
    .map((m) => m[1] || m[2]).filter((t) => t.toLowerCase().includes(bad));
  ok(descLines.length === 0, 'J-5 no description contains ' + bad + ': ' + descLines.join(' | '));
}
has(server, "seo.locationDescription(stats.current_us_parish, `${city}, ${state}`)", 'J-5 city wired');
has(server, 'seo.locationDescription(info.current, parishLabel', 'J-5 parish wired');

// J-6: homepage WebSite + Organization with SearchAction.
const ld = seo.homeJsonLd('https://ratemyfather.com');
ok(ld.length === 2 && ld[0]['@type'] === 'WebSite' && ld[1]['@type'] === 'Organization', 'J-6 both types');
ok(ld[0].potentialAction['@type'] === 'SearchAction'
  && ld[0].potentialAction.target.urlTemplate === 'https://ratemyfather.com/browse?q={search_term_string}',
  'J-6 search action targets real browse search');
ok(JSON.parse(JSON.stringify(ld)).length === 2, 'J-6 serializes clean');
has(server, 'jsonLd: seo.homeJsonLd(SITE_URL)', 'J-6 wired on homepage');

// J-1: sitemap only 200 self-canonical addresses.
lacks(server, "replace(/-parish(?=$)/,'')", 'J-1 canonical strip that 404d parish pages is gone');
has(server, 'const canonicalPath = locationLandingPath(state, city, parish, groupType);', 'J-1 location canonical is the sitemap address');
has(server, 'seo.isJobNamedParish(g.parish)', 'J-1 job-named groups excluded');
has(server, 'redirectPaths.has(path)', 'J-1 redirect-map addresses excluded');
has(server, 'normalizeParishName(cleanLocationName(g.parish))', 'J-1 look-alike dedupe');
has(server, 'distinctChurches', 'J-1 different street addresses stay separate');
ok(seo.isJobNamedParish('Pastor, Lansdowne') && seo.isJobNamedParish('Parochial Administrator, Philadelphia')
  && !seo.isJobNamedParish('St. Pastor Parish') && !seo.isJobNamedParish('El Buen Pastor'),
  'J-1 job-name test');
has(server, 'entries = entries.filter((e) => e.path && !seen.has(e.path)', 'J-1 sitemap paths deduped');

// J-2: cached index, stale-while-revalidate, boot warm, owner
// actions still force a fresh sitemap before the next serve.
has(server, 'function refreshSitemaps()', 'J-2 single-flight rebuild');
has(server, 'if (Date.now() - sitemapCache.at > 3600e3) refreshSitemaps();', 'J-2 stale served, rebuild in background');
has(server, 'sitemapDirty = true; refreshSitemaps();', 'J-2 owner action forces rebuild');
has(server, 'contentGateSets(), refreshSitemaps()', 'J-2 warmed at boot');
lacks(server, "req.path==='/sitemap.xml'", 'J-2 no double page-cache on the index');

// J-4: profile facts from data already held.
for (const needle of ['Parish address', 'Parish location', 'j4DioLabel', 'Parish website',
  'Parish or diocese website', 'Mass times at ${esc(cleanLocationName(parishKey))} on MassTimes.org',
  '<dt>Ordained</dt>', 'parishEntity(parishKey, p.city, p.state)']) {
  has(server, needle, 'J-4 fact wired: ' + needle.slice(0, 50));
}

// Preserve Dec 22 polish: About/Tip, good reviews only, centering, games.
has(server, '<a href="/about">About</a><a href="/how">', 'About in header nav');
has(server, 'class="nav-tip" href="https://ko-fi.com/ratemyfather"', 'Tip in header nav');
has(server, '(r.pace + r.homily + r.likability) >= 12', 'pews average at least 4');
has(server, 'verseCardHtml()', 'verse/games preserved');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
has(css, '.verse-of-day,.home-support{text-align:center;width:min(760px,100%)', 'centering preserved');

if (failures) { console.error(failures + ' Round 8 Part J failures'); process.exit(1); }
console.log('test-round8-j: all assertions passed');
