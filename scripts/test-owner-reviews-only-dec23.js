// Owner page is reviews-only (Dec 23, 2026, owner direction):
// Mikey sees held reviews with Approve/Reject and nothing else.
// Every non-review queue is auto-handled: the checker defaults
// to apply mode, and the page summarizes those items in one
// quiet line instead of handing him cards with eight options.
const fs = require('fs');
const path = require('path');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
let fails = 0;
const check = (name, ok) => { console.log(`${ok ? 'ok' : 'FAIL'} - ${name}`); if (!ok) fails++; };

// Checker defaults to apply so non-review items fix themselves.
check('checker defaults to apply', /AUTO_VERIFY === 'off' \? 'off' : \(process\.env\.AUTO_VERIFY === 'research' \? 'research' : 'apply'\)/.test(server));
check('explicit off/research still respected', /autoVerifyModeSetting === 'apply' \|\| autoVerifyModeSetting === 'research' \|\| autoVerifyModeSetting === 'off'/.test(server));

// Review card: two buttons max, no park/delete/ruling row.
const cardStart = server.indexOf('const reviewCard =');
const card = server.slice(cardStart, server.indexOf('const abuseRows', cardStart));
check('review card has Approve and Reject', (card.includes("dec('approve', 'Approve'") || card.includes("'Approve stars' : 'Approve'")) && card.includes("dec('reject', 'Reject'"));
check('review card has no park button', !card.includes('parkBtn'));
check('review card has no delete option', !card.includes("dec('delete'"));
check('review card has no permanent-fix row', !card.includes('rulingBtns'));
check('review card has no More menu', !card.includes('owner-more'));

// Page render: reviews first, non-review queues not rendered as cards.
const renderStart = server.indexOf('const reviewCount =');
const render = server.slice(renderStart, server.indexOf("app.get('/owner/removals'", renderStart));
check('page title is Reviews', render.includes("page('Reviews to approve'") && render.includes('<h1>Reviews</h1>'));
check('page renders review rows', render.includes('${abuseRows}${reviewRows}'));
for (const v of ['legalCards', 'reportCards', 'corrCards', 'priestCards', 'clusterCards', 'duplicateCards', 'recoveryCards', 'rvFlaggedCards', 'stagingCards', 'stagingNotFoundHtml', 'parkedHtml']) {
  check(`page does not render ${v}`, !render.includes(v));
}
check('non-review items summarized in one auto line', render.includes('is being fixed automatically. Nothing there needs you.'));
check('settings collapsed, not a section', render.includes('<details class="owner-collapse od-settings"><summary>Settings</summary>'));
check('no Action required / Decisions sections', !render.includes('Action required') && !render.includes('Decisions only you can make'));

if (fails) { console.error(`${fails} failure(s)`); process.exit(1); }
console.log('owner reviews-only: all checks passed');
