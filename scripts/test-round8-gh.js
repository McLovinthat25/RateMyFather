'use strict';
// Round 8 Parts G and H (Dec 22, 2026): homepage look restored,
// first-visit fixes. Source-level assertions in the house style;
// behavior is covered by screenshot/axe QA at ship time.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
const reviewJs = fs.readFileSync(path.join(root, 'public', 'review.js'), 'utf8');
let failures = 0;
function ok(cond, label) {
  if (!cond) { failures++; console.error('FAIL:', label); }
}
function has(hay, needle, label) { ok(hay.includes(needle), label + ' (missing: ' + needle.slice(0, 90) + ')'); }
function lacks(hay, needle, label) { ok(!hay.includes(needle), label + ' (found: ' + needle.slice(0, 90) + ')'); }

// H-1: no unfilled legal placeholders, no false DMCA claim.
has(server, 'Operated by RateMyFather.', 'H-1 operator line');
has(server, 'No designated agent registration is claimed', 'H-1 honest copyright wording');
for (const bad of ['[legal name]', '[site mailbox]', '[Mail provider]', '[Lawyer to confirm', 'Registered with the U.S. Copyright Office']) {
  lacks(server, bad, 'H-1 placeholder gone: ' + bad);
}

// G-4 (Dec 23): header Search, About, Games, For priests; no Tip, no How.
const navAt = server.indexOf('<nav id="site-nav"');
const nav = server.slice(navAt, navAt + 700);
ok(nav.indexOf('>Search<') < nav.indexOf('>About<') &&
   nav.indexOf('>About<') < nav.indexOf('>Games<') &&
   nav.indexOf('>Games<') < nav.indexOf('>For priests<') &&
   !nav.includes('>Tip<') && !nav.includes('How it works'), 'G-4 nav order, no Tip/How');

// G-1/G-2: hero photo restored, gold second line, rounded search.
has(css, 'background:#1d1712 url("/mural.jpg")', 'G-1 stained glass photo');
has(css, '.hero-photo .hero-copy h1 .accent{color:var(--gold-soft)}', 'G-2 gold headline line');
has(css, 'backdrop-filter:blur(14px) saturate(1.35)', 'G-2 blended glass search capsule (Dec 28 second correction)');
lacks(css, '.hero-search .search-field{width:100%;background:#fffdf7', 'G-2 white pill slab rejected and removed');
has(css, '.hero-search .search button{transition:.15s ease;flex:none;height:52px', 'G-2 integrated gold glass search button');
has(css, '.suggest-glass{', 'G-2 glass suggestion dropdown');
has(server, '<h1>Find your priest. <span class="accent">Hear it from the pews.</span></h1>', 'Dec 23 headline');
lacks(server, 'hero-assurance', 'Dec 23: Anonymous/No account/Free selling line removed from homepage');
lacks(css, 'hero-assurance', 'Dec 23: assurance line CSS removed');

// G-3: striped bar on homepage only.
has(server, "glassStrip('home-strip')", 'G-3 homepage striped bar');
has(css, '.glass-strip.home-strip{display:flex!important;', 'G-3 strip visible on home');

// G-5 (Dec 23): verse on home only, off games, ESV credit.
has(server, 'function verseCardHtml()', 'G-5 verse helper');
ok((server.match(/verseCardHtml\(\)/g) || []).length === 2, 'G-5 verse home only');
has(server, 'Source: ESV&reg; Bible, &copy; 2001 by Crossway.', 'Dec 23 ESV source credit');

const homeAt = server.indexOf("app.get('/',");
const homeEnd = server.indexOf("app.get('/api/places/states'", homeAt);
const home = server.slice(homeAt, homeEnd);
// Dec 23 later: no games or coffee/tip block on the homepage.
lacks(home, 'Take a breather', 'Dec 23 no breather games block on homepage');
lacks(home, 'Play the 12 games', 'Dec 23 no games link on homepage');
lacks(home, 'ko-fi.com', 'Dec 23 no coffee link on homepage');
lacks(home, 'Daily trivia', 'Dec 23 no daily trivia on homepage');
lacks(home, 'arcade.js', 'G-6 no arcade script on homepage');
lacks(home, 'trivia.js?v=', 'Dec 23 no trivia script on homepage');

