'use strict';
// Round 8 Part K (Dec 22, 2026): security, speed and the last
// step of a review, K-1..K-5. Pure-helper assertions, source
// checks, and a SAFE local lock test: a throwaway server on
// localhost with a test secret and an unreachable database, so
// six wrong attempts lock only that process, never production.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const cache = require('../lib/page-cache');
const copy = require('../lib/review-copy');
let failures = 0;
function ok(cond, label) { if (!cond) { failures++; console.error('FAIL:', label); } }
function has(hay, needle, label) { ok(hay.includes(needle), label + ' (missing: ' + needle.slice(0, 90) + ')'); }
function lacks(hay, needle, label) { ok(!hay.includes(needle), label + ' (found: ' + needle.slice(0, 90) + ')'); }
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// K-5 exact screen, both links, held/live clarifiers preserved.
const held = copy.reviewThankYouHtml({ displayName: 'Fr. John Smith', parish: 'St. Mary', parishHref: '/parish/pa/erie/st-mary#listed-priests', priestId: 7, status: 'pending', ratings: { pace: 4, homily: 5, likability: 5 }, esc });
ok(held.includes('<h1>Thank you.</h1><p>Your ratings are counted. Written comments are read by a person before they appear, usually within 3 days. Fr. John Smith\u2019s score appears once three visitors have shared.</p>'), 'K-5 exact wording');
ok(held.includes('<a class="btn" href="/priest/7">Back to the profile</a>'), 'K-5 back link');
ok(held.includes('>Rate another priest at St. Mary</a>'), 'K-5 rate-another link exact label');
ok(held.includes('not live yet') && held.includes('Serious concern?'), 'K-5 held clarifier and signpost preserved');
const live = copy.reviewThankYouHtml({ displayName: 'Fr. John Smith', parish: null, parishHref: '', priestId: 7, status: 'approved', ratings: null, esc });
ok(live.includes('Your review is live') && live.includes('href="/browse">Rate another priest</a>'), 'K-5 live clarifier, no-parish fallback');
has(server, 'reviewThankYouHtml({', 'K-5 wired in review POST');
has(server, 'What happens next: your ratings are counted.', 'K-5 form says what happens next');
lacks(server, 'Rate another priest here', 'K-5 duplicate rate-another gone');

// K-3/K-4 cache eligibility and per-visitor re-minting.
for (const p of ['/', '/browse', '/priest/123', '/place/pa/erie', '/diocese/erie', '/state/pa', '/parish/pa/erie/st-mary', '/location/pa/erie/st-mary', '/about', '/how', '/for-priests']) {
  ok(cache.isCacheablePublicPage('GET', p), 'K-3 cacheable ' + p);
}
for (const p of ['/owner', '/owner/login', '/priest/123/review', '/priest/123/correct', '/api/search/suggest', '/games', '/add-priest', '/report', '/legal', '/removal/code', '/sitemap.xml', '/healthz', '/og/priest/1.png']) {
  ok(!cache.isCacheablePublicPage('GET', p), 'K-3 never cached ' + p);
}
ok(!cache.isCacheablePublicPage('POST', '/priest/123'), 'K-3 POST never cached');
ok(cache.TTL_MS === 60 * 60 * 1000 && cache.PROFILE_TTL_MS === 6 * 60 * 60 * 1000, 'K-3 home/browse 1h, profile 6h (Dec 28 caching spec)');
const stored = cache.storeBody('<script nonce="NONCE1"></script><input name="rmf_form_ts" value="TOKEN1"><input name="rmf_form_ts" value="TOKEN2">', 'NONCE1');
ok(!stored.includes('NONCE1') && !stored.includes('TOKEN1') && !stored.includes('TOKEN2'), 'K-3 stored body carries no visitor values');
let n = 0;
const rendered = cache.renderBody(stored, 'NONCE2', () => 'FRESH' + (++n));
ok(rendered.includes('nonce="NONCE2"') && rendered.includes('value="FRESH1"') && rendered.includes('value="FRESH2"'), 'K-3 nonce and form tokens re-minted per serve');
let now = 1000;
const c = new cache.PublicPageCache({ now: () => now });
c.set('/priest/7|noga', 'A'); c.set('/priest/7|ga', 'B'); c.set('/priest/8|noga', 'C');
c.set('/|noga', 'H'); c.set('/browse?q=erie|noga', 'S'); c.set('/place/pa/erie|noga', 'L');
c.invalidateProfile(7);
ok(c.get('/priest/7|noga') === null && c.get('/priest/7|ga') === null, 'K-3 approval clears profile, both variants');
ok(c.get('/priest/8|noga') === 'C' && c.get('/place/pa/erie|noga') === 'L', 'K-3 other pages survive targeted clear');
ok(c.get('/|noga') === null && c.get('/browse?q=erie|noga') === null, 'K-3 count pages cleared with profile');
now += cache.TTL_MS;
ok(c.get('/priest/8|noga') === 'C', 'K-3 profile still fresh at 1h');
now += cache.PROFILE_TTL_MS;
ok(c.get('/priest/8|noga') === null && c.getStale('/priest/8|noga') === 'C', 'K-3 profile expires at 6h, stale kept for outage');
has(server, 'publicPageCache.invalidateProfile(pid)', 'K-3 auto-approval invalidates');
has(server, 'publicPageCache.clear(); canonicalCountCache.clear();', 'K-3 owner actions clear all');
has(server, "__Host-rmf_owner=", 'K-3 owner cookie bypass');
lacks(server, 'browsePageCache', 'K-4 old 60s browse cache superseded');

