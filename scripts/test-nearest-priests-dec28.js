'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { rankNearest, proximity, NearestCache, nearestWithCache } = require('../lib/nearest-priests');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

const origin = { id: 1, name: 'Alpha, A', parish: 'St. Mary', city: 'Erie', state: 'PA', zip: '16501', diocese_code: 'ERI', life_status: 'active', status: 'approved' };
const cand = (id, extra) => ({ id, name: `P${id}, X`, parish: 'St. Other', city: 'Erie', state: 'PA', diocese_code: 'ERI', life_status: 'active', status: 'approved', ...extra });

// Ordering: same parish < same ZIP < nearby ZIP < same city < same diocese; cap 3.
let rows = rankNearest(origin, [
  cand(6, { city: 'Meadville' }),                       // same diocese
  cand(5, {}),                                          // same city, no zip
  cand(4, { zip: '16510' }),                            // nearby ZIP
  cand(3, { zip: '16501' }),                            // same ZIP
  cand(2, { parish: 'St. Mary' }),                      // same parish
]);
ok(rows.length === 3 && rows.map(r => r.id).join() === '2,3,4', 'closest 3 ordered, capped');
ok(rows[0].proximity_label === 'Same parish' && rows[1].proximity_label === 'Same ZIP code area', 'honest labels, no invented miles');
ok(rows.every(r => r.proximity_miles === null), 'no miles without coordinates');

// Coordinates: real distance, nearest first, >60mi excluded.
const o2 = { ...origin, latitude: 42.1292, longitude: -80.0851 };
rows = rankNearest(o2, [
  cand(10, { city: 'North East', latitude: 42.2131, longitude: -79.8356 }),
  cand(11, { latitude: 42.14, longitude: -80.09 }),
  cand(12, { city: 'Pittsburgh', latitude: 40.4406, longitude: -79.9959 }),
]);
ok(rows.map(r => r.id).join() === '11,10', 'coordinate order, far excluded not padded');
ok(/mile/.test(rows[0].proximity_label) && rows[0].proximity_miles > 0, 'distance only from coordinates');

// Exclusions: self, removed/retired/deceased/opted out, ratings off, unpublished, unreviewable.
rows = rankNearest(origin, [
  cand(1, { parish: 'St. Mary' }),
  cand(20, { parish: 'St. Mary', life_status: 'removed' }),
  cand(21, { parish: 'St. Mary', life_status: 'retired' }),
  cand(22, { parish: 'St. Mary', life_status: 'deceased' }),
  cand(23, { parish: 'St. Mary', life_status: 'opted_out' }),
  cand(24, { parish: 'St. Mary', ratings_off: true }),
  cand(25, { parish: 'St. Mary', status: 'pending' }),
  cand(26, { parish: 'St. Mary', reviewable: false }),
  cand(27, { parish: 'St. Mary' }),
]);
ok(rows.length === 1 && rows[0].id === 27, 'all exclusion rules, fewer than 3 shown as-is');

// Far / unrelated never pads.
ok(rankNearest(origin, [cand(30, { city: 'Austin', state: 'TX', diocese_code: 'AUS', zip: '78701' })]).length === 0, 'far priest not recommended');
ok(proximity(origin, cand(31, { city: 'Austin', state: 'TX', diocese_code: 'ERI' })) === null, 'diocese code alone across states is not geography');

// DB-down fallback + cache + stale-on-error.
(async () => {
  const cache = new NearestCache({ ttlMs: 1000, now: () => 0 });
  ok((await nearestWithCache(cache, origin, async () => { throw new Error('neon capped'); })).length === 0, 'DB down: empty, no throw');
  const got = await nearestWithCache(cache, origin, async () => [cand(40, { parish: 'St. Mary' })]);
  ok(got.length === 1 && got[0].id === 40, 'fetch ranks and caches');
  let calls = 0;
  await nearestWithCache(cache, origin, async () => { calls++; return []; });
  ok(calls === 0, 'fresh cache serves without DB');
  const stale = new NearestCache({ ttlMs: -1 });
  stale.set(1, got);
  ok((await nearestWithCache(stale, origin, async () => { throw new Error('down'); }))[0].id === 40, 'stale-on-error');

  // Server wiring: thank-you renders block, score gate reused, cache cleared on owner action.
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  ok(server.includes('nearestPriestsHtml') && server.includes('${thankYou}${nearestHtml}${pewShare}'), 'block on thank-you page');
  ok(server.includes('nearestCache.clear()'), 'owner invalidation clears nearest cache');
  ok(/scoreVisible\(q, q\)/.test(server), 'numeric score only via 3-review/3-source gate');
  ok(server.includes('COALESCE(p2.ratings_off, false) = false') && server.includes('verifiedCurrentSqlFor'), 'SQL excludes ratings-off, requires verified current');
  ok(server.includes('nearest-priests pew-share card--ruled') && server.includes('class="badge"'), 'reuses burgundy/amber card and badge styling, no CSS budget cost');
  console.log(`nearest-priests: ${n} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
