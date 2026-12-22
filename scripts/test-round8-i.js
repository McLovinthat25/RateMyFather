'use strict';
// Round 8 Part I (Dec 22, 2026): data quality I-1..I-8.
// Pure-helper assertions plus source-level checks that the profile
// About block, badge dates and freshness scheduler stay wired.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const dq = require('../lib/data-quality');
const fresh = require('../lib/source-freshness');
let failures = 0;
function ok(cond, label) { if (!cond) { failures++; console.error('FAIL:', label); } }
function has(hay, needle, label) { ok(hay.includes(needle), label + ' (missing: ' + needle.slice(0, 90) + ')'); }
function lacks(hay, needle, label) { ok(!hay.includes(needle), label + ' (found: ' + needle.slice(0, 90) + ')'); }

// I-5 normalization: Saint/St and Parish/Church/Catholic Church only.
ok(dq.normalizeParishName('St. Theresa Catholic Church') === dq.normalizeParishName('Saint Theresa'), 'I-5 Theresa variants match');
ok(dq.normalizeParishName('All Saints Parish') === dq.normalizeParishName('All Saints'), 'I-5 Parish ending');
ok(dq.normalizeParishName('St. Mary') !== dq.normalizeParishName('St. Mary of the Lake'), 'I-5 distinct names stay distinct');

// I-3 exact dates from notes; ranges and old dates refused.
let e = dq.exactDateForLabelledFact('Parish Finder, crawled Nov 8, 2026', '2026-12-22');
ok(e && e.iso === '2026-11-08' && e.basis === 'current_listing', 'I-3 crawl date is checked date');
e = dq.exactDateForLabelledFact('[Orlando priests dir., Aug 4, 2026](https://example.org/p.pdf)', '2026-12-22');
ok(e && e.iso === '2026-08-04' && e.basis === 'dated', 'I-3 publication date is dated evidence');
ok(dq.exactDateForLabelledFact('Directory, Nov-Dec 2026', '2026-12-22') === null, 'I-3 month range never promoted');
ok(dq.exactDateForLabelledFact('Appointments eff. July 1, 2024; directory Nov 2026', '2026-12-22') === null, 'I-3 old date sends to recheck');
e = dq.exactDateForLabelledFact('clergy page, fetched Nov 11-12, 2026', '2026-12-22');
ok(e && e.iso === '2026-11-12', 'I-3 day range resolves to closing day');

// I-4 clean source title: no bare address, bracket, crawl word, row.
const clean = dq.cleanSourceTitle('[Orlando priests dir., Aug 4, 2026](https://www.orlandodiocese.org/priests.pdf)');
ok(clean && !/https?:|[\[\]]/.test(clean), 'I-4 markdown link cleaned: ' + clean);
ok(dq.cleanSourceTitle('Diocese of Paterson, Priest Directory, https://rcdop.org/priest-directory (crawled Nov 7, 2026)') === 'Diocese of Paterson, Priest Directory', 'I-4 crawl note stripped');
ok(dq.cleanSourceTitle('2017 Official Catholic Directory') === null, 'I-2 2017 never the source title');
ok(dq.cleanSourceTitle('Legacy directory-review record (no source text stored)') === null, 'I-4 working note refused');

// I-6 role parsing, Nebraska multi-parish included.
let r = dq.parseRoleAssignment('Pastor Sacred Heart Parish (Omaha) Sacred Heart Parish (Omaha)');
ok(r && r.primary.name === 'Sacred Heart Parish' && r.assignments.length === 1, 'I-6 Nebraska single');
r = dq.parseRoleAssignment('Pastor St. Mary Parish (Wayne), St. Mary Parish (Laurel), St. Anne Mission of Laurel (Dixon) St. Mary Parish (Wayne)');
ok(r && r.assignments.length === 3 && r.primary.city === 'Wayne', 'I-6 pastor of three listed at all three');
r = dq.parseRoleAssignment('Parochial Vicar, Holy Trinity, Ladera Ranch');
ok(r && r.primary.name === 'Holy Trinity' && r.primary.city === 'Ladera Ranch', 'I-6 comma shape');
ok(dq.parseRoleAssignment('St. Mary Parish') === null, 'I-6 ordinary parish untouched');

