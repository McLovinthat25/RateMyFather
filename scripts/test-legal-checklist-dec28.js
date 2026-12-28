// Legal checklist Dec 28, 2026: cookie policy page, working footer
// consent control, accurate consent copy, Ko-fi/refund terms, and
// add-a-priest form consent. Static checks only; no DB, no submissions.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/style.css'), 'utf8');
let fails = 0;
const ok = (cond, name) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); if (!cond) fails++; };

ok(server.includes('id="consent-open"'), 'footer Privacy & cookies button exists (consent panel opener)');
ok(server.includes('href="/cookies"'), 'footer links Cookie Policy');
ok(!server.includes('counts visits with Google Analytics in cookieless mode'), 'consent banner no longer claims cookieless counting');
ok(server.includes('nothing is sent to Google, unless you allow analytics'), 'consent banner states GA off until allowed');
ok(server.includes("app.get('/cookies'"), '/cookies route exists');
for (const needle of ['rmf_consent', '__Host-rmf_src', '__Host-rmf_owner', 'Global Privacy Control', 'saved-priests list']) {
  ok(server.includes(needle), 'cookie policy names ' + needle);
}
ok(server.includes("app.get('/cookie-policy'"), '/cookie-policy redirects to /cookies');
ok(server.includes('id="coffee-and-refunds"'), 'terms coffee/refunds section exists');
ok(server.includes('RateMyFather sells nothing on this site'), 'terms state no on-site sales');
ok(server.includes('refund requests for a coffee payment are handled through Ko-fi'), 'terms route coffee refunds to Ko-fi');
ok(server.includes("app.get('/refunds'"), '/refunds redirects to terms section');
ok(server.includes('This listing is accurate to the best of my knowledge, and I agree to the Terms of Use and Content Policy.'), 'add-a-priest consent checkbox label');
ok(server.includes("if (!req.body.agree) return fail([{ field: 'agree'"), 'add-a-priest consent enforced server-side');
ok(server.includes("'/terms', '/privacy', '/cookies',"), 'sitemap static paths include /cookies');
ok(css.includes('.footer-nav .footer-btn{background:none'), 'footer consent button styled as footer link');
ok(!/designated agent registration is claimed(?<!No )/.test(server.replace('No designated agent registration is claimed.', '')), 'no false DMCA agent claim');

if (fails) { console.error(fails + ' failures'); process.exit(1); }
console.log('legal checklist dec28: all checks pass');
