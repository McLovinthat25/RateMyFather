'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const { isBlockedAddress, hostAllowed, createPoliteFetcher } = require('../lib/polite-fetch');
const { screenReview } = require('../lib/screening');

(async () => {
  // SSRF address guard
  for (const a of ['127.0.0.1','10.0.0.5','169.254.169.254','192.168.1.1','100.64.0.1','0.0.0.0','::1','::ffff:7f00:1','fe80::1','fd00::1']) assert(isBlockedAddress(a), a);
  for (const a of ['8.8.8.8','1.1.1.1','2606:4700:4700::1111']) assert(!isBlockedAddress(a), a);
  assert.strictEqual(await hostAllowed('example.com', async () => [{ address: '93.184.216.34' }]), true);
  assert.strictEqual(await hostAllowed('evil.example', async () => [{ address: '127.0.0.1' }]), false);
  assert.strictEqual(await hostAllowed('localhost', async () => [{ address: '8.8.8.8' }]), false);
  // Redirect to private host is blocked, never followed
  const fetcher = createPoliteFetcher({ delayMs: 0, lookup: async () => [{ address: '93.184.216.34' }] });
  const fake = async (url) => {
    if (url.endsWith('/robots.txt')) return { status: 404, headers: { get: () => null }, text: async () => '' };
    return { status: 302, headers: { get: (h) => h === 'location' ? 'http://169.254.169.254/latest/meta-data/' : null } };
  };
  const r = await fetcher.politeFetch('https://example.com/page', fake);
  assert.strictEqual(r.blocked, 'private-host');
  // Negative written review: single low category holds even if average > 2.5
  const held = screenReview('The homily was hard to follow and I left confused about the readings.', '', { homily: 2, likability: 5, pace: 3 });
  assert.strictEqual(held.outcome, 'hold');
  // Server wiring
  for (const needle of ['legal_interim_hide', "object-src 'none'", 'rateLimiterMaps', 'parish_daily_contrib_purged', 'expired_owner_sessions_purged', "consent !== 'granted'", 'form-errors']) {
    assert(server.includes(needle), needle);
  }
  assert(!server.includes('cookieless measurement pings'));
  for (const needle of ['VERSE_POOL', 'ESV Text Edition: 2025', "'/dmca'", 'not copied from another source']) assert(server.includes(needle), needle);
  const bf = screenReview('He denied communion to my sister last Sunday and it was humiliating.', '', { homily: 3, likability: 3, pace: 3 });
  assert.strictEqual(bf.blocked, true, 'borderline factual must be blocked');
  console.log('test-legal-hardening-dec21 ok');
})().catch((e) => { console.error(e); process.exit(1); });
