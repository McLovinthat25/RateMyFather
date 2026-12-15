'use strict';
// Dec 15, 2026 clear-bug regressions. No DB, no network, no secrets.
// Pure-function and parsed-layout tests where possible; static order
// guards where the handler/game is not exported. They prove the code
// shapes below, not live behaviour: a live poke after deploy is still
// required, and no local Postgres was available to this pass.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const R = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(R, 'server.js'), 'utf8');
const arcade = fs.readFileSync(path.join(R, 'public/arcade.js'), 'utf8');
const { browseSurnameSql } = require(path.join(R, 'lib/site-rules'));
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };
const placeholders = (sql) => [...new Set([...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);

// --- 1. Single-word browse parameter bug ---
// Old mechanism, from the pre-fix code: one word pushed $1 '%smith%'
// for the WHERE, then $2 'smith,%' and $3 '% smith' used only by the
// relevance expression. Default sort included relevance and worked;
// the COUNT and sort=name/top queries omitted relevance but were
// still passed all three parameters, so Postgres binding failed and
// the caught error left totalCount 0 / rows empty (0 of 0, no pager,
// empty sorts). A two-letter surname was worse: WHERE and relevance
// used only $2/$3, leaving $1 unreferenced in every query shape.
ok(JSON.stringify(placeholders('city ILIKE $1')) === '[1]',
  'old count shape referenced only $1 of 3 passed parameters');
ok(JSON.stringify(placeholders('(name ILIKE $2 OR name ILIKE $3)')) === '[2,3]',
  'old short-surname shape left $1 unreferenced');
// New: both surname patterns derive from the one WHERE parameter.
const surname = browseSurnameSql('$1');
ok(JSON.stringify(placeholders(surname)) === '[1]', 'surname SQL references only its word parameter');
ok(surname.includes("substring($1 FROM 2 FOR length($1) - 2)"), 'outer percents stripped in SQL');
ok(surname.includes("|| ',%'") && surname.includes("'% ' ||"), 'stored Last, First and trailing-surname forms kept');
assert.throws(() => browseSurnameSql('smith')); n++;
// Every query shape now references exactly the parameters passed,
// including a later WHERE parameter (place resolution / ZIP) at $2.
for (const [label, where] of [
  ['single word', '(city ILIKE $1 OR parish ILIKE $1 OR name ILIKE $1)'],
  ['short surname Li/Wu/Ng', surname],
  ['single word plus place gate', '(city ILIKE $1 OR name ILIKE $1) AND state = $2'],
]) {
  const passed = label.includes('place') ? [1, 2] : [1];
  for (const shape of [
    `SELECT COUNT(*) FROM priests WHERE ${where}`, // count
    `SELECT * FROM priests WHERE ${where} ORDER BY name`, // sort=name
    `SELECT priests.* FROM priests LEFT JOIN s ON true WHERE ${where} ORDER BY s.n`, // sort=top
    `SELECT *, (CASE WHEN ${surname} THEN 8 ELSE 0 END) AS relevance FROM priests WHERE ${where}`, // default
  ]) ok(JSON.stringify(placeholders(shape)) === JSON.stringify(passed), `${label}: ${shape.slice(0, 40)}`);
}
ok((server.match(/browseSurnameSql\(ph\)/g) || []).length === 2, 'both surname branches reuse ph');
{
  // Scoped to browse: suggest always includes its relevance expression,
  // so its surname parameter is referenced by its only query.
  const browse = server.slice(server.indexOf("app.get('/browse'"), server.indexOf('cachedBrowseCount', server.indexOf("app.get('/browse'")) + 2000);
  ok(!browse.includes("params.push(`${searchLikeEscape(w)},%`"), 'no surname-only parameters pushed in browse');
}

// --- 2/3. Diocese 404 copy, non-US codes present in live data ---
ok(server.includes("SECTION_CODE_LABELS[code] ? 'That code is a directory section, not a diocese.' : 'We do not have a diocese by that code.'"),
  'unknown diocese code is not called a directory section');
{
  const list = server.match(/const NON_US_STATES = \[([^\]]+)\]/)[1];
  const codes = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const live = ['AT', 'AU', 'BE', 'CD', 'CL', 'CR', 'EC', 'FM', 'GR', 'HU', 'JP', 'KE', 'MX', 'PE', 'PH', 'PS', 'TR', 'TT'];
  ok(live.every((c) => codes.includes(c)), 'every ISO code present live Dec 15 collapses into outside-us');
  const stateNames = server.slice(server.indexOf('const STATE_NAMES'), server.indexOf('const STATE_NAME_EXTRA'));
  ok(!live.some((c) => new RegExp(`\\b${c}:`).test(stateNames)), 'no added code is a US state or territory');
  ok(new Set(codes).size === codes.length, 'non-US list has no duplicates');
}

// --- 4. Games bugs 1-4 ---
{
  // Blocks: combo credited once, before level rises; banner quotes it.
  const seg = arcade.slice(arcade.indexOf('var linePts = STACK_POINTS'), arcade.indexOf('clearingRows = full'));
  ok(seg.indexOf('var comboPts') < seg.indexOf('level = 1 + Math.floor'), 'combo priced at the old level');
  ok(seg.includes('score += comboPts;') && seg.includes('linePts + b2bBonus + comboPts'), 'score and banner share comboPts');
  ok(!/showBanner\([^\n]*50 \* level/.test(seg), 'banner never reprices at the new level');
}
{
  // Ember: parse the real layout; every direct target resolves to itself.
  const fonts = arcade.match(/var EMBER_FONTS = \[([\d, ]+)\]/)[1].split(',').map(Number);
  const homesSeg = arcade.slice(arcade.indexOf('function buildHomes()'), arcade.indexOf('var aim ='));
  const homes = [...homesSeg.matchAll(/\{ x: (\d+), w: (\d+), h: (\d+), alive: true, church: (true|false) \}/g)]
    .map((m) => ({ x: Number(m[1]), w: Number(m[2]), church: m[4] === 'true' }));
  ok(fonts.length === 3 && homes.length === 5, 'ember layout parsed');
  ok(new Set([...fonts, ...homes.map((h) => h.x)]).size === 8, 'no x targeted twice');
  // Hit resolution in the game: homes first (|x-h.x| < w/2+4), then fonts (<14).
  for (const f of fonts) ok(!homes.some((h) => Math.abs(f - h.x) < h.w / 2 + 4), `font ${f} not shielded by a roof`);
  for (const h of homes) ok(homes.filter((o) => Math.abs(h.x - o.x) < o.w / 2 + 4).length === 1, `roof ${h.x} resolves to itself`);
}
{
  const seg = arcade.slice(arcade.indexOf('function wirePause'), arcade.indexOf('function makeDpad'));
  ok(seg.indexOf('if (kbdTyping(e)) return;') < seg.indexOf("e.key === 'p'"), 'pause keys ignored while typing');
}
ok(arcade.includes('the same nave for everyone at this difficulty'), 'Dash daily claim names the difficulty');
ok(!arcade.includes('the same nave for everyone</button>'), 'unqualified Dash claim gone');

// --- 5. Perf/SEO trivial fixes ---
ok(server.includes("name.endsWith('.avif')) res.setHeader('Content-Type', 'image/avif')"), 'avif MIME');
ok(server.includes('<a href="/diocese/erie">Diocese of Erie</a>'), 'homepage links the canonical Erie slug');
ok(server.includes('parishChurchLd(ent, canonicalPath)'), 'parish JSON-LD gets the canonical path');
ok(server.includes('ld.sameAs = parishSite'), 'parish website is sameAs, not url');
ok(!server.includes("lastmod: '2026-12-08'"), 'no hardcoded static sitemap lastmod');
ok(server.includes("e.lastmod ? `<lastmod>"), 'lastmod emitted only where a date exists');

console.log(`test-beast-fixes-dec15: ${n} checks passed`);
