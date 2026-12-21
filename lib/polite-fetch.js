'use strict';
// Fetcher politeness foundations (Batch 4, D-2, Dec 8, 2026).
//
// Evidence fetching against diocese/parish official sites now goes
// through this layer: an honest User-Agent identifying the site
// with a contact address, a robots.txt check per origin, per-host
// serialization with a delay between requests, and 429 handling
// (Retry-After honored as a hard stop for that host, no retry
// storm). It never circumvents a paywall, login, or bot wall: a
// 401/403 is returned as-is for the caller to treat as "no
// evidence", exactly as before.
//
// Scope note: web-search discovery (Bing) and the Wikidata API are
// NOT routed through here. Wikidata already receives an honest UA;
// search discovery is not evidence fetching and changing its UA
// would only degrade discovery. Every page that can become
// evidence (ctxFetch in lib/auto-verify.js, including WordPress
// REST search on the evidence host itself) is polite-fetched.
//
// Robots semantics: groups for our UA token ("RateMyFather") win
// over "*" groups; Allow beats Disallow at equal-or-longer match
// length (longest-match rule). If robots.txt cannot be fetched
// (network error or 5xx) we fail OPEN, matching common crawler
// practice, but a parsed Disallow is always honored. A 404 means
// no restrictions.

const net = require('net');
const dns = require('dns').promises;
// SSRF guard (Dec 21, 2026): every hop is revalidated, hostnames are
// resolved and any non-public address blocks the fetch. Residual
// TOCTOU between resolve and connect is accepted for this blind-
// fetch surface; redirects can no longer smuggle a private target.
const BLOCKED = new net.BlockList();
for (const [netAddr, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]]) BLOCKED.addSubnet(netAddr, prefix, 'ipv4');
for (const [netAddr, prefix] of [['::',128],['::1',128],['64:ff9b::',96],['100::',64],['2001:db8::',32],['fc00::',7],['fe80::',10],['ff00::',8]]) BLOCKED.addSubnet(netAddr, prefix, 'ipv6');
function isBlockedAddress(addr) {
  let a = String(addr || '').toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/) || a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped && mapped.length === 2) a = mapped[1];
  else if (mapped) { const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16); a = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`; }
  const fam = net.isIP(a);
  if (!fam) return true;
  return BLOCKED.check(a, fam === 4 ? 'ipv4' : 'ipv6');
}
async function hostAllowed(hostname, lookupImpl) {
  const hn = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!hn || hn === 'localhost' || hn.endsWith('.local') || hn.endsWith('.internal') || hn.endsWith('.home.arpa')) return false;
  if (net.isIP(hn)) return !isBlockedAddress(hn);
  try {
    const records = await (lookupImpl || ((h) => dns.lookup(h, { all: true, verbatim: true })))(hn);
    const list = Array.isArray(records) ? records : [records];
    return list.length > 0 && list.every((r) => !isBlockedAddress(r.address || r));
  } catch (e) { return false; }
}
const USER_AGENT = 'RateMyFather/1.0 (+https://ratemyfather.com/about; contact: ratemyfather@gmail.com)';
const UA_TOKEN = 'ratemyfather';
const DEFAULT_DELAY_MS = 1000;

function parseRobots(text) {
  const groups = [];
  let current = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (!current || current.rules.length) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if ((field === 'disallow' || field === 'allow') && current) {
      current.rules.push({ type: field, path: value });
    }
  }
  return groups;
}

// Does robots.txt text permit `path` for our UA token?
function robotsAllows(text, path, uaToken) {
  const token = String(uaToken || UA_TOKEN).toLowerCase();
  const groups = parseRobots(text);
  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && token.includes(a)));
  const applicable = specific.length ? specific : groups.filter((g) => g.agents.includes('*'));
  let best = null;
  for (const g of applicable) {
    for (const rule of g.rules) {
      if (!rule.path) continue; // empty Disallow = allow all
      const pattern = rule.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*');
      const re = new RegExp('^' + pattern + (rule.path.endsWith('$') ? '' : ''));
      if (re.test(path)) {
        const len = rule.path.length;
        if (!best || len > best.len || (len === best.len && rule.type === 'allow')) {
          best = { len, type: rule.type };
        }
      }
    }
  }
  return !best || best.type === 'allow';
}

function parseRetryAfterMs(value, nowMs) {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const t = Date.parse(value);
  if (!Number.isNaN(t)) return Math.max(0, t - (nowMs || Date.now()));
  return null;
}

// A polite fetcher with injectable fetch/clock/sleep for offline
// tests. fetchImpl(url, opts) must return a Response-like object.
// Per-host state: a promise chain serializing requests
// (concurrency 1 per host), last-request time for the delay, a
// robots cache per origin, and a 429 cooldown deadline per host.
function createPoliteFetcher(opts = {}) {
  const delayMs = opts.delayMs != null ? opts.delayMs : DEFAULT_DELAY_MS;
  const userAgent = opts.userAgent || USER_AGENT;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || (() => Date.now());
  const hosts = new Map();

  function hostState(host) {
    if (!hosts.has(host)) {
      hosts.set(host, { chain: Promise.resolve(), lastAt: 0, robots: null, cooldownUntil: 0 });
    }
    return hosts.get(host);
  }

  async function robotsText(state, origin, fetchImpl) {
    if (state.robots !== null) return state.robots;
    let text = '';
    try {
      const res = await fetchImpl(origin + '/robots.txt', {
        headers: { 'User-Agent': userAgent, Accept: 'text/plain' },
        redirect: 'manual', signal: AbortSignal.timeout(5000),
      });
      if (res.status === 200) text = (await res.text()).slice(0, 65536);
      // 404/410/other: no restrictions stated. 5xx/network: fail open.
    } catch (e) { text = ''; }
    state.robots = text;
    return text;
  }

  // Returns { response } on a completed fetch, or
  // { blocked: 'robots'|'cooldown', status?, retryAfterMs? } when
  // politeness rules refuse the request without fetching.
  async function politeFetch(url, fetchImpl, fetchOpts = {}) {
    const f = fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!f) return { blocked: 'no-fetch' };
    let u;
    try { u = new URL(url); } catch (e) { return { blocked: 'bad-url' }; }
    if (!/^https?:$/.test(u.protocol)) return { blocked: 'bad-scheme' };
    if (!(await hostAllowed(u.hostname, opts.lookup))) return { blocked: 'private-host' };
    const state = hostState(u.host);
    const run = async () => {
      if (state.cooldownUntil > now()) {
        return { blocked: 'cooldown', status: 429, retryAfterMs: state.cooldownUntil - now() };
      }
      const robots = await robotsText(state, u.origin, f);
      if (robots && !robotsAllows(robots, u.pathname + u.search)) {
        return { blocked: 'robots' };
      }
      const wait = state.lastAt + delayMs - now();
      if (wait > 0) await sleep(wait);
      state.lastAt = now();
      const headers = { ...(fetchOpts.headers || {}), 'User-Agent': userAgent };
      let current = url; let response = null;
      for (let hop = 0; hop <= 3; hop++) {
        response = await f(current, { ...fetchOpts, headers, redirect: 'manual' });
        if (!response || ![301,302,303,307,308].includes(response.status)) break;
        const loc = response.headers && response.headers.get ? response.headers.get('location') : null;
        if (!loc || hop === 3) return { blocked: 'redirect' };
        let next; try { next = new URL(loc, current); } catch (e) { return { blocked: 'redirect' }; }
        if (!/^https?:$/.test(next.protocol) || !(await hostAllowed(next.hostname, opts.lookup))) return { blocked: 'private-host' };
        current = next.toString();
      }
      if (response && response.status === 429) {
        const retryMs = parseRetryAfterMs(
          response.headers && response.headers.get ? response.headers.get('retry-after') : null, now());
        // Hard stop for this host: honor Retry-After, else 60s.
        state.cooldownUntil = now() + (retryMs != null ? retryMs : 60000);
        return { response, rateLimited: true, retryAfterMs: state.cooldownUntil - now() };
      }
      return { response };
    };
    const result = state.chain.then(run, run);
    state.chain = result.then(() => {}, () => {});
    return result;
  }

  return { politeFetch, _hosts: hosts };
}

// Process-wide default used by lib/auto-verify.js. Delay is
// overridable by env for operations, never below 250ms.
const envDelay = Number(process.env.POLITE_FETCH_DELAY_MS);
const defaultFetcher = createPoliteFetcher({
  delayMs: Number.isFinite(envDelay) && envDelay >= 250 ? envDelay : DEFAULT_DELAY_MS,
});

module.exports = {
  USER_AGENT, UA_TOKEN, DEFAULT_DELAY_MS,
  parseRobots, robotsAllows, parseRetryAfterMs,
  createPoliteFetcher, defaultFetcher, isBlockedAddress, hostAllowed,
};
