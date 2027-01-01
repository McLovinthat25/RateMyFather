// Jan 1 2027: GA undercounted search traffic because the tag only
// loaded after explicit consent and the banner is footer-hidden.
// Fix: cookieless Consent Mode tag in shared layout() on every page,
// analytics_storage denied by default, granted only on Allow,
// absent entirely on Essential only / GPC.
const fs = require('fs');
const server = fs.readFileSync(__dirname + '/../server.js', 'utf8');
const consent = fs.readFileSync(__dirname + '/../public/consent.js', 'utf8');
let n = 0, fail = 0;
const ok = (c, m) => { n++; if (!c) { fail++; console.log('FAIL', m); } };
ok(server.includes("consent === 'denied' ? '' : `<script"), 'tag absent only when denied/GPC, present by default');
ok(!server.includes("consent !== 'granted' ? ''"), 'old granted-only gate gone');
ok(server.includes("'analytics_storage':'${(cspStore.getStore() || {}).consent === 'granted' ? 'granted' : 'denied'}'"), 'storage denied by default, granted only on consent');
ok((server.match(/G-40KVER82VY/g) || []).length >= 2, 'measurement id in layout');
ok(server.includes("'ga-cookieless'") && server.includes("'ga-granted'") && server.includes("'noga'"), 'page cache variants split by consent state');
ok(server.includes('cookieless mode, with no analytics cookies'), 'banner discloses cookieless counting');
ok(server.includes('Essential only stops even cookieless counting'), 'banner discloses opt-out');
ok(consent.includes("loadGa(); grant();"), 'stored grant loads tag (returning consenters counted)');
ok(consent.includes("analytics_storage: 'denied' }); closePanel"), 'essential only updates consent to denied immediately');
// layout() is the single template: priest, parish, home, browse all via page()
ok(server.includes('function page(title, inner'), 'single page template');
console.log(`test-ga-cookieless-jan1: ${n - fail}/${n}`);
process.exit(fail ? 1 : 0);
