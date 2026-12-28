'use strict';
// Dec 28, 2026 spec steps 1-6: DB outage 503/notice, caching,
// daily timers, bot rate limit. Source asserts + unit checks; the
// live dead-DB behaviour is covered by test-batch5's harness style.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { isDbUnavailable, outageNotice, retryAfterSeconds, NEON_RESET_AT } = require('../lib/db-outage');
const { PublicPageCache, ttlForKey } = require('../lib/page-cache');
const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

let n = 0;
const check = (name, fn) => { fn(); n += 1; console.log('ok -', name); };

check('quota/connection errors classify as DB unavailable', () => {
  assert.ok(isDbUnavailable(new Error('Your project has exceeded the compute time quota')));
  assert.ok(isDbUnavailable(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })));
  assert.ok(isDbUnavailable(new Error('Connection terminated unexpectedly')));
  assert.ok(!isDbUnavailable(new Error('syntax error at or near "SELEC"')));
  assert.ok(!isDbUnavailable(null));
});

check('notice names January 1 only before the reset', () => {
  assert.ok(outageNotice(NEON_RESET_AT - 1000).includes('return on January 1'));
  assert.ok(!outageNotice(NEON_RESET_AT + 1000).includes('January 1'));
  assert.ok(retryAfterSeconds(NEON_RESET_AT - 3600e3) === 3600);
  assert.ok(retryAfterSeconds(NEON_RESET_AT + 1000) === 3600);
});

check('global handler: DB error is 503 + Retry-After + noindex, never 500', () => {
  const h = s.slice(s.indexOf("app.use((err, req, res, next)"));
  assert.ok(h.includes('isDbUnavailable(err)'));
  assert.ok(h.includes("res.setHeader('Retry-After', retryAfterSeconds())"));
  assert.ok(h.includes("res.setHeader('X-Robots-Tag', 'noindex, follow')"));
  assert.ok(h.includes('sendErrorPage(res, 503'));
  assert.ok(!s.includes('Give it a minute'));
});

check('sitemap outage is 503 with Retry-After and noindex', () => {
  assert.ok(!s.includes("res.status(500).type('text/plain').send('sitemap unavailable')"));
  assert.strictEqual((s.match(/sitemap temporarily unavailable/g) || []).length, 2);
});

check('search suggest and browse show notice, not empty results', () => {
  assert.ok(s.includes('res.status(503).json({ ...empty, notice: outageNotice() })'));
  assert.ok((s.match(/if \(isDbUnavailable\(e\)\) throw e;/g) || []).length >= 3);
});

check('page cache TTLs: profile/location 6h, home/browse 1h, static 24h', () => {
  assert.strictEqual(ttlForKey('/priest/42|noga'), 6 * 3600e3);
  assert.strictEqual(ttlForKey('/place/erie|noga'), 6 * 3600e3);
  assert.strictEqual(ttlForKey('/|noga'), 3600e3);
  assert.strictEqual(ttlForKey('/browse?q=Smith|noga'), 3600e3);
  assert.strictEqual(ttlForKey('/about|noga'), 24 * 3600e3);
});

check('stale-on-error keeps expired entry; review approval clears profile', () => {
  let now = 1000000;
  const c = new PublicPageCache({ now: () => now });
  c.set('/priest/7|noga', '<html>profile</html>');
  c.set('/|noga', '<html>home</html>');
  now += 7 * 3600e3;
  assert.strictEqual(c.get('/priest/7|noga'), null);
  assert.strictEqual(c.getStale('/priest/7|noga'), '<html>profile</html>');
  c.invalidateProfile(7);
  assert.strictEqual(c.getStale('/priest/7|noga'), null);
  assert.strictEqual(c.getStale('/|noga'), null);
  assert.ok(s.includes("res.setHeader('X-RMF-Cache', 'stale')"));
  assert.ok(s.includes('publicPageCache.invalidateProfile(pid)'));
});

check('nothing wakes the DB on a timer more than daily', () => {
  assert.ok(!/setInterval\([^)]*6 \* 60 \* 60 \* 1000\)/.test(s), 'no 6h DB tick remains');
  for (const fn of ['refreshSiteChoices()', 'runAv', 'runRv', 'runFresh']) {
    assert.ok(s.includes(`setInterval(${fn === 'refreshSiteChoices()' ? '() => refreshSiteChoices()' : fn}, 24 * 60 * 60 * 1000)`), fn + ' daily');
  }
  const healthz = s.slice(s.indexOf("app.get('/healthz'"), s.indexOf("app.get('/.well-known/security.txt'"));
  assert.ok(!healthz.includes('pool.query'));
});

check('bot limiter: unverified bots 20/min, verified Google/Bing exempt', () => {
  assert.ok(s.includes('const botLimiter = makeRateLimiter({ windowMs: 60 * 1000, max: 20'));
  assert.ok(s.includes('BOT_UA_RE.test'));
  assert.ok(s.includes('isVerifiedCrawler(req, (ok) => {'));
  assert.ok(s.includes("[/googlebot|google-inspectiontool|adsbot-google/i, ['.googlebot.com', '.google.com']]"));
  assert.ok(s.includes("[/bingbot|adidxbot|bingpreview/i, ['.search.msn.com']]"));
});

console.log(`\n${n} checks passed`);