// K-1/K-2 source shape.
lacks(server, 'set OWNER_TOTP_SECRET to turn on', 'K-1 setup note off public page');
lacks(server, 'Second factor is on.', 'K-1 no on/off tell');
lacks(server, 'not configured on this deployment', 'K-1 no config tell');
has(server, 'Second factor code <span class="vault-optional">(only if you turned it on)</span>', 'K-1 code field always shown');
has(server, 'Add an authenticator app', 'K-1/L-2 guidance behind sign-in');
has(server, "rec.blockedUntil = now + 15 * 60 * 1000", 'K-2 lock is 15 minutes');
has(server, 'const newlyLocked = rec.count === 5;', 'K-2 one alert per lock');
has(server, "audit('owner_login_lockout'", 'K-2 dashboard alert recorded');
has(server, 'No mail service is configured, so this dashboard alert is the alert.', 'K-2 email fallback stated');
has(server, "app.post('/owner/login-alert-ack'", 'K-2 alert acknowledgeable, never a dead end');

// Preserve prior steers in the touched surfaces.
has(server, 'Invite your parish', 'share block preserved');
has(server, 'Buy the creator a coffee', 'coffee support preserved');
has(server, 'vault--unlocked', 'vault swing preserved');

async function localLockTest() {
  const port = 3199;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), OWNER_SECRET: 'test-secret-k', DATABASE_URL: 'postgres://127.0.0.1:1/unreachable', RESEND_API_KEY: '', MAIL_WEBHOOK_URL: '', OWNER_TOTP_SECRET: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { const r = await fetch(base + '/owner/login'); up = r.status === 200; if (up) {
        const html = await r.text();
        ok(html.includes('name="secret"') && html.includes('name="code"'), 'K-1 live-local secret and code fields');
        ok(!/OWNER_TOTP|Second factor is (on|off)|not configured/.test(html), 'K-1 live-local nothing about configuration');
      } } catch (e) { await new Promise((r) => setTimeout(r, 500)); }
    }
    ok(up, 'local server came up');
    if (!up) return;
    // K-3 integration: static public page caches, nonce re-minted.
    const r1 = await fetch(base + '/terms'); const b1 = await r1.text();
    const r2 = await fetch(base + '/terms'); const b2 = await r2.text();
    ok(r2.headers.get('x-rmf-cache') === 'hit', 'K-3 second serve is a cache hit');
    const nonceOf = (h) => (h.match(/nonce="([^"]+)"/) || [])[1];
    ok(nonceOf(b1) && nonceOf(b2) && nonceOf(b1) !== nonceOf(b2), 'K-3 cached serve carries a fresh nonce');
    ok((r2.headers.get('content-security-policy') || '').includes(nonceOf(b2)), 'K-3 CSP header matches body nonce');
    // K-2: six wrong attempts produce a lock; correct secret is
    // refused too while locked; exactly one alert fires.
    const post = (secret) => fetch(base + '/owner/login', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'secret=' + encodeURIComponent(secret) + '&code=',
    }).then((r) => r.status);
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push(await post('wrong-' + i));
    ok(JSON.stringify(statuses) === JSON.stringify([403, 403, 403, 403, 403, 429]), 'K-2 six wrong attempts lock: ' + statuses.join(','));
    ok(await post('test-secret-k') === 429, 'K-2 correct secret refused while locked');
    await new Promise((r) => setTimeout(r, 800));
    ok((log.match(/owner login LOCKED/g) || []).length === 1, 'K-2 exactly one lock alert');
    ok(log.includes('dashboard alert stands'), 'K-2 no-mail fallback logged');
  } finally {
    child.kill('SIGKILL');
  }
}

localLockTest().then(() => {
  if (failures) { console.error(failures + ' Round 8 Part K failures'); process.exit(1); }
  console.log('test-round8-k: all assertions passed (incl. safe local lock test)');
}).catch((e) => { console.error('test-round8-k error', e); process.exit(1); });