// G-7 superseded Dec 23: no Browse by state on the homepage at
// all; Search/Browse carries the state grid.
lacks(home, 'Browse by state', 'Dec 23 no browse by state on homepage');
lacks(home, '${statePickerHtml()}', 'Dec 23 no state picker on homepage');
lacks(home, '${stateGridHtml()}', 'Dec 23 no state grid on homepage');
has(server, '${stateGridHtml()}', 'Dec 23 state grid kept on browse');
has(css, '.state-grid{display:grid;grid-template-columns:repeat(4,1fr)', 'G-7 grid kept on browse');

// G-8 order; selection overridden Dec 22: good reviews only,
// most recent among good.
has(server, '>1</span>Search by name, parish, or city.</li>', 'G-8 step 1');
has(server, 'What parishioners shared', 'Dec 23 reviews heading');
has(server, 'ORDER BY r.created_at DESC, r.id DESC LIMIT 12', 'pews recent among good, text-policy filtered to 3');
has(server, 'r.homily >= 4 AND r.likability >= 4', 'pews good scores only');
ok(home.indexOf('home-steps') < home.indexOf('fromThePewsHtml') &&
   home.indexOf('fromThePewsHtml') < home.indexOf('verseCardHtml()') &&
   home.indexOf('verseCardHtml()') > 0, 'G-8 homepage order');
lacks(home, 'home-support', 'Dec 23 no About section on homepage');
lacks(home, 'Built for the congregation', 'Dec 23 no About block heading on homepage');

// Smooth search Dec 23: dropdown body-fixed, never clipped by hero.
const suggestJs = fs.readFileSync(path.join(root, 'public', 'suggest.js'), 'utf8');
has(suggestJs, 'document.body.appendChild(box)', 'suggest dropdown escapes hero overflow');
has(suggestJs, "window.addEventListener('scroll', place, true)", 'suggest follows scroll');
has(css, '.suggest-box{position:fixed', 'suggest fixed positioning');
has(css, '@keyframes suggest-in', 'suggest smooth entry');
has(css, 'prefers-reduced-motion:reduce', 'search reduced motion');

// H-11: exact homepage title.
has(home, "fullTitle: 'RateMyFather: Catholic priest ratings from the pews'", 'H-11 title');

// H-2: suggest + label + search key hint on home and For Priests.
for (const id of ['home-q', 'for-priests-q']) {
  const at = server.indexOf('id="' + id + '"');
  ok(at > 0, 'H-2 input exists: ' + id);
  const tag = server.slice(server.lastIndexOf('<input', at), at + 260);
  has(tag, 'type="search"', 'H-2 search type ' + id);
  has(tag, 'enterkeyhint="search"', 'H-2 key hint ' + id);
  has(tag, 'data-suggest', 'H-2 suggest ' + id);
  has(server, '<label class="sr-only" for="' + id + '">', 'H-2 label ' + id);
}

// H-3: short card count, empty browse prompt, default order.
has(server, "`${st.n} review${st.n===1?'':'s'}`", 'H-3 short card count');
has(server, '<p class="browse-prompt">Search by name, parish, city, or ZIP, or pick a state below.</p>', 'H-3 empty browse prompt');
has(server, 'Highest rated', 'H-3 sort label');
has(server, 'scoreFirstSql', 'H-3 score-first default order');

// H-4: parish in many places, grouped, bracket repair.
has(server, 'is in many places. Add a city or ZIP.', 'H-4 many places prompt');
has(server, 'function displayParishCity(p)', 'H-4 swapped-field repair');
has(server, 'function cleanParishName(parish, city)', 'H-4 bracket repair');
has(server, 'other or historical listing${secondaryShown.length === 1', 'H-4 count line matches cards');

