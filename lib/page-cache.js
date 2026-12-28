'use strict';
// Round 8 K-3/K-4 (Dec 22, 2026), extended Dec 28, 2026 (Mikey's
// caching spec): rendered public pages cached in the application.
// Profiles and location pages (the bulk of crawler traffic, and
// mostly priests with no reviews) hold for 6 hours; home and
// browse hold 1 hour so the daily rated-priests rotation and
// review counts stay fresh; static pages hold 24 hours. A review
// approval clears that profile at once (invalidateProfile), and
// every owner action clears the whole cache, so a long TTL never
// hides an approved review or a removal. An expired entry is
// still served if the re-render fails (stale-on-error), so a
// database outage degrades to slightly old pages, not errors. Only public, non-personal GET
// pages are eligible: home, browse/search, profiles, location
// pages and the static information pages. Forms, owner pages, API
// routes, games (live leaderboards), sitemaps and anything with a
// token in the address are never cached.
//
// A stored body never carries one visitor's secrets into another
// visitor's response: the per-request CSP nonce and every signed
// form-guard timestamp are replaced with placeholders before
// storage and re-minted fresh on every serve. The consent variant
// is part of the key, so the analytics script block can never leak
// across consent choices. Owner-cookie requests bypass the cache
// entirely in server.js.

const TTL_MS = 60 * 60 * 1000;
const PROFILE_TTL_MS = 6 * 60 * 60 * 1000;
const STATIC_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 400;

function ttlForKey(key) {
  const path = String(key || '').split('|')[0].split('?')[0];
  if (/^\/priest\/\d+$/.test(path)) return PROFILE_TTL_MS;
  if (/^\/(?:place|diocese|state|parish|location)\//.test(path)) return PROFILE_TTL_MS;
  if (STATIC_PAGES.has(path) && path !== '/') return STATIC_TTL_MS;
  return TTL_MS;
}
const MAX_BODY_BYTES = 300 * 1024;
const NONCE_PLACEHOLDER = '__RMF_NONCE__';
const FORM_TS_PLACEHOLDER = '__RMF_FORM_TS__';

const STATIC_PAGES = new Set([
  '/', '/about', '/how', '/for-priests', '/contact', '/accessibility',
  '/terms', '/privacy', '/dmca', '/moderation',
]);

function isCacheablePublicPage(method, pathname) {
  if (method !== 'GET') return false;
  const p = String(pathname || '');
  if (STATIC_PAGES.has(p)) return true;
  if (p === '/browse') return true;
  if (/^\/priest\/\d+$/.test(p)) return true;
  if (/^\/(?:place|diocese|state|parish|location)\//.test(p)) return true;
  return false;
}

// Replace per-visitor values with placeholders for storage.
function storeBody(body, nonce) {
  let out = String(body);
  if (nonce) out = out.split(nonce).join(NONCE_PLACEHOLDER);
  out = out.replace(/(name="rmf_form_ts" value=")[^"]*(")/g, '$1' + FORM_TS_PLACEHOLDER + '$2');
  return out;
}

// Re-mint per-visitor values on serve. freshFormToken is called
// once per placeholder so every form gets its own signed token.
function renderBody(stored, nonce, freshFormToken) {
  let out = String(stored);
  if (nonce) out = out.split(NONCE_PLACEHOLDER).join(nonce);
  if (typeof freshFormToken === 'function') {
    out = out.replace(new RegExp(FORM_TS_PLACEHOLDER, 'g'), () => freshFormToken());
  }
  return out;
}

class PublicPageCache {
  constructor({ ttlMs = TTL_MS, maxEntries = MAX_ENTRIES, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map(); // key -> { at, body } insertion ordered
  }

  get(key) {
    const hit = this.entries.get(key);
    if (!hit) return null;
    if (this.now() - hit.at >= ttlForKey(key)) {
      return null; // kept for stale-on-error; eviction bounds size
    }
    // Refresh recency so hot pages survive eviction.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.body;
  }

  set(key, body) {
    if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BODY_BYTES) return false;
    this.entries.delete(key);
    this.entries.set(key, { at: this.now(), body });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
    return true;
  }

  // K-3: a review approval clears that profile's entry (every
  // consent variant) plus the aggregate pages that print review
  // counts, so the next visitor sees the new count at once.
  invalidateProfile(priestId) {
    const profilePrefix = `/priest/${Number(priestId)}|`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(profilePrefix) || key.startsWith('/|') || key.startsWith('/browse')) {
        this.entries.delete(key);
      }
    }
  }

  // Expired-but-present body for stale-on-error serving.
  getStale(key) {
    const hit = this.entries.get(key);
    return hit ? hit.body : null;
  }

  clear() { this.entries.clear(); }
  get size() { return this.entries.size; }
}

module.exports = {
  TTL_MS, PROFILE_TTL_MS, STATIC_TTL_MS, MAX_ENTRIES, MAX_BODY_BYTES, ttlForKey,
  NONCE_PLACEHOLDER, FORM_TS_PLACEHOLDER,
  isCacheablePublicPage, storeBody, renderBody, PublicPageCache,
};
