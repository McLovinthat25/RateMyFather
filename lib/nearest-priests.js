'use strict';
// Nearest-priest recommendations after a review (Mikey, Dec 28 2026):
// the closest 2-3 priests to the one just reviewed, ordered by
// proximity, never padded with far or ineligible men.
//
// Proximity uses the best location data already held, in order:
//   1. same parish (parish + city + state identity)
//   2. real coordinates on both sides (worship-site lat/lng): haversine
//      miles, the only case where a distance is printed
//   3. ZIP codes on both sides (priest or parish entity): numeric ZIP
//      closeness, labelled as a ZIP area, never as miles
//   4. same city + state
//   5. same diocese code within the same state (nearby area)
// Anything farther is not "nearby" and is not shown. No distance is
// invented from ZIPs or city names.
const EXCLUDED_LIFE = new Set(['deceased', 'retired', 'laicized', 'removed', 'opted_out', 'suspended', 'on_leave', 'bishop']);
const norm = (v) => String(v || '').trim().toLowerCase();
const zipOf = (p) => {
  const z = String((p && (p.zip || p.parish_zip)) || '').trim();
  return /^\d{5}$/.test(z) ? z : '';
};
const coordsOf = (p) => {
  const lat = Number(p && (p.latitude != null ? p.latitude : p.lat));
  const lng = Number(p && (p.longitude != null ? p.longitude : p.lng));
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0)
    ? { lat, lng } : null;
};
function haversineMiles(a, b) {
  const R = 3958.8, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
function isEligible(origin, p) {
  if (!p || Number(p.id) === Number(origin && origin.id)) return false;
  if (p.status && p.status !== 'approved') return false;
  if (p.ratings_off) return false;
  if (p.reviewable === false) return false;
  if (EXCLUDED_LIFE.has(norm(p.life_status))) return false;
  return true;
}
// Returns { score, label, miles } or null when not honestly nearby.
// Lower score = closer. Bands keep unlike measures from pretending to
// be one scale: parish < coordinates < ZIP < city < diocese.
function proximity(origin, p) {
  if (!origin || !p) return null;
  const samePlace = norm(origin.city) && norm(origin.city) === norm(p.city)
    && norm(origin.state) && norm(origin.state) === norm(p.state);
  if (samePlace && norm(origin.parish) && norm(origin.parish) === norm(p.parish)) {
    return { score: 0, label: 'Same parish', miles: null };
  }
  const a = coordsOf(origin), b = coordsOf(p);
  if (a && b) {
    const miles = haversineMiles(a, b);
    if (miles > 60) return null; // beyond nearby, never pad
    const label = miles < 1 ? 'Under a mile away'
      : `About ${miles < 10 ? Math.max(1, Math.round(miles)) : Math.round(miles / 5) * 5} miles away`;
    return { score: 10 + miles, label, miles };
  }
  const za = zipOf(origin), zb = zipOf(p);
  if (za && zb) {
    const diff = Math.abs(Number(za) - Number(zb));
    if (diff === 0) return { score: 100, label: 'Same ZIP code area', miles: null };
    if (za.slice(0, 3) === zb.slice(0, 3)) return { score: 110 + diff / 100, label: 'Nearby ZIP code area', miles: null };
    if (samePlace) return { score: 200, label: `Same city, ${p.city}`, miles: null };
    return null;
  }
  if (samePlace) return { score: 200, label: `Same city, ${p.city}`, miles: null };
  if (norm(origin.state) && norm(origin.state) === norm(p.state)
      && norm(origin.diocese_code) && norm(origin.diocese_code) === norm(p.diocese_code)) {
    return { score: 300, label: 'Nearby area, same diocese', miles: null };
  }
  return null;
}
function rankNearest(origin, candidates, limit = 3) {
  return (candidates || [])
    .filter((p) => isEligible(origin, p))
    .map((p) => ({ priest: p, prox: proximity(origin, p) }))
    .filter((x) => x.prox)
    .sort((x, y) => x.prox.score - y.prox.score
      || String(x.priest.name || '').localeCompare(String(y.priest.name || ''))
      || Number(x.priest.id) - Number(y.priest.id))
    .slice(0, Math.max(0, limit))
    .map((x) => ({ ...x.priest, proximity_label: x.prox.label, proximity_miles: x.prox.miles }));
}
// Long-lived cache: nearest neighbours change rarely, and the lookup
// must not add meaningful Neon compute. 24h fresh, stale-on-error,
// bounded. Owner actions clear it via invalidatePublicCaches.
class NearestCache {
  constructor({ ttlMs = 24 * 60 * 60 * 1000, maxEntries = 500, now = Date.now } = {}) {
    this.ttlMs = ttlMs; this.maxEntries = maxEntries; this.now = now;
    this.entries = new Map();
  }
  get(id) {
    const hit = this.entries.get(Number(id));
    return hit && this.now() - hit.at < this.ttlMs ? hit.rows : null;
  }
  getStale(id) {
    const hit = this.entries.get(Number(id));
    return hit ? hit.rows : null;
  }
  set(id, rows) {
    this.entries.delete(Number(id));
    this.entries.set(Number(id), { at: this.now(), rows });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }
  clear() { this.entries.clear(); }
}
// DB-down contract: any failure returns stale cache or [], never throws,
// so the thank-you page always renders.
async function nearestWithCache(cache, origin, fetchCandidates, limit = 3) {
  const fresh = cache.get(origin && origin.id);
  if (fresh) return fresh;
  try {
    const rows = rankNearest(origin, await fetchCandidates(), limit);
    cache.set(origin.id, rows);
    return rows;
  } catch (e) {
    return cache.getStale(origin && origin.id) || [];
  }
}
module.exports = { rankNearest, proximity, isEligible, haversineMiles, NearestCache, nearestWithCache };