// H-5/H-6/H-7: profile.
has(server, '>Report a problem with this listing</a>', 'H-5 plain report link');
lacks(server, 'Correction, right of reply, or removal request</a>', 'H-5 no correction button');
has(server, 'function badgeMonthYear(p, checked, vtext)', 'H-6 short verified badge');
has(server, 'Verified current assignment,', 'H-6 long wording in About');
has(server, 'at your parish? <a href="/priest/${p.id}/correct?type=correction">Tell us where he serves now.</a>', 'H-7 unverified prompt');
has(server, '/correct?type=correction', 'H-7 correction preselected');
has(server, 'See priests in ${esc(p.city)}', 'H-7 see priests in city');
has(server, '<p class="score-plain">${UNRATED_LABEL}</p>', 'H-7 plain no-score text');

// H-8: review form.
has(server, "starGroup('pace', 'Pace of Mass', 'Speed only, not a quality grade'", 'H-8 pace subline');
has(server, 'data-submit-review', 'H-8 submit always rendered');
has(server, 'of 3 chosen', 'H-8 counter');
has(reviewJs, 'submit.disabled = ratedCount !== 3', 'H-8 submit disabled until 3');
has(reviewJs, 'line.hidden = !a', 'H-8 helper only after star tapped');
has(css, '[data-anchor][hidden]{display:none}', 'H-8 no empty helper box');

// H-9: state/city one line, cards first, no share button.
has(server, "priest${stats.current_us_parish === 1 ? '' : 's'} in ${esc(city)}, ${esc(state)}.</p>", 'H-9 city one line');
has(server, "priest${stats.current_us_parish === 1 ? '' : 's'} in ${esc(name)}.</p>", 'H-9 state one line');
const cityAt = server.indexOf("app.get('/place/:state/:city'");
const citySeg = server.slice(cityAt, cityAt + 9000);
lacks(citySeg, 'Share this page', 'H-9 no share button on city page');
ok(citySeg.indexOf('priestCard(p, statsFor(p))') < citySeg.indexOf('massTimesSectionHtml'), 'H-9 cards before mass times');

// H-10: dark-mode link contrast.
has(css, 'a{color:#e8a3ac}', 'H-10 dark link color (polish: burgundy family, not violet)');

// H-12: indexes, caches, warm.
const mig = fs.readFileSync(path.join(root, 'migrations', '036_round8_search_indexes.sql'), 'utf8');
has(mig, 'CREATE EXTENSION IF NOT EXISTS pg_trgm', 'H-12 pg_trgm');
for (const idx of ['priests_search_name_trgm_idx', 'priests_search_parish_trgm_idx', 'priests_search_city_trgm_idx']) {
  has(mig, idx, 'H-12 index ' + idx);
}
has(server, 'publicPageCache', 'H-12/K-4 browse cache (superseded by K-3 page cache)');
has(server, "fetch(`http://127.0.0.1:${PORT}${path}`)", 'H-12 browse warm after deploy');

// H-13: voluntary sentence in correct order everywhere.
const sentence = 'This is a voluntary service. A listed priest may ask at any time, without giving a reason, to have his profile and its reviews unpublished, or to keep his listing with ratings turned off. We act once the request is confirmed through an official parish or diocesan contact, and we do not list him again unless he asks.';
ok((server.split(sentence).length - 1) >= 5, 'H-13 sentence on For Priests, removal form, Terms, Content policy and more');
lacks(server, 'where reasonably possible', 'H-13 phrase removed');
lacks(server, 'He may instead keep his listing', 'H-13 old order removed');

if (failures) { console.error(failures + ' Round 8 G/H failures'); process.exit(1); }
console.log('test-round8-gh: all assertions passed');