// I-8 cadence: 90 days or August, whichever sooner; failure fallback
// and changed-hash flagging live in lib/source-freshness.js.
ok(dq.nextSourceDue('2026-11-08') === '2027-02-06', 'I-8 90-day due');
ok(dq.nextSourceDue('2026-06-01') === '2026-08-01', 'I-8 August full recheck');
ok(dq.nextSourceDue('2026-08-15') === '2026-11-13', 'I-8 after August, 90 days');
ok(dq.sourceIsDue('2026-08-01', '2026-08-01'), 'I-8 due on the day');
const freshSrc = fs.readFileSync(path.join(root, 'lib', 'source-freshness.js'), 'utf8');
has(freshSrc, 'source_fetch_log', 'I-8 run log written');
has(freshSrc, 'needs_recheck', 'I-8 changed/failing source flagged');
has(freshSrc, 'consecutive_failures', 'I-8 failure fallback counted');
ok(typeof fresh.processDueSources === 'function' && typeof fresh.ensureSources === 'function', 'I-8 mechanism exported');
has(server, 'sourceFreshness.processDueSources', 'I-8 scheduler wired in boot');
has(server, '037_round8_part_i.sql', 'I-8 migration runs on boot');

// I-1/I-2/I-3/I-4 display wiring.
has(server, "find(f=>f.fact_type==='assignment_current')", 'I-1 profile source is assignment fact');
lacks(server, "find(f=>f.source_url)||(verifFacts||[])[0]", 'I-1 old identity fact no longer the source');
has(server, 'p.vf_current_label) return', 'I-3 window label never printed');
has(server, 'published ${esc(published)}', 'I-4 published date in source line');
has(server, 'checked ${esc(checked)}', 'I-4 checked date in source line');
has(server, 'cleanSourceTitle(fact.source_name)', 'I-4 clean title used');
lacks(server, 'the exact checked day was not recorded', 'I-4 no working note on profile');
lacks(server, 'the source address needs rechecking', 'I-4 no working note on profile');

// I-6 secondary assignments reach parish pages and sitemap.
has(server, 'priest_assignments pa WHERE pa.priest_id=p.id', 'I-6 parish page includes secondary');
has(server, 'secondary parish groups', 'I-6 sitemap includes secondary');

// Repair script: dry-run default, backup, undo.
const script = fs.readFileSync(path.join(root, 'scripts', 'round8-part-i.js'), 'utf8');
has(script, 'DRY RUN only', 'repair script dry-run default');
has(script, 'data_repair_backup', 'repair script backups');
has(script, 'async function undo', 'repair script undo');
has(script, 'i5Held', 'I-5 address conflicts held, no blind merges');

// Dec 22 polish: About/Tip prominent, pews good only, alignment.
has(server, '<a href="/about">About</a><a href="/how">', 'About in header nav');
has(server, 'class="nav-tip" href="https://ko-fi.com/ratemyfather"', 'Tip in header nav');
has(server, 'footer-strong" href="/about">About</a>', 'About prominent in footer');
has(server, 'footer-strong" href="https://ko-fi.com/ratemyfather"', 'Tip prominent in footer');
has(server, 'home-support', 'homepage About/Tip block');
has(server, '(r.pace + r.homily + r.likability) >= 12', 'pews average at least 4');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
has(css, '.verse-of-day,.home-support{text-align:center;width:min(760px,100%)', 'verse centered column');
has(css, '.home-section{width:100%', 'homepage blocks one column');

if (failures) { console.error(failures + ' Round 8 Part I failures'); process.exit(1); }
console.log('test-round8-i: all assertions passed');
