// RateMyFather — Node + Express + PostgreSQL. No build step.
// Entry point: server.js. Env: DATABASE_URL, OWNER_SECRET (no default, never hardcoded),
// PORT (default 3000). Runs migrations/*.sql on boot, in order (idempotent).
// Moderation is enforced SERVER SIDE: every /owner route checks the signed owner
// session cookie before touching data (see requireOwner). Owner login compares the
// supplied secret with OWNER_SECRET using a timing-safe comparison.
// Directory profiles can NEVER be deleted: delete routes refuse user_added=false rows.

const express = require('express');
const dns = require('dns');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { Pool } = require('pg');
const { screenBody, screenReview, sourceTokenHash, BURST_LIMIT, SPIKE_THRESHOLD, SIGNAL_LABELS } = require('./lib/screening');
const { MASS_HOMILY_GUIDE_HTML, MASS_HOMILY_INTRO_HTML, MASS_HOMILY_LEAVE_OUT_HTML, SERIOUS_CONCERN_HTML, SERIOUS_CONCERN_TEXT, isSeriousConcernChat, refusedReviewMessage, reviewConfirmationHtml } = require('./lib/review-copy');
const { strField, normalizeRequestInput, wrapAsyncRoutes, siteDate, safeHttpUrl, safeHttpsUrl, browseSurnameSql, chatNameTerms, nameTermSql, scoreRateDecision } = require('./lib/site-rules');
const { realClientIp } = require('./lib/client-ip');
const { cleanTriviaName, containsProfanity } = require('./lib/profanity');
const { REGIONS, regionOf, areaForZip } = require('./lib/regions');
const { TRIVIA_QUESTIONS, easternDateStr, dailyTriviaQuestions, triviaPoints } = require('./lib/trivia');
const { currentSeason } = require('./lib/liturgical');
const autoVerify = require('./lib/auto-verify');
const reverify = require('./lib/reverify');
const ownerVerify = require('./lib/owner-verify');
const ownerActions = require('./lib/owner-actions');
const { findSuppressedMatch, suppressionAssessment } = require('./lib/suppression');
const { ownerResultUrl, ownerResultText } = require('./lib/owner-feedback');
const { LOCATION_TYPES, LOCATION_TYPE_LABELS, locationTypeOf, resolveLocationType, roleTitleAssignment, isFreshDate, verifiedCurrentSql, verifiedCurrentSqlFor, currentUsParishSqlFor, isParishCoverageRow, populationCells, US_PARISH_DENOMINATOR } = require('./lib/verification-facts');
const { lookupLocationRedirect } = require('./lib/location-redirects');
// (The arcade's old practice-trivia game was removed in the Dec 6, 2026
// arcade overhaul: it had no shelf entry and could never be opened, yet
// its question payload shipped on every /games load. The scored daily
// round on the homepage is a separate feature and is untouched.)
// Verse-of-the-day pool expansion: 218 more Old Testament verses and
// 185 more New Testament verses and saint quotes, taking the pool from
// 164 to 567 entries, so a daily visitor goes over a year without a
// repeat. Same { text, ref } format; verified no duplicate text.
const { EXTRA_OT_VERSES } = require('./lib/verses-extra-ot');
const EXTRA_NT_VERSES = require('./lib/verses-extra-nt');

const PORT = process.env.PORT || 3000;
const OWNER_SECRET = process.env.OWNER_SECRET || '';
// SESSION_SECRET (security audit F-03, Dec 6, 2026): the HMAC key used
// to sign owner session cookies. STAGED, owner-set: while it is unset
// (the live state) sessions are signed and verified with OWNER_SECRET
// exactly as before, so this changes nothing live.
// OWNER STEP (never set the value in code or in this repo): in the
// Render dashboard, open the ratemyfather service, Environment, add
// SESSION_SECRET with a fresh random value of at least 32 characters
// (for example: openssl rand -hex 32), save, then Manual Deploy,
// Deploy latest commit. Sessions signed before the switch keep
// working: verification still accepts OWNER_SECRET-signed cookies for
// one deploy cycle, and that fallback is removed in the follow-up
// change once the owner confirms he stayed signed in. Rotating
// SESSION_SECRET afterwards signs the owner out everywhere without
// touching the login secret; rotating OWNER_SECRET no longer
// invalidates sessions by itself.
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000, keepAlive: true, statement_timeout: 15000, query_timeout: 20000 });
// Crash hardening (Dec 18, 2026): Render reported the service
// "Exited with status 1" on Nov 30, Dec 12, Dec 16, Dec 17 and
// twice on Dec 18, always between deploys with the site healthy
// again on restart. The one unguarded fatal path in this process
// was the pg pool: when Neon drops an idle client connection
// (compute suspend, network reset), the pool emits an 'error'
// event, and an 'error' event with no listener throws and kills
// Node with exit status 1. Log it and let the pool replace the
// client instead; queries in flight still fail to their callers
// exactly as before.
pool.on('error', (err) => {
  console.error('pg pool idle client error (client replaced, process stays up):', err && err.stack ? err.stack : err);
});
// Same class, belt and braces: a floating promise rejection
// anywhere outside the wrapped routes (timers, schedulers) must
// not take the whole site down. Log the full stack so the next
// occurrence names itself in the Render logs, and keep serving;
// route handlers already turn their own rejections into 500s via
// wrapAsyncRoutes. A synchronous uncaught exception leaves the
// process in unknown state, so that one still exits for a clean
// restart, after logging its stack.
process.on('unhandledRejection', (reason) => {
  console.error('unhandled promise rejection (process stays up):', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('uncaught exception (exiting for clean restart):', err && err.stack ? err.stack : err);
  process.exit(1);
});
const app = wrapAsyncRoutes(express());
app.disable('x-powered-by');
// Security headers (audit F-01/F-02, Iteration 1 headers, Iteration 2
// enforcing CSP). One middleware at the top, before express.static, so
// every response — pages and API alike — carries them.
// CSP is ENFORCING (Iteration 2): every inline script on the site
// carries a per-request nonce (see layout() / the per-page JSON blobs),
// and script-src allows 'self', the nonce, and the two Google Analytics
// hosts. There is no 'unsafe-inline' in script-src anywhere.
// style-src has NO 'unsafe-inline' (Batch 3, Dec 8, 2026, R2-10):
// every inline style attribute was migrated to classes in
// public/style.css (discrete .w-N width utilities for rating bars
// and star fill, .ax-* classes for the arcade templates), and
// style-src-attr 'none' blocks style attributes outright. CSSOM
// property sets from our own scripts are not style attributes and
// keep working. The self-contained error pages are the
// one exception: they carry their own hash-based CSP (see
// errorCspHeader, below the error-page definitions), because they must
// work when a follow-up asset request may fail.
const cspStore = new AsyncLocalStorage();
app.use((req, res, next) => {
  // One fresh nonce per request, carried to layout() via AsyncLocalStorage
  // so concurrent requests never share or overwrite each other's nonce.
  const nonce = crypto.randomBytes(16).toString('base64');
  res.locals.cspNonce = nonce;
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' https://www.googletagmanager.com https://www.google-analytics.com`,
    "connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com",
    // P4-7 (Dec 8, 2026): googletagmanager.com is deliberately NOT in
    // img-src. gtag.js loads as a script from googletagmanager and
    // collects via connect-src / image pixels to google-analytics.com;
    // nothing loads images from googletagmanager. Do not "fix" this
    // by widening img-src unless a GTM container is ever added.
    "img-src 'self' https://www.google-analytics.com",
    `style-src 'self' 'nonce-${nonce}'`,
    "style-src-attr 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "manifest-src 'self'",
    "font-src 'self'",
    "media-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
  // HSTS without includeSubDomains (P4-4 staged, Dec 8, 2026):
  // www.ratemyfather.com is verified HTTPS (301 to apex), but no
  // inventory proves every other subdomain serves HTTPS, and
  // includeSubDomains would break any http-only subdomain for a year
  // in browsers that saw it. Add it only after a DNS/subdomain
  // inventory; never add preload without a separate owner decision.
  res.setHeader('Strict-Transport-Security', 'max-age=31536000'); // matches the staged comment above; includeSubDomains only after a subdomain inventory
  // R2-10 partial (Dec 8, 2026): cross-origin isolation headers. The
  // site has no window.opener flows (share uses navigator.share /
  // clipboard) and no cross-origin embeds of its own assets, so
  // same-origin is compatible. Social scrapers fetch og-image.png
  // server-side, where CORP does not apply.
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), serial=(), hid=()');
  res.setHeader('Content-Security-Policy', csp);
  // HTML cache (P4-3, Dec 8, 2026): every HTML response embeds a
  // fresh CSP nonce and may set cookies, so shared/edge caching it
  // would serve one visitor's nonce to everyone. Explicit private,
  // no-cache: browsers may store but must revalidate, shared caches
  // must not store. Static assets override this below with their
  // own public caching; /owner overrides with no-store. Edge HIT
  // for HTML stays platform-blocked until inline scripts are
  // externalized and the nonce can leave the HTML.
  if (!/\.(?:css|js|svg|png|jpg|webp|avif|ico|webmanifest)$/.test(req.path)) {
    res.setHeader('Cache-Control', 'private, no-cache');
  }
  const gpc = req.headers['sec-gpc'] === '1';
  const consentCookie = /(?:^|;\s*)rmf_consent=(denied|granted)(?:;|$)/.exec(req.headers.cookie || '');
  cspStore.run({ nonce, path: req.path, gpc, consent: consentCookie ? consentCookie[1] : null }, next);
});
// Hand-rolled in-memory per-IP rate limiter (audit F-08, Iteration 1).
// No new dependency. Single-instance caveat: state lives in this process
// and resets on deploy/restart, and a second Render instance would keep
// its own counters. Acceptable for a one-instance deployment; move to a
// shared store (database) if the site ever scales past one instance.
// Keyed on realClientIp, the server-determined client IP (see
// lib/client-ip.js), never on a client-supplied header.
const rateLimiterMaps = [];
function makeRateLimiter({ windowMs, max, message }) {
  const hits = new Map(); // ip -> { count, resetAt }
  rateLimiterMaps.push(hits);
  return (req, res, next) => {
    const now = Date.now();
    const ip = realClientIp(req);
    let entry = hits.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.setHeader('Retry-After', Math.ceil((entry.resetAt - now) / 1000));
      return res.status(429).send(message || 'Too many requests. Please try again later.');
    }
    next();
  };
}
// Global ceiling (Round 3 A1): 120 HTML/API requests / min / IP.
// Tight per-endpoint limits below cover the public write endpoints.
// /healthz is exempt (Batch 5, O-4) so an uptime monitor polling
// frequently is never throttled; the handler itself is cheap and
// its database ping is cached, so the exemption cannot be used to
// amplify database load.
const globalLimiter = makeRateLimiter({ windowMs: 60 * 1000, max: 120 });
// Round 3 A1: static assets, robots.txt, favicon and every sitemap are
// exempt; only HTML/API routes are limited (120/min/IP, <=60s penalty).
// Verified search crawlers are never limited: a crawler user-agent is
// confirmed by reverse DNS (hostname must end in the crawler's domain)
// and cached per IP for a day; unverified claims get the normal limit.
const RATE_EXEMPT_RE = /\.(?:css|js|mjs|svg|png|jpg|jpeg|gif|webp|avif|ico|woff|woff2|ttf|otf|webmanifest|xml)$/i;
const CRAWLER_DOMAINS = [
  [/googlebot|google-inspectiontool|adsbot-google/i, ['.googlebot.com', '.google.com']],
  [/bingbot|adidxbot|bingpreview/i, ['.search.msn.com']],
  [/duckduckbot/i, ['.duckduckgo.com']],
  [/yandexbot/i, ['.yandex.ru', '.yandex.net', '.yandex.com']],
  [/baiduspider/i, ['.baidu.com', '.baidu.jp']],
  [/applebot/i, ['.applebot.apple.com']],
];
const crawlerCache = new Map(); // ip -> { ok, at }
function isVerifiedCrawler(req, cb) {
  const ua = String(req.headers['user-agent'] || '');
  const hit = CRAWLER_DOMAINS.find(([re]) => re.test(ua));
  if (!hit) return cb(false);
  const ip = realClientIp(req);
  const cached = crawlerCache.get(ip);
  if (cached && Date.now() - cached.at < 24 * 3600 * 1000) return cb(cached.ok);
  dns.reverse(ip, (err, hosts) => {
    // PTR alone is spoofable: forward-confirm the hostname back to
    // this IP before granting the rate-limit exemption.
    const host = !err && (hosts || []).find((h) => hit[1].some((d) => h.toLowerCase().endsWith(d)));
    if (!host) { crawlerCache.set(ip, { ok: false, at: Date.now() }); return cb(false); }
    dns.lookup(host, { all: true }, (e2, addrs) => {
      const ok = !e2 && (addrs || []).some((a) => a.address === ip);
      crawlerCache.set(ip, { ok, at: Date.now() });
      cb(ok);
    });
  });
}
app.use((req, res, next) => {
  if (req.path === '/healthz' || req.path === '/robots.txt' || (!req.path.startsWith('/og/') && RATE_EXEMPT_RE.test(req.path))) return next();
  isVerifiedCrawler(req, (ok) => (ok ? next() : globalLimiter(req, res, next)));
});
// 5 submissions / hour / IP on EACH public write endpoint (one
// limiter instance per path, so reviews cannot burn the correction
// quota; priest review paths share one bucket by shape).
const submitLimiters = new Map();
function submitLimiter(req, res, next) {
  const key = String(req.path || '').replace(/\/\d+(?=\/|$)/g, '/:id');
  if (!submitLimiters.has(key)) submitLimiters.set(key, makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 5, message: 'Too many submissions. Please try again later.' }));
  return submitLimiters.get(key)(req, res, next);
}
// 30 chat messages / hour / IP.
const chatLimiter = makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 30, message: 'Too many messages. Please try again later.' });
// Owner-login brute-force protection (audit F-03): 5 failed attempts per
// IP per 15 minutes, then 429 with a growing back-off. A successful login
// resets the counter. Failed attempts are logged server-side with a hash
// of the IP only — never the supplied secret.
const loginAttempts = new Map(); // ip -> { count, firstAt, blockedUntil }
setInterval(() => { const now = Date.now(); for (const m of rateLimiterMaps) for (const [k,v] of m) if (now >= v.resetAt) m.delete(k); for (const [k,v] of loginAttempts) if (now - v.firstAt > 86400000) loginAttempts.delete(k); for (const [k,v] of crawlerCache) if (now - v.at > 86400000) crawlerCache.delete(k); }, 3600000).unref();
function loginBlocked(ip) {
  const rec = loginAttempts.get(ip);
  return !!(rec && rec.blockedUntil && Date.now() < rec.blockedUntil);
}
function recordLoginFailure(ip) {
  const now = Date.now();
  let rec = loginAttempts.get(ip);
  if (!rec || (now >= rec.blockedUntil && now - rec.firstAt > 15 * 60 * 1000)) {
    rec = { count: 0, firstAt: now, blockedUntil: 0 };
  }
  rec.count += 1;
  const ipHash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 12);
  console.error(`owner login failed ip_hash=${ipHash} count=${rec.count} at=${new Date(now).toISOString()}`);
  if (rec.count >= 5) {
    // Growing back-off: 15 min, doubling per further failure, capped at 4 h.
    const backoffMs = Math.min(15 * 60 * 1000 * Math.pow(2, rec.count - 5), 4 * 60 * 60 * 1000);
    rec.blockedUntil = now + backoffMs;
  }
  loginAttempts.set(ip, rec);
}
function resetLoginAttempts(ip) { loginAttempts.delete(ip); }
// CSRF guard for owner POSTs (audit F-06, Iteration 2): an Origin /
// Referer allow-list check, in one middleware used by every owner POST
// (login, logout, all moderation mutations). SameSite=Lax on the owner
// cookie already blocks cross-site POSTs from sending the cookie in
// modern browsers; this is the application-level check that does not
// depend on that. If Origin is present it must be one of the two live
// origins. If Origin is absent but Referer is present, the Referer's
// origin must be allowed. If both are absent (non-browser clients),
// allow — do not break scripted or curl use.
const OWNER_ORIGINS = new Set(['https://ratemyfather.com', 'https://ratemyfather.onrender.com']);
function ownerCsrf(req, res, next) {
  // P1-2 (Dec 11): a browser that says the request is cross-site is
  // refused outright. Same-origin, same-site, none, and a missing
  // header (non-browser clients) all fall through to the Origin /
  // Referer check below, exactly as before.
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return res.status(403).send('Forbidden: cross-site request.');
  const origin = req.headers.origin;
  if (origin) {
    if (!OWNER_ORIGINS.has(origin)) return res.status(403).send('Forbidden: origin not allowed.');
    return next();
  }
  const referer = req.headers.referer;
  if (referer) {
    let refererOrigin = null;
    try { refererOrigin = new URL(referer).origin; } catch { refererOrigin = null; }
    if (!refererOrigin || !OWNER_ORIGINS.has(refererOrigin)) return res.status(403).send('Forbidden: origin not allowed.');
  }
  next();
}
// The same allow-list guards the public write paths (security audit
// F-02, Dec 6, 2026): they previously had no CSRF defence at all, so a
// cross-site form POST in a visitor's browser could submit a review
// under that visitor's own duplicate-protection token — permanently
// consuming their one-review slot for that priest — or burn their
// submission quota. Legitimate forms are same-origin and send a
// matching Origin; non-browser clients send neither header and are
// allowed, exactly as with the owner guard. Batch 1 (Dec 8, 2026,
// P1-2) extends this guard to the two score POSTs and the new
// trivia/arcade session POSTs, so every POST route is covered.
const publicCsrf = ownerCsrf;

// ---- signed opaque tokens (Batch 1, Dec 8, 2026) ----
// Server-scored trivia (P1-1), arcade game sessions (R2-3), and the
// public-form minimum-time stamp (P1-2) all use short-lived
// HMAC-signed payloads. The signing key is domain-separated from the
// owner session key (same SESSION_SECRET-or-OWNER_SECRET source,
// different derivation), so a token minted here can never double as
// an owner session cookie or vice versa. If neither secret is set
// (local dev only; owner moderation already refuses to run then), an
// ephemeral per-process key keeps the games/forms working locally.
// Replay protection is an in-memory consumed-nonce set: correct for
// the single-instance deployment (same caveat as the rate limiter
// above); a restart forgets consumed nonces, but tokens also expire
// (15 minutes trivia, 6 hours arcade), which bounds the window.
const BATCH1_EPHEMERAL_KEY = crypto.randomBytes(32);
function batch1SigningKey() {
  const base = SESSION_SECRET || OWNER_SECRET;
  if (!base) return BATCH1_EPHEMERAL_KEY;
  return crypto.createHash('sha256').update('rmf-batch1-tokens:' + base).digest();
}
// Tokens are opaque as well as tamper-proof: AES-256-GCM encrypted,
// so payload contents (trivia answer order, accumulated score) are
// not readable by the client. Any tampering fails GCM authentication.
function signToken(kind, payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', batch1SigningKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify({ k: kind, ...payload }), 'utf8'), cipher.final()]);
  return [iv, data, cipher.getAuthTag()].map((b) => b.toString('base64url')).join('.');
}
function verifyToken(token, kind) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let payload;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', batch1SigningKey(), Buffer.from(parts[0], 'base64url'));
    decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(parts[1], 'base64url')), decipher.final()]);
    payload = JSON.parse(plain.toString('utf8'));
  } catch { return null; }
  if (!payload || payload.k !== kind) return null;
  if (!Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
  return payload;
}
const consumedNonces = new Map(); // nonce -> expiry ms
function consumeNonce(nonce, exp) {
  if (typeof nonce !== 'string' || !nonce) return false;
  const now = Date.now();
  if (consumedNonces.size > 10000) {
    for (const [n, e] of consumedNonces) if (e <= now) consumedNonces.delete(n);
  }
  if (consumedNonces.has(nonce)) return false;
  consumedNonces.set(nonce, Number.isFinite(exp) ? exp : now + 15 * 60 * 1000);
  return true;
}
function newNonce() { return crypto.randomBytes(16).toString('base64url'); }

// ---- public-form bot guard: honeypot + minimum time (P1-2) ----
// Every public form (review, add-priest, report, correction/reply/
// removal, schedule report, legal notice) carries a honeypot field a
// human never sees or tabs to, plus a signed render timestamp. A
// filled honeypot, a missing/forged timestamp, a submission faster
// than a human could plausibly complete the form (2 s), or a form
// left open over 6 hours is refused with a plain 400 before any
// database write, so bot hits create no moderation-queue noise and
// burn no submission quota. The honeypot uses the existing .sr-only
// class (offscreen, not display:none), aria-hidden, tabindex=-1 and
// an obscure field name autofill will not fill. Owner login and the
// chat API are deliberately not guarded this way (lockout and
// conversational rate limits already cover them).
const FORM_MIN_MS = 2000;
const FORM_MAX_MS = 6 * 60 * 60 * 1000;
function formGuardFields() {
  const ts = signToken('form', { iat: Date.now(), exp: Date.now() + FORM_MAX_MS, nonce: newNonce() });
  return `<span class="sr-only" aria-hidden="true"><label>Leave this field empty<input name="rmf_hp_field" tabindex="-1" autocomplete="off"></label></span><input type="hidden" name="rmf_form_ts" value="${ts}">`;
}
function publicFormGuard(req, res, next) {
  const body = req.body || {};
  const refuse = () => res.status(400).send(page('Not submitted', '<h1>Not submitted</h1><p>Your submission could not be accepted. Please go back, reload the form, and try again.</p>'));
  if (body.rmf_hp_field != null && String(body.rmf_hp_field).trim() !== '') return refuse(); // any type, present and non-empty
  const payload = verifyToken(body.rmf_form_ts, 'form');
  if (!payload || !Number.isFinite(payload.iat)) return refuse();
  const age = Date.now() - payload.iat;
  if (age < FORM_MIN_MS || age > FORM_MAX_MS) return refuse();
  return next();
}
app.use(express.urlencoded({ extended: true, limit: '50kb' }));
app.use(express.json({ limit: '50kb' }));
// Untyped HTTP input stops here (lib/site-rules.js): repeated/object
// query values and non-scalar body values never reach a route.
app.use(normalizeRequestInput);
// Asset fingerprinting (P4-2, Dec 8, 2026): every public asset the
// templates reference carries a boot-time content hash (?v=), so a
// deploy busts exactly the files that changed. A request whose ?v=
// matches the current hash gets a one-year immutable cache; bare
// paths keep the safe 1-day cache. Hashes come from file bytes at
// boot, so a changed file always gets a new URL. Whether the edge
// (Cloudflare) caches these is a dashboard cache-rule decision;
// origin headers here are what such a rule would respect.
const ASSET_HASHES = {};
for (const name of fs.readdirSync(path.join(__dirname, 'public'))) {
  try {
    ASSET_HASHES[name] = crypto.createHash('md5')
      .update(fs.readFileSync(path.join(__dirname, 'public', name))).digest('hex').slice(0, 10);
  } catch (e) { /* unreadable asset: bare path still serves */ }
}
function assetUrl(name) {
  const h = ASSET_HASHES[name];
  return h ? `/${name}?v=${h}` : `/${name}`;
}
// Stylesheet mural URLs carry the same ?v= hash as every other asset
// (P4-2): style.css is served through this route, which rewrites the
// three mural references to their versioned forms. The stylesheet's
// own ?v= hash is computed from the file on disk, unchanged.
// Read and rewritten once (Dec 15, 2026): the file and the asset
// hashes only change on deploy, which restarts the process, so a
// per-request disk read of ~105 KB bought nothing. A failed first
// read is not cached, so a transient error still recovers.
let styleCssCache = null;
app.get('/style.css', (req, res) => {
  try {
    if (styleCssCache == null) {
      let css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
      for (const name of ['mural.avif', 'mural.webp', 'mural.jpg']) {
        css = css.split(`/${name}`).join(assetUrl(name));
      }
      styleCssCache = css;
    }
    const css = styleCssCache;
    const q = req.query || {};
    res.setHeader('Cache-Control', ASSET_HASHES['style.css'] && q.v === ASSET_HASHES['style.css']
      ? 'public, max-age=31536000, immutable' : 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800');
    res.type('text/css').send(css);
  } catch (e) { res.status(404).type('text/plain').send('Not found'); }
});
app.get('/manifest.json', (req, res) => res.redirect(301, '/site.webmanifest'));
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1d',
  setHeaders(res, filePath) {
    const name = path.basename(filePath);
    const q = (res.req && res.req.query) || {};
    if (ASSET_HASHES[name] && q.v === ASSET_HASHES[name]) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800');
    }
    if (name.endsWith('.webmanifest')) res.setHeader('Content-Type', 'application/manifest+json');
    if (name.endsWith('.avif')) res.setHeader('Content-Type', 'image/avif'); // bundled mime table lacks avif; nosniff makes octet-stream a real risk
  },
}));
// Owner routes must never be cached: the queue renders user-specific
// (owner-only) data, and a cached copy must never be served to anyone
// else — or back to the owner after sign-out (audit F-19, Iteration 2).
app.use('/owner', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
app.set('trust proxy', 1);
// Canonical-URL redirects (Part 1 batch, Dec 1, 2026): Express route
// matching is case-insensitive and trailing-slash tolerant, so
// /PRIEST/428 and /priest/428/ used to serve the full page with a 200
// alongside the canonical /priest/428. GET and HEAD requests whose
// path is not already the lowercase, slash-free form now get a 301 to
// that form, with the query string preserved. Static files are served
// before this middleware, so assets are unaffected; the Google
// verification file (whose name Google chooses) is exempt so its
// exact path keeps working.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const p = req.path;
  if (p.length <= 1) return next();
  const verifyFile = String(process.env.GOOGLE_SITE_VERIFICATION_FILE || '').trim();
  if (verifyFile && p === `/${verifyFile}`) return next();
  if (p.startsWith('//') || p.includes('\\')) return res.status(404).send('Not found');
  let fixed = p.toLowerCase();
  if (fixed.length > 1 && fixed.endsWith('/')) fixed = fixed.slice(0, -1);
  if (fixed === p) return next();
  const qi = req.url.indexOf('?');
  return res.redirect(301, fixed + (qi >= 0 ? req.url.slice(qi) : ''));
});

// Cache-busting for the arcade bundle: the games page loads /arcade.js
// with a short content hash, so a phone that kept an old copy in a
// background tab fetches the new file after a deploy instead of playing
// a stale build. The hash is computed once at boot from the file on disk,
// so no one has to remember to bump a version number.
var ARCADE_VERSION = ASSET_HASHES['arcade.js'] || '1';
var TRIVIA_VERSION = ASSET_HASHES['trivia.js'] || '1';

// Numeric :id params only. Express 4 does not catch async route rejections,
// so a non-numeric id (e.g. /priest/abc) used in a Postgres integer query
// would throw as an unhandled promise rejection and hang or crash the
// process. Reject it here with a 404 instead. The bound also keeps absurdly
// large ids from reaching Postgres as an out-of-range integer.
app.param('id', (req, res, next, id) => {
  const n = Number(id);
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(n) || n > 2147483647) {
    return sendErrorPage(res, 404, notFoundPage());
  }
  next();
});

// A body-supplied id that is missing or not a valid integer. Used by the
// public report/correction forms so a tampered id yields null (or a 400)
// instead of NaN reaching a Postgres integer column.
function numOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 && n <= 2147483647 ? n : null;
}

// ---------- helpers ----------
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
// Owner verify (Batch 4, D-4): verification must state what was
// verified and name its source, because it mints a
// verification_fact (lib/owner-verify.js). A bare one-click
// "verified" no longer exists anywhere on this page.
function ownerVerifyForm(priestId, priestName, returnTo) { return `<details class="owner-verify"><summary>Verify ${esc(priestName || 'this priest')}</summary>
  <form action="/owner/priest-verify/${priestId}" method="post">${returnTo ? `<input type="hidden" name="return_to" value="${esc(returnTo)}">` : ''}
  <label>What was verified <select name="fact_type">
    <option value="assignment_current">Current assignment</option>
    <option value="life_status">Life status</option>
    <option value="identity">Identity only</option></select></label>
  <label>Evidence class <select name="evidence_class">
    <option value="diocesan_directory">Diocesan directory</option>
    <option value="parish_staff_page">Parish staff page</option>
    <option value="diocesan_announcement">Diocesan announcement</option>
    <option value="diocesan_newspaper_list">Diocesan newspaper list</option>
    <option value="sweep_other">Other official source</option>
    <option value="jubilarian_list">Jubilarian list (life only)</option>
    <option value="birthday_list">Birthday list (life only)</option>
    <option value="prayer_calendar">Prayer calendar (life only)</option></select></label>
  <label>Source name <input type="text" name="source_name" required maxlength="200" placeholder="e.g. Diocese of Erie clergy directory"></label>
  <label>Source URL <input type="url" name="source_url" maxlength="500" placeholder="required for a current assignment"></label>
  <button type="submit" aria-label="Record verification for ${esc(priestName || 'this priest')} (item stays)">Record verification (item stays)</button>
  </form></details>`; }
// Natural name order (Phase 3 K-4): stored "Surname, First" displays
// as "Fr. First Surname". Generational suffix follows the surname
// with no comma; religious-order initials follow after a comma.
function nameParts(p) {
  const raw = String((p && p.name) || '').trim();
  let honorific = 'Fr.';
  const parish = String((p && p.parish) || '');
  // Listing container is not the person's office: a priest listed
  // under a diocese office is still Fr. Only a recorded bishop (or a
  // stored title, below) carries a bishop honorific.
  if (p && p.life_status === 'bishop') honorific = /^Archdiocese of /.test(parish) ? 'Archbishop' : 'Bishop';
  const m = raw.match(/^(Msgr\.|Bishop|Archbishop|Cardinal|Abbot|Fr\.)\s+(.+)$/);
  const body = m ? m[2] : raw;
  if (m) honorific = m[1];
  const comma = body.indexOf(',');
  if (comma < 0) return { honorific, plain: body, display: `${honorific} ${body}` };
  const surname = body.slice(0, comma).trim();
  let given = body.slice(comma + 1).trim();
  let suffix = '';
  const suf = given.match(/^(.*?)\s+(Jr\.|Sr\.|II|III|IV)$/);
  if (suf) { given = suf[1].trim(); suffix = ' ' + suf[2]; }
  let order = '';
  const ord = given.match(/^(.*?),\s*([A-Z][A-Za-z.]{1,12})$/);
  if (ord && /\./.test(ord[2])) { given = ord[1].trim(); order = ', ' + ord[2]; }
  const plain = `${given} ${surname}${suffix}${order}`.replace(/\s+/g, ' ').trim();
  return { honorific, plain, display: `${honorific} ${plain}` };
}
function displayName(p) { return nameParts(p).display; }
// THE one-decimal formatter (edge pass 2): half-up with a float
// epsilon, used by profile, cards, OG, meta, parish, chat and aria
// labels (public/saved.js mirrors it). Raw toFixed(1) disagreed at
// reachable halves (4.35 read 4.3 there and 4.4 here).
function fmtAvg(v) { return v == null ? null : (Math.round((Number(v) + 1e-9) * 10) / 10).toFixed(1); }
function publicLifeLabel(v) {
  return ['suspended', 'on_leave'].includes(v) ? 'not currently serving a parish'
    : v ? String(v).replace(/_/g, ' ') : 'not currently serving';
}
const GONE_LIFE_SQL = `'removed','opted_out','laicized'`;
// A review/response is public only while its priest is: removal
// changes life_status alone (undo stays exact), so every global
// aggregate must carry this, never a bare approved-reviews read.
function publicReviewSql(a = 'reviews') {
  return `${a}.status='approved' AND EXISTS (SELECT 1 FROM priests pub_p WHERE pub_p.id=${a}.priest_id AND pub_p.status='approved' AND COALESCE(pub_p.life_status,'') NOT IN (${GONE_LIFE_SQL}))`;
}
function publicResponseSql(a = 'priest_responses') {
  return `EXISTS (SELECT 1 FROM priests pub_p WHERE pub_p.id=${a}.priest_id AND pub_p.status='approved' AND COALESCE(pub_p.life_status,'') NOT IN (${GONE_LIFE_SQL}))`;
}
// In-process caches are cleared after every successful owner action
// (removal and merge above all). Third-party/browser caches cannot
// be purged from here; OG/sitemap max-ages are short for that reason.
function invalidatePublicCaches() {
  globalMeansCache = { ...globalMeansCache, at: 0 }; reviewTotalCache = { at: 0, n: 0 }; primaryCountCache = { at: 0, n: null, territories: 0 };
  weeklyCache = { at: 0, line: '' }; placeRowsCache.clear(); browseCountCache.clear();
  suggestCache.clear(); directoryLinksCache = null; sitemapCache = { at: 0, files: null };
  chatCityListCache = null; chatSurnameCache = null;
  contentGateCache = { at: 0, dioceses: new Set(), cities: new Set(), dioList: [], cityList: [], dioMetrics: new Map(), cityMetrics: new Map() };
}
// One label set for repeated list concepts (P1-11, Batch 2): every
// template and chatbot string uses these, so the same concept never
// appears under two names. Review-volume labels keep their own
// vocabulary in reviewVolumeLabel below.
const UNRATED_LABEL = 'Not yet rated';
const REVIEW_CTA_LABEL = 'Share your Mass experience';
const LISTED_PRIESTS_HEADING = 'Listed priests';
// Meta descriptions cap at 155 characters (P2-9/R2-4, Batch 2).
// Builders pass the identifying clause first and optional clauses
// after it; optional clauses are dropped whole, in order, before any
// name is ever truncated. capMetaDescription is the layout backstop
// for a required clause that alone exceeds the cap: it truncates at
// a word boundary, never mid-word.
const META_DESCRIPTION_MAX = 155;
function capMetaDescription(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= META_DESCRIPTION_MAX) return t;
  const cut = t.slice(0, META_DESCRIPTION_MAX - 1);
  const sp = cut.lastIndexOf(' ');
  return (sp > 40 ? cut.slice(0, sp) : cut).replace(/[\s,;:]+$/, '') + '\u2026';
}
function metaDescription(required, optionalClauses = []) {
  let out = String(required || '').replace(/\s+/g, ' ').trim();
  for (const clause of optionalClauses) {
    const c = String(clause || '').replace(/\s+/g, ' ').trim();
    if (!c) continue;
    const next = out ? `${out} ${c}` : c;
    if (next.length <= META_DESCRIPTION_MAX) out = next;
  }
  return capMetaDescription(out);
}

async function statsFor(ids) {
  const out = {};
  if (!ids.length) return out;
  const { rows } = await pool.query(
    `SELECT priest_id, COUNT(*)::int AS n, AVG(pace) AS pace, AVG(homily) AS homily,
            AVG(likability) AS likability FROM reviews
     WHERE priest_id = ANY($1) AND ${publicReviewSql()} GROUP BY priest_id`, [ids]);
  for (const r of rows) out[r.priest_id] = r;
  return out;
}
// Review-volume labels (owner-specified, Dec 3, 2026): the confidence
// vocabulary shown wherever a rating appears, always next to the true
// review count. One helper so cards, profiles, and lists can never
// drift into different wordings for the same count.
function reviewVolumeLabel(n) {
  if (!n) return UNRATED_LABEL;
  if (n === 1) return 'Preliminary';
  if (n <= 4) return 'Limited feedback';
  if (n <= 9) return 'Developing feedback';
  if (n <= 24) return 'Established feedback';
  return 'Substantial feedback';
}
function avgLine(st) {
  if (!st || !st.n) return `<span class="unrated">${UNRATED_LABEL}</span>`;
  return `<span class="scores">Pace of Mass ${fmtAvg(st.pace)} &middot; Homily ${fmtAvg(st.homily)} &middot; Warmth ${fmtAvg(st.likability)} <span class="count">(${st.n} review${st.n === 1 ? '' : 's'} &middot; ${reviewVolumeLabel(st.n)})</span></span>`;
}
// ---------- ranking methodology (audit items 2 and 3, Nov 30, 2026) ----------
// HEADLINE COMPOSITE: the "overall" score is the average of homily and
// likability ONLY. Pace of Mass is a speed measurement, not a quality
// grade — the site teaches exactly that — so pace is displayed as its
// own metric and never enters the overall score. (Before this change,
// overall averaged all three categories, so a slow, reverent Mass cost
// a priest headline points for speed alone.)
function overallAvg(st) {
  if (!st || !st.n) return null;
  return (Number(st.homily) + Number(st.likability)) / 2;
}
// RANKING: every ranked list (browse "Highest rated", homepage,
// category lists, chatbot) orders by a Bayesian-shrunk average:
//     score = (n * avg + m * C) / (n + m)
// where n is the priest's approved-review count, avg his raw average
// (per category, or the homily+likability composite for "overall"),
// C is the global mean of that same measure across all approved
// reviews, and m = RANK_PRIOR_WEIGHT = 3 (the prior counts as three
// average reviews). A single 5.0 review therefore ranks at
// (5 + 3C) / 4 — well below 5.0 while C sits near 3.9 — instead of
// 5.0, and each additional review moves a priest toward his
// own average. The DISPLAYED number is always the raw average with its
// review count; shrinkage only decides the order. One shared
// definition, applied in SQL at each ranked query and in JS here, so
// no surface can drift from another.
const RANK_PRIOR_WEIGHT = 3;
let globalMeansCache = { at: 0, pace: 3.45, homily: 3.75, likability: 3.92 };
async function globalMeans() {
  if (globalMeansCache.at && Date.now() - globalMeansCache.at < 5 * 60 * 1000) return globalMeansCache;
  try {
    const { rows } = await pool.query(`SELECT AVG(pace) AS pace, AVG(homily) AS homily, AVG(likability) AS likability FROM reviews WHERE ${publicReviewSql()}`);
    if (rows[0] && rows[0].pace != null) {
      globalMeansCache = { at: Date.now(), pace: Number(rows[0].pace), homily: Number(rows[0].homily), likability: Number(rows[0].likability) };
    }
  } catch (e) { console.error('global means failed', e.message); }
  return globalMeansCache;
}
function meansOverallC(means) { return (means.homily + means.likability) / 2; }
// Site-wide approved-review total, cached like the means. Leaderboard
// surfaces print it so a visitor can see how young the rankings are
// (methodology modeling, Dec 5, 2026: with 51 reviews over 48 priests
// the prior weight is a dead lever — k = 1..5 produce identical
// top-10s — and any minimum-review threshold is worse than the
// disease: n>=2 leaves two priests and crowns the lowest-rated one
// second, n>=5 empties the board. The defensible fix is labelling,
// not a new formula: keep k = 3 and full eligibility, and say on
// every board that these are early rankings over a small total.)
let reviewTotalCache = { at: 0, n: 0, ratedPrimary: null };
async function rankingCounts() {
  if (reviewTotalCache.at && Date.now() - reviewTotalCache.at < 5 * 60 * 1000) return reviewTotalCache;
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n,
              (SELECT COUNT(DISTINCT r.priest_id)::int FROM reviews r
                 JOIN priests p ON p.id = r.priest_id
                WHERE p.status='approved' AND ${CURRENT_US_PARISH_SQL_P} AND ${publicReviewSql('r')}) AS rated_primary
         FROM reviews WHERE ${publicReviewSql()}`);
    if (rows[0]) reviewTotalCache = { at: Date.now(), n: rows[0].n, ratedPrimary: rows[0].rated_primary };
  } catch (e) { console.error('review total failed', e.message); }
  return reviewTotalCache;
}
async function approvedReviewTotal() { return (await rankingCounts()).n; }
// Demo-port qualifier (Dec 17, 2026): the demo's Top rated section
// states how few priests are rated, from live counts. Adapted to the
// live headline population, with the denominator named: rated
// current verified US parish priests out of all current verified US
// parish priests. Empty string when either count is unavailable, so
// no surface prints a guessed number.
async function rankingQualifier() {
  const [counts, primary] = await Promise.all([rankingCounts(), primaryPriestCount()]);
  if (counts.ratedPrimary == null || !primary.n) return '';
  const rated = counts.ratedPrimary;
  return `Only ${rated.toLocaleString()} of ${primary.n.toLocaleString()} current verified US parish priests ${rated === 1 ? 'is' : 'are'} rated so far.`;
}
// Growth #5 (Dec 11): one quiet weekly line, cached 5 minutes.
// Reviews are approved reviews created in the last 7 days; newly
// verified means a current assignment_current fact whose verified_at
// (when the source was consulted, never the source date) is in the
// window, distinct priests, browse-visible only. Zero parts are
// omitted, never smoothed.
let weeklyCache = { at: 0, line: '' };
async function weeklyLineHtml() {
  if (weeklyCache.at && Date.now() - weeklyCache.at < 5 * 60 * 1000) return weeklyCache.line;
  try {
    const r = (await pool.query(
      `SELECT (SELECT COUNT(*)::int FROM reviews WHERE ${publicReviewSql()} AND created_at >= NOW() - INTERVAL '7 days') AS reviews,
              (SELECT COUNT(DISTINCT p.id)::int FROM verification_facts f JOIN priests p ON p.id = f.priest_id
                WHERE f.fact_type='assignment_current' AND f.status='current'
                  AND f.verified_at >= CURRENT_DATE - INTERVAL '7 days' AND f.verified_at <= CURRENT_DATE
                  AND p.status='approved' AND ${CURRENT_US_PARISH_SQL_P}) AS verified`)).rows[0];
    const parts = [];
    if (r && r.reviews > 0) parts.push(`${r.reviews} new review${r.reviews === 1 ? '' : 's'}`);
    if (r && r.verified > 0) parts.push(`${r.verified.toLocaleString()} current US parish priest${r.verified === 1 ? '' : 's'} newly verified`);
    weeklyCache = { at: Date.now(), line: parts.length ? `<p class="small weekly-line">This week: ${parts.join(' &middot; ')}.</p>` : '' };
  } catch (e) { console.error('weekly line failed', e.message); weeklyCache = { at: Date.now(), line: '' }; }
  return weeklyCache.line;
}
// Headline count (Dec 16, 2026): the primary only, cached like the
// review total, territories stated separately. Null on failure, so
// the homepage drops the number rather than printing a wrong one.
let primaryCountCache = { at: 0, n: null, territories: 0 };
async function primaryPriestCount() {
  if (primaryCountCache.at && Date.now() - primaryCountCache.at < 5 * 60 * 1000) return primaryCountCache;
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE upper(btrim(state)) IN ('PR','GU','VI','AS','MP'))::int AS territories
       FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL}`);
    if (rows[0]) primaryCountCache = { at: Date.now(), n: rows[0].n, territories: rows[0].territories };
  } catch (e) { console.error('primary count failed', e.message); }
  return primaryCountCache;
}
function earlyRankingLede(n, qualifier = '') {
  return `Current US parish priests only, ranked with small samples weighted toward the average; review counts are on every card. These are early rankings: the whole directory, including other and historical listings, holds ${n} approved review${n === 1 ? '' : 's'} so far.${qualifier ? ` ${qualifier}` : ''}`;
}
function shrunk(n, avg, C) { return (n * Number(avg) + RANK_PRIOR_WEIGHT * C) / (n + RANK_PRIOR_WEIGHT); }
// SQL fragment for the shrunk score of an aggregate query whose groups
// expose COUNT(r.id) and AVG(...) expressions. C is a number computed
// server-side from the reviews table, never user input.
function shrunkSql(avgExpr, C) {
  return `((COUNT(r.id) * (${avgExpr}) + ${RANK_PRIOR_WEIGHT} * ${Number(C).toFixed(4)}) / (COUNT(r.id) + ${RANK_PRIOR_WEIGHT}))`;
}
// Gold stars for an average out of 5 (P1-9, Batch 2): proportional
// fill, so 3.5, 4.4, and 4.5 render visibly differently. Display
// only; the exact number and review count beside the stars are
// unchanged, and an unrated priest still gets no stars at all. The
// wrapper is one img for assistive tech; the glyphs are hidden.
function starsHtml(avg) {
  if (avg == null || !(Number(avg) > 0)) return '';
  const value = Math.min(5, Math.max(0, Number(avg)));
  const pct = Math.round(value / 5 * 100);
  return `<span class="stars" role="img" aria-label="${fmtAvg(value)} out of 5"><span class="stars-track" aria-hidden="true">★★★★★<span class="stars-fill w-${pct}" aria-hidden="true">★★★★★</span></span></span>`;
}
// ---------- assignment types ----------
// The 2017 directory's "parish" field is not always a parish. It can be
// a section heading (Retired, Absent on Leave, ...), a religious order's
// province or house, or a diocesan office or role. Presenting any of
// those as a parish assignment — worst of all as a VERIFIED CURRENT
// assignment — is how the site came to print "Currently at Retired".
// assignmentKind() classifies the stored value so every surface can
// label it for what it is. Classification is presentation only: it
// never changes the stored data, and a value it does not recognize
// stays a parish (the common case by far).
const SECTION_PARISH_LABELS = new Set(['Retired', 'Laicized', 'Suspended', 'Leave of Absence',
  'Absent on Leave', 'Absent On Leave', 'Absent on Sick Leave', 'Absent', 'On Leave', 'On Leave of Absence',
  'On Leave/Unassigned', 'Unassigned', 'Unassigned or Leave of Absence', 'Absent on Leave, Sick, Disabled or Inactive',
  'Administrative Leave', 'Senior Priests', 'Special Assignment', 'Other Assignments',
  'Special or Other Diocesan Assignment', 'Graduate Studies', 'Lend Lease',
  'On Duty Outside the Diocese', 'On Duty Outside the Archdiocese',
  'On Sabbatical', 'Awaiting Assignment']);
// Listing classifications (canonical-integrity pass, Nov 30, 2026).
// The directory's "parish" field holds several kinds of listing:
// parishes, religious-order houses and provinces, chaplaincies,
// diocesan offices and roles, schools and universities, hospitals and
// other healthcare facilities, and pure section headings. The kind is
// derived ONLY from the stored listing text itself, by the ordered
// rules below — never guessed per record and never written back to
// the database. The same pattern sources build both the JS regexes
// used for display and the SQL CASE expression (listingKindSql) used
// by the browse filters, so the two can never drift apart.
// Precedence: section heading first, then healthcare, chaplaincy, and
// office/role patterns, then a strong parish marker (church / parish /
// cathedral / basilica — so "St. Lawrence Catholic Church and Newman
// Center" stays a parish), then education, then religious order, and
// anything else is a parish (the common case by far).
const KIND_PATTERNS = {
  // Junk directory section headings (Batch 4, P1-5/R2-1): "In Res",
  // "Religious serving in Hong Kong:", "Serving outside the
  // diocese" and kin are section labels, never places, so they can
  // never qualify as parish pages or sitemap parish URLs. A bare
  // "(Pastor of)" is likewise a role fragment; a real parish name
  // carrying that suffix ("St. Bernard Church (Pastor of)") still
  // classifies parish via the parish marker below and stays a
  // rename candidate, not a junk page.
  sectionJunk: '(^in res\\b|^in residence\\b|\\breligious serving\\b|^priests? serving\\b|^serving (in|outside|abroad)\\b|\\bserving in [^:]+:$|^outside (the )?(diocese|archdiocese)\\b|^\\(?pastor of\\)?$|^(unknown|not assigned|no assignment)\\b)',
  // Residences / religious houses / retirement houses are real
  // places but not parishes: they get no parish page, no sitemap
  // parish URL, and no current-assignment claim. Tested before the
  // parish marker so "St. Joseph Church Residence" is a residence.
  residence: '(\\bconvent\\b|\\bresidence\\b|\\bretirement (home|house|center|centre|community)\\b|\\bclergy house\\b|\\bpriests?\'? retirement\\b)',
  healthcare: '(hospital|medical center|medical centre|health care|health system|health center|healthcare|(chi|franciscan|dignity|trinity|ascension|commonspirit) health|clinic|nursing home|hospice|sanatorium|infirmary)',
  chaplaincy: '(\\bchaplain (of|for|to)\\b|\\bchaplaincy\\b|prison ministry|maritime ministry|jail ministry|correctional (facility|center|centre|institution)|army chaplains|navy chaplains|air force|military chaplains|military services|archdiocese for the military|military ordinariate|national guard|army reserve|department of veterans affairs|veterans affairs|active military duty|chaplain corps)',
  office: '(postulation office|\\boffice of\\b|\\bchancery\\b|presbyteral council|college of consultors|diocesan consultors|defenders? of the bond|\\bjudges\\b|chancellor|judicial vicar|vicar for|promoter of justice|eparchial censor|arbitration board|priest\'?s senate|archdiocesan consultors|ex officio|bishop\'?s priest secretary|clergy, vicar|\\barchives\\b|^(arch)?diocese of |^eparchy of |lists? of deans|consejo presbiteral|\\bvicars? forane\\b)',
  parishMarker: '\\b(church|parish|cathedral|basilica)\\b',
  education: '(university|college|seminary|\\bschool\\b|academy|campus ministry|\\bnewman\\b)',
  order: '(\\bprovince\\b|provincial|society of|congregation of|missionaries|missionary society|order of|divine word|opus dei|\\babbey\\b|monastery|friars|oblates|monks of|provincialate|legionaries of christ)',
};
const KIND_RES = Object.fromEntries(Object.entries(KIND_PATTERNS).map(([k, v]) => [k, new RegExp(v, 'i')]));
const LISTING_KINDS = ['parish', 'order', 'chaplaincy', 'office', 'education', 'healthcare', 'residence', 'section'];
const KIND_LABELS = {
  parish: 'Parish',
  order: 'Religious order',
  chaplaincy: 'Chaplaincy',
  office: 'Diocesan office / role',
  education: 'School / university',
  healthcare: 'Hospital / healthcare',
  residence: 'Residence / religious house',
  section: 'Directory section',
};
// Kinds that name a place a priest can actually be assigned to now.
// A section heading, a diocesan role, and an order's province are not
// workplaces, so they can never carry a "currently at" claim.
const WORKPLACE_KINDS = new Set(['parish', 'chaplaincy', 'education', 'healthcare']);
const KIND_CURRENT_SUFFIX = {
  healthcare: ' (healthcare assignment)',
  chaplaincy: ' (chaplaincy assignment)',
  education: ' (school / university assignment)',
};
const KIND_LISTING_NOTE = {
  healthcare: 'healthcare listing in the 2017 directory; not a parish assignment',
  chaplaincy: 'chaplaincy listing in the 2017 directory; not a parish assignment',
  education: 'education listing in the 2017 directory; not a parish assignment',
};
function assignmentKind(p) {
  const raw = String((p && p.parish) || '').trim();
  if (!raw) return 'none';
  if (SECTION_PARISH_LABELS.has(raw)) return 'section';
  if (KIND_RES.sectionJunk.test(raw)) return 'section';
  if (KIND_RES.residence.test(raw)) return 'residence';
  if (KIND_RES.healthcare.test(raw)) return 'healthcare';
  if (KIND_RES.chaplaincy.test(raw)) return 'chaplaincy';
  if (KIND_RES.office.test(raw)) return 'office';
  if (KIND_RES.parishMarker.test(raw)) return 'parish';
  if (KIND_RES.education.test(raw)) return 'education';
  if (KIND_RES.order.test(raw)) return 'order';
  return 'parish';
}
// Retired-section listings (owner decision, Dec 3, 2026): a verified
// profile still marked active whose stored listing is the 2017
// directory's "Retired" section heading, with no city or state on
// record, carries no locatable assignment a searcher can act on. It
// joins the thin-profile indexation rule (profile route + buildSitemap
// both apply this): noindex and out of the sitemap, even though it is
// verified. The profile itself stays live, reachable, and honestly
// labelled ("2017 directory section: Retired"). This is the population
// the integrity battery tracks as the guarded Retired class (38 rows
// when decided). buildSitemap carries the SQL mirror of this test.
function isRetiredSectionListing(p) {
  return !!p && p.life_status === 'active'
    && String(p.parish || '').trim() === 'Retired'
    && !(p.city && String(p.city).trim())
    && !(p.state && String(p.state).trim());
}
// SQL mirror of assignmentKind() over a parish column expression,
// used by the browse listing-type and assignment filters. Postgres
// ARE spells a word boundary \y where JS uses \b, and apostrophes
// are doubled for the SQL string literal.
function listingKindSql(col) {
  const pat = (k) => KIND_PATTERNS[k].replace(/\\b/g, '\\y').replace(/'/g, "''");
  const labels = [...SECTION_PARISH_LABELS].map((s) => `'${s.replace(/'/g, "''")}'`).join(', ');
  return `(CASE WHEN ${col} IS NULL OR ${col} = '' THEN 'none' WHEN ${col} IN (${labels}) THEN 'section' WHEN ${col} ~* '${pat('sectionJunk')}' THEN 'section' WHEN ${col} ~* '${pat('residence')}' THEN 'residence' WHEN ${col} ~* '${pat('healthcare')}' THEN 'healthcare' WHEN ${col} ~* '${pat('chaplaincy')}' THEN 'chaplaincy' WHEN ${col} ~* '${pat('office')}' THEN 'office' WHEN ${col} ~* '${pat('parishMarker')}' THEN 'parish' WHEN ${col} ~* '${pat('education')}' THEN 'education' WHEN ${col} ~* '${pat('order')}' THEN 'order' ELSE 'parish' END)`;
}
// True only when the row supports the site's strongest claim.
// Since migration 016 (Part III.1, Dec 3, 2026) the authoritative
// test is the verification-facts model: priests.vf_assignment_current
// is the derived cache, TRUE only where a current assignment_current
// fact exists in verification_facts -- which the backfill grants only
// where the evidence class is assignment-capable (a birthday list, a
// prayer calendar, an obituary, or a bare jubilarian listing proves
// life, never an assignment), the life status is active, and the
// listing names a workplace. The legacy conditions are kept as a
// second gate so a row can never claim more than either model
// supports. When a query did not select the vf column (undefined),
// the legacy test alone decides, exactly as before migration 016.
// Every surface that says "currently" or "verified current
// assignment" must go through this.
// Dec 11, 2026 correction: priests do not move every year, so
// "verified current" keys off vf_current_as_of (migration 027), the
// date as of which the evidence proves the assignment current: when
// a current official listing was observed (however long he has served
// there), or the date of dated evidence. Old appointments/bulletins/
// directory editions, 2017, future and unknown provenance never
// qualify. One calendar-12-month, no-future-grace boundary, shared
// with SQL through lib/verification-facts.js.
function hasFreshEvidence(p) { return !!p && isFreshDate(p.vf_current_as_of); }
function assignmentLocationType(p) {
  if (!p || !p.parish) return null;
  if (LOCATION_TYPES.includes(p.assignment_location_type)) return p.assignment_location_type;
  return locationTypeOf(p.parish);
}
function isVerifiedCurrent(p) {
  return p.life_status === 'active' && p.verification_status === 'verified' && !!assignmentLocationType(p) && p.vf_assignment_current === true && hasFreshEvidence(p);
}
// Honest display of the qualifying evidence: a stored label where
// the exact day was not recorded ("Nov-Dec 2026", "2026"), else the
// exact date. Never a fabricated day.
function currentEvidenceLabel(p) {
  if (!p || !p.vf_current_as_of) return '';
  return p.vf_current_label || fmtVerifiedDate(p.vf_current_as_of);
}
function currentEvidenceText(p) {
  const d = currentEvidenceLabel(p);
  if (!d) return '';
  return String(p.vf_evidence_basis || '').startsWith('current_listing') ? `last checked ${d}` : `dated evidence ${d}`;
}
function staleAssignmentBadge(p) {
  if (!p || p.user_added || isVerifiedCurrent(p)) return '';
  if (p.life_status !== 'active' || p.verification_status !== 'verified' || p.vf_assignment_current !== true) return '';
  const d = currentEvidenceLabel(p);
  if (d && !isFreshDate(p.vf_current_as_of) && String(p.vf_current_as_of instanceof Date ? p.vf_current_as_of.toISOString() : p.vf_current_as_of).slice(0, 10) <= new Date().toISOString().slice(0, 10)) return `<span class="badge badge-historical">Assignment confirmed as of ${esc(d)}</span>`;
  return '<span class="badge badge-historical">Assignment checked, not confirmed current</span>';
}
const VERIFIED_CURRENT_SQL_P = verifiedCurrentSqlFor('p');
// The primary directory (Dec 16, 2026): current verified US parish
// priests only, the lib predicate that is also the coverage numerator.
// ACTIVE_WHERE is NOT redefined: it still decides route existence and
// the secondary browse population, which is what makes this reversible.
const CURRENT_US_PARISH_SQL = currentUsParishSqlFor('');
const CURRENT_US_PARISH_SQL_P = currentUsParishSqlFor('p');
function isCurrentUsParish(p) { return !!p && isVerifiedCurrent(p) && isParishCoverageRow(p); }
function nonActiveLife(p) {
  const life = String((p && p.life_status) || '').trim().toLowerCase();
  return life && life !== 'active' && life !== 'unknown' ? life : '';
}
// One population label/badge set (Dec 16, 2026), so a secondary man is
// never unlabelled and never called unverified when he is verified in
// a non-parish or non-US assignment. User-added unverified men, who
// carried no verification badge at all before, read not yet verified.
function secondaryPopulationLabel(p) {
  if (isCurrentUsParish(p)) return 'Current US parish priest';
  if (isVerifiedCurrent(p)) return 'Verified current assignment, outside the current US parish directory';
  const life = nonActiveLife(p);
  if (life) { const w = publicLifeLabel(life); return w.charAt(0).toUpperCase() + w.slice(1) + ' (other or historical listing)'; }
  if (staleAssignmentBadge(p)) return 'Assignment checked, not confirmed current';
  return 'Not yet verified';
}
function populationBadge(p) {
  if (isCurrentUsParish(p)) return '<span class="badge badge-verified">Verified</span>';
  if (isVerifiedCurrent(p)) return '<span class="badge badge-verified">Verified current, other listing</span>';
  const life = nonActiveLife(p);
  if (life) { const w = publicLifeLabel(life); return `<span class="badge badge-historical">${esc(w.charAt(0).toUpperCase() + w.slice(1))}</span>`; }
  return staleAssignmentBadge(p) || (p.user_added
    ? '<span class="badge badge-historical">Not yet verified</span>'
    : '<span class="badge badge-historical">Unverified 2017 listing</span>');
}
// Some directory parish values already end with their city
// ("Holy Family Parish, Pawtucket"). Composing the city again after
// such a parish ("Pawtucket in Pawtucket, RI") repeats it, so the
// composers below drop the repeated city and keep the state.
function parishEndsWithCity(parish, city) {
  return !!parish && !!city &&
    String(parish).trim().toLowerCase().endsWith(', ' + String(city).trim().toLowerCase());
}
function assignment(p) {
  const parts = [];
  if (p.parish) {
    const kind = assignmentKind(p);
    if (kind === 'section') {
      parts.push('2017 directory section: ' + esc(p.parish));
    } else if (p.vf_assignment_current && p.verification_status === 'verified' && p.life_status === 'active' && assignmentLocationType(p) && assignmentLocationType(p) !== 'parish') {
      parts.push((isVerifiedCurrent(p) ? 'Currently at ' : 'Listed at ') + esc(p.parish) + ` <span class="assign-note">(${esc(LOCATION_TYPE_LABELS[assignmentLocationType(p)].toLowerCase())} assignment; not a parish)</span>`);
    } else if (kind === 'order') {
      parts.push('Listed under ' + esc(p.parish) + ' <span class="assign-note">(religious order listing in the 2017 directory; no parish assignment recorded)</span>');
    } else if (kind === 'office') {
      parts.push('Listed under ' + esc(p.parish) + ' <span class="assign-note">(diocesan office or role in the 2017 directory; not a parish assignment)</span>');
    } else if (kind === 'residence') {
      parts.push('Listed under ' + esc(p.parish) + ' <span class="assign-note">(residence or religious house in the 2017 directory; not a parish assignment)</span>');
    } else {
      const moved = p.life_status === 'moved' || p.life_status === 'moved_out';
      // A sweep-verified active assignment is a current claim, not just a
      // listing: say "Currently at" so it cannot be confused with the
      // unverified 2017 listings, which stay "Listed at". A verified
      // workplace that is not a parish (a hospital, a school, a
      // chaplaincy) carries its type with it, and an unverified one is
      // labelled as the listing type it is.
      const verifiedCurrent = isVerifiedCurrent(p);
      const suffix = verifiedCurrent ? (KIND_CURRENT_SUFFIX[kind] || '') : (KIND_LISTING_NOTE[kind] ? ` <span class="assign-note">(${KIND_LISTING_NOTE[kind]})</span>` : '');
      parts.push((moved ? 'Last listed 2017 at ' : verifiedCurrent ? 'Currently at ' : 'Listed at ') + esc(p.parish) + suffix);
    }
  }
  // The parish already carries the city: append only the state to
  // the parish part instead of a second "city, state" tail.
  if (parishEndsWithCity(p.parish, p.city) && parts.length) {
    if (p.state) parts[parts.length - 1] += `, ${esc(p.state)}`;
    return parts.join(' &middot; ') || 'Listing details not available';
  }
  const loc = [p.city, p.state].filter(Boolean).join(', ');
  if (loc) parts.push(esc(loc));
  return parts.join(' &middot; ') || 'Listing details not available';
}
// Plain-text version of assignment(), for title attributes (no HTML entities).
function assignmentText(p) {
  const parts = [];
  if (p.parish) {
    const kind = assignmentKind(p);
    if (kind === 'section') {
      parts.push('2017 directory section: ' + p.parish);
    } else if (p.vf_assignment_current && p.verification_status === 'verified' && p.life_status === 'active' && assignmentLocationType(p) && assignmentLocationType(p) !== 'parish') {
      parts.push((isVerifiedCurrent(p) ? 'Currently at ' : 'Listed at ') + p.parish + ` (${LOCATION_TYPE_LABELS[assignmentLocationType(p)].toLowerCase()} assignment; not a parish)`);
    } else if (kind === 'order') {
      parts.push('Listed under ' + p.parish + ' (religious order listing in the 2017 directory; no parish assignment recorded)');
    } else if (kind === 'office') {
      parts.push('Listed under ' + p.parish + ' (diocesan office or role in the 2017 directory; not a parish assignment)');
    } else if (kind === 'residence') {
      parts.push('Listed under ' + p.parish + ' (residence or religious house in the 2017 directory; not a parish assignment)');
    } else {
      const moved = p.life_status === 'moved' || p.life_status === 'moved_out';
      const verifiedCurrent = isVerifiedCurrent(p);
      const suffix = verifiedCurrent ? (KIND_CURRENT_SUFFIX[kind] || '') : (KIND_LISTING_NOTE[kind] ? ` (${KIND_LISTING_NOTE[kind]})` : '');
      parts.push((moved ? 'Last listed 2017 at ' : verifiedCurrent ? 'Currently at ' : 'Listed at ') + p.parish + suffix);
    }
  }
  // The parish already carries the city: append only the state to
  // the parish part instead of a second "city, state" tail.
  if (parishEndsWithCity(p.parish, p.city) && parts.length) {
    if (p.state) parts[parts.length - 1] += `, ${p.state}`;
    return parts.join(' - ') || 'Listing details not available';
  }
  const loc = [p.city, p.state].filter(Boolean).join(', ');
  if (loc) parts.push(loc);
  return parts.join(' - ') || 'Listing details not available';
}
// "at {parish} in {city}, {state}" for chatbot answers, without
// repeating the city when the parish already ends with it.
function atParishPlace(p) {
  const place = [p.city, p.state].filter(Boolean).join(', ');
  if (!p.parish) return place ? `in ${place}` : '';
  if (parishEndsWithCity(p.parish, p.city)) return `at ${p.parish}${p.state ? `, ${p.state}` : ''}`;
  return `at ${p.parish}${place ? ` in ${place}` : ''}`;
}
// "{parish}, {city}, {state}" for page titles, share text, and meta
// descriptions, with the city dropped when the parish already ends
// with it (the same duplication the assignment composers guard
// against, on the surfaces that build the string from raw fields:
// the parish landing page and the profile title/description).
function parishPlaceLabel(parish, city, state) {
  if (parishEndsWithCity(parish, city)) return state ? `${parish}, ${state}` : `${parish}`;
  return [parish, city, state].filter(Boolean).join(', ');
}
// "{parish} in {city}, {state}" phrasing for descriptions and share
// text; collapses to the label form when the parish ends with the city.
function parishInPlaceLabel(parish, city, state) {
  if (parishEndsWithCity(parish, city)) return parishPlaceLabel(parish, city, state);
  const place = [city, state].filter(Boolean).join(', ');
  return place ? `${parish} in ${place}` : String(parish || '');
}
// Status notice from the Nov 8, 2026 verification sweep. Shown on a profile
// (reachable by direct link) when the priest is not currently serving at
// the listed parish, or has moved. Search and browse never list these
// priests; the notice is for the historical record only.
function lifeStatusHtml(p) {
  // The notice states the status only. The directory review's finding
  // note (status_note) is internal research prose — it names sources,
  // flags, and the review's own working remarks — so it is never
  // rendered on a public page at all (remediation, Dec 3, 2026; the
  // public Verification details now list the verification_facts
  // claims instead). (Live audit, Dec 3, 2026: notes rendered here
  // read as the page's own narrative and could contradict the
  // headline; e.g. priest 428.)
  switch (p.life_status) {
    case 'deceased': {
      const d = p.death_date ? ` Died ${esc(p.death_date)}.` : '';
      return `<p class="notice"><strong>Deceased.</strong>${d} This is a historical record; this priest no longer serves a parish.</p>`;
    }
    case 'retired':
      return `<p class="notice"><strong>Retired.</strong> This priest no longer serves a parish.</p>`;
    case 'laicized':
      return `<p class="notice"><strong>Laicized.</strong> This priest has been dismissed from the clerical state.</p>`;
    case 'removed':
      return `<p class="notice"><strong>Removed from public ministry.</strong></p>`;
    case 'suspended':
      return `<p class="notice"><strong>Not currently serving a parish.</strong> This is a historical record.</p>`;
    case 'on_leave':
      return `<p class="notice"><strong>Not currently serving a parish.</strong> This is a historical record.</p>`;
    case 'moved':
      return `<p class="notice"><strong>Assignment not confirmed.</strong> This priest has moved from the parish listed below; the current assignment is not confirmed. The 2017 listing is shown as history.</p>`;
    case 'moved_out':
      return `<p class="notice"><strong>Assignment not confirmed.</strong> This priest has moved out of the diocese. The 2017 listing is shown as history.</p>`;
    case 'bishop':
      return `<p class="notice"><strong>Bishop.</strong></p>`;
    default:
      return '';
  }
}
// Verification display, built from the verification_facts model
// (migration 016) plus the row's status columns. verified_at is
// stamped only when a sweep or an owner action genuinely verifies or
// re-verifies the record (see migrations/012_verified_at.sql); it is
// never backfilled, so a "Verified on" line appears only when the
// column is populated. The fact list shows the status and a one-line
// source attribution; the expandable details block lists one line per
// fact, so long verification narratives no longer push the ratings
// down the page.
// Returns a header badge (or '') and fact-list rows (or '').
//
// PUBLIC-SAFETY RULE (remediation, Dec 3, 2026 — audit P1-2): the
// raw stored columns verification_source and status_note are internal
// research material. Some sources are whole diocese-sweep methodology
// logs (extraction rules, pairing logic, omissions); some notes carry
// working remarks and flags ("The DB still shows…", "FLAG: …"). None
// of that text is ever rendered on a public page. The details block
// shows only the facts' own claims (templated wording from the
// backfill, never stored prose) and a source line built from the
// fact's evidence class, source date, and source URL — plus the
// stored publication name ONLY when it passes the gate below. The
// backfilled fact source_name is a slice of the raw stored source,
// so it can carry the same sweep logs; the gate is the enforcement
// point, server-side, not a client-side hiding.
// Render a verified_at DATE value (a Date object from the driver, or a
// 'YYYY-MM-DD' string) as e.g. 'November 30, 2026'. Parsed from the ISO
// date parts directly so no timezone shift can move the day. Returns ''
// for anything unparseable, in which case no date is shown.
function fmtVerifiedDate(v) {
  if (!v) return '';
  const s = (v instanceof Date) ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${months[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}
// Plain-language labels for the migration-016 evidence-class enum.
const EVIDENCE_CLASS_LABELS = {
  diocesan_announcement: 'Diocesan announcement',
  diocesan_directory: 'Diocesan directory',
  parish_staff_page: 'Parish staff page',
  diocesan_newspaper_list: 'Diocesan newspaper',
  jubilarian_list: 'Jubilarian listing',
  birthday_list: 'Birthday list',
  prayer_calendar: 'Prayer calendar',
  obituary: 'Obituary',
  directory_2017: '2017 Official Catholic Directory',
  sweep_other: 'Directory-review source',
  legacy_unspecified: 'Directory-review record (source not recorded)',
};
const FACT_TYPE_LABELS = {
  identity: 'Identity',
  life_status: 'Life status',
  assignment_current: 'Current assignment',
  assignment_historical: '2017 listing',
  affiliation: 'Affiliation',
};
// Substrings that mark a stored source string as sweep working text
// rather than a citable publication name. A source name containing
// any of these is never shown publicly; the evidence-class label is
// shown instead (the source URL and date are still shown).
const INTERNAL_SOURCE_MARKERS = [
  'coverage:', 'extracted in full', 'date accessed:', 'sequential pairing',
  'bulk directory verification', 'flag:', 'the csv', 'extraction',
  'omitted to avoid', 'partial enumeration', 'could not be extracted',
  'methodology', 'sweep', 'no ordination years', 'ambiguous groups',
  'directory name:', 'urls:', 'database', 'status-only finding',
  'visually confirmed', 'rendered page',
];
// R6-4 renderer containment (Dec 16, 2026 census). Of 13,928
// verified-current profiles, 6,618 badges carried a crawler word,
// ellipsis, empty or doubled brackets, or an internal path, because
// raw working notes were truncated into public labels, and the
// de-duplication then deleted the only linked assignment source on
// all but 471. A stored source name is now shown only when the whole
// stored string is already a short, clean publication name: no
// stripping a URL out of a note, no truncation, no quotes, brackets,
// semicolon lists, paths, crawler words, internal markers, or
// headline-shaped text, and a real source or organisation term is
// required. Everything else falls back to the stored URL's hostname
// as the link text. Raw notes, quotes, match basis and flags stay
// admin-only. This fixes malformed public text; it does not invent
// the exact checked days or source addresses the census found
// missing, and incomplete cohorts say so plainly.
function publicSourceLabel(fact) {
  if (!fact || !fact.source_name) return null;
  const raw = String(fact.source_name);
  if (/[\n\r\t]/.test(raw) || /https?:|www\.|[/\\|<>]|\.(?:html?|pdf|json|md|txt|csv|php|aspx)\b/i.test(raw)) return null;
  let t = raw.replace(/\s+/g, ' ').trim().replace(/[\s:;,—–-]+$/, '').trim();
  if (!t || t.length > 80 || t.split(' ').length > 12) return null;
  if (/["“”‘`…()\[\]{};]|\.\.\./.test(t) || /(^|\s)'|'(\s|$)/.test(t)) return null;
  if (/\b(fetched|crawled|accessed|retrieved|consulted|raw html|saved as|extraction|extracted|coverage|methodology|sweep|database|flag|csv|under the heading|homepage)\b/i.test(t)) return null;
  if (INTERNAL_SOURCE_MARKERS.some((m) => t.toLowerCase().includes(m))) return null;
  // A publication name names a source or an organisation; an article
  // headline ("Embarking on a journey that is full of hope...") does not.
  if (!/\b(directory|directories|clergy|priests?|parish|parishes|church|cathedral|basilica|diocese|archdiocese|eparchy|ordinariate|bulletin|appointments?|assignments?|staff|roster|finder|leadership|province|seminary|school|university|college|hospital|chaplaincy|ministry|official|catholic|saint|st\.|our lady|holy|sacred|christ|report|list|profile|faculty|announcements?|jubilarian|obituary|necrology|newsroom|herald|messenger|register|courier|pilot|monitor|tablet|angelus|usccb|abbey|monastery|jesuit|dominican|franciscan|benedictine|society|congregation|missionaries|friars|oblates|vocations?)\b/i.test(t)) return null;
  // Headline verbs in a longer string are an article title, even where
  // it also carries a church word; the hostname is the honest label.
  if (t.split(' ').length >= 6 && /\b(celebrates?|embarking|welcomes?|begins?|marks?|honou?rs?|shares?|reflects?|brings?|takes?|joins?|gathers?|opens?|closes?|full of|journey|new chapter|stories)\b/i.test(t)) return null;
  if (t === t.toUpperCase() && /[A-Z]/.test(t)) { const small = new Set(['of','the','and','in','on','at','de','la','for']); t = t.toLowerCase().split(' ').map((w, i) => (i > 0 && small.has(w.replace(/[^a-z]/g, ''))) ? w : w.replace(/[a-z]/, (c) => c.toUpperCase())).join(' '); }
  return t;
}
// The exact day a source was checked, only where the structured
// record proves it (R6-4 census rule): an exact current-listing
// observation, a same-URL published staging accessed date equal to
// the fact's verified date, or an exact dated fact whose verified
// date is not the December 3 backfill stamp. Window and year labels
// are never promoted, and a source or publish date is never relabelled.
function assignmentCheckedDate(fact) {
  if (!fact) return '';
  if (fact.evidence_basis === 'current_listing' && !fact.current_as_of_label) return fmtVerifiedDate(fact.current_as_of);
  if (fact.staging_accessed_date) return fmtVerifiedDate(fact.staging_accessed_date);
  if (fact.evidence_basis === 'dated' && !fact.current_as_of_label && !fact.backfill_contaminated
      && fact.process !== 'owner-staging-review-2026-12') return fmtVerifiedDate(fact.verified_at);
  return '';
}
// One public source line: the clean publication name, or the stored
// hostname, linked to the exact safe stored URL. A date is printed
// only for dated evidence, labelled dated; a current listing's
// legacy source_date has no reliable meaning and is not shown.
function factSourceLine(fact) {
  const safe = safeHttpUrl(fact && fact.source_url);
  const label = publicSourceLabel(fact) || (safe ? new URL(safe).hostname : (EVIDENCE_CLASS_LABELS[fact.evidence_class] || 'Directory-review source'));
  const date = (fact.evidence_basis === 'dated' && fact.source_date) ? fmtVerifiedDate(fact.source_date) : '';
  const name = safe ? `<a href="${esc(safe)}" rel="noopener">${esc(label)}</a>` : esc(label);
  return `${name}${date ? `, dated ${esc(date)}` : ''}`;
}
// Verification details are templated, never stored prose: some claims
// embed the raw source name, so no claim text reaches a public page.
function plainFactClaim(fact) {
  if (!fact) return '';
  if (fact.fact_type === 'life_status') return 'His life status was checked against a current source.';
  if (fact.fact_type === 'identity') return 'His identity was checked against a current source.';
  if (fact.fact_type === 'affiliation') return 'His affiliation was checked against a current source.';
  if (fact.fact_type === 'assignment_historical') return 'Listed in the 2017 Official Catholic Directory.';
  if (fact.fact_type === 'assignment_current') return 'The assignment source names him at this assignment.';
  return '';
}
function verificationHtml(p, facts) {
  const vs = p.verification_status || '';
  const list = (Array.isArray(facts) ? facts : []).filter((f) => f && f.status === 'current');
  const priority = { assignment_current: 0, life_status: 1, identity: 2, affiliation: 3, assignment_historical: 4 };
  const ordered = [...list].sort((a, b) => (priority[a.fact_type] ?? 5) - (priority[b.fact_type] ?? 5) || (Number(a.id) || 0) - (Number(b.id) || 0));
  const assignFact = ordered.find((f) => f.fact_type === 'assignment_current');
  const checked = assignmentCheckedDate(assignFact);
  const vtext = checked ? `checked ${checked}` : currentEvidenceText(p);
  const vc = vs === 'verified' && isVerifiedCurrent(p);
  // The assignment source stands alone and linked. The 2017 listing
  // and any owner-approved change are history, never the source for
  // a current claim, and older identity or affiliation notes are not
  // reprinted at all.
  let sourcesRow = '';
  if (assignFact) {
    const missing = [];
    if (vc && !checked) missing.push('the exact checked day was not recorded');
    if (!safeHttpUrl(assignFact.source_url)) missing.push('the source address needs rechecking');
    sourcesRow = `<div><dt>Assignment source</dt><dd>${factSourceLine(assignFact)}${missing.length ? `<span class="small"> (${missing.join('; ')})</span>` : ''}</dd></div>`;
  }
  const history = [];
  if (ordered.some((f) => f.fact_type === 'assignment_historical' || f.evidence_class === 'directory_2017')) history.push('2017 Official Catholic Directory listing');
  if (ordered.some((f) => f.evidence_class === 'owner_approved')) history.push('owner-approved listing change');
  if (history.length) sourcesRow += `<div><dt>Listing history</dt><dd>${esc(history.join('; '))}</dd></div>`;
  const dateRow = (checked && vs === 'verified')
    ? `<div><dt>Checked</dt><dd>${esc(checked)}</dd></div>`
    : (vtext && vs === 'verified' ? `<div><dt>Evidence</dt><dd>${esc(vtext[0].toUpperCase() + vtext.slice(1))}</dd></div>` : '');
  const detailParts = ordered.filter((f) => f.fact_type !== 'life_status')
    .map((f) => ({ label: FACT_TYPE_LABELS[f.fact_type] || 'Verification', claim: plainFactClaim(f) }))
    .filter((d) => d.claim)
    .map((d) => `<p><strong>${esc(d.label)}:</strong> ${esc(d.claim)}</p>`);
  const details = detailParts.length
    ? `<details class="verif-details"><summary>Verification details</summary>${detailParts.join('')}</details>`
    : '';
  const statusRow = (ddText, withSources = true) => `<div><dt>Listing status</dt><dd>${ddText}${withSources ? details : ''}</dd></div>${withSources ? sourcesRow : ''}${dateRow}`;
  if (vc) {
    return {
      badge: `<span class="badge badge-verified">Verified current assignment${vtext ? `, ${esc(vtext)}` : ''}</span>`,
      fact: statusRow('The current assignment shown has been checked against a current source.'),
    };
  }
  if (vs === 'verified' && p.vf_assignment_current && !isVerifiedCurrent(p) && p.life_status === 'active' && assignmentLocationType(p)) {
    const d = currentEvidenceLabel(p);
    if (d) return { badge: staleAssignmentBadge(p), fact: statusRow(`The assignment shown was confirmed as of ${esc(d)}. That evidence is more than 12 months old, so it is not shown as a verified current assignment.`) };
    return { badge: staleAssignmentBadge(p), fact: statusRow('The assignment shown was checked, but the evidence does not confirm it as a current assignment.') };
  }
  if (vs === 'verified') {
    if (p.vf_life_verified && !p.vf_assignment_current && (!p.life_status || p.life_status === 'active')) {
      return { badge: '', fact: statusRow('We checked that this priest is living, but we could not confirm his current assignment. The assignment shown is from 2017.') };
    }
    return { badge: '', fact: statusRow('This listing has been checked against a current source.') };
  }
  if (vs === 'verified_2017_only') {
    return { badge: '<span class="badge badge-historical">Unverified 2017 listing</span>', fact: statusRow('Retired in the 2017 directory. This has not been checked against a current source.') };
  }
  if (vs === 'unknown') {
    return { badge: '<span class="badge badge-historical">Unverified 2017 listing</span>', fact: statusRow('We checked for a current assignment but could not confirm one. The assignment shown is from 2017.') };
  }
  return { badge: '<span class="badge badge-historical">Unverified 2017 listing</span>', fact: statusRow('This listing is from the 2017 Official Catholic Directory and has not been checked yet.', false) };
}
// Structured-data safety (S-4, Batch 2). A 2017 listing is never a
// current employer, address, or affiliation claim: worksFor appears
// only for a verified-current workplace assignment, jobTitle only
// where status and evidence support a current role (bishop titles
// only where the listing itself names the see and the record is
// verified; retired/laicized/removed/suspended/on-leave/moved
// profiles get no jobTitle), and no historical address or
// affiliation is emitted at all. No AggregateRating, ever.
function profilePersonLd(p) {
  const parts = nameParts(p);
  const ld = {
    '@context': 'https://schema.org', '@type': 'Person', name: parts.plain,
    honorificPrefix: parts.honorific,
    url: `${SITE_URL}/priest/${p.id}`,
  };
  if (p.life_status === 'bishop') {
    const m = String(p.parish || '').match(/^(Archdiocese|Diocese) of .+$/i);
    if (m && p.verification_status === 'verified') {
      ld.jobTitle = m[1].toLowerCase() === 'archdiocese' ? 'Archbishop' : 'Bishop';
    }
  } else if (p.life_status === 'active'
    && (isVerifiedCurrent(p) || p.vf_life_verified || p.verification_status === 'verified')) {
    ld.jobTitle = 'Catholic priest';
  }
  if (!p.user_added && isVerifiedCurrent(p) && p.parish && assignmentLocationType(p) && assignmentLocationType(p) !== 'religious_house') {
    ld.worksFor = {
      '@type': assignmentLocationType(p) === 'parish' ? 'CatholicChurch' : 'Organization',
      name: cleanLocationName(p.parish),
      url: `${SITE_URL}${locationLandingPath(p.state, p.city, p.parish, p.assignment_location_type)}`,
    };
    if (p.city || p.state) {
      ld.worksFor.address = { '@type': 'PostalAddress' };
      if (p.city) ld.worksFor.address.addressLocality = p.city;
      if (p.state) ld.worksFor.address.addressRegion = p.state;
    }
  }
  return ld;
}
// Parish CatholicChurch structured data, built only from parish
// entity fields (never from priest listings): name, and address,
// telephone, and URL only where the entity itself carries them.
function parishChurchLd(ent, canonicalPath) {
  if (!ent || !ent.name) return null;
  const ld = { '@context': 'https://schema.org', '@type': 'CatholicChurch', name: ent.name };
  // url is this page's canonical, never the parish's own site; the
  // parish site, where it is a safe http(s) URL, is sameAs.
  if (canonicalPath) ld.url = `${SITE_URL}${canonicalPath}`;
  const parishSite = safeHttpUrl(ent.website_url);
  if (parishSite) ld.sameAs = parishSite;
  if (ent.phone) ld.telephone = ent.phone;
  if (ent.address_line || ent.city || ent.state || ent.zip) {
    ld.address = { '@type': 'PostalAddress' };
    if (ent.address_line) ld.address.streetAddress = ent.address_line;
    if (ent.city) ld.address.addressLocality = ent.city;
    if (ent.state) ld.address.addressRegion = ent.state;
    if (ent.zip) ld.address.postalCode = ent.zip;
  }
  return ld;
}
// Save button for priest cards and profiles. Saved priests live in
// localStorage only (public/saved.js): no account, nothing leaves the
// browser. The button sits beside the card link, never inside it.
function saveBtn(p, label) {
  return `<button type="button" class="save-btn" data-priest-id="${p.id}" data-priest-name="${esc(displayName(p))}" data-label="${esc(label || 'Save')}" aria-pressed="false" aria-label="${esc(label || 'Save')} ${esc(displayName(p))}"><span class="save-icon" aria-hidden="true">☆</span><span class="save-label">${esc(label || 'Save')}</span></button>`;
}
// Share controls (growth initiative, Dec 1, 2026). One shared control
// for every surface — profile, review confirmation, city / diocese /
// state / parish landing pages — rendered as a button carrying
// data-share attributes; the delegated click handler lives once in
// layout() at the end of <body>, where the DOM exists. (The profile's
// original per-page handler was emitted into <head> via extraHead and
// ran before the button existed, so it never attached — the button
// was decorative. This replaces it.) The handler fires the GA4
// share_click event through the same gtag queue and Consent Mode
// defaults as every other tracked event, opens the Web Share sheet
// where available, and otherwise copies the link.
// Shared links carry UTM tags so arrivals from shares can be told
// apart in analytics: utm_source=share, utm_medium=<surface>.
// Outbound channel links (community posts, etc.) use the convention
// utm_source=<channel>, utm_medium=community, utm_campaign=<push>.
function shareBtnHtml({ label, path, medium, text, title, cls }) {
  const url = `${SITE_URL}${path}?utm_source=share&utm_medium=${encodeURIComponent(medium)}`;
  return `<button type="button" class="${cls || 'btn btn--ghost btn--sm'}" data-share data-share-url="${esc(url)}" data-share-text="${esc(text || '')}" data-share-title="${esc(title || '')}" data-share-surface="${esc(medium)}">${esc(label)}</button> <span class="small share-note" aria-live="polite"></span>`;
}
function priestCard(p, st) {
  const avg = overallAvg(st);
  const scoreBox = avg == null
    ? ''
    : `<span class="score-box"><span class="num">${fmtAvg(avg)}</span><span class="lbl">out of 5</span>${st && st.n <= 2 ? `<span class="lbl score-count">${st.n} review${st.n === 1 ? '' : 's'}</span>` : ''}</span>`;
  return `<div class="card card--ruled card-lift priest-card${avg == null ? ' priest-card--unrated' : ''}">
    <a class="priest-link" href="/priest/${p.id}" title="${esc(displayName(p))} — ${esc(assignmentText(p))}">
    ${scoreBox}
    <span class="priest-main">
      <span class="priest-name" title="${esc(displayName(p))}">${esc(displayName(p))}</span>
      <span class="assign" title="${esc(assignmentText(p))}">${assignment(p)}</span>
      ${avg == null ? '' : starsHtml(avg)}
      ${p.user_added ? '<span class="badge">Community-added profile</span>' : ''}
      ${populationBadge(p)}
      ${avgLine(st)}
    </span>
    <span class="chevron" aria-hidden="true">&rsaquo;</span>
    </a>
    ${canReview(p) ? `<a class="be-first" href="/priest/${p.id}/review">${avg == null ? 'Share the first experience' : 'Share your Mass experience'}</a>` : ''}
    ${saveBtn(p, 'Save')}
  </div>`;
}
const DISCLAIMER = 'Reviews are individual users&rsquo; opinions, not statements of fact, and are not verified or endorsed by RateMyFather.';
// Leaded-glass divider strip: five panes, weights 3,1,3,1,3, alternating ruby/amber.
function glassStrip(cls = '') {
  return `<div class="glass-strip ${cls}" aria-hidden="true"><span class="w3"></span><span></span><span class="w3"></span><span></span><span class="w3"></span></div>`;
}
const GLASS = glassStrip();

// ---------- Verse of the day ----------
// A daily Bible verse (plus a few short quotes from the saints), rotated
// deterministically by the Eastern date, so every visitor sees the same
// verse on a given day and a new one the next. No database, no API call:
// the list is long enough (164 entries) that it never repeats within a
// month. Verse wording is ESV.
const DAILY_VERSES = [
  { text: 'The Lord is my shepherd; I shall not want.', ref: 'Psalm 23:1' },
  { text: 'I can do all things through him who strengthens me.', ref: 'Philippians 4:13' },
  { text: 'Trust in the Lord with all your heart, and do not lean on your own understanding.', ref: 'Proverbs 3:5' },
  { text: 'For God so loved the world, that he gave his only Son, that whoever believes in him should not perish but have eternal life.', ref: 'John 3:16' },
  { text: 'God is our refuge and strength, a very present help in trouble.', ref: 'Psalm 46:1' },
  { text: 'For I know the plans I have for you, declares the Lord, plans for welfare and not for evil, to give you a future and a hope.', ref: 'Jeremiah 29:11' },
  { text: 'And we know that for those who love God all things work together for good, for those who are called according to his purpose.', ref: 'Romans 8:28' },
  { text: 'Be strong and courageous. Do not be frightened, and do not be dismayed, for the Lord your God is with you wherever you go.', ref: 'Joshua 1:9' },
  { text: 'Come to me, all who labor and are heavy laden, and I will give you rest.', ref: 'Matthew 11:28' },
  { text: 'Your word is a lamp to my feet and a light to my path.', ref: 'Psalm 119:105' },
  { text: 'They who wait for the Lord shall renew their strength; they shall mount up with wings like eagles.', ref: 'Isaiah 40:31' },
  { text: 'Love is patient and kind; love does not envy or boast; it is not arrogant.', ref: '1 Corinthians 13:4' },
  { text: 'The fruit of the Spirit is love, joy, peace, patience, kindness, goodness, faithfulness.', ref: 'Galatians 5:22' },
  { text: 'He has told you, O man, what is good; and what does the Lord require of you but to do justice, and to love kindness, and to walk humbly with your God?', ref: 'Micah 6:8' },
  { text: 'Let your light shine before others, so that they may see your good works and give glory to your Father who is in heaven.', ref: 'Matthew 5:16' },
  { text: 'Now faith is the assurance of things hoped for, the conviction of things not seen.', ref: 'Hebrews 11:1' },
  { text: 'If any of you lacks wisdom, let him ask God, who gives generously to all without reproach, and it will be given him.', ref: 'James 1:5' },
  { text: 'The Lord is my light and my salvation; whom shall I fear?', ref: 'Psalm 27:1' },
  { text: 'Casting all your anxieties on him, because he cares for you.', ref: '1 Peter 5:7' },
  { text: 'Do not be anxious about anything, but in everything by prayer and supplication with thanksgiving let your requests be made known to God.', ref: 'Philippians 4:6' },
  { text: 'The steadfast love of the Lord never ceases; his mercies never come to an end; they are new every morning; great is your faithfulness.', ref: 'Lamentations 3:22\u201323' },
  { text: 'This is the day that the Lord has made; let us rejoice and be glad in it.', ref: 'Psalm 118:24' },
  { text: 'Whatever you do, work heartily, as for the Lord and not for men.', ref: 'Colossians 3:23' },
  { text: 'But seek first the kingdom of God and his righteousness, and all these things will be added to you.', ref: 'Matthew 6:33' },
  { text: 'For God gave us a spirit not of fear but of power and love and self-control.', ref: '2 Timothy 1:7' },
  { text: 'The heavens declare the glory of God, and the sky above proclaims his handiwork.', ref: 'Psalm 19:1' },
  { text: 'Rejoice in hope, be patient in tribulation, be constant in prayer.', ref: 'Romans 12:12' },
  { text: 'Fear not, for I am with you; be not dismayed, for I am your God.', ref: 'Isaiah 41:10' },
  { text: 'Peace I leave with you; my peace I give to you.', ref: 'John 14:27' },
  { text: 'Delight yourself in the Lord, and he will give you the desires of your heart.', ref: 'Psalm 37:4' },
  { text: 'For by grace you have been saved through faith. And this is not your own doing; it is the gift of God.', ref: 'Ephesians 2:8' },
  { text: 'We love because he first loved us.', ref: '1 John 4:19' },
  { text: 'The name of the Lord is a strong tower; the righteous man runs into it and is safe.', ref: 'Proverbs 18:10' },
  { text: 'Blessed are the peacemakers, for they shall be called sons of God.', ref: 'Matthew 5:9' },
  { text: 'Oh, taste and see that the Lord is good! Blessed is the man who takes refuge in him!', ref: 'Psalm 34:8' },
  { text: 'Jesus Christ is the same yesterday and today and forever.', ref: 'Hebrews 13:8' },
  { text: 'You have made us for yourself, O Lord, and our heart is restless until it rests in you.', ref: 'St. Augustine, Confessions' },
  { text: 'Let nothing disturb you, let nothing frighten you. All things pass away. God never changes.', ref: 'St. Teresa of Avila' },
  { text: 'Not all of us can do great things. But we can do small things with great love.', ref: 'Mother Teresa' },
  { text: 'Act as if everything depended on you; trust as if everything depended on God.', ref: 'St. Ignatius of Loyola' },
  { text: 'Be still, and know that I am God.', ref: 'Psalm 46:10' },
  { text: 'When you pass through the waters, I will be with you; and through the rivers, they shall not overwhelm you.', ref: 'Isaiah 43:2' },
  { text: 'Call to me and I will answer you, and will tell you great and hidden things that you have not known.', ref: 'Jeremiah 33:3' },
  { text: 'I lift up my eyes to the hills. From where does my help come? My help comes from the Lord, who made heaven and earth.', ref: 'Psalm 121:1\u20132' },
  { text: 'Blessed are the poor in spirit, for theirs is the kingdom of heaven.', ref: 'Matthew 5:3' },
  { text: 'Blessed are those who hunger and thirst for righteousness, for they shall be satisfied.', ref: 'Matthew 5:6' },
  { text: 'You are the light of the world. A city set on a hill cannot be hidden.', ref: 'Matthew 5:14' },
  { text: 'Ask, and it will be given to you; seek, and you will find; knock, and it will be opened to you.', ref: 'Matthew 7:7' },
  { text: 'And behold, I am with you always, to the end of the age.', ref: 'Matthew 28:20' },
  { text: 'With man it is impossible, but not with God. For all things are possible with God.', ref: 'Mark 10:27' },
  { text: 'For nothing will be impossible with God.', ref: 'Luke 1:37' },
  { text: 'In the beginning was the Word, and the Word was with God, and the Word was God.', ref: 'John 1:1' },
  { text: 'I am the light of the world. Whoever follows me will not walk in darkness, but will have the light of life.', ref: 'John 8:12' },
  { text: 'I came that they may have life and have it abundantly.', ref: 'John 10:10' },
  { text: 'I am the vine; you are the branches. Whoever abides in me and I in him, he it is that bears much fruit, for apart from me you can do nothing.', ref: 'John 15:5' },
  { text: 'But God shows his love for us in that while we were still sinners, Christ died for us.', ref: 'Romans 5:8' },
  { text: 'May the God of hope fill you with all joy and peace in believing, so that by the power of the Holy Spirit you may abound in hope.', ref: 'Romans 15:13' },
  { text: 'Let all that you do be done in love.', ref: '1 Corinthians 16:14' },
  { text: 'Therefore, if anyone is in Christ, he is a new creation. The old has passed away; behold, the new has come.', ref: '2 Corinthians 5:17' },
  { text: 'And let us not grow weary of doing good, for in due season we will reap, if we do not give up.', ref: 'Galatians 6:9' },
  { text: 'Be kind to one another, tenderhearted, forgiving one another, as God in Christ forgave you.', ref: 'Ephesians 4:32' },
  { text: 'And the peace of God, which surpasses all understanding, will guard your hearts and your minds in Christ Jesus.', ref: 'Philippians 4:7' },
  { text: 'And whatever you do, in word or deed, do everything in the name of the Lord Jesus, giving thanks to God the Father through him.', ref: 'Colossians 3:17' },
  { text: 'Rejoice always, pray without ceasing, give thanks in all circumstances; for this is the will of God in Christ Jesus for you.', ref: '1 Thessalonians 5:16\u201318' },
  { text: 'I have fought the good fight, I have finished the race, I have kept the faith.', ref: '2 Timothy 4:7' },
  { text: 'Let us run with endurance the race that is set before us.', ref: 'Hebrews 12:1' },
  { text: 'Every good gift and every perfect gift is from above, coming down from the Father of lights, with whom there is no variation or shadow due to change.', ref: 'James 1:17' },
  { text: 'Humble yourselves, therefore, under the mighty hand of God so that at the proper time he may exalt you.', ref: '1 Peter 5:6' },
  { text: 'See what kind of love the Father has given to us, that we should be called children of God; and so we are.', ref: '1 John 3:1' },
  { text: 'Let the words of my mouth and the meditation of my heart be acceptable in your sight, O Lord, my rock and my redeemer.', ref: 'Psalm 19:14' },
  { text: 'Create in me a clean heart, O God, and renew a right spirit within me.', ref: 'Psalm 51:10' },
  { text: 'Bless the Lord, O my soul, and all that is within me, bless his holy name!', ref: 'Psalm 103:1' },
  { text: 'I praise you, for I am fearfully and wonderfully made.', ref: 'Psalm 139:14' },
  { text: 'The Lord is good to all, and his mercy is over all that he has made.', ref: 'Psalm 145:9' },
  { text: 'The heart of man plans his way, but the Lord establishes his steps.', ref: 'Proverbs 16:9' },
  { text: 'Iron sharpens iron, and one man sharpens another.', ref: 'Proverbs 27:17' },
  { text: 'For everything there is a season, and a time for every matter under heaven.', ref: 'Ecclesiastes 3:1' },
  { text: 'You keep him in perfect peace whose mind is stayed on you, because he trusts in you.', ref: 'Isaiah 26:3' },
  { text: 'For my thoughts are not your thoughts, neither are your ways my ways, declares the Lord.', ref: 'Isaiah 55:8' },
  { text: 'The Lord your God is in your midst, a mighty one who will save; he will rejoice over you with gladness; he will quiet you by his love; he will exult over you with loud singing.', ref: 'Zephaniah 3:17' },
  { text: 'Late have I loved you, O Beauty ever ancient, ever new.', ref: 'St. Augustine, Confessions' },
  { text: 'Do not be afraid. Open wide the doors for Christ.', ref: 'St. John Paul II' },
  { text: 'Pray, hope, and don\'t worry.', ref: 'St. Padre Pio' },
  { text: 'Be who you are and be that well.', ref: 'St. Francis de Sales' },
  { text: 'He makes me lie down in green pastures. He leads me beside still waters.', ref: 'Psalm 23:2' },
  { text: 'He restores my soul. He leads me in paths of righteousness for his name\u2019s sake.', ref: 'Psalm 23:3' },
  { text: 'Even though I walk through the valley of the shadow of death, I will fear no evil, for you are with me; your rod and your staff, they comfort me.', ref: 'Psalm 23:4' },
  { text: 'Surely goodness and mercy shall follow me all the days of my life, and I shall dwell in the house of the Lord forever.', ref: 'Psalm 23:6' },
  { text: 'So teach us to number our days that we may get a heart of wisdom.', ref: 'Psalm 90:12' },
  { text: 'For the Lord is good; his steadfast love endures forever, and his faithfulness to all generations.', ref: 'Psalm 100:5' },
  { text: 'I have stored up your word in my heart, that I might not sin against you.', ref: 'Psalm 119:11' },
  { text: 'I was glad when they said to me, \u2018Let us go to the house of the Lord!\u2019', ref: 'Psalm 122:1' },
  { text: 'In all your ways acknowledge him, and he will make straight your paths.', ref: 'Proverbs 3:6' },
  { text: 'A soft answer turns away wrath, but a harsh word stirs up anger.', ref: 'Proverbs 15:1' },
  { text: 'A joyful heart is good medicine, but a crushed spirit dries up the bones.', ref: 'Proverbs 17:22' },
  { text: 'For to us a child is born, to us a son is given; and the government shall be upon his shoulder, and his name shall be called Wonderful Counselor, Mighty God, Everlasting Father, Prince of Peace.', ref: 'Isaiah 9:6' },
  { text: 'He gives power to the faint, and to him who has no might he increases strength.', ref: 'Isaiah 40:29' },
  { text: 'Seek the Lord while he may be found; call upon him while he is near.', ref: 'Isaiah 55:6' },
  { text: 'Blessed is the man who trusts in the Lord, whose trust is the Lord.', ref: 'Jeremiah 17:7' },
  { text: 'The Lord is good to those who wait for him, to the soul who seeks him.', ref: 'Lamentations 3:25' },
  { text: 'Not by might, nor by power, but by my Spirit, says the Lord of hosts.', ref: 'Zechariah 4:6' },
  { text: 'Blessed are the pure in heart, for they shall see God.', ref: 'Matthew 5:8' },
  { text: 'For where your treasure is, there your heart will be also.', ref: 'Matthew 6:21' },
  { text: 'For where two or three are gathered in my name, there am I among them.', ref: 'Matthew 18:20' },
  { text: 'With man this is impossible, but with God all things are possible.', ref: 'Matthew 19:26' },
  { text: 'Therefore I tell you, whatever you ask in prayer, believe that you have received it, and it will be yours.', ref: 'Mark 11:24' },
  { text: 'For God did not send his Son into the world to condemn the world, but in order that the world might be saved through him.', ref: 'John 3:17' },
  { text: 'Jesus said to them, \u2018I am the bread of life; whoever comes to me shall not hunger, and whoever believes in me shall never thirst.\u2019', ref: 'John 6:35' },
  { text: 'A new commandment I give to you, that you love one another: just as I have loved you, you also are to love one another.', ref: 'John 13:34' },
  { text: 'I have said these things to you, that in me you may have peace. In the world you will have tribulation. But take heart; I have overcome the world.', ref: 'John 16:33' },
  { text: 'For the wages of sin is death, but the free gift of God is eternal life in Christ Jesus our Lord.', ref: 'Romans 6:23' },
  { text: 'Do not be conformed to this world, but be transformed by the renewal of your mind, that by testing you may discern what is the will of God, what is good and acceptable and perfect.', ref: 'Romans 12:2' },
  { text: 'So, whether you eat or drink, or whatever you do, do all to the glory of God.', ref: '1 Corinthians 10:31' },
  { text: 'So now faith, hope, and love abide, these three; but the greatest of these is love.', ref: '1 Corinthians 13:13' },
  { text: 'I have been crucified with Christ. It is no longer I who live, but Christ who lives in me. And the life I now live in the flesh I live by faith in the Son of God, who loved me and gave himself for me.', ref: 'Galatians 2:20' },
  { text: 'Now to him who is able to do far more abundantly than all that we ask or think, according to the power at work within us.', ref: 'Ephesians 3:20' },
  { text: 'Start by doing what is necessary; then do what is possible; and suddenly you are doing the impossible.', ref: 'St. Francis of Assisi' },
  { text: 'If you are what you should be, you will set the whole world ablaze.', ref: 'St. Catherine of Siena' },
  { text: 'Do not abandon yourselves to despair. We are the Easter people and hallelujah is our song.', ref: 'St. John Paul II' },
  { text: 'Holiness consists simply in doing God\u2019s will, and being just what God wants us to be.', ref: 'St. Th\u00e9r\u00e8se of Lisieux' },
  { text: 'Miss no single opportunity of making some small sacrifice, here by a smiling look, there by a kindly word; always doing the smallest right and doing it all for love.', ref: 'St. Th\u00e9r\u00e8se of Lisieux' },
  { text: 'Prayer is the best weapon we have; it is the key to God\u2019s heart.', ref: 'St. Padre Pio' },
  { text: 'It is Jesus who stirs in you the desire to do something great with your lives.', ref: 'St. John Paul II' },
  { text: 'In the evening of life, we will be judged on love alone.', ref: 'St. John of the Cross' },
  { text: 'You prepare a table before me in the presence of my enemies; you anoint my head with oil; my cup overflows.', ref: 'Psalm 23:5' },
  { text: 'One thing have I asked of the Lord, that will I seek after: that I may dwell in the house of the Lord all the days of my life, to gaze upon the beauty of the Lord and to inquire in his temple.', ref: 'Psalm 27:4' },
  { text: 'I sought the Lord, and he answered me and delivered me from all my fears.', ref: 'Psalm 34:4' },
  { text: 'As a deer pants for flowing streams, so pants my soul for you, O God.', ref: 'Psalm 42:1' },
  { text: 'For God alone my soul waits in silence; from him comes my salvation.', ref: 'Psalm 62:1' },
  { text: 'For a day in your courts is better than a thousand elsewhere. I would rather be a doorkeeper in the house of my God than dwell in the tents of wickedness.', ref: 'Psalm 84:10' },
  { text: 'Search me, O God, and know my heart! Try me and know my thoughts!', ref: 'Psalm 139:23' },
  { text: 'Let me hear in the morning of your steadfast love, for in you I trust. Make me know the way I should go, for to you I lift up my soul.', ref: 'Psalm 143:8' },
  { text: 'Whoever brings blessing will be enriched, and one who waters will himself be watered.', ref: 'Proverbs 11:25' },
  { text: 'A man of many companions may come to ruin, but there is a friend who sticks closer than a brother.', ref: 'Proverbs 18:24' },
  { text: 'And the Lord will guide you continually and satisfy your desire in scorched places and make your bones strong; and you shall be like a watered garden, like a spring of water, whose waters do not fail.', ref: 'Isaiah 58:11' },
  { text: 'The Spirit of the Lord God is upon me, because the Lord has anointed me to bring good news to the poor; he has sent me to bind up the brokenhearted, to proclaim liberty to the captives, and the opening of the prison to those who are bound.', ref: 'Isaiah 61:1' },
  { text: 'I have loved you with an everlasting love; therefore I have continued my faithfulness to you.', ref: 'Jeremiah 31:3' },
  { text: 'It is good that one should wait quietly for the salvation of the Lord.', ref: 'Lamentations 3:26' },
  { text: 'Let us know; let us press on to know the Lord; his going out is sure as the dawn; he will come to us as the showers, as the spring rains that water the earth.', ref: 'Hosea 6:3' },
  { text: 'Blessed are those who mourn, for they shall be comforted.', ref: 'Matthew 5:4' },
  { text: 'Blessed are the merciful, for they shall receive mercy.', ref: 'Matthew 5:7' },
  { text: 'Take my yoke upon you, and learn from me, for I am gentle and lowly in heart, and you will find rest for your souls.', ref: 'Matthew 11:29' },
  { text: 'And you shall love the Lord your God with all your heart and with all your soul and with all your mind and with all your strength.', ref: 'Mark 12:30' },
  { text: 'Give, and it will be given to you. Good measure, pressed down, shaken together, running over, will be put into your lap. For with the measure you use it will be measured back to you.', ref: 'Luke 6:38' },
  { text: 'He must increase, but I must decrease.', ref: 'John 3:30' },
  { text: 'Let not your hearts be troubled. Believe in God; believe also in me.', ref: 'John 14:1' },
  { text: 'I am the way, and the truth, and the life. No one comes to the Father except through me.', ref: 'John 14:6' },
  { text: 'These things I have spoken to you, that my joy may be in you, and that your joy may be full.', ref: 'John 15:11' },
  { text: 'For I consider that the sufferings of this present time are not worth comparing with the glory that is to be revealed to us.', ref: 'Romans 8:18' },
  { text: 'For I am sure that neither death nor life, nor angels nor rulers, nor things present nor things to come, nor powers, nor height nor depth, nor anything else in all creation, will be able to separate us from the love of God in Christ Jesus our Lord.', ref: 'Romans 8:38\u201339' },
  { text: 'Therefore, my beloved brothers, be steadfast, immovable, always abounding in the work of the Lord, knowing that in the Lord your labor is not in vain.', ref: '1 Corinthians 15:58' },
  { text: 'But he said to me, \u2018My grace is sufficient for you, for my power is made perfect in weakness.\u2019 Therefore I will boast all the more gladly of my weaknesses, so that the power of Christ may rest upon me.', ref: '2 Corinthians 12:9' },
  { text: 'Finally, be strong in the Lord and in the strength of his might.', ref: 'Ephesians 6:10' },
  { text: 'And I am sure of this, that he who began a good work in you will bring it to completion at the day of Jesus Christ.', ref: 'Philippians 1:6' },
  { text: 'And my God will supply every need of yours according to his riches in glory in Christ Jesus.', ref: 'Philippians 4:19' },
  { text: 'For the word of God is living and active, sharper than any two-edged sword, piercing to the division of soul and of spirit, of joints and of marrow, and discerning the thoughts and intentions of the heart.', ref: 'Hebrews 4:12' },
  { text: 'To one who has faith, no explanation is necessary. To one without faith, no explanation is possible.', ref: 'St. Thomas Aquinas' },
  { text: 'Listen carefully, my child, to the master\u2019s instructions, and attend to them with the ear of your heart.', ref: 'St. Benedict' },
  { text: 'Consult not your fears but your hopes and your dreams.', ref: 'St. John XXIII' },
  { text: 'Nothing is far from God.', ref: 'St. Monica' },
  { text: 'Be sure that you first preach by the way you live.', ref: 'St. Charles Borromeo' },
  { text: 'Let us love God, my brothers, let us love God, but let it be with the strength of our arms and the sweat of our brows.', ref: 'St. Vincent de Paul' },
  { text: 'We become what we love and who we love shapes what we become.', ref: 'St. Clare of Assisi' },
  { text: 'Prayer is the place of refuge for every worry, a foundation for cheerfulness, a source of constant happiness, a protection against sadness.', ref: 'St. John Chrysostom' },
];
// Verse pool expansion (see the requires at the top): 218 Old Testament
// verses plus 185 New Testament verses and saint quotes, for 567 entries
// in all. The rotation below is dayNum % length, so a daily visitor now
// goes over a year without seeing the same verse twice.
DAILY_VERSES.push(...EXTRA_OT_VERSES, ...EXTRA_NT_VERSES);
// Copyright guard (Dec 21, 2026): Crossway's standard guideline is
// 500 ESV verses; the pool had grown past it and saint quotes were
// rendered with an (ESV) label. Keep scripture only (ref with a
// chapter:verse), capped at 480 entries to leave margin for
// multi-verse references. Saint quotes are out until translation
// provenance is documented.
const VERSE_POOL = DAILY_VERSES.filter((v) => /\d+:\d+/.test(v.ref)).slice(0, 480);
function dailyVerse() {
  // Eastern date, so the verse turns over at midnight for the US audience
  // and matches the date shown under it.
  const parts = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).split('/').map(Number);
  const dayNum = Math.floor(Date.UTC(parts[2], parts[0] - 1, parts[1]) / 86400000);
  const verse = VERSE_POOL[dayNum % VERSE_POOL.length];
  const dateStr = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  return { text: verse.text, ref: verse.ref, dateStr };
}

const SITE_URL = 'https://ratemyfather.com';
const DEFAULT_DESCRIPTION = 'Anonymous ratings of Catholic priests on pace of Mass, homily, and warmth. Searchable by name, parish, city, state, ZIP, or diocese.';
// opts (audit items 4, 5, 12): description (per-page meta description),
// canonical (path of the one canonical URL), fullTitle (use as the
// whole <title> instead of "title | RateMyFather"), ogType, ogImage,
// jsonLd (object serialized into a JSON-LD script), noindex.
// Batch 2: descriptions are capped at 155 here as a backstop
// (builders drop optional clauses first via metaDescription), and
// og:url is emitted only with a canonical, never defaulted to the
// homepage. preserveDescription is the single E1 exception: the Erie
// diocese page keeps its exact pre-Batch-2 meta until Dec 17, 2026.
// S-2 (Dec 11): pick the first title form that fits 65 characters,
// else the shortest form. Names are never truncated mid-name.
function cappedTitle(forms) {
  const list = forms.filter(Boolean);
  return list.find((t) => t.length <= 65) || list.slice().sort((a, b) => a.length - b.length)[0];
}
function layout(title, body, extraHead = '', opts = {}) {
  const description = opts.preserveDescription
    ? (opts.description || DEFAULT_DESCRIPTION)
    : capMetaDescription(opts.description || DEFAULT_DESCRIPTION);
  const fullTitle = opts.fullTitle || `${title} | RateMyFather`;
  const canonicalUrl = opts.canonical ? SITE_URL + opts.canonical : null;
  const ogImage = opts.ogImage || `${SITE_URL}/og-image.png`;
  // Per-request CSP nonce (audit F-02, Iteration 2), carried from the
  // header middleware via AsyncLocalStorage. Every inline script on the
  // page carries it; without it the enforcing CSP blocks the script.
  const nonce = (cspStore.getStore() || {}).nonce || '';
  const reqPath = (cspStore.getStore() || {}).path || '';
  // Ask widget hidden entirely on task-focused and owner routes
  // (P3-4): no overlap, no focusable ghost, no extra landmark.
  const hideChat = opts.hideChat || reqPath === '/legal' || reqPath === '/add-priest'
    || reqPath === '/report' || reqPath === '/correction' || reqPath === '/schedule-report'
    || /^\/priest\/\d+\/(review|correct)$/.test(reqPath)
    || /^\/schedule-report\/\d+$/.test(reqPath)
    || reqPath === '/owner' || reqPath.startsWith('/owner/');
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';
  const jsonLd = opts.jsonLd ? `<script type="application/ld+json">${JSON.stringify(opts.jsonLd).replace(/</g, '\\u003c')}</script>` : '';
  // Liturgical season accent (Dec 3, 2026): the body class selects the
  // seasonal value of --season-accent in style.css; the footer names
  // the season so visitors can see why the accent is what it is.
  const season = currentSeason();
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="description" content="${esc(description)}">
  ${canonicalUrl ? `<link rel="canonical" href="${esc(canonicalUrl)}">` : ''}
  ${opts.noindex ? '<meta name="robots" content="noindex, follow">' : '<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">'}
  <meta property="og:title" content="${esc(fullTitle)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:type" content="${esc(opts.ogType || 'website')}">
  <meta property="og:site_name" content="RateMyFather">
  <meta property="og:locale" content="en_US">
  ${canonicalUrl ? `<meta property="og:url" content="${esc(canonicalUrl)}">` : ''}
  <meta property="og:image" content="${esc(ogImage)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${esc(fullTitle)}">
  <meta name="twitter:description" content="${esc(description)}">
  <meta name="twitter:image" content="${esc(ogImage)}">
  <meta name="theme-color" content="#6e1a26">${jsonLd}
  ${process.env.GOOGLE_SITE_VERIFICATION ? `<meta name="google-site-verification" content="${esc(process.env.GOOGLE_SITE_VERIFICATION)}">` : ''}
  <link rel="icon" type="image/svg+xml" href="${assetUrl('favicon.svg')}">
  <link rel="icon" href="${assetUrl('favicon.ico')}" sizes="16x16 32x32 48x48">
  <link rel="apple-touch-icon" href="${assetUrl('apple-touch-icon.png')}">
  <link rel="manifest" href="${assetUrl('site.webmanifest')}">
  ${reqPath === '/' ? `<link rel="preload" as="image" href="${assetUrl('mural.avif')}" type="image/avif" fetchpriority="high">` : ''}
  <title>${esc(fullTitle)}</title>
  <link rel="stylesheet" href="${assetUrl('style.css')}">${extraHead}
  ${(cspStore.getStore() || {}).gpc || (cspStore.getStore() || {}).consent !== 'granted' ? '' : `<script${nonceAttr}>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('consent','default',{'analytics_storage':'denied','ad_storage':'denied','ad_user_data':'denied','ad_personalization':'denied'});(function(){try{if(localStorage.getItem('rmf_consent')==='denied'||navigator.globalPrivacyControl)return;}catch(e){}var sc=document.createElement('script');sc.async=true;sc.src='https://www.googletagmanager.com/gtag/js?id=G-40KVER82VY';document.head.appendChild(sc);gtag('js',new Date());gtag('config','G-40KVER82VY');})();</script>`}</head><body class="season-${season.key}"${opts.gaEvent ? ` data-ga-event="${esc(opts.gaEvent)}"${opts.gaLabel ? ` data-ga-label="${esc(opts.gaLabel)}"` : ''}${opts.gaCount != null ? ` data-ga-count="${Number(opts.gaCount) || 0}"` : ''}` : ''}>
  <a class="skip-link" href="#main">Skip to main content</a>
  <header class="topnav"><div class="wrap nav-inner">
    <a class="brand" href="/">Rate<span class="accent">My</span>Father</a>
    <div class="nav-actions"><a class="nav-icon-btn" href="/browse" aria-label="Search priests"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg></a><button type="button" class="nav-menu-btn" aria-expanded="false" aria-controls="site-nav">Menu</button></div>
    <nav id="site-nav" aria-label="Main"><a href="/">Home</a><a href="/browse">Search &amp; Browse</a><a href="/games">Games</a><a href="/about">About</a><a href="/how">How ratings work</a><a href="/for-priests">For priests</a></nav>
  </div><div class="wrap glass-wrap">${glassStrip('thin')}</div></header>
  <main id="main" class="wrap" tabindex="-1">${body}</main>
  <footer class="wrap site-footer">${glassStrip('gs-7')}
  <p class="footer-brand">Rate<span class="accent">My</span>Father</p>
  <p class="footer-tagline small">Anonymous ratings.</p>
  <p>RateMyFather is an independent website. It is not affiliated with, endorsed by or operated by the Catholic Church or any diocese, parish or religious order, and it is not affiliated with the publisher of the 2017 Official Catholic Directory.</p>
  <nav class="footer-nav" aria-label="Site"><a href="/contact">Contact</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="/moderation">Content &amp; Moderation Policy</a><a href="/legal">Legal notices</a><a href="/dmca">Copyright</a><a href="/accessibility">Accessibility</a><a href="/for-priests">For priests</a><a href="/add-priest">Add a priest</a><a href="https://ko-fi.com/ratemyfather" target="_blank" rel="noopener">Support the site</a><button type="button" id="consent-open" class="footer-btn">Privacy &amp; cookies</button></nav>
  <nav class="footer-nav" aria-label="Browse by region"><a href="/browse?region=Northeast">Northeast</a><a href="/browse?region=Midwest">Midwest</a><a href="/browse?region=South">South</a><a href="/browse?region=West">West</a><a href="/browse?region=Other%20listings">Other listings</a></nav>
  <p>${DISCLAIMER}</p>
  <p>No paid placement. No sponsored priests. Reviews are never sold or promoted for payment.</p>
  <p class="small">Free and ad free. If RateMyFather helped you, an optional <a href="https://ko-fi.com/ratemyfather" target="_blank" rel="noopener">tip on Ko-fi</a> helps cover hosting. It never buys placement or a better rating.</p>
  <p class="season-line"><span class="season-dot" aria-hidden="true"></span>Liturgical season: ${esc(season.label)}</p></footer>
  ${hideChat ? '' : `<div id="chat-widget"><button id="chat-toggle" type="button" aria-expanded="false" aria-controls="chat-panel" aria-label="Ask about a priest">Ask</button>
  <div id="chat-panel" hidden role="region" aria-label="Chat about a priest"><div class="chat-head"><span>Ask about a priest</span><span class="chat-head-btns"><button type="button" id="chat-reset">Reset</button><button type="button" id="chat-close">Close</button></span></div><div id="chat-log" role="log" aria-live="polite" aria-label="Chat answers"></div>
  <div id="chat-starters"><button type="button" class="chat-chip">How do ratings work?</button><button type="button" class="chat-chip">How do I find priests in my city?</button><button type="button" class="chat-chip">How many priests are in the directory?</button></div>
  <p class="small chat-privacy">Please don't share personal details in chat. Ratings are anonymous: no account is required and your name is never attached to a review.</p>
  <form id="chat-form"><label class="sr-only" for="chat-input">Ask about a priest</label><input id="chat-input" name="message" placeholder="e.g. Who is rated for a fast Mass?" required>
  <button type="submit">Ask</button></form>
  <p class="small">Answers use approved-review averages with review counts only. Individual reviews are never quoted.</p></div></div>`}
  <div id="consent-banner" class="consent-banner" hidden role="dialog" aria-labelledby="consent-title">
  <p><strong id="consent-title">Your privacy choice.</strong> This site counts visits with Google Analytics in cookieless mode, and analytics cookies stay off unless you allow them. Essential function never depends on analytics. See the <a href="/privacy">Privacy Policy</a>.</p>
  <p class="consent-actions"><button type="button" id="consent-essential" class="btn btn--ghost btn--sm">Essential only</button> <button type="button" id="consent-allow" class="btn btn--gold btn--sm">Allow analytics</button></p>
  </div>
  ${hideChat ? '' : `<script src="${assetUrl('chat.js')}"></script>`}<script src="${assetUrl('places.js')}"></script><script src="${assetUrl('saved.js')}"></script><script src="${assetUrl('consent.js')}"></script><script src="${assetUrl('suggest.js')}"></script>
  <script${nonceAttr}>(function(){var h=document.querySelector('.topnav');if(!h)return;h.querySelectorAll('nav a').forEach(function(a){if(a.pathname===location.pathname)a.setAttribute('aria-current','page');});var btn=h.querySelector('.nav-menu-btn');var nav=document.getElementById('site-nav');if(!btn||!nav)return;var mq=window.matchMedia('(max-width:639px)');function close(){nav.hidden=true;btn.setAttribute('aria-expanded','false');}function sync(){if(mq.matches){close();}else{nav.hidden=false;btn.setAttribute('aria-expanded','false');}}sync();if(mq.addEventListener)mq.addEventListener('change',sync);btn.addEventListener('click',function(){var open=nav.hidden;nav.hidden=!open;btn.setAttribute('aria-expanded',open?'true':'false');});document.addEventListener('keydown',function(e){if(e.key==='Escape'&&!nav.hidden&&mq.matches){close();btn.focus();}});document.addEventListener('click',function(e){if(mq.matches&&!nav.hidden&&!h.contains(e.target))close();});})();</script>
  <script${nonceAttr}>(function(){document.addEventListener('click',function(e){var t=e.target;var b=t&&t.closest?t.closest('[data-share]'):null;if(!b)return;var url=b.getAttribute('data-share-url')||location.href;var text=b.getAttribute('data-share-text')||'';var title=b.getAttribute('data-share-title')||document.title;var surface=b.getAttribute('data-share-surface')||'';if(typeof gtag==='function')gtag('event','share_click',{event_category:'engagement',event_label:surface});var note=b.parentNode?b.parentNode.querySelector('.share-note'):null;if(navigator.share){navigator.share({title:title,text:text||undefined,url:url}).catch(function(){});}else if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text?text+' '+url:url).then(function(){if(note)note.textContent='Link copied.';},function(){if(note)note.textContent=url;});}else if(note){note.textContent=url;}});});})();</script>
  <script${nonceAttr}>(function(){document.addEventListener('submit',function(e){var f=e.target;var m=f&&f.getAttribute?f.getAttribute('data-confirm'):null;if(m&&!window.confirm(m))e.preventDefault();});})();</script></body></html>`;
}
function page(title, inner, extraHead = '', opts = {}) { return layout(title, inner, extraHead, opts); }
// ` nonce="..."` for an inline script tag rendered outside layout()
// (the per-page JSON blobs and the games fallback script). Reads the
// per-request nonce from the same AsyncLocalStorage the header
// middleware set; empty outside a request, which never happens for a
// rendered page.
function cspNonceAttr() {
  const nonce = (cspStore.getStore() || {}).nonce || '';
  return nonce ? ` nonce="${nonce}"` : '';
}
// ---------- error pages with a playable game ----------
// The error pages are fully self-contained: inline CSS and inline JS, no
// external assets (no /style.css, no /mural.jpg, no /chat.js). That is
// deliberate. When the server is overloaded, a follow-up request for a
// stylesheet or script may fail, but this one response still plays.
// The game is "The Lost Sheep": sheep pop out of the bushes and you tap them
// to round them up, minding the wolf. It is new — none of the ten arcade
// games is a tap-the-target roundup — and it is client side only: no fetch,
// no database, no server calls of any kind. Best score lives in
// localStorage only, and the page echoes no user input.
const ERROR_CSS = `
  :root{--bg:#faf6ec;--surface:#fffdf7;--text:#2a211a;--dim:#6e5d4b;--border:#e0d3bc;
    --accent:#6e1a26;--accent-hover:#521219;--gold:#b28a2e;--lead:#33261a;--green:#2e5e4e;}
  *{box-sizing:border-box}
  [hidden]{display:none!important}
  body{margin:0;background:var(--bg);color:var(--text);
    font-family:"Avenir Next","Segoe UI",system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;
    font-size:16px;line-height:1.6}
  a{color:var(--accent)}
  .wrap{max-width:680px;margin:0 auto;padding:0 20px}
  .topnav{border-bottom:1px solid var(--border);background:var(--bg);padding:10px 0}
  .nav-inner{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
  #site-nav{display:flex;gap:18px;flex-wrap:wrap}
  #site-nav a{color:var(--text);text-decoration:none;font-weight:600;display:inline-flex;align-items:center;min-height:44px}
  .brand{font-family:Georgia,"Times New Roman",Times,serif;font-size:28px;font-weight:700;
    color:var(--text);text-decoration:none;letter-spacing:-.02em;display:inline-flex;align-items:center;min-height:44px}
  .brand .accent{color:var(--accent)}
  .site-footer{padding:24px 20px 96px;color:var(--dim);font-size:14px}
  .footer-brand{font-family:Georgia,serif;font-size:22px;font-weight:700;color:var(--text)}
  .footer-nav{display:flex;gap:16px;flex-wrap:wrap}
  .footer-nav a{display:inline-flex;align-items:center;min-height:44px}
  button,input,select,textarea{font:inherit}
  .glass{display:flex;height:10px;border:2px solid var(--lead);border-radius:6px;overflow:hidden;margin:14px auto 0}
  .glass i{flex:1;display:block}
  .glass i:nth-child(1){background:#6e1a26}.glass i:nth-child(2){background:#b28a2e}
  .glass i:nth-child(3){background:#2e5e4e}.glass i:nth-child(4){background:#3a5a8a}
  .glass i:nth-child(5){background:#b8452a}
  main{padding:36px 0 64px}
  h1{font-family:Georgia,"Times New Roman",Times,serif;font-size:32px;line-height:1.15;margin:0 0 10px}
  p{margin:12px 0 0}
  .card{background:var(--surface);border:1px solid var(--border);border-radius:16px;
    box-shadow:0 1px 3px rgb(43 33 24/.05),0 14px 34px -18px rgb(43 33 24/.22);
    padding:22px;margin-top:20px}
  .btn{display:inline-block;background:var(--accent);color:#fff;text-decoration:none;
    font-weight:600;padding:10px 18px;border-radius:999px;border:0;cursor:pointer;font-size:16px}
  .btn:hover{background:var(--accent-hover)}
  .btn-secondary{background:transparent;color:var(--accent);border:1.5px solid var(--accent)}
  .btn-secondary:hover{background:#f5e6e2}
  .btnrow{margin-top:16px;display:flex;gap:10px;flex-wrap:wrap}
  .small{font-size:14px;color:var(--dim)}
  .search{display:flex;gap:8px;margin-top:14px}
  .search input{flex:1;min-width:0;padding:10px 12px;border:1.5px solid var(--border);border-radius:999px;font-size:16px;background:#fff}
  .game-head{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:baseline}
  .game-head h2{margin:0;font-family:Georgia,"Times New Roman",Times,serif;font-size:24px}
  .game-score{font-weight:700}
  .game-time{font-variant-numeric:tabular-nums;font-weight:700}
  .game-bar{height:8px;background:#f1e8d8;border-radius:4px;margin-top:10px;overflow:hidden}
  .game-bar i{display:block;height:100%;background:var(--gold);width:100%}
  .game-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:16px}
  .game-cell{aspect-ratio:1/1;border:1.5px solid var(--border);border-radius:14px;background:#f1e8d8;
    font-size:44px;line-height:1;cursor:pointer;touch-action:manipulation;position:relative;overflow:hidden;
    -webkit-tap-highlight-color:transparent;user-select:none;padding:0}
  .game-cell:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .game-cell.pop{animation:pop .18s ease-out}
  @keyframes pop{0%{transform:scale(.6)}100%{transform:scale(1)}}
  .game-cell.caught{animation:caught .25s ease-out}
  @keyframes caught{0%{transform:scale(1)}50%{transform:scale(1.25)}100%{transform:scale(1)}}
  .game-cell.gold{background:#f7e8b8;border-color:var(--gold)}
  .diff-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:14px}
  .diff-row .lbl{font-size:11px;font-weight:700;letter-spacing:.22em;text-transform:uppercase;color:var(--dim)}
  .diff-btn{padding:7px 14px;border-radius:999px;border:1.5px solid var(--border);background:#fff;font-weight:600;cursor:pointer;font-size:14px;color:var(--text)}
  .diff-btn.on{background:var(--accent);border-color:var(--accent);color:#fff}
  .game-grid.shake{animation:shake .3s ease-out}
  @keyframes shake{0%,100%{transform:translateX(0)}25%{transform:translateX(-5px)}75%{transform:translateX(5px)}}
  .float-points{position:absolute;left:0;right:0;top:6px;text-align:center;font-size:20px;font-weight:800;color:var(--green);pointer-events:none;animation:floatUp .7s ease-out forwards}
  @keyframes floatUp{0%{opacity:1;transform:translateY(0)}100%{opacity:0;transform:translateY(-26px)}}
  .wolf-flash{color:#b3261e}
  .game-streak{color:var(--gold)}
  .kbd-hint{font-size:13px;color:var(--dim)}
  @media (hover:none),(pointer:coarse){.kbd-hint{display:none}}
  .game-overlay{text-align:center;padding:18px 0 4px}
  .game-overlay p{margin:8px 0 0}
  footer{padding:0 0 40px;text-align:center}
`;
// The Lost Sheep game. Written with string concatenation only (no template
// literals, no ${}) so it can live inside the error page template safely.
const LOST_SHEEP_SCRIPT = `
(function () {
  var grid = document.getElementById('sheep-grid');
  if (!grid) return;
  var scoreEl = document.getElementById('sheep-score');
  var bestEl = document.getElementById('sheep-best');
  var streakEl = document.getElementById('sheep-streak');
  var timeEl = document.getElementById('sheep-time');
  var barEl = document.getElementById('sheep-bar');
  var startBtn = document.getElementById('sheep-start');
  var againBtn = document.getElementById('sheep-again');
  var startPanel = document.getElementById('sheep-start-panel');
  var endPanel = document.getElementById('sheep-end-panel');
  var endText = document.getElementById('sheep-end-text');
  var ROUND_MS = 45000;
  // Difficulty, Easy / Medium / Hard like the arcade games. Medium is the
  // game as it plays today. The choice is remembered in this browser.
  var DIFFS = {
    easy: { pop: 850, visible: 1150, wolf: 0.10, doubleAfter: 30000 },
    medium: { pop: 700, visible: 900, wolf: 0.15, doubleAfter: 22500 },
    hard: { pop: 550, visible: 700, wolf: 0.20, doubleAfter: 0 }
  };
  var diff = 'medium';
  try {
    var savedDiff = window.localStorage.getItem('rmf_lost_sheep_diff');
    if (savedDiff === 'easy' || savedDiff === 'hard') diff = savedDiff;
  } catch (e) {}
  var cells = [];
  var score = 0, best = 0, streak = 0, bestStreak = 0, timeLeft = ROUND_MS, timer = null, popTimer = null, endAt = 0, running = false;
  try { best = parseInt(window.localStorage.getItem('rmf_lost_sheep_best') || '0', 10) || 0; } catch (e) { best = 0; }
  bestEl.textContent = String(best);
  var SHEEP = '\\uD83D\\uDC11';
  var WOLF = '\\uD83D\\uDC3A';
  var BUSH = '\\uD83C\\uDF3F';
  // Desktop keyboards get the key hints and the 1-9 shortcuts; phones and
  // tablets get touch only. Same fine-pointer-plus-hover check as the arcade.
  var _hasKeyboard = null;
  function hasKeyboard() {
    if (_hasKeyboard === null) {
      try {
        _hasKeyboard = (typeof matchMedia === 'function') ? matchMedia('(pointer: fine) and (hover: hover)').matches : true;
      } catch (e) { _hasKeyboard = true; }
    }
    return _hasKeyboard;
  }
  function fmt(ms) {
    var s = Math.ceil(ms / 1000);
    return '0:' + (s < 10 ? '0' + s : String(s));
  }
  function applyDiffButtons() {
    var btns = document.querySelectorAll('.sheep-diff-btn');
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-diff') === diff;
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
      if (on) btns[i].classList.add('on'); else btns[i].classList.remove('on');
    }
  }
  function wireDiffButtons() {
    var btns = document.querySelectorAll('.sheep-diff-btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener('click', function (ev) {
        var d = ev.currentTarget.getAttribute('data-diff');
        if (d === 'easy' || d === 'medium' || d === 'hard') {
          diff = d;
          try { window.localStorage.setItem('rmf_lost_sheep_diff', d); } catch (e) {}
          applyDiffButtons();
        }
      });
    }
  }
  function buildGrid() {
    for (var i = 0; i < 9; i++) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'game-cell';
      b.textContent = BUSH;
      b.setAttribute('aria-label', 'Bush ' + (i + 1));
      b.addEventListener('click', onTap);
      grid.appendChild(b);
      cells.push({ el: b, kind: null, idx: i, popSeq: 0 });
    }
  }
  function clearCell(cell) {
    cell.kind = null;
    cell.el.textContent = BUSH;
    cell.el.classList.remove('gold');
    cell.el.setAttribute('aria-label', 'Bush ' + (cell.idx + 1));
  }
  function floatPoints(el, pts) {
    var s = document.createElement('span');
    s.className = 'float-points';
    s.textContent = '+' + pts;
    s.setAttribute('aria-hidden', 'true');
    el.appendChild(s);
    setTimeout(function () { if (s.parentNode) s.parentNode.removeChild(s); }, 750);
  }
  function flashWolf() {
    grid.classList.remove('shake');
    void grid.offsetWidth;
    grid.classList.add('shake');
    scoreEl.classList.remove('wolf-flash');
    void scoreEl.offsetWidth;
    scoreEl.classList.add('wolf-flash');
    setTimeout(function () {
      grid.classList.remove('shake');
      scoreEl.classList.remove('wolf-flash');
    }, 500);
  }
  function onTap(ev) {
    if (!running) return;
    var cell = null;
    for (var i = 0; i < cells.length; i++) {
      if (cells[i].el === ev.currentTarget) { cell = cells[i]; break; }
    }
    if (!cell || !cell.kind) return;
    var wasGold = cell.kind === 'gold';
    var wasWolf = cell.kind === 'wolf';
    clearCell(cell);
    if (wasWolf) {
      score = Math.max(0, score - 1);
      streak = 0;
      streakEl.textContent = '0';
      scoreEl.textContent = String(score);
      flashWolf();
    } else {
      streak += 1;
      if (streak > bestStreak) bestStreak = streak;
      var pts = (wasGold ? 3 : 1) + Math.min(3, Math.floor(streak / 5));
      score += pts;
      scoreEl.textContent = String(score);
      streakEl.textContent = String(streak);
      cell.el.classList.remove('caught');
      void cell.el.offsetWidth;
      cell.el.classList.add('caught');
      floatPoints(cell.el, pts);
    }
  }
  function popOne() {
    if (!running) return;
    var free = [];
    for (var i = 0; i < cells.length; i++) { if (!cells[i].kind) free.push(cells[i]); }
    if (!free.length) return;
    var cell = free[Math.floor(Math.random() * free.length)];
    var cfg = DIFFS[diff];
    var roll = Math.random();
    var kind = 'sheep';
    if (roll < cfg.wolf) kind = 'wolf';
    else if (roll < cfg.wolf + 0.06) kind = 'gold';
    cell.kind = kind;
    cell.popSeq += 1;
    var myPop = cell.popSeq;
    cell.el.textContent = kind === 'wolf' ? WOLF : SHEEP;
    if (kind === 'gold') cell.el.classList.add('gold');
    var label = kind === 'wolf' ? 'Wolf! Do not tap.' : (kind === 'gold' ? 'Golden sheep! Worth three.' : 'Sheep! Tap to catch it.');
    if (kind !== 'wolf' && hasKeyboard()) label = (kind === 'gold' ? 'Golden sheep in bush ' : 'Sheep in bush ') + (cell.idx + 1) + '! Tap it, or press ' + (cell.idx + 1) + '.';
    cell.el.setAttribute('aria-label', label);
    cell.el.classList.remove('pop');
    void cell.el.offsetWidth;
    cell.el.classList.add('pop');
    var elapsed = ROUND_MS - timeLeft;
    var visible = cfg.visible - Math.min(300, elapsed / 150);
    setTimeout(function () {
      if (cell.kind && cell.popSeq === myPop) {
        // A sheep that slips away breaks the streak (Dec 2026): the
        // streak bonus used to be free, because only the wolf could
        // break it and ignoring a sheep cost nothing. Now the flock
        // escaping is the mistake, and the wolf is the trap.
        if (kind !== 'wolf' && streak > 0) {
          streak = 0;
          streakEl.textContent = '0';
        }
        clearCell(cell);
      }
    }, visible);
  }
  function schedulePop() {
    var cfg = DIFFS[diff];
    var elapsed = ROUND_MS - timeLeft;
    // The last ten seconds, the flock panics (Dec 2026): pops come a
    // third faster and doubles are likelier, so the round ends in a
    // scramble instead of winding down at the same pace it began.
    var panic = timeLeft <= 10000;
    var interval = Math.max(380, cfg.pop - Math.min(200, elapsed / 150)) * (panic ? 0.72 : 1);
    popTimer = setTimeout(function () {
      if (!running) return;
      popOne();
      if ((elapsed > cfg.doubleAfter || panic) && Math.random() < (panic ? 0.5 : 0.35)) popOne();
      schedulePop();
    }, interval);
  }
  function tick() {
    timeLeft = Math.max(0, endAt - Date.now());
    timeEl.textContent = fmt(timeLeft);
    barEl.style.width = (timeLeft / ROUND_MS * 100).toFixed(1) + '%';
    if (timeLeft <= 0) { endGame(); return; }
    timer = setTimeout(tick, 100);
  }
  function verdict(n) {
    // Recalibrated (Dec 2026): the tiers were set when a sheep was a
    // point, but the streak bonus pays up to four a catch, so every
    // tapping hand was "Legendary". The titles now sit on the real
    // scale of a 45-second round.
    if (n >= 240) return 'Legendary Shepherd - the whole flock, home before dark.';
    if (n >= 170) return 'Master Shepherd. Hardly a sheep left behind.';
    if (n >= 110) return 'A fine shepherd - the flock trusts you.';
    if (n >= 55) return 'A steady shepherd. The flock is mostly home.';
    return 'The flock is still wandering. Give it another round.';
  }
  function startGame() {
    score = 0;
    streak = 0;
    bestStreak = 0;
    scoreEl.textContent = '0';
    streakEl.textContent = '0';
    scoreEl.classList.remove('wolf-flash');
    grid.classList.remove('shake');
    timeLeft = ROUND_MS;
    timeEl.textContent = fmt(timeLeft);
    barEl.style.width = '100%';
    startPanel.hidden = true;
    endPanel.hidden = true;
    running = true;
    endAt = Date.now() + ROUND_MS;
    tick();
    schedulePop();
  }
  function endGame() {
    running = false;
    clearTimeout(timer);
    clearTimeout(popTimer);
    for (var i = 0; i < cells.length; i++) { clearCell(cells[i]); }
    var isBest = score > 0 && score > best;
    if (isBest) {
      best = score;
      try { window.localStorage.setItem('rmf_lost_sheep_best', String(best)); } catch (e) {}
      bestEl.textContent = String(best);
    }
    var msg = 'Time! You scored ' + score + '. ' + verdict(score);
    if (bestStreak >= 5) msg += ' Best streak: ' + bestStreak + ' in a row.';
    if (isBest) msg += ' A new best!';
    endText.textContent = msg;
    endPanel.hidden = false;
  }
  function onKey(e) {
    var t = (e && e.target) || document.activeElement;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    var k = e.key;
    if ((k === ' ' || k === 'Enter') && !running) {
      if (t && t.tagName === 'BUTTON') return;
      e.preventDefault();
      startGame();
      return;
    }
    if (!running) return;
    if (k >= '1' && k <= '9') {
      var cell = cells[parseInt(k, 10) - 1];
      if (cell) onTap({ currentTarget: cell.el });
    }
  }
  if (!hasKeyboard()) {
    var hints = document.querySelectorAll('.kbd-hint');
    for (var i = 0; i < hints.length; i++) { hints[i].hidden = true; }
  }
  document.addEventListener('keydown', onKey);
  startBtn.addEventListener('click', startGame);
  againBtn.addEventListener('click', startGame);
  wireDiffButtons();
  applyDiffButtons();
  buildGrid();
  // The 500 page's "Try again" button (id err-retry) is wired here
  // instead of an inline onclick attribute: inline event handlers are
  // blocked by the enforcing CSP, and this script is the only script
  // on the error page.
  var retryBtn = document.getElementById('err-retry');
  if (retryBtn) retryBtn.addEventListener('click', function () { location.reload(); });
})();
`;
// One self-contained error page for both cases. opts: title, heading,
// message, actions (HTML for the recovery buttons). Same game on both; only
// the message fits the situation.
// CSP for the self-contained error pages (audit F-02, Iteration 2).
// The error pages deliberately ship inline CSS + JS with no external
// assets, so they cannot use the per-request nonce: the page is built
// by errorPage(), which runs outside the normal layout. Instead the
// two exact blocks are pinned by SHA-256 hash in a separate CSP header
// that OVERRIDES the main nonce CSP on error responses (see the
// notFoundPage / errorPage send sites, which set this header before
// sending). The hashes are computed at boot from the exact strings
// inserted into the page, so they can never go stale: if
// ERROR_CSS or LOST_SHEEP_SCRIPT changes, the header changes with it.
// style-src carries NO 'unsafe-inline' here (Batch 1, Dec 8, 2026,
// R2-10 partial): the one style element is pinned by hash and the
// error pages use no style attributes (the game sets bar width via
// CSSOM, which style-src does not govern). The main site CSP still
// keeps 'unsafe-inline' until its 95 inline style attributes are
// migrated (Batch 3). The inline `onclick` handlers that used to live on these pages
// are gone — the 500 retry button is wired in LOST_SHEEP_SCRIPT and
// the games fallback uses addEventListener — because inline event
// handlers need 'unsafe-inline' in script-src, which we do not ship.
let _errorCsp = null;
function errorCspHeader() {
  if (!_errorCsp) {
    const cssHash = crypto.createHash('sha256').update(ERROR_CSS).digest('base64');
    const jsHash = crypto.createHash('sha256').update(LOST_SHEEP_SCRIPT).digest('base64');
    _errorCsp = [
      "default-src 'self'",
      `script-src 'self' 'sha256-${jsHash}'`,
      `style-src 'self' 'sha256-${cssHash}'`,
      "frame-ancestors 'none'",
      "object-src 'none'",
      "frame-src 'none'",
      "worker-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ');
  }
  return _errorCsp;
}
// Send an error page with its hash-based CSP instead of the main nonce
// CSP. Call sites: app.param 404, priest-profile 404s, the global
// 500 handler, and the catch-all 404.
function sendErrorPage(res, status, html) {
  // U-18 (Dec 11): only the self-contained 500 uses the hash CSP.
  // The 404 renders through layout() under the main nonce CSP.
  if (status >= 500) res.setHeader('Content-Security-Policy', errorCspHeader());
  return res.status(status).send(html);
}
function lostSheepHtml() {
  return ''
    + '<section class="card lost-sheep" aria-label="The Lost Sheep game">'
    + '<div class="game-head"><h2>The Lost Sheep</h2><span class="game-score">Sheep: <span id="sheep-score">0</span> &middot; Best: <span id="sheep-best">0</span> &middot; Streak: <span id="sheep-streak" class="game-streak">0</span></span><span class="game-time" id="sheep-time">0:45</span></div>'
    + '<div class="game-bar" aria-hidden="true"><i id="sheep-bar"></i></div>'
    + '<div class="diff-row"><span class="lbl">Difficulty</span><button type="button" class="diff-btn sheep-diff-btn" data-diff="easy" aria-pressed="false">Easy</button><button type="button" class="diff-btn sheep-diff-btn" data-diff="medium" aria-pressed="true">Medium</button><button type="button" class="diff-btn sheep-diff-btn" data-diff="hard" aria-pressed="false">Hard</button></div>'
    + '<div class="game-grid" id="sheep-grid"></div>'
    + '<div class="game-overlay" id="sheep-start-panel"><p>Sheep pop out of the bushes. Tap one to round it up. A golden sheep is worth 3, and catching sheep in a row builds your streak: every 5 in a row adds a bonus point per sheep. But a sheep that slips away breaks your streak, and in the last ten seconds the flock panics and runs faster. Mind the wolf &mdash; tapping him costs a sheep and breaks your streak too.</p><p class="kbd-hint">On a computer, keys 1 to 9 catch the sheep in each bush. Space starts a round.</p><p><button class="btn" id="sheep-start" type="button">Start rounding them up</button></p></div>'
    + '<div class="game-overlay" id="sheep-end-panel" hidden><p id="sheep-end-text"></p><p><button class="btn" id="sheep-again" type="button">Play again</button></p></div>'
    + '</section>';
}
function errorPage(opts) {
  var body = '<header class="topnav"><div class="wrap nav-inner"><a class="brand" href="/">Rate<span class="accent">My</span>Father</a>'
    + '<nav id="site-nav" aria-label="Main"><a href="/">Home</a><a href="/browse">Search &amp; Browse</a><a href="/games">Games</a><a href="/about">About</a><a href="/how">How ratings work</a><a href="/for-priests">For priests</a></nav></div></header>'
    + '<main class="wrap"><h1>' + esc(opts.heading) + '</h1><p>' + esc(opts.message) + '</p>'
    + opts.actions
    + lostSheepHtml()
    + '<p class="small"><a href="/">Home</a> &middot; <a href="/browse">Browse priests</a> &middot; <a href="/games">Arcade</a> &middot; <a href="/about">About</a></p>'
    + '</main><footer class="wrap site-footer"><p class="footer-brand">Rate<span class="accent">My</span>Father</p><p>RateMyFather is an independent website. It is not affiliated with, endorsed by or operated by the Catholic Church or any diocese, parish or religious order, and it is not affiliated with the publisher of the 2017 Official Catholic Directory.</p><nav class="footer-nav" aria-label="Site"><a href="/contact">Contact</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="/moderation">Content &amp; Moderation Policy</a><a href="/legal">Legal notices</a><a href="/accessibility">Accessibility</a><a href="/for-priests">For priests</a><a href="/add-priest">Add a priest</a></nav><p>Reviews are individual users&rsquo; opinions, not statements of fact, and are not verified or endorsed by RateMyFather.</p></footer>'
    + '<script>' + LOST_SHEEP_SCRIPT + '</script>';
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">'
    + '<title>' + esc(opts.title) + ' | RateMyFather</title>'
    + '<meta name="description" content="RateMyFather — anonymous ratings of Catholic priests.">'
    + '<style>' + ERROR_CSS + '</style></head><body>' + body + '</body></html>';
}
// A 404 that helps the visitor recover: search box, browse, games, add.
// Used for bad ids and for priest profiles that do not exist. Now a
// self-contained page with the Lost Sheep game, so a visitor who followed a
// dead link gets something to do instead of a dead end.
function notFoundPage() {
  // U-18 (Dec 11): the 404 uses the real site header, menu, footer
  // and scripts through layout(); only the 500 stays self-contained.
  return page('Not found', `<h1>We could not find that page</h1>
    <p>The link may be mistyped, or the priest may not be listed. Try searching by name, parish, or city, or play a quick round while you are here.</p>
    <form action="/browse" method="get"><div class="search">
      <input name="q" placeholder="Search by name, parish, or city" aria-label="Search">
      <button class="btn" type="submit">Search</button>
    </div></form>
    <div class="btnrow"><a class="btn" href="/browse">Browse all priests</a> <a class="btn btn--ghost" href="/games">Play the arcade</a></div>
    <p class="small">If the priest is not listed, you can <a href="/add-priest">submit them for moderation review</a>.</p>
    ${lostSheepHtml()}
    <script${cspNonceAttr()}>${LOST_SHEEP_SCRIPT}</script>`, '', { noindex: true, hideChat: true });
}

// ---------- owner auth (server side) ----------
// Session signing (security audit F-03, Dec 6, 2026): SESSION_SECRET
// is the HMAC key when set, falling back to OWNER_SECRET while it is
// unset (see the SESSION_SECRET declaration near the top of this file
// for the owner step). The fallback is deliberate and temporary: it
// keeps every session the owner already holds valid across the deploy
// that introduces the separate key, and across the later deploy when
// the owner sets it. Verification accepts a signature under either key
// for one deploy cycle after SESSION_SECRET is set; the OWNER_SECRET
// verify fallback is removed in the follow-up change. The sid must
// still exist in owner_sessions (migration 010), so a correctly
// signed cookie alone never authenticates — logout still revokes
// immediately. The session is deliberately NOT bound to IP or
// User-Agent: the owner moves between networks, and binding would log
// him out on every network change. Lifetime stays 12 hours.
function sessionSigningKey() { return SESSION_SECRET || OWNER_SECRET; }
function signSession(payload) {
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSigningKey()).update(b).digest('hex');
  return b + '.' + sig;
}
// Verify the HMAC and decode the payload, or null if the cookie is not
// a well-formed session signed with the current key or, for one deploy
// cycle, with OWNER_SECRET. No database involved.
function parseSession(cookieHeader) {
  const key = sessionSigningKey();
  if (!key || !cookieHeader) return null;
  const m = /(?:^|;\s*)__Host-rmf_owner=([^;]+)/.exec(cookieHeader);
  if (!m) return null;
  const [b, sig] = m[1].split('.');
  if (!b || !sig) return null;
  const keys = [key];
  if (SESSION_SECRET && OWNER_SECRET && OWNER_SECRET !== SESSION_SECRET) keys.push(OWNER_SECRET);
  let ok = false;
  for (const k of keys) {
    const expected = crypto.createHmac('sha256', k).update(b).digest('hex');
    try { if (Buffer.from(sig).length === Buffer.from(expected).length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) { ok = true; break; } } catch { /* try the next key */ }
  }
  if (!ok) return null;
  try {
    const payload = JSON.parse(Buffer.from(b, 'base64url').toString('utf8'));
    if (!payload || !payload.exp || payload.exp <= Date.now()) return null;
    return payload;
  } catch { return null; }
}
// A session is valid only if the signature checks, it has not expired,
// AND its sid is present in owner_sessions. A missing row means the
// session was logged out (or never existed), so it is rejected even
// though the signature is still good for up to 12 hours.
async function verifySession(cookieHeader) {
  const payload = parseSession(cookieHeader);
  if (!payload || !payload.sid) return false;
  try {
    const { rows } = await pool.query('SELECT 1 FROM owner_sessions WHERE sid=$1 AND expires_at > NOW() LIMIT 1', [payload.sid]);
    return rows.length > 0;
  } catch (e) {
    console.error('owner session check failed', e.message);
    return false;
  }
}
async function isOwner(req) { return verifySession(req.headers.cookie || ''); }
// Owner sign-in is a picture, not a label: a burgundy-and-gold vault
// door (hinges, bolts, spoked wheel) with no visible heading text.
// The heading stays for assistive tech only (sr-only). One renderer
// serves every entry point so they can never drift apart: GET
// /owner/login, an unauthenticated GET /owner, a failed secret, and
// the unlocked moment after a correct secret. The unlocked state is
// a real page the native form POST returns (password managers see a
// normal submission), the wheel spins, the bolts retract and the
// door swings open on its hinges, then a script replaces the page
// with /owner. A meta refresh and a visible continue link cover
// no-JavaScript; prefers-reduced-motion drops the spin, shake and
// sparks, shows the open door as a still, and redirects at once.
function vaultLoginPage({ unlocked = false, error = '' } = {}) {
  const nonce = (cspStore.getStore() || {}).nonce || '';
  const bolts = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8']
    .map((b) => `<span class="vault-bolt ${b}"></span>`).join('');
  const sparks = ['s1', 's2', 's3', 's4', 's5', 's6']
    .map((s) => `<span class="vault-spark ${s}"></span>`).join('');
  const inner = `<section class="vault${unlocked ? ' vault--unlocked' : ''}${error ? ' vault--error' : ''}" aria-labelledby="vault-title">
    <h1 id="vault-title" class="sr-only">${unlocked ? 'Welcome back' : 'Owner sign-in'}</h1>
    <div class="vault-scene" aria-hidden="true"><span class="vault-shadow"></span><span class="vault-frame"></span>
      <div class="vault-interior"><span class="vault-check"></span></div>
      <span class="vault-hinge h1"></span><span class="vault-hinge h2"></span><div class="vault-door">${bolts}<span class="vault-wheel"><span class="vault-spoke sp2"></span><span class="vault-spoke sp3"></span><span class="vault-hub"></span><span class="vault-marker"></span></span><span class="vault-sweep"></span></div>
      ${sparks}
    </div>
    <p class="vault-kicker">RateMyFather &middot; Owner only</p>
    ${unlocked
      ? `<p class="vault-status" role="status">Unlocked. Opening your owner page&hellip;</p>
    <p class="vault-continue"><a href="/owner">Continue to your owner page</a></p>
    <script${cspNonceAttr()}>(function(){var reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;window.setTimeout(function(){window.location.replace('/owner');},reduced?200:1250);})();</script>`
      : `<p class="vault-sub">Moderation and verification, behind one secret.</p>
    ${OWNER_SECRET ? '' : '<p class="notice">Owner moderation is not configured on this deployment (no owner secret set).</p>'}
    ${error ? `<p class="notice vault-error" id="vault-error" role="alert">${esc(error)}</p>` : ''}
    <form class="vault-form" action="/owner/login" method="post">
      <label for="owner-secret">Owner secret</label>
      <input id="owner-secret" type="password" name="secret" required autocomplete="current-password" autofocus${error ? ' aria-invalid="true" aria-describedby="vault-error"' : ''}>
      <button type="submit">Unlock</button>
    </form>
    <p class="vault-note">Sessions last 12 hours. Signing out revokes access right away.</p>`}
  </section>`;
  const head = `${unlocked ? '<meta http-equiv="refresh" content="2;url=/owner">' : ''}<style nonce="${nonce}">.vault{position:relative;overflow:hidden;max-width:560px;margin:44px auto 64px;padding:46px 42px 36px;text-align:center;background:radial-gradient(120% 90% at 50% 0%,#7d2231 0%,#521219 46%,#2e0810 100%);color:#faf6ec;border:1px solid #c9a44a;border-radius:26px;box-shadow:0 40px 90px -28px rgb(43 10 16/.75),inset 0 1px 0 rgb(242 226 174/.45),inset 0 0 0 6px rgb(0 0 0/.18),inset 0 0 0 7px rgb(201 164 74/.35);box-sizing:border-box;overflow-wrap:anywhere}
.vault::before{content:"";position:absolute;inset:0;background:radial-gradient(60% 42% at 50% 30%,rgb(242 226 174/.20),transparent 70%);pointer-events:none}
.vault-scene{position:relative;width:min(308px,78vw);aspect-ratio:1;margin:4px auto 34px;perspective:1100px;animation:vault-arrive .9s cubic-bezier(.2,.8,.25,1) both}
@keyframes vault-arrive{from{opacity:0;transform:translateY(14px) scale(.965)}to{opacity:1;transform:none}}
.vault-shadow{position:absolute;left:8%;right:8%;bottom:-26px;height:34px;border-radius:50%;background:radial-gradient(50% 50% at 50% 50%,rgb(0 0 0/.55),transparent 72%);filter:blur(3px)}
.vault-frame{position:absolute;inset:-13px;border-radius:50%;background:conic-gradient(from 210deg,#8a6a1f,#e6d6a4 12%,#6e5212 26%,#c9a44a 42%,#5c430d 58%,#e6d6a4 74%,#8a6a1f 88%,#6e5212);box-shadow:0 24px 44px rgb(0 0 0/.55),inset 0 2px 3px rgb(255 243 196/.7),inset 0 -6px 12px rgb(0 0 0/.55)}
.vault-frame::after{content:"";position:absolute;inset:9px;border-radius:50%;background:#2e0810;box-shadow:inset 0 0 0 2px rgb(230 214 164/.5),inset 0 10px 24px rgb(0 0 0/.8)}
.vault-interior{position:absolute;inset:4px;border-radius:50%;background:radial-gradient(circle at 50% 44%,#fff8dc,#f2e2ae 30%,#c9a44a 58%,#7d2231 92%);box-shadow:inset 0 0 44px rgb(82 18 25/.65);display:grid;place-items:center;overflow:hidden}
.vault-interior::before{content:"";position:absolute;inset:-40%;background:conic-gradient(from 0deg,transparent 0 14deg,rgb(255 248 220/.5) 18deg,transparent 26deg 44deg,rgb(255 248 220/.4) 50deg,transparent 60deg 84deg,rgb(255 248 220/.5) 90deg,transparent 100deg 128deg,rgb(255 248 220/.35) 134deg,transparent 146deg 176deg,rgb(255 248 220/.5) 182deg,transparent 192deg 224deg,rgb(255 248 220/.4) 230deg,transparent 240deg 272deg,rgb(255 248 220/.5) 278deg,transparent 288deg 320deg,rgb(255 248 220/.35) 326deg,transparent 338deg);opacity:0}
.vault--unlocked .vault-interior::before{animation:vault-rays 1.6s ease-out .35s both}
@keyframes vault-rays{from{opacity:0;transform:rotate(-14deg) scale(.8)}to{opacity:1;transform:rotate(6deg) scale(1)}}
.vault-check{position:relative;width:64px;height:36px;border-left:12px solid #521219;border-bottom:12px solid #521219;border-radius:4px;transform:rotate(-45deg) translate(6px,-8px);opacity:0;transition:opacity .3s ease .65s;filter:drop-shadow(0 2px 2px rgb(255 248 220/.6))}
.vault-door{position:absolute;inset:0;border-radius:50%;background:radial-gradient(circle at 36% 28%,#b04a58 0%,#7d2231 34%,#521219 68%,#320a12 100%);border:6px solid #a07c24;box-shadow:inset 0 0 0 4px #3d0d16,inset 0 0 0 7px rgb(230 214 164/.65),inset 0 0 0 13px rgb(0 0 0/.12),inset 0 0 0 15px rgb(201 164 74/.4),inset -18px -22px 44px rgb(0 0 0/.55),inset 14px 16px 34px rgb(255 214 190/.16),0 20px 38px rgb(0 0 0/.5);transform-origin:6% 50%;transition:transform .95s cubic-bezier(.22,.9,.28,1) .42s;overflow:hidden}
.vault-door::before{content:"";position:absolute;inset:0;border-radius:50%;background:repeating-conic-gradient(from 0deg,rgb(255 255 255/.035) 0deg 1deg,transparent 1deg 3deg);mix-blend-mode:overlay}
.vault-door::after{content:"";position:absolute;inset:15%;border-radius:50%;border:2px solid rgb(230 214 164/.28);box-shadow:inset 0 0 30px rgb(0 0 0/.35),0 1px 0 rgb(255 243 196/.18)}
.vault-sweep{position:absolute;top:-30%;bottom:-30%;left:-45%;width:38%;background:linear-gradient(100deg,transparent,rgb(255 243 196/.30),transparent);transform:rotate(12deg);animation:vault-sweep 1.5s ease-out .45s both;pointer-events:none;z-index:4}
@keyframes vault-sweep{from{left:-45%}to{left:118%}}
.vault-hinge{position:absolute;left:-14px;width:32px;height:50px;background:linear-gradient(90deg,#5c430d,#c9a44a 38%,#f2e2ae 52%,#8a6a1f);border:1px solid #4a3608;border-radius:8px;box-shadow:0 4px 10px rgb(0 0 0/.55),inset 0 1px 0 rgb(255 248 220/.8);z-index:3}
.vault-hinge::after{content:"";position:absolute;left:50%;top:6px;bottom:6px;width:5px;margin-left:-2px;border-radius:3px;background:rgb(74 54 8/.55)}
.vault-hinge.h1{top:19%}.vault-hinge.h2{bottom:19%}
.vault-wheel{position:absolute;inset:21%;border:9px solid #c9a44a;border-radius:50%;background:radial-gradient(circle,rgb(0 0 0/.16),transparent 68%);box-shadow:0 6px 16px rgb(0 0 0/.5),inset 0 2px 3px rgb(255 248 220/.75),inset 0 -5px 9px rgb(74 54 8/.65),inset 0 0 26px rgb(0 0 0/.4);transition:transform 1s cubic-bezier(.2,.8,.25,1);z-index:2}
.vault:focus-within .vault-wheel{transform:rotate(32deg)}
.vault-wheel::before,.vault-wheel::after,.vault-spoke{content:"";position:absolute;left:50%;top:50%;width:103%;height:10px;margin:-5px 0 0 -51.5%;background:linear-gradient(180deg,#f2e2ae,#c9a44a 45%,#8a6a1f);border-radius:6px;box-shadow:0 3px 6px rgb(0 0 0/.45)}
.vault-wheel::after{transform:rotate(90deg)}.vault-spoke.sp2{transform:rotate(45deg)}.vault-spoke.sp3{transform:rotate(-45deg)}
.vault-hub{position:absolute;left:50%;top:50%;width:38px;height:38px;margin:-19px 0 0 -19px;background:radial-gradient(circle at 36% 30%,#fff3c4,#e6d6a4 34%,#b28a2e 72%,#6e5212);border:3px solid #6e5212;border-radius:50%;z-index:1;box-sizing:border-box;box-shadow:0 4px 10px rgb(0 0 0/.5),inset 0 -4px 7px rgb(74 54 8/.6)}
.vault-hub::after{content:"";position:absolute;left:50%;top:50%;width:11px;height:11px;margin:-5px 0 0 -5px;border-radius:50%;background:#521219;box-shadow:inset 0 1px 2px rgb(0 0 0/.8),0 1px 0 rgb(255 248 220/.5)}
.vault-marker{position:absolute;top:-15px;left:calc(50% - 9px);width:18px;height:18px;background:radial-gradient(circle at 38% 32%,#ffffff,#f2e2ae 60%,#c9a44a);border:3px solid #6e5212;border-radius:50%;box-sizing:border-box;z-index:1;box-shadow:0 3px 7px rgb(0 0 0/.5)}
.vault-bolt{position:absolute;width:21px;height:21px;background:radial-gradient(circle at 34% 28%,#fff8dc,#e6d6a4 38%,#b28a2e 74%,#6e5212);border:1px solid rgb(74 54 8/.7);border-radius:50%;box-shadow:0 3px 6px rgb(0 0 0/.55),inset 0 -3px 5px rgb(74 54 8/.55);z-index:2;box-sizing:border-box}
.vault-bolt.b1{top:15px;left:calc(50% - 10px)}.vault-bolt.b2{bottom:15px;left:calc(50% - 10px)}.vault-bolt.b3{left:15px;top:calc(50% - 10px)}.vault-bolt.b4{right:15px;top:calc(50% - 10px)}
.vault-bolt.b5{top:15.5%;left:15.5%}.vault-bolt.b6{top:15.5%;right:15.5%}.vault-bolt.b7{bottom:15.5%;left:15.5%}.vault-bolt.b8{bottom:15.5%;right:15.5%}
.vault-spark{position:absolute;left:50%;top:50%;width:10px;height:10px;border-radius:50%;background:#fff3c4;box-shadow:0 0 14px 4px rgb(230 214 164/.85);opacity:0;pointer-events:none;z-index:5}
.vault-spark.s1{--dx:-138px;--dy:-94px}.vault-spark.s2{--dx:138px;--dy:-86px}.vault-spark.s3{--dx:-152px;--dy:34px}.vault-spark.s4{--dx:152px;--dy:44px}.vault-spark.s5{--dx:-68px;--dy:-146px}.vault-spark.s6{--dx:76px;--dy:138px}
.vault--unlocked .vault-door{transform:rotateY(-74deg)} .vault--unlocked .vault-interior{animation:vault-glow 1.5s ease-out both}
.vault--unlocked .vault-check{opacity:1}
.vault--unlocked .vault-wheel{animation:vault-spin 1.05s cubic-bezier(.15,.75,.25,1) both}
.vault--unlocked .vault-bolt{animation:vault-bolt .45s ease-in both}
.vault--unlocked .vault-bolt.b2{animation-delay:.06s}.vault--unlocked .vault-bolt.b3{animation-delay:.12s}.vault--unlocked .vault-bolt.b4{animation-delay:.18s}.vault--unlocked .vault-bolt.b5{animation-delay:.09s}.vault--unlocked .vault-bolt.b6{animation-delay:.15s}.vault--unlocked .vault-bolt.b7{animation-delay:.21s}.vault--unlocked .vault-bolt.b8{animation-delay:.27s}
.vault--unlocked .vault-spark{animation:vault-spark .9s ease-out .55s both}
.vault--error .vault-door{animation:vault-shake .4s ease-in-out}
@keyframes vault-spin{from{transform:rotate(0)}55%{transform:rotate(900deg)}78%{transform:rotate(1062deg)}92%{transform:rotate(1074deg)}100%{transform:rotate(1080deg)}} @keyframes vault-glow{0%{filter:brightness(.7)}45%{filter:brightness(1.4)}100%{filter:brightness(1.1)}}
@keyframes vault-bolt{40%{transform:scale(1.18)}to{transform:scale(.25);opacity:.25}}
@keyframes vault-spark{0%{opacity:0;transform:translate(-50%,-50%) scale(.4)}25%{opacity:1}100%{opacity:0;transform:translate(calc(-50% + var(--dx)),calc(-50% + var(--dy))) scale(1)}}
@keyframes vault-shake{0%,100%{transform:translateX(0)}25%{transform:translateX(-7px)}55%{transform:translateX(6px)}80%{transform:translateX(-3px)}}
.vault-kicker{position:relative;margin:0 0 8px;color:#e6d6a4;font-size:13px;font-weight:700;letter-spacing:.18em;text-transform:uppercase}
.vault-sub{position:relative;margin:0 auto 26px;max-width:38ch;color:#f6e8d8;line-height:1.55}
.vault-status{position:relative;margin:0 auto 10px;color:#faf6ec;font-size:22px;font-weight:800;line-height:1.4}
.vault-continue{position:relative;margin:0 0 8px}.vault-continue a{color:#e6d6a4;font-weight:700;text-underline-offset:3px;padding:6px 2px}
.vault .notice{position:relative;background:#faf6ec;color:#521219;border-radius:12px;padding:12px 16px;line-height:1.5}
.vault .vault-error{border-left:6px solid #b8452a;text-align:left}
.vault-form{position:relative;display:grid;gap:12px;text-align:left}
.vault-form label{font-weight:700;color:#e6d6a4}
.vault-form input{width:100%;box-sizing:border-box;padding:15px 16px;font-size:17px;color:#2a211a;background:#fffdf7;border:2px solid #b28a2e;border-radius:12px}
.vault-form input:focus{outline:3px solid #e6d6a4;outline-offset:2px}
.vault-form input[aria-invalid="true"]{border-color:#ffb4a2}
.vault-form button{width:100%;padding:16px 20px;font-size:18px;font-weight:800;letter-spacing:.02em;color:#3d0d16;background:linear-gradient(180deg,#f6e7b8,#c9a44a 58%,#a07c24);border:1px solid #6e5212;border-radius:12px;cursor:pointer;white-space:normal;line-height:1.35;box-shadow:0 10px 22px -8px rgb(0 0 0/.65),inset 0 1px 0 rgb(255 248 220/.9)}
.vault-form button:hover{background:linear-gradient(180deg,#fff3c4,#d4af5e 58%,#b28a2e)}
.vault-form button:active{transform:translateY(1px)}
.vault-note{position:relative;margin:20px 0 0;color:#ecdcc9;font-size:14px;line-height:1.55}
@media(max-width:639px){.vault{margin:26px auto 44px;padding:36px 22px 30px}.vault-scene{width:min(264px,76vw);margin-bottom:30px}.vault-bolt{width:18px;height:18px}.vault-hinge{width:26px;height:40px}}
@media (prefers-reduced-motion:reduce){.vault-door,.vault-wheel,.vault-check{transition:none!important;animation:none!important}.vault-spark{display:none}.vault-scene,.vault-sweep{animation:none!important}.vault-sweep{display:none}.vault:focus-within .vault-wheel{transform:none}.vault--unlocked .vault-wheel,.vault--unlocked .vault-bolt,.vault--unlocked .vault-spark,.vault--unlocked .vault-interior::before,.vault--error .vault-door{animation:none!important}.vault-spark{display:none}}
@media (forced-colors:active){.vault{border:2px solid CanvasText}.vault-door,.vault-wheel,.vault-frame{border-color:CanvasText}}</style>`;
  return page(unlocked ? 'Welcome back' : 'Owner sign-in', inner, head, { noindex: true });
}
// Refuses non-owners BEFORE touching data. Used on every moderation
// route. The one exception in presentation only: an unauthenticated
// GET /owner is the sign-in itself (401, no owner data read or
// rendered), so the first page at /owner is the vault door rather
// than a dead-end refusal with a link to it. Every other owner route
// still refuses outright.
async function requireOwner(req, res, next) {
  try {
    const isOwnerHome = (req.method === 'GET' || req.method === 'HEAD') && req.path === '/owner';
    if (!OWNER_SECRET) return isOwnerHome
      ? res.status(403).send(vaultLoginPage())
      : res.status(403).send(page('Forbidden', '<h1>Moderation unavailable</h1><p>Owner moderation is not configured on this deployment.</p>'));
    if (!(await isOwner(req))) return isOwnerHome
      ? res.status(401).send(vaultLoginPage())
      : res.status(403).send(page('Forbidden', '<h1>Owner access required</h1><p>This area is owner-only. <a href="/owner/login">Sign in as owner</a>.</p>'));
    next();
  } catch (e) { next(e); }
}
async function audit(action, targetType, targetId, detail) {
  try { await pool.query('INSERT INTO moderation_audit (action, target_type, target_id, detail) VALUES ($1,$2,$3,$4)', [action, targetType, targetId, detail || null]); } catch (e) { console.error('audit failed', e.message); }
}
// Visible result of the last owner button (lib/owner-feedback.js):
// saved, refused with the plain reason, or failed. Never silent.
function ownerBanner(req) {
  const r = ownerResultText(req.query || {});
  return r ? `<p class="notice owner-result owner-result-${r.kind}" role="status">${esc(r.text)}</p>` : '';
}


// U-20 share preview images (Dec 11 rewrite): real antialiased
// DejaVu Serif Bold glyphs with per-glyph advances (lib/og-font.js),
// bilinearly scaled and alpha-blended into an RGB buffer, encoded
// with zlib. No third party, no image dependency. Burgundy ground,
// cream text, gold rule. The old 12x20 bitmap clipped m/w and broke
// letterspacing; nothing here uses a fixed advance.
const OG_FONT = require('./lib/og-font');
let ogFontData = null;
function ogPng(lines) {
  const W = 1200, H = 630;
  const zlib = require('zlib');
  if (!ogFontData) ogFontData = zlib.inflateSync(Buffer.from(OG_FONT.data, 'base64'));
  const buf = Buffer.alloc(W * H * 3);
  const bg = [0x6e, 0x1a, 0x26], gold = [0xc9, 0xa4, 0x4a];
  for (let i = 0; i < W * H; i++) { buf[i*3] = bg[0]; buf[i*3+1] = bg[1]; buf[i*3+2] = bg[2]; }
  const rect = (x, y, w, h, c) => { for (let yy = y; yy < y + h && yy < H; yy++) for (let xx = x; xx < x + w && xx < W; xx++) { const o = (yy * W + xx) * 3; buf[o] = c[0]; buf[o+1] = c[1]; buf[o+2] = c[2]; } };
  rect(0, 0, W, 14, gold); rect(0, H - 14, W, 14, gold);
  const glyph = (ch) => OG_FONT.glyphs[(ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) <= 126) ? ch.charCodeAt(0) - 32 : 31];
  const textWidth = (text, size) => [...String(text)].reduce((a, ch) => a + glyph(ch)[0], 0) * size / OG_FONT.size;
  const drawText = (text, x, y, size, c) => {
    const k = size / OG_FONT.size;
    let cx = x;
    for (const ch of String(text)) {
      const [adv, xoff, yoff, gw, gh, off] = glyph(ch);
      if (gw && gh) {
        const dw = Math.max(1, Math.round(gw * k)), dh = Math.max(1, Math.round(gh * k));
        const dx0 = Math.round(cx + xoff * k), dy0 = Math.round(y + yoff * k);
        for (let dy = 0; dy < dh; dy++) for (let dx = 0; dx < dw; dx++) {
          const sx = Math.min(gw - 1.001, Math.max(0, (dx + 0.5) / k - 0.5));
          const sy = Math.min(gh - 1.001, Math.max(0, (dy + 0.5) / k - 0.5));
          const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
          const a = (xx, yy) => ogFontData[off + Math.min(gh - 1, yy) * gw + Math.min(gw - 1, xx)];
          const alpha = ((a(x0,y0)*(1-fx) + a(x0+1,y0)*fx) * (1-fy) + (a(x0,y0+1)*(1-fx) + a(x0+1,y0+1)*fx) * fy) / 255;
          if (alpha <= 0) continue;
          const X = dx0 + dx, Y = dy0 + dy;
          if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
          const o = (Y * W + X) * 3;
          for (let i = 0; i < 3; i++) buf[o+i] = Math.round(c[i] * alpha + buf[o+i] * (1 - alpha));
        }
      }
      cx += adv * k;
    }
  };
  const wrap = (text, size, maxW) => {
    const out = []; let line = '';
    for (const w of String(text).split(/\s+/).filter(Boolean)) {
      const t = line ? line + ' ' + w : w;
      if (textWidth(t, size) > maxW && line) { out.push(line); line = w; } else line = t;
    }
    if (line) out.push(line);
    return out;
  };
  drawText('RateMyFather', 80, 56, 36, gold);
  let y = 170;
  lines.forEach(([text, size, c, gap], idx) => {
    if (!text) return;
    let sz = size;
    let wrapped = wrap(text, sz, W - 160);
    const maxLines = idx === 0 ? 2 : 2;
    while (wrapped.length > maxLines && sz > 30) { sz -= 6; wrapped = wrap(text, sz, W - 160); }
    if (wrapped.length > maxLines) {
      wrapped = wrapped.slice(0, maxLines);
      wrapped[maxLines - 1] = wrapped[maxLines - 1].replace(/\s+\S*$/, '') + '...';
    }
    for (const ln of wrapped) { drawText(ln, 80, y, sz, c); y += Math.round(sz * 1.25) + gap; }
    y += 16;
  });
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let yy = 0; yy < H; yy++) { raw[yy * (1 + W * 3)] = 0; buf.copy(raw, yy * (1 + W * 3) + 1, yy * W * 3, (yy + 1) * W * 3); }
  const crcTable = ogPng._crc || (ogPng._crc = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })());
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff; for (const b of td) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([len, td, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}
const ogAscii = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '');
app.get('/og/priest/:id.png', async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM priests WHERE id=$1 AND status='approved'`, [req.params.id]);
    if (!rows.length) return res.status(404).type('text/plain').send('Not found');
    const p = rows[0];
    // Share images are public claims: gone profiles are gone here
    // too, and a historical listing never reads as current.
    if (['removed', 'opted_out', 'laicized'].includes(p.life_status)) return res.status(410).type('text/plain').send('Gone');
    const st = (await statsFor([p.id]))[p.id];
    const avg = overallAvg(st);
    const score = 'Mass and homily experiences from the pews'; // Priest-friendly Dec 21: no score on the share card; the average lives on the profile with its count and context.
    const qualifier = p.life_status === 'deceased' ? 'Deceased - historical listing'
      : p.life_status === 'retired' ? 'Retired'
      : p.life_status === 'bishop' ? 'Bishop listing'
      : isVerifiedCurrent(p) ? 'Verified current assignment'
      : (p.life_status && p.life_status !== 'active') ? 'Historical listing'
      : p.user_added ? 'Community-added profile' : '2017 listing, not verified current';
    const place = [[p.parish ? cleanLocationName(p.parish) : '', [p.city, p.state].filter(Boolean).join(', ')].filter(Boolean).join(', '), qualifier].filter(Boolean).join(' - ');
    const png = ogPng([[ogAscii(displayName(p)), 66, [250,246,236], 8], [ogAscii(place), 34, [230,214,164], 6], [score, 44, [201,164,74], 6]]);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.type('image/png').send(png);
  } catch (e) { console.error('og priest failed', e.message); return res.status(500).type('text/plain').send('Error'); }
});
app.get('/og/parish/:state/:city/:parish.png', async (req, res) => {
  try {
    // U-20 (Dec 11): non-US slugs resolve, only browse-visible
    // priests count, and the query is scoped to one city instead of
    // grouping a whole state. No parish average is printed, because
    // the parish page itself shows no such metric.
    const state = resolveStateSegment(req.params.state);
    if (!state || state === OUTSIDE_US) return res.status(404).type('text/plain').send('Not found');
    const cities = (await pool.query(
      `SELECT city FROM priests WHERE status='approved' AND state=$1 AND city IS NOT NULL GROUP BY city`, [state])).rows;
    const cityRow = cities.find((r) => slugifyPlace(r.city) === req.params.city);
    if (!cityRow) return res.status(404).type('text/plain').send('Not found');
    const { rows } = await pool.query(
      `SELECT p.parish, p.city, p.state, COUNT(DISTINCT p.id)::int AS n, COUNT(r.id)::int AS reviews
       FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
       WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.state=$1 AND p.city=$2 GROUP BY p.parish, p.city, p.state`, [state, cityRow.city]);
    const hit = rows.find((r) => slugifyPlace(cleanLocationName(r.parish || '')) === req.params.parish);
    if (!hit) return res.status(404).type('text/plain').send('Not found');
    const score = `${hit.n} priest${hit.n === 1 ? '' : 's'} listed, ${hit.reviews} review${hit.reviews === 1 ? '' : 's'}`;
    const png = ogPng([[ogAscii(cleanLocationName(hit.parish)), 66, [250,246,236], 8], [ogAscii(`${hit.city}, ${hit.state}`), 34, [230,214,164], 6], [score, 44, [201,164,74], 6]]);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.type('image/png').send(png);
  } catch (e) { console.error('og parish failed', e.message); return res.status(500).type('text/plain').send('Error'); }
});

// ---------- public pages ----------
app.get('/', async (req, res) => {
  const searchIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>`;
  // Verse of the day: same verse for every visitor on a given day, a new
  // one tomorrow. Computed from the Eastern date, no database involved.
  // Full presentation kept (Dec 1, 2026: the owner found the slim
  // one-line strip too small), but its position was reconsidered in the
  // Dec 4, 2026 product upgrade: it now sits below the averages section and
  // the Discover section, so the directory leads the page and the verse
  // is a calm pause before the trivia, not the second thing a visitor
  // meets.
  const verse = dailyVerse();
  const verseHtml = `<section class="home-section verse-of-day">
    <div class="band">
    <h2 class="sr-only">Verse of the day</h2>
    <blockquote class="verse-text">&ldquo;${esc(verse.text)}&rdquo;</blockquote>
    <p class="verse-ref">${esc(verse.ref)} (ESV)</p>
    <div class="rule" aria-hidden="true"><span></span></div>
    <p class="verse-date">${esc(verse.dateStr)} &middot; A new verse every day</p>
    </div>
    </section>`;
  // Warmest averages: real data only, top 3 by overall average among rated
  // priests, as cards under the methodology lede. Same query, same
  // shrinkage ranking, same wording as before the redesign; the
  // section is omitted entirely when nobody is rated yet.
  let ratingsHtml = '';
  // The top-rated query and the trivia-board query below are
  // independent; run them concurrently instead of one after the other
  // (performance pass, Dec 3, 2026). Each keeps its own try/catch and
  // failure mode (section omitted / empty board), and both are
  // awaited before anything reads their results.
  const ratingsPromise = (async () => {
  try {
    const means = await globalMeans();
    // Ties at the same shrunk score are broken by most recent review
    // (remediation, Dec 3, 2026): with many priests tied at one 5.0
    // review, id order picked the same three names forever; recency
    // rotates the showcase across the tied priests. The rating math
    // is unchanged — same overall, same shrinkage, same prior weight.
    const { rows } = await pool.query(
      `SELECT p.*, COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability,
              (AVG(r.homily) + AVG(r.likability)) / 2 AS overall, MAX(r.created_at) AS latest
       FROM priests p JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
       WHERE p.status='approved' AND ${CURRENT_US_PARISH_SQL_P} GROUP BY p.id HAVING COUNT(r.id) >= 3 ORDER BY ${shrunkSql('(AVG(r.homily) + AVG(r.likability)) / 2', meansOverallC(means))} DESC, MAX(r.created_at) DESC, COUNT(r.id) DESC, p.id LIMIT 3`);
    let homeRows = rows;
    let homeHeading = 'Warmest averages so far';
    if (homeRows.length < 3) {
      homeHeading = 'Recently reviewed';
      homeRows = (await pool.query(
        `SELECT p.*, COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability, MAX(r.created_at) AS latest
         FROM priests p JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
         WHERE p.status='approved' AND ${CURRENT_US_PARISH_SQL_P} GROUP BY p.id ORDER BY MAX(r.created_at) DESC, p.id LIMIT 6`)).rows;
    }
    if (homeRows.length) {
      const totalReviews = await approvedReviewTotal();
      const qualifier = await rankingQualifier();
      const weeklyLine = await weeklyLineHtml();
      ratingsHtml = `<section class="home-section">
    <div class="section-head">
    <h2>${homeHeading}</h2>
    <p class="lede">Current US parish priests only. Overall average is homily and warmth; pace of Mass is speed only and is not part of the score. Rankings weight small samples toward the overall average, and with only ${totalReviews} approved reviews in the whole directory so far, most scores are preliminary.${qualifier ? ` ${qualifier}` : ''} Every score carries its review count.</p>
    ${weeklyLine}
    </div>
    <div class="cards">${homeRows.map((p) => priestCard(p, { n: p.n, pace: p.pace, homily: p.homily, likability: p.likability })).join('')}</div>
    <p class="section-more"><a href="/browse?rated=rated&amp;sort=top">All rated current US parish priests, highest averages first</a> &middot; <a href="/browse?rated=rated&amp;sort=most">Most reviewed first</a></p>
    </section>`;
    }
  } catch (e) { console.error('top-rated query failed', e.message); }
  })();
  // Daily trivia (the scored round) lives here (moved back Dec 1, 2026
  // at the owner's direction: it was in the way of the games on /games).
  // The full presentation — display name, speed-decayed points, the
  // shared daily leaderboard in trivia_daily_scores. Batch 1 (Dec 8,
  // 2026, P1-1) server-scores the round: no questions, correct
  // answers, or explanations ship in this HTML any more; trivia.js
  // fetches one question at a time from /api/trivia/start and the
  // server reveals each answer only after it is submitted. It sits
  // last on the page, below the verse, so the page reads hero, three
  // ways in, ratings, discover, verse, then the round.
  const triviaRound = dailyTriviaQuestions();
  let triviaTop = [];
  const triviaPromise = (async () => {
  try {
    const { rows: tt } = await pool.query(`SELECT name, points, correct, ms FROM trivia_daily_scores WHERE day=$1 ORDER BY points DESC, ms ASC LIMIT 5`, [triviaRound.date]);
    triviaTop = tt;
  } catch (e) { console.error('trivia board query failed', e.message); }
  })();
  await Promise.all([ratingsPromise, triviaPromise]);
  const triviaBest = triviaTop[0] || null;
  const triviaBestLine = triviaBest
    ? `Today's best: ${triviaBest.name} — ${triviaBest.points.toLocaleString()} points (${triviaBest.correct} of 3 right, ${Math.round(triviaBest.ms / 1000)} seconds).`
    : 'No one has played today yet. Be the first.';
  const triviaBoardHtml = `<ol class="trivia-board" id="trivia-board">${triviaTop.map((r, i) => `<li><span class="trivia-rank">${i + 1}</span><span class="trivia-board-name">${esc(r.name)}</span><span class="trivia-board-points">${r.points.toLocaleString()} pts</span></li>`).join('')}</ol>`;
  const triviaHtml = `<section class="home-section games-daily" id="trivia">
  <div class="section-head">
  <h2>Daily trivia</h2>
  <p class="lede">Three questions on saints, scripture, Church history, liturgy, and the sacraments. A new round every day; answer fast, each right answer is worth up to 1,000 points. One shared leaderboard for the day.</p>
  </div>
  <p class="trivia-best" id="trivia-best">${esc(triviaBestLine)}</p>
  ${triviaBoardHtml}
  <div class="trivia-start">
  <label class="trivia-name-label" for="trivia-name">Your name for the leaderboard</label>
  <div class="trivia-start-controls"><input id="trivia-name" type="text" maxlength="20" autocomplete="off" placeholder="First name or nickname"><button type="button" class="btn btn--gold press" id="trivia-start">Start</button></div>
  </div>
  <div id="trivia-panel" aria-live="polite"></div>
  <script src="/trivia.js?v=${TRIVIA_VERSION}"></script>
  </section>`;
  // Three ways in (product upgrade, Dec 4, 2026): the homepage's three
  // jobs stated as actions directly under the hero — find a priest or
  // parish, see what parishioners think, share your own experience —
  // so a first-time visitor does not have to infer them from the search
  // box alone. Static markup, no data.
  const waysHtml = `<nav class="home-ways" aria-label="What you can do here">
    <a class="way-link" href="/browse">Find a priest or parish</a>
    <a class="way-link" href="/browse?rated=rated&amp;sort=most">See what parishioners say</a>
    <a class="way-link" href="/browse">Share your Mass experience</a>
    </nav>`;
  // Discover (product upgrade, Dec 4, 2026): what a visitor can
  // actually explore, by place and by question. Every link target is a
  // page that exists under the standing gates (state pages clear
  // STATE_PAGE_MIN; the Erie pages clear the content gate); the
  // by-question links are the directory's own category and assignment
  // views. Static markup, no new pages, no new data.
  // The Erie schedule count is computed from the same canonical
  // gate metrics the Diocese of Erie page renders (contentGateSets),
  // never hardcoded: the Dec 3 hardcoded figure went stale within
  // two days when the pilot added parishes (55 printed while 59 were
  // live), which is exactly the drift the Dec 6 audit flagged. If the
  // metrics are unavailable the sentence drops the number rather
  // than printing an unverified one.
  const erieGate = await contentGateSets().catch(() => null);
  const erieM = erieGate && erieGate.dioMetrics ? (erieGate.dioMetrics.get('E') || erieGate.dioMetrics.get('e')) : null;
  const erieSchedulePhrase = erieM && erieM.scheduled > 0 ? `published Mass times for ${erieM.scheduled} parishes` : 'published Mass times for its parishes';
  const discoverHtml = `<section class="home-section discover">
    <div class="section-head">
    <h2>Discover priests and parishes</h2>
    <p class="lede">Start with a place, or with a question: what visitors shared about the homily and the pace of Mass, and who is a current US parish priest.</p>
    </div>
    <div class="discover-grid">
    <div class="discover-block"><h3>Erie and Birmingham</h3><p>Two active communities: Erie, the directory's home test with ${erieSchedulePhrase}, and Birmingham, Alabama, where parishioners are sharing their Mass experiences now. Been to Mass in either place recently? Find your priest below and share an honest experience.</p><p><a href="/diocese/erie">Diocese of Erie</a> &middot; <a href="/place/pa/erie">Priests in Erie, PA</a> ${shareBtnHtml({ label: 'Share Erie', path: '/place/pa/erie', medium: 'home_erie', text: 'Catholic priests in Erie, PA — ratings and reviews from the pews on RateMyFather', title: 'Priests in Erie, PA' })}<br><a href="/diocese/birmingham">Diocese of Birmingham</a> &middot; <a href="/place/al/birmingham">Priests in Birmingham, AL</a> ${shareBtnHtml({ label: 'Share Birmingham', path: '/place/al/birmingham', medium: 'home_birmingham', text: 'Catholic priests in Birmingham, AL — ratings and reviews from the pews on RateMyFather', title: 'Priests in Birmingham, AL' })}</p></div>
    <div class="discover-block"><h3>Browse by state</h3><p><a href="/state/al">Alabama</a> &middot; <a href="/state/ny">New York</a> &middot; <a href="/state/ca">California</a> &middot; <a href="/state/il">Illinois</a> &middot; <a href="/state/tx">Texas</a> &middot; <a href="/state/pa">Pennsylvania</a> &middot; <a href="/state/nj">New Jersey</a> &middot; <a href="/state/ma">Massachusetts</a> &middot; <a href="/browse">All states and regions</a></p></div>
    <div class="discover-block"><h3>Been to Mass recently?</h3><p>Your firsthand experience helps the next person in the pews. <a href="/browse">Find your priest</a> and share the pace of Mass, the homily, and the warmth you experienced. Anonymous, no account.</p><p>And before you share, every profile invites you to keep that priest in your prayers. The shepherds need our prayers too.</p></div>
    <div class="discover-block"><h3>Browse by question</h3><p><a href="/browse?filter=homily">Homily averages</a> &middot; <a href="/browse?filter=quick">Pace of Mass (speed only)</a> &middot; <a href="/browse?filter=lovable">Warmest welcome</a> &middot; <a href="/browse?assign=current">Current US parish priests</a> &middot; <a href="/browse?assign=listing">Other and historical listings</a> &middot; <a href="/browse?rated=rated&amp;sort=most">Most reviewed</a></p></div>
    </div>
    </section>`;
  const primaryCount = await primaryPriestCount();
  const heroCountHtml = primaryCount.n == null ? ''
    : `<p class="small">${primaryCount.n.toLocaleString()} priests verified</p>`;
  res.send(page('Home', `
    <section class="hero">
      <div class="hero-photo">
        <div class="hero-copy">
          <p class="hero-kicker">Catholic priest ratings</p>
          <h1>Find a parish priest.<br><span class="accent">Share your Mass.</span></h1>
          <p class="tagline">Current US parish priests, verified against current sources. Anonymous ratings of pace of Mass, homily, and warmth, from the pews.</p>
          ${heroCountHtml}
          <form action="/browse" method="get" class="hero-search">
            <div class="search">
              <span class="search-field">${searchIcon}<input name="q" placeholder="Name, parish, city, state, or ZIP" aria-label="Search by name, parish, city, state, or ZIP" enterkeyhint="search" data-suggest autocomplete="off"></span>
              <button type="submit">Search</button>
            </div>
          </form>
          <p class="hero-assurance"><span>Anonymous</span><span>No account needed</span><span>Free, always</span></p>
        </div>
      </div>
    </section>${GLASS}
    ${ratingsHtml}
    ${waysHtml}
    ${discoverHtml}
    ${verseHtml}
    ${triviaHtml}`, '', {
    fullTitle: 'RateMyFather | Parish Priest Ratings and Reviews from the Pews',
    description: 'Anonymous ratings and reviews of current US parish priests: pace of Mass, homily, and warmth. Search by name, parish, city, state, or diocese.',
    canonical: '/',
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'WebSite', name: 'RateMyFather', url: SITE_URL + '/', potentialAction: { '@type': 'SearchAction', target: { '@type': 'EntryPoint', urlTemplate: SITE_URL + '/browse?q={search_term_string}' }, 'query-input': 'required name=search_term_string' } },
        { '@type': 'Organization', name: 'RateMyFather', url: SITE_URL + '/' },
      ],
    },
  }));
});

// Diocese codes (2017 directory) to full names, for the Find by place filters.
// Codes not listed here are religious-order or eparchy codes that do not map
// to a single geographic diocese; the UI shows the code itself for those.
// Single-letter codes are real diocese codes in this data: B is Boise, E is
// Erie, L is Louisville, P is Portland (Oregon; PRT is Portland, Maine),
// R is Raleigh, Y is Youngstown. BO is Boston, SD is San Diego.
const DIOCESE_NAMES = {
  AGN: 'Agaña', ALB: 'Albany', ALN: 'Allentown', ALT: 'Altoona-Johnstown', ALX: 'Alexandria',
  AMA: 'Amarillo', ANC: 'Anchorage', ARE: 'Arecibo', ARL: 'Arlington', ATL: 'Atlanta',
  AUS: 'Austin', B: 'Boise', BAK: 'Baker', BAL: 'Baltimore', BEA: 'Beaumont', BEL: 'Belleville',
  BGP: 'Bridgeport', BIR: 'Birmingham', BIS: 'Bismarck', BLX: 'Biloxi', BO: 'Boston', BR: 'Baton Rouge',
  BRK: 'Brooklyn', BUF: 'Buffalo', BUR: 'Burlington', BWN: 'Brownsville', CAM: 'Camden',
  CC: 'Corpus Christi', CGS: 'Caguas', CHI: 'Chicago', CHK: 'Chalan Kanoa', CHL: 'Charlotte',
  CHR: 'Charleston', CHY: 'Cheyenne', CI: 'Caroline Islands', CIN: 'Cincinnati', CLV: 'Cleveland', COL: 'Columbus',
  COS: 'Colorado Springs', COV: 'Covington', CR: 'Crookston', DAL: 'Dallas', DAV: 'Davenport',
  DEN: 'Denver', DET: 'Detroit', DM: 'Des Moines', DOD: 'Dodge City', DUB: 'Dubuque',
  DUL: 'Duluth', E: 'Erie', ELP: 'El Paso', EVN: 'Evansville', FAJ: 'Fajardo-Humacao', FAR: 'Fargo',
  FBK: 'Fairbanks', FR: 'Fall River', FRS: 'Fresno', FTW: 'Fort Wayne-South Bend',
  FWT: 'Fort Worth', GAL: 'Galveston-Houston', GB: 'Green Bay', GBG: 'Greensburg',
  GF: 'Great Falls', GI: 'Grand Island', GLD: 'Gaylord', GLP: 'Gallup', GR: 'Grand Rapids', GRY: 'Gary',
  HBG: 'Harrisburg', HEL: 'Helena', HON: 'Honolulu', HRT: 'Hartford', HT: 'Houma-Thibodaux',
  IND: 'Indianapolis', JC: 'Jefferson City', JKS: 'Jackson', JOL: 'Joliet', JUN: 'Juneau',
  KAL: 'Kalamazoo', KC: 'Kansas City', KCK: 'Kansas City in Kansas', KNX: 'Knoxville',
  LA: 'Los Angeles', LAF: 'Lafayette in Louisiana', LAN: 'Lansing', LAR: 'Laredo', LAV: 'Las Vegas', LC: 'La Crosse',
  LEX: 'Lexington', LFT: 'Lafayette in Indiana', LIN: 'Lincoln', LKC: 'Lake Charles', L: 'Louisville',
  LR: 'Little Rock', LSC: 'Las Cruces', LUB: 'Lubbock', MAD: 'Madison', MAN: 'Manchester',
  MAR: 'Marquette', MEM: 'Memphis', MET: 'Metuchen', MGZ: 'Mayagüez', MIA: 'Miami', MIL: 'Milwaukee',
  MOB: 'Mobile', MRY: 'Monterey', NEW: 'Newark', NO: 'New Orleans', NOR: 'Norwich',
  NSH: 'Nashville', NU: 'New Ulm', NY: 'New York', OAK: 'Oakland', OG: 'Ogdensburg',
  OKL: 'Oklahoma City', OM: 'Omaha', ORG: 'Orange', ORL: 'Orlando', OWN: 'Owensboro', P: 'Portland in Oregon',
  PAT: 'Paterson', PBL: 'Pueblo', PEO: 'Peoria', PH: 'Philadelphia', PHX: 'Phoenix',
  PIT: 'Pittsburgh', PMB: 'Palm Beach', PCE: 'Ponce', PRO: 'Providence', PRT: 'Portland in Maine',
  PT: 'Pensacola-Tallahassee', RC: 'Rapid City', RCK: 'Rockford', R: 'Raleigh', RIC: 'Richmond', RNO: 'Reno',
  ROC: 'Rochester', RVC: 'Rockville Centre', SAC: 'Sacramento', SAG: 'Saginaw', SAL: 'Salina',
  SAN: 'San Angelo', SAT: 'San Antonio', SAV: 'Savannah', SB: 'San Bernardino',
  SC: 'Sioux City', SCL: 'Saint Cloud', SCR: 'Scranton', SD: 'San Diego', SEA: 'Seattle', SFD: 'Springfield in Illinois',
  SFE: 'Santa Fe', SFR: 'San Francisco', SFS: 'Sioux Falls', SHP: 'Shreveport', SJ: 'San Jose',
  SJN: 'San Juan', SLC: 'Salt Lake City', SP: 'Saint Petersburg', SPA: 'Saint Peter the Apostle', SPC: 'Springfield-Cape Girardeau',
  SPK: 'Spokane', SPP: 'Samoa-Pago Pago', SPR: 'Springfield in Massachusetts', SR: 'Santa Rosa',
  STA: 'Saint Augustine', STL: 'St. Louis', STN: 'Saint Nicholas of Chicago', STO: 'Stockton',
  STP: 'Saint Paul', STU: 'Steubenville', STV: 'Saint Thomas', SUP: 'Superior', SY: 'Syracuse', TLS: 'Tulsa', TOL: 'Toledo',
  TR: 'Trenton', TUC: 'Tucson', TYL: 'Tyler', VEN: 'Venice', VIC: 'Victoria', WCH: 'Wichita',
  WDC: 'Washington', WH: 'Wheeling-Charleston', WIL: 'Wilmington', WIN: 'Winona-Rochester',
  WOR: 'Worcester', Y: 'Youngstown', YAK: 'Yakima',
};
// Eastern eparchies, ordinariates, and other real jurisdictions whose
// 2017 directory codes are not Latin dioceses. Each name was established
// from the listings stored under the code itself (the parishes and
// offices the directory files there), never assumed: PT is the Latin
// Diocese of Pensacola-Tallahassee and PSC is the Byzantine Eparchy of
// Passaic — an earlier map entry calling PSC "Pensacola" was wrong and
// has been removed; the Pensacola-Tallahassee parishes sit under PT.
const EPARCHY_NAMES = {
  MO: 'Military Ordinariate', PSC: 'Passaic (Byzantine)', NTN: 'Newton (Melkite)',
  STF: 'Stamford (Ukrainian)', SYM: 'Syro-Malabar (St. Thomas)', SAM: 'St. Maron of Brooklyn (Maronite)',
  OLL: 'Our Lady of Lebanon (Maronite)', SJP: 'St. Josaphat (Ukrainian)', PBR: 'Pittsburgh (Byzantine)',
  PHU: 'Philadelphia (Ukrainian)', PRM: 'Parma (Byzantine)', POC: 'Ordinariate of the Chair of St. Peter',
  HPM: 'Holy Protection of Mary (Byzantine)', ROM: 'St. George (Romanian)',
  EST: 'St. Thomas the Apostle (Chaldean)', MCE: 'Malankara Catholic',
  OLD: 'Our Lady of Deliverance (Syriac)', OLN: 'Our Lady of Nareg (Armenian)',
  MI: 'Marshall Islands (Apostolic Prefecture)',
};
// Directory section codes that are not jurisdictions at all: the 2017
// index files these priests under a section (religious orders, a
// prelature's houses, national organizations), so the honest label is a
// description of the section, not a name. No name is invented for them.
const SECTION_CODE_LABELS = {
  FgM: 'Religious orders (2017 directory section)',
  POD: 'Opus Dei prelature (2017 directory section)',
  LIT: 'Lithuanian Catholic organizations (2017 directory section)',
  ATH: 'Hungarian Catholic organizations (2017 directory section)',
};
function dioceseName(code) { return DIOCESE_NAMES[code] || EPARCHY_NAMES[code] || SECTION_CODE_LABELS[code] || code; }
// Codes are identifiers, not display strings: FgM is mixed-case, so
// resolve case-insensitively to the canonical stored code.
function canonicalDioceseCode(v) {
  const raw = String(v || '').trim();
  if (!raw) return '';
  const hit = [...Object.keys(DIOCESE_NAMES), ...Object.keys(EPARCHY_NAMES), ...Object.keys(SECTION_CODE_LABELS)]
    .find((c) => c.toUpperCase() === raw.toUpperCase());
  return hit || raw.slice(0, 10);
}
// Surname sort even for user-added "First Last" names (no comma):
// intake should store a sort key, and until a backfill lands this
// expression keeps Parrish under P instead of Colin under C.
function nameSortSql(col) {
  return `(CASE WHEN ${col} LIKE '%,%' THEN lower(${col}) ELSE lower(regexp_replace(btrim(${col}), '^.*\\s', '') || ', ' || btrim(${col})) END)`;
}
// The profile fact row for the directory code (P1-7, Batch 2). The
// stored code is the 2017 directory's filing, not proof of
// incardination and not by itself a current serving diocese. It is
// labelled a serving diocese only where verified-current assignment
// evidence supports a current claim; every other profile keeps
// directory/2017 wording. A section code is labelled as a directory
// listing so no visitor is told a section is a diocese.
function servingDioceseName(p, facts) {
  if (!p || p.user_added || !isVerifiedCurrent(p)) return null;
  const list = (Array.isArray(facts) ? facts : []).filter((f) => f && f.status === 'current'
    && (f.fact_type === 'assignment_current' || f.fact_type === 'affiliation'));
  const names = Object.values(DIOCESE_NAMES).sort((a, b) => b.length - a.length);
  for (const f of list) {
    const hay = `${f.source_name || ''} ${f.claim || ''}`;
    const m = hay.match(/(?:Archdiocese|Diocese) of ([A-Z][A-Za-z.\u2019' -]+?)(?=[,.;:)]|$|\s+-\s|\s+\u2014)/);
    if (m) {
      const found = names.find((n) => n.toLowerCase() === m[1].trim().toLowerCase());
      if (found) return found;
    }
  }
  return null;
}
function dioceseFactHtml(p, facts) {
  const code = p.diocese_code;
  const rows = [];
  const serving = servingDioceseName(p, facts);
  if (serving) rows.push(`<div><dt>Serving diocese</dt><dd>${esc(serving)}</dd></div>`);
  if (!code) return rows.join('');
  if (DIOCESE_NAMES[code]) {
    rows.push(`<div><dt>2017 directory diocese</dt><dd>${esc(DIOCESE_NAMES[code])}${p.user_added ? ', user-added listing' : ''}</dd></div>`);
  } else if (EPARCHY_NAMES[code]) {
    rows.push(`<div><dt>2017 directory jurisdiction</dt><dd>${esc(EPARCHY_NAMES[code])}${p.user_added ? ', user-added listing' : ''}</dd></div>`);
  } else if (SECTION_CODE_LABELS[code]) {
    rows.push(`<div><dt>Directory listing</dt><dd>${esc(SECTION_CODE_LABELS[code])}</dd></div>`);
  } else {
    rows.push(`<div><dt>Directory code</dt><dd>${esc(code)}${p.user_added ? ' (user-added listing)' : ' (2017 listing)'}</dd></div>`);
  }
  return rows.join('');
}

// Full state names for the "Share the first experience" section, which names the
// states that have no published reviews yet. Codes are what the directory stores.
const STATE_NAMES = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  // Territories present in the directory data (Workstream 1.5): without
  // names, filters and cards rendered the bare codes PR, GU, VI, AS, MP.
  PR: 'Puerto Rico', GU: 'Guam', VI: 'U.S. Virgin Islands', AS: 'American Samoa', MP: 'Northern Mariana Islands' };
// Display-only names for state values that are not two-letter codes.
// Italy is stored as the full word, not a code; it must not join
// STATE_NAMES, whose keys the search-box state detection upper-cases
// before comparing against the stored value.
const STATE_NAME_EXTRA = { Italy: 'Italy', Canada: 'Canada', Ghana: 'Ghana', 'outside-us': 'Outside the United States' };
// R5-1: a handful of directory records are filed outside the United
// States under country names and legacy codes. They are one group
// with one working page (/state/outside-us), never ten picker
// entries linking to pages that do not exist.
const OUTSIDE_US = 'outside-us';
// Plus the ISO country codes actually present in the live directory
// on Dec 15, 2026 (AT, AU, BE, CD, CL, CR, EC, FM, GR, HU, JP, KE,
// MX, PE, PH, PS, TR, TT: 26 priests the old list left as raw picker
// codes outside the outside-US page). Only codes present in the data
// are listed; a new stored country code needs adding here, because
// treating every unknown state value as outside the United States
// would also swallow typos and invented query values.
const NON_US_STATES = ['Canada', 'Ghana', 'IR', 'IT', 'Italy', 'NS', 'ON', 'WE', 'ZM', 'AT', 'AU', 'BE', 'CD', 'CL', 'CR', 'EC', 'FM', 'GR', 'HU', 'JP', 'KE', 'MX', 'PE', 'PH', 'PS', 'TR', 'TT'];
function isNonUsState(v) {
  return NON_US_STATES.some((x) => x.toUpperCase() === String(v || '').toUpperCase());
}
function stateName(code) { return STATE_NAMES[code] || STATE_NAME_EXTRA[code] || code; }
// State picker grouping (P1-4, Batch 2): states, the District,
// territories, and any other stored values (e.g. Italy) are separate
// groups, alphabetical by display name inside each group, identical
// in the server-rendered options, the places API, and the client
// combobox. Group order is fixed; selection restore is unchanged.
const TERRITORY_CODES = new Set(['PR', 'GU', 'VI', 'AS', 'MP']);
const STATE_GROUP_ORDER = ['States', 'District', 'Territories', 'Other listings'];
function stateGroup(code) {
  if (code === OUTSIDE_US || isNonUsState(code)) return 'Other listings';
  if (code === 'DC') return 'District';
  if (TERRITORY_CODES.has(code)) return 'Territories';
  if (STATE_NAMES[code]) return 'States';
  return 'Other listings';
}
function sortStateValues(values) {
  return [...values].sort((a, b) =>
    STATE_GROUP_ORDER.indexOf(stateGroup(a)) - STATE_GROUP_ORDER.indexOf(stateGroup(b))
    || stateName(a).localeCompare(stateName(b))
    || String(a).localeCompare(String(b)));
}
function groupedStateOptionsHtml(values, selected) {
  const selRaw = String(selected || '');
  const sel = (selRaw.toLowerCase() === OUTSIDE_US || isNonUsState(selRaw) ? OUTSIDE_US : selRaw).toUpperCase();
  const collapsed = [...new Set(values.map((v) => (isNonUsState(v) ? OUTSIDE_US : v)))];
  return STATE_GROUP_ORDER.map((group) => {
    const inGroup = sortStateValues(collapsed.filter((v) => stateGroup(v) === group));
    if (!inGroup.length) return '';
    const opts = inGroup.map((v) => `<option value="${esc(v)}"${String(v).toUpperCase() === sel ? ' selected' : ''}>${esc(stateName(v))}</option>`).join('');
    return `<optgroup label="${esc(group)}">${opts}</optgroup>`;
  }).join('');
}

// ---- Mass times link (outbound link only, no data copied) ----
// MassTimes.org is a JavaScript app. Its own deep link format is
// /map?SearchQueryTerm=<place>: the app itself sets that query param
// when it geocodes a place search, and its search results are indexed
// under that URL (for example /map?SearchQueryTerm=Madison,
// Wisconsin). The link only sends the visitor there; no Mass times are
// copied, scraped, or stored.
// The term now leads with the parish name, so the map centers on the
// parish itself instead of the city center: "St. Patrick, Erie,
// Pennsylvania" geocodes to the church (verified against Nominatim,
// which resolves the bare name to the church and the street address to
// the same point). A trailing " Parish" is stripped first, because the
// geocoder returns nothing for "St. Patrick Parish, Erie,
// Pennsylvania" but resolves the bare name. Values that are not a
// place at all ("Retired", "On Duty Outside the Diocese") are dropped.
// Fallback chain: parish + city + state, then city + state, then
// state alone, then the MassTimes.org home page, so the link always
// appears.
function massTimesParish(p) {
  const raw = String(p.parish || '').trim();
  if (!raw) return '';
  const low = raw.toLowerCase();
  if (low === 'retired' || low.includes('on duty')) return '';
  return raw.replace(/\s+parish$/i, '').trim();
}
function massTimesUrl(p) {
  const parish = massTimesParish(p);
  const city = String(p.city || '').trim();
  const state = stateName(String(p.state || '').trim());
  // A parish value that already ends with the city ("Holy Family
  // Parish, Pawtucket") would put the city in the term twice; the
  // geocoder needs it once.
  const term = [parish, parishEndsWithCity(parish, city) ? '' : city, state].filter(Boolean).join(', ');
  if (!term) return 'https://masstimes.org/';
  return 'https://masstimes.org/map?SearchQueryTerm=' + encodeURIComponent(term);
}
function massTimesHtml(p, opts) {
  // No Mass-times box when the stored "parish" is not a parish at all
  // (a directory section, an order's province, a diocesan office): a
  // "Find Mass times at United States Province" link is nonsense.
  if (p.parish && (assignmentLocationType(p) !== 'parish' || assignmentKind(p) !== 'parish')) return '';
  const parish = massTimesParish(p);
  const city = String(p.city || '').trim();
  const state = stateName(String(p.state || '').trim());
  const place = city && state ? `${city}, ${state}` : (state || city || '');
  const heading = parish ? `Find Mass times at ${parish}` : `Find Mass times near ${place || 'your area'}`;
  const where = parish && parishEndsWithCity(parish, city)
    ? [parish, state].filter(Boolean).join(', ')
    : ([parish, place].filter(Boolean).join(', ') || 'your area');
  // Phase 0 (Mass schedules proposal): where the parish's own page on
  // its diocese's official finder is known, offer it alongside the
  // MassTimes link as a second schedule route. Still a link-out: no
  // times are copied or stored, and the MassTimes route is unchanged.
  const finder = opts && opts.finderUrl
    ? `<p class="small">The diocese also lists this parish, with its Mass times, on its own site:</p>
    <p><a class="btn btn--ghost" href="${esc(opts.finderUrl)}" target="_blank" rel="noopener">Mass times on the ${esc(opts.finderLabel || 'diocesan')} parish page <span aria-hidden="true">&#8599;</span></a></p>`
    : '';
  return `<section class="mass-times-box card--ruled" aria-label="Mass times">
    <h3>${esc(heading)}</h3>
    <p class="small">Mass times are listed on MassTimes.org, a separate site. This link takes you there for ${esc(where)}. RateMyFather does not copy or store their times.</p>
    <p><a class="btn btn--ghost" href="${massTimesUrl(p)}" target="_blank" rel="noopener">Find Mass times on MassTimes.org <span aria-hidden="true">&#8599;</span></a></p>${finder}
    <p class="small">Prefer an app? <a class="tap-link" href="https://play.google.com/store/apps/details?id=com.itsharedservices.hdsmyc.app&amp;hl=en" target="_blank" rel="noopener">Catholic Mass Times on Google Play</a> &middot; <a class="tap-link" href="https://apps.apple.com/us/app/catholic-mass-times/id789923520" target="_blank" rel="noopener">Catholic Mass Times on the App Store</a> (both leave this site).</p>
  </section>`;
}

// Server-rendered Find by place options. places.js replaces these with the
// live lists when it runs, but rendering them here means the dropdowns work
// with no JavaScript too, and an active place filter survives a text-search
// refine even if the script fails to load.
// P4-3 (Dec 11): place lists and browse totals change slowly.
// Place rows cache 10 minutes per state (bishop toggle in the key);
// browse COUNTs cache 60 seconds per exact SQL+params. No personal
// data, no HTML caching, CSP nonce unaffected.
const placeRowsCache = new Map();
let directoryLinksCache = null; // { key, at, rows } browse hub aggregates, see below
const browseCountCache = new Map();
async function cachedBrowseCount(sql, params) {
  const key = sql + '|' + JSON.stringify(params);
  const hit = browseCountCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 1000) return hit.n;
  const n = (await pool.query(sql, params)).rows[0].n;
  if (browseCountCache.size > 200) browseCountCache.clear();
  browseCountCache.set(key, { at: Date.now(), n });
  return n;
}
async function placeOptions(state, city, diocese) {
  const stRaw = String(state || '');
  const st = stRaw.toLowerCase() === OUTSIDE_US || isNonUsState(stRaw) ? OUTSIDE_US.toUpperCase() : stRaw.toUpperCase();
  const stCond = st === OUTSIDE_US.toUpperCase() ? 'state = ANY($1)' : 'UPPER(state)=UPPER($1)';
  const stParam = st === OUTSIDE_US.toUpperCase() ? NON_US_STATES : st;
  let stateOpts = '<option value="">Choose a state</option>';
  let cityOpts = '<option value="">Choose a city</option>';
  let dioceseOpts = '<option value="">Choose a diocese</option>';
  try {
    // The three lists are independent of each other (the city and
    // diocese lists depend only on the state parameter, not on each
    // other's results), so fetch them together instead of in sequence
    // (search improvement pass, Dec 1, 2026). Output is unchanged.
    const cacheKey = st + '|' + bishopBrowseInclude;
    const cachedRows = placeRowsCache.get(cacheKey);
    const [stRows, cRows, dRows] = (cachedRows && Date.now() - cachedRows.at < 10 * 60 * 1000) ? cachedRows.rows : await Promise.all([
      pool.query(`SELECT DISTINCT state FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state IS NOT NULL AND state <> '' ORDER BY state`).then((r) => r.rows),
      st ? pool.query(`SELECT DISTINCT city FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${stCond} AND city IS NOT NULL AND city <> '' ORDER BY city LIMIT 2000`, [stParam]).then((r) => r.rows) : Promise.resolve([]),
      st ? pool.query(`SELECT DISTINCT diocese_code FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${stCond} AND diocese_code IS NOT NULL AND diocese_code <> '' ORDER BY diocese_code`, [stParam]).then((r) => r.rows) : Promise.resolve([]),
    ]);
    if (placeRowsCache.size > 80) placeRowsCache.clear();
    if (/^[A-Z]{2}$/.test(st) && !(cachedRows && Date.now() - cachedRows.at < 10 * 60 * 1000)) placeRowsCache.set(cacheKey, { at: Date.now(), rows: [stRows, cRows, dRows] }); // TTL from fetch, never extended by a hit
    stateOpts += groupedStateOptionsHtml(stRows.map((r) => r.state), st);
    cityOpts += [...cRows].sort((a, b) => String(a.city).localeCompare(String(b.city)))
      .map((r) => `<option value="${esc(r.city)}"${city && r.city.toLowerCase() === city.toLowerCase() ? ' selected' : ''}>${esc(r.city)}</option>`).join('');
    dioceseOpts += [...dRows].sort((a, b) => dioceseName(a.diocese_code).localeCompare(dioceseName(b.diocese_code)) || String(a.diocese_code).localeCompare(String(b.diocese_code)))
      .map((r) => `<option value="${esc(r.diocese_code)}"${String(r.diocese_code).toUpperCase() === String(diocese || '').toUpperCase() ? ' selected' : ''}>${esc(dioceseName(r.diocese_code))}</option>`).join('');
  } catch (e) { console.error('place options failed', e.message); }
  return { stateOpts, cityOpts, dioceseOpts };
}
function placeFiltersHtml(opts, state, city, diocese, stacked) {
  return `<div class="place-filters${stacked ? ' stacked' : ''}" data-state="${esc(state)}" data-city="${esc(city)}" data-diocese="${esc(diocese)}">
    <select id="place-state" name="state" aria-label="State">${opts.stateOpts}</select>
    <select id="place-city" name="city"${state ? '' : ' disabled'} aria-label="City">${opts.cityOpts}</select>
    <select id="place-diocese" name="diocese"${state ? '' : ' disabled'} aria-label="Diocese">${opts.dioceseOpts}</select>
  </div>`;
}

// Find by place: state, then city, then diocese. Data comes from the directory.
app.get('/api/places/states', async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT state, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state IS NOT NULL AND state <> '' GROUP BY state`);
    const byValue = new Map();
    for (const r of rows) {
      const v = isNonUsState(r.state) ? OUTSIDE_US : r.state;
      byValue.set(v, (byValue.get(v) || 0) + r.n);
    }
    res.json(sortStateValues([...byValue.keys()]).map((v) => ({ state: v, name: stateName(v), group: stateGroup(v), n: byValue.get(v) })));
  } catch (e) { res.json([]); }
});
app.get('/api/places/cities', async (req, res) => {
  const state = String(req.query.state || '').toUpperCase();
  if (!state) return res.json([]);
  const outside = state === OUTSIDE_US.toUpperCase() || isNonUsState(state);
  try {
    const { rows } = await pool.query(`SELECT city, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${outside ? 'state = ANY($1)' : 'UPPER(state)=UPPER($1)'} AND city IS NOT NULL AND city <> '' GROUP BY city ORDER BY city LIMIT 2000`, [outside ? NON_US_STATES : state]);
    res.json(rows);
  } catch (e) { res.json([]); }
});
app.get('/api/places/dioceses', async (req, res) => {
  const state = String(req.query.state || '').toUpperCase();
  if (!state) return res.json([]);
  const outside = state === OUTSIDE_US.toUpperCase() || isNonUsState(state);
  try {
    const { rows } = await pool.query(`SELECT diocese_code, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${outside ? 'state = ANY($1)' : 'UPPER(state)=UPPER($1)'} AND diocese_code IS NOT NULL AND diocese_code <> '' GROUP BY diocese_code LIMIT 2000`, [outside ? NON_US_STATES : state]);
    res.json(rows.map((r) => ({ code: r.diocese_code, name: dioceseName(r.diocese_code), n: r.n }))
      .sort((a, b) => a.name.localeCompare(b.name) || String(a.code).localeCompare(String(b.code))));
  } catch (e) { res.json([]); }
});

// Search suggestions for the search boxes (search improvement pass,
// Dec 1, 2026): while a visitor types in the browse or homepage search
// box, public/suggest.js asks here for the closest real directory
// entries, so the visitor can jump straight to a priest or a place
// instead of submitting and scanning a results page. Priests are
// matched with the same normalized, field-weighted word matching the
// browse page itself uses (city 3, parish 2, name 1), over the same
// browse-visible population (approved + ACTIVE_WHERE); places are the
// distinct cities the words match, with their listed counts. Nothing
// is suggested that is not a real directory record, and no rating is
// computed or shown here: a suggestion is a shortcut to the same
// profile or browse view the visitor could already reach. Results are
// cached briefly in memory, keyed on the normalized words, because
// the same prefixes are typed over and over; the cache holds only
// directory listings.
const suggestCache = new Map();
app.get('/api/search/suggest', async (req, res) => {
  const empty = { priests: [], otherPriests: [], places: [] };
  // Searching the exact word "owner" is how the owner reaches sign-in
  // from the search box: the suggestion list leads with it (and the
  // submitted search redirects there, see /browse), ahead of any
  // priest whose name merely contains the letters. Exact word only,
  // so "Downer" and every other real search are untouched.
  if (String(req.query.q || '').trim().toLowerCase() === 'owner') {
    return res.json({ owner: { href: '/owner/login', label: 'Owner sign-in', detail: 'Moderation and verification' }, ...empty });
  }
  const rawQuery = String(req.query.q || '').slice(0, 80).trim();
  const rawWords = rawQuery.split(/\s+/).filter(Boolean)
    .filter((t) => !/^\d{5}$/.test(t)).slice(0, 6);
  const SUGGEST_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'from']);
  const words = rawWords.map(searchNormWord).filter((w) => w.length >= 2 && !SUGGEST_STOPWORDS.has(w));
  // Place suggestions for the two query shapes the word matcher
  // cannot see (Dec 18, 2026 search-miss follow-through): a state
  // named outright ("alabama", "AL", or a state-name prefix while
  // typing) and a 5-digit ZIP. Both used to suggest nothing at all
  // even though the submitted search works, which reads as "not
  // listed" in the dropdown. Counts are the same primary population
  // the city places below use, so the number on the row is the
  // number the destination page shows.
  const zipHit = (rawQuery.match(/\b\d{5}\b/) || [])[0] || null;
  const zipArea = zipHit ? areaForZip(zipHit) : null;
  let stateHits = [];
  if (!zipHit && rawWords.length) {
    const joined = rawWords.map(searchNormWord).join(' ');
    if (rawWords.length === 1 && /^[A-Z]{2}$/.test(rawWords[0]) && STATE_NAMES[rawWords[0]]) {
      stateHits = [rawWords[0]];
    } else if (joined.length >= 3) {
      stateHits = Object.entries(STATE_NAMES)
        .filter(([, nm]) => nm.toLowerCase() === joined || nm.toLowerCase().startsWith(joined + ' ') || (joined.length >= 4 && nm.toLowerCase().startsWith(joined)))
        .map(([code]) => code).slice(0, 2);
    }
  }
  if (!words.length && !zipArea && !stateHits.length) return res.json(empty);
  const cacheKey = words.join(' ') + '|' + (zipHit || '') + '|' + stateHits.join(',');
  const hit = suggestCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 60 * 1000) return res.json(hit.payload);
  try {
    const params = [];
    const matchParts = [];
    const relParts = [];
    for (const w of words) {
      params.push(`%${searchLikeEscape(w)}%`);
      const ph = `$${params.length}`;
      const cityM = `${searchNormField('city')} ILIKE ${ph}`;
      const parishM = `${searchNormField('parish')} ILIKE ${ph}`;
      const nameM = `${searchNormField('name')} ILIKE ${ph}`;
      matchParts.push(`(${cityM} OR ${parishM} OR ${nameM})`);
      relParts.push(`(CASE WHEN ${cityM} THEN 3 WHEN ${parishM} THEN 2 WHEN ${nameM} THEN 1 ELSE 0 END)`);
    }
    // Mirror the browse page's full-name bonus: when the words are not
    // a place phrase, a priest whose name contains every word gets +6,
    // so "Michael DeMartinis" suggests DeMartinis first instead of
    // every priest at a St. Michael parish. The place-phrase test is
    // the same one browse runs. It and the city aggregate are
    // independent of the priest query, so they run alongside it; only
    // the priest query waits, because its ORDER BY uses the outcome.
    const cityParams = [];
    const cityParts = [];
    for (const w of words) {
      cityParams.push(`%${searchLikeEscape(w)}%`);
      cityParts.push(`${searchNormField('city')} ILIKE $${cityParams.length}`);
    }
    // Caught here, not only where awaited below: if the priest query
    // fails first, this promise would otherwise reject unhandled and
    // take the whole process down over a suggestion dropdown.
    const cityPromise = pool.query(
      `SELECT city, state, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND (${cityParts.join(' OR ')}) AND city IS NOT NULL AND city <> '' AND state IS NOT NULL AND state <> '' GROUP BY city, state ORDER BY n DESC, city LIMIT 3`,
      cityParams).then((r) => r.rows).catch((e) => { console.error('search suggest places failed', e.message); return []; });
    let relExpr = `(${relParts.join(' + ')})`;
    // Surname boost (Dec 6, 2026 audit): directory names are stored
    // "Surname, First", and the field weights alone let a place match
    // shut out a surname match entirely — "Smith" suggested only Fort
    // Smith priests and no priest named Smith, because every city hit
    // (3) outranked every name hit (1) inside the LIMIT 6. A word in
    // surname position (opening the stored name, comma after it)
    // outranks any single field hit.
    for (const w of words) {
      params.push(`${searchLikeEscape(w)},%`);
      relExpr += ` + (CASE WHEN ${searchNormField('name')} ILIKE $${params.length} THEN 4 ELSE 0 END)`;
    }
    if (words.length >= 2) {
      const phrase = words.join(' ');
      const phraseLike = `%${searchLikeEscape(phrase)}%`;
      const ex = await pool.query(
        `SELECT EXISTS(SELECT 1 FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND (${searchNormField('city')} ILIKE $1 OR ${searchNormField('parish')} ILIKE $1)) AS yes`,
        [phraseLike]);
      if (!ex.rows[0]?.yes) {
        const nameAll = params.slice(0, words.length).map((_, i) => `${searchNormField('name')} ILIKE $${i + 1}`).join(' AND ');
        relExpr += ` + (CASE WHEN (${nameAll}) THEN 6 ELSE 0 END)`;
      }
    }
    const priestRows = !words.length ? [] : (await pool.query(
      `SELECT id, name, parish, city, state, life_status, verification_status, vf_assignment_current, vf_source_date, vf_current_as_of, vf_evidence_basis, vf_current_label, vf_life_verified, assignment_location_type, user_added FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND (${matchParts.join(' OR ')}) ORDER BY ${relExpr} DESC, name, id LIMIT 6`,
      params)).rows;
    // Secondary group from the same name lookup browse uses: a man
    // outside the primary directory is findable here, labelled, and
    // never mixed into the primary group above.
    let otherRows = [];
    try { otherRows = (await secondaryNameLookup(rawWords, 3)).rows; }
    catch (e) { console.error('suggest secondary lookup failed', e.message); }
    const cityRows = await cityPromise;
    const placeRows = [];
    for (const code of stateHits) {
      try {
        const n = (await pool.query(
          `SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND UPPER(state) = $1`,
          [code])).rows[0].n;
        placeRows.push({ label: `${STATE_NAMES[code]} (state)`, n, href: `/browse?state=${code}` });
      } catch (e) { console.error('search suggest state place failed', e.message); }
    }
    if (zipArea) {
      try {
        const n = (await pool.query(
          `SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND city ILIKE $1 AND state = $2`,
          [searchLikeEscape(zipArea.city), zipArea.state])).rows[0].n;
        placeRows.push({ label: `${zipArea.city}, ${zipArea.state} area (ZIP ${zipHit})`, n, href: `/browse?q=${zipHit}` });
      } catch (e) { console.error('search suggest zip place failed', e.message); }
    }
    const payload = {
      priests: priestRows.map((p) => ({ id: p.id, name: displayName(p), detail: assignmentText(p) })),
      otherPriests: otherRows.map((p) => ({ id: p.id, name: displayName(p), detail: `${secondaryPopulationLabel(p)} — ${assignmentText(p)}` })),
      places: [...placeRows, ...cityRows.map((c) => ({ label: `${c.city}, ${c.state}`, n: c.n, href: `/browse?state=${encodeURIComponent(c.state)}&city=${encodeURIComponent(c.city)}` }))].slice(0, 4),
    };
    if (suggestCache.size >= 300) suggestCache.delete(suggestCache.keys().next().value);
    suggestCache.set(cacheKey, { at: Date.now(), payload });
    return res.json(payload);
  } catch (e) { console.error('search suggest failed', e.message); return res.json(empty); }
});

// Arcade page shell; the games themselves live in /arcade.js, which renders
// its own "The Arcade" heading, intro, and filters. The shell stays minimal
// so the title is not printed twice.

// ---- Parish leaderboard (arcade, optional) ----
// A player may set a home parish (kept only in their own browser). When
// one is set, a finished game's score counts toward that parish's total on
// a per-game leaderboard shared across visitors. No personal information
// is collected or stored: the parish name, city, state and the score are
// all that is kept. A player who never sets a home parish plays exactly
// as before, and scores are never submitted.
const ARCADE_GAME_IDS = ['rungun', 'stack', 'maze', 'steeple', 'dash', 'cross', 'pastor', 'defence', 'pilgrim', 'procession', 'rose', 'ember'];
// Per-game plausible maximums (arcade overhaul, Dec 6, 2026): each cap is
// roughly 2-3x a great real game in that title, derived from the game's
// own scoring rules, so no honest score is ever rejected while a forged
// one cannot convert straight into a full day's parish cap. Before this,
// the single 100,000 bound let one forged POST bank the entire 5,000
// daily allowance for a parish in games whose real ceiling is a few
// hundred points. The endless games keep the daily cap as their binding
// control; their maximums here are outer sanity bounds.
// Raised Dec 15, 2026 (games audit bug 5): the old Steeple 1,000 was
// under 20 consecutive perfect stones (~1,080 by the game's own
// math, ~1,650 at 30) and Bowl 3,000 left almost no headroom over
// the 2,458 already submitted, so the best honest run was the one
// rejected whole. Steeple 2,500 covers about 42 perfect stones;
// Bowl 5,000 is the daily parish cap itself, so one forged POST
// still cannot bank more than a day's allowance. Scores are never
// clamped: a clamped "best" would be a score nobody got.
const ARCADE_GAME_MAX = {
  rungun: 5000, stack: 50000, maze: 60000, steeple: 2500, dash: 2000,
  cross: 10000, pastor: 2500, defence: 10000, pilgrim: 2500,
  procession: 8000, rose: 15000, ember: 15000,
};
// Minimum plausible play time per game (Batch 1, Dec 8, 2026, R2-3):
// a score POST must present a signed game-session token minted when
// the game was opened, aged at least this long. Values are floors a
// real finished game clears easily (the session starts at the game's
// start screen, before play), not typical durations: quick-death
// games get 2-3 s, the 16-week/season strategy games 8-10 s. This is
// proof-of-waiting, not proof-of-play: a determined attacker can
// still mint a session, wait, and post a capped score. The per-game
// caps, 30 s rate limit, and 5,000/day parish cap bound that, and
// the board is parish bragging rights, not prizes.
const ARCADE_GAME_MIN_MS = {
  rungun: 10000, stack: 5000, maze: 5000, steeple: 2000, dash: 2000,
  cross: 5000, pastor: 10000, defence: 8000, pilgrim: 10000,
  procession: 3000, rose: 5000, ember: 5000,
};
const ARCADE_SESSION_MS = 6 * 60 * 60 * 1000;
const arcadeSessionLimiter = makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 120, message: 'Too many requests. Please try again later.' });
function parishKey(parish, city, state) {
  return [parish, city, state].map((s) => String(s || '').toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim()).join('|');
}
// Per-visitor rate limit for score submissions, stored in the
// database (audit F-07, Iteration 2; table score_rate_limits,
// migration 009): one submission per game per visitor per 30 seconds,
// and an identical repeat dropped within 60 seconds. Blunts naive
// farming; a real player finishing games a few minutes apart is never
// affected. DB-backed so it survives deploys/restarts, unlike the
// in-process Map it replaces. Keyed on the source token hash
// (server-determined IP + user agent), never the raw IP. On a database
// error the check fails open (logs and allows): the score insert that
// follows would fail the same way, so blocking here would add nothing.
// Note a check-then-write race remains: two submissions from the same
// token arriving at the same instant can both pass. The 30 s window
// and the daily cap behind it bound what that buys an attacker.
async function scoreRateCheck(token, game, score) {
  try {
    const { rows } = await pool.query(
      'SELECT last_submit, last_score FROM score_rate_limits WHERE token_hash=$1 AND game=$2',
      [token, game]);
    if (!rows.length) return { ok: true, retryAfterMs: 0 };
    return scoreRateDecision(new Date(rows[0].last_submit).getTime(), rows[0].last_score, score, Date.now());
  } catch (e) {
    console.error('score rate limit check failed', e.message);
    return { ok: true, retryAfterMs: 0 };
  }
}
async function scoreRateRecord(token, game, score) {
  try {
    await pool.query(
      `INSERT INTO score_rate_limits (token_hash, game, last_submit, last_score)
       VALUES ($1, $2, NOW(), $3)
       ON CONFLICT (token_hash, game) DO UPDATE SET last_submit=EXCLUDED.last_submit, last_score=EXCLUDED.last_score`,
      [token, game, score]);
  } catch (e) { console.error('score rate limit record failed', e.message); }
}
async function scoreRateOk(token, game, score) {
  const d = await scoreRateCheck(token, game, score);
  if (!d.ok) return false;
  await scoreRateRecord(token, game, score);
  return true;
}
// Search distinct parishes by name or city, for picking a home parish.
// Only parishes with an actively-listed priest appear.
// Multi-word queries match across parish, city and state: every word
// must appear in the parish name, the city, or the state, so
// "Saint George in Erie PA" finds St. George in Erie, PA instead of
// matching nothing (the old single LIKE across the whole string could
// never span the parish and city columns). Words use the same
// whole-word normalisation as the main search, so "Saint" and "St."
// are the same word. Rows are ranked by how many words land in the
// city or parish, then by priest count, so a small parish still shows
// when it is the match — St. George in Erie has one priest and used
// to be cut off by the old ORDER BY n DESC LIMIT 10.
app.get('/api/parishes/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q.length < 2) return res.json([]);
  try {
    const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'from']);
    const rawWords = q.trim().split(/\s+/).filter(Boolean).slice(0, 10);
    const words = rawWords.map(searchNormWord).filter((w) => w.length >= 2 && !STOPWORDS.has(w));
    if (!words.length) return res.json([]);
    const params = [];
    const matchParts = [];
    const relParts = [];
    for (const w of words) {
      params.push(`%${searchLikeEscape(w)}%`);
      const ph = `$${params.length}`;
      params.push(w);
      const sph = `$${params.length}`;
      const cityM = `${searchNormField('city')} ILIKE ${ph}`;
      const parishM = `${searchNormField('parish')} ILIKE ${ph}`;
      const stateM = `LOWER(state) = ${sph}`;
      matchParts.push(`(${cityM} OR ${parishM} OR ${stateM})`);
      relParts.push(`(CASE WHEN ${cityM} THEN 2 WHEN ${parishM} THEN 1 ELSE 0 END)`);
    }
    const { rows } = await pool.query(
      `SELECT parish, city, state, COUNT(*)::int AS n FROM priests
       WHERE status='approved' AND ${ACTIVE_WHERE}
         AND parish IS NOT NULL AND parish <> ''
         AND (${matchParts.join(' AND ')})
       GROUP BY parish, city, state
       ORDER BY (${relParts.join(' + ')}) DESC, n DESC, parish ASC
       LIMIT 40`, params);
    // The directory carries a handful of parishes under two raw
    // spellings (case variants like "St. Anthony Of Padua" / "St.
    // Anthony of Padua"). They are one parish — the leaderboard key
    // already merges them — so the picker shows one entry per parish:
    // the most common spelling, with the priest counts combined.
    const byKey = new Map();
    for (const r of rows) {
      const k = parishKey(r.parish, r.city, r.state);
      const prev = byKey.get(k);
      // First row per key wins the display spelling (rows arrive ranked
      // by relevance, then priest count); later spellings only add
      // their priests to the combined count.
      if (!prev) byKey.set(k, { parish: r.parish, city: r.city, state: r.state, n: r.n });
      else prev.n += r.n;
    }
    res.json([...byKey.values()].slice(0, 20));
  } catch (e) { res.json([]); }
});
// Top parishes for one game. ?parish=<key> also returns the caller's
// parish row with its rank, even when it sits outside the top 10. The
// response also carries the caller's own daily contribution for this
// game (contributed / cap), so the games tab can show how much of
// today's cap they have used.
app.get('/api/leaderboard/:game', async (req, res) => {
  const game = String(req.params.game || '');
  if (!ARCADE_GAME_IDS.includes(game)) return res.status(404).json({ error: 'unknown game' });
  // Caller-specific data (own parish row, daily contribution), so no-store (F-19).
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { rows } = await pool.query(
      `SELECT parish, city, state, total_score, games_played, best_score
       FROM parish_scores WHERE game=$1 ORDER BY total_score DESC, games_played ASC LIMIT 10`, [game]);
    const { rows: cRows } = await pool.query(`SELECT COUNT(*)::int AS n FROM parish_scores WHERE game=$1`, [game]);
    let yours = null;
    const key = String(req.query.parish || '').slice(0, 200);
    if (key) {
      const { rows: yRows } = await pool.query(
        `SELECT parish, city, state, total_score, games_played, best_score,
          (SELECT COUNT(*)::int + 1 FROM parish_scores WHERE game=$1
             AND (total_score > s.total_score
               OR (total_score = s.total_score AND games_played < s.games_played))) AS rank
         FROM parish_scores s WHERE game=$1 AND parish_key=$2`, [game, key]);
      if (yRows.length) yours = yRows[0];
    }
    let daily = { contributed: 0, cap: DAILY_PARISH_CAP };
    try {
      const { rows: dRows } = await pool.query(
        `SELECT contributed FROM parish_daily_contrib WHERE day=$1 AND token_hash=$2 AND game=$3`,
        [easternDateStr(), sourceTokenHash(req), game]);
      if (dRows.length) daily.contributed = Number(dRows[0].contributed);
    } catch (e) {}
    res.json({ game, top: rows, count: cRows[0].n, yours, daily });
  } catch (e) { res.json({ game, top: [], count: 0, yours: null, daily: { contributed: 0, cap: DAILY_PARISH_CAP } }); }
});
// Daily parish contribution cap: how many points one person can add to a
// parish score per game per day. 5000 is generous for real play (a great
// game is a few hundred to a few thousand points, depending on the game)
// and still stops one player farming endlessly to carry a parish alone.
// It resets every day on the Eastern date, and it is enforced server
// side here, so the browser cannot bypass it. A submission is credited
// only up to the room left for the day (partial credit), and once the
// cap is reached further submissions add nothing. The response tells
// the player how much was added, whether they are capped, and their
// daily total, so the games tab can show it.
const DAILY_PARISH_CAP = 5000;
// Mint a signed game session when a game is opened (R2-3). The score
// POST below requires this token, aged past the game's minimum play
// time and never used before. Minting is cheap and parish-free: no
// parish is bound to the session, only the game.
app.post('/api/leaderboard/session', publicCsrf, arcadeSessionLimiter, (req, res) => {
  const game = String((req.body || {}).game || '');
  if (!ARCADE_GAME_IDS.includes(game)) return res.status(400).json({ error: 'unknown game' });
  const now = Date.now();
  const token = signToken('arcade-session', { game, iat: now, exp: now + ARCADE_SESSION_MS, nonce: newNonce() });
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ ok: true, token });
});
// One finished game's score for a home parish. Score is capped per
// submission, and the rate limit above drops repeats and bursts.
app.post('/api/leaderboard/score', publicCsrf, async (req, res) => {
  const game = String(req.body.game || '');
  const parish = String(req.body.parish || '').trim().slice(0, 120);
  const city = String(req.body.city || '').trim().slice(0, 80);
  const state = String(req.body.state || '').trim().slice(0, 80);
  // The score must arrive as an actual JSON number: a string "7" used
  // to be coerced and accepted, which no honest client needs.
  if (typeof req.body.score !== 'number') {
    return res.status(400).json({ error: 'bad submission' });
  }
  const score = req.body.score;
  if (!ARCADE_GAME_IDS.includes(game) || !parish || !Number.isInteger(score) || score <= 0 || score > (ARCADE_GAME_MAX[game] || 100000)) {
    return res.status(400).json({ error: 'bad submission' });
  }
  // R2-3 session validation: signed token for this game, aged past
  // the minimum plausible play time, single-use. The nonce is NOT
  // consumed yet (Dec 15, 2026, games audit bug 7): consuming it
  // before the parish and rate checks meant a rate-limited honest
  // score (two quick games inside 30 s) could never be retried and
  // was simply lost. An already-consumed nonce is still refused
  // here; consumption happens below, once, after those checks pass
  // and before any score write, so concurrent replays still race
  // for one consume and only one can win.
  const session = verifyToken(req.body.session, 'arcade-session');
  if (!session || session.game !== game
    || !Number.isFinite(session.iat)
    || Date.now() - session.iat < (ARCADE_GAME_MIN_MS[game] || 3000)
    || typeof session.nonce !== 'string' || !session.nonce
    || consumedNonces.has(session.nonce)) {
    return res.status(400).json({ error: 'invalid session' });
  }
  // F-11 (Iteration 2): the parish must exist in the directory — exact
  // match on the parish key (normalized parish + city + state, the same
  // normalisation parishKey applies) against an actively-listed priest
  // — and the parish/city/state strings must pass the shared profanity
  // screen. The games-tab picker only offers directory parishes and
  // submits them verbatim, so exact matching does not block legitimate
  // play; a spelling variant that is not the directory spelling (e.g.
  // "Saint Patrick" for a directory "St. Patrick") IS rejected, and
  // that is intentional — the picker is the way to choose a parish.
  // Normalisation matches parishKey: lowercase, periods dropped,
  // whitespace collapsed, trimmed.
  const normPart = (s) => String(s || '').toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();
  if (containsProfanity(parish) || containsProfanity(city) || containsProfanity(state)) {
    return res.status(400).json({ error: 'bad submission' });
  }
  const normSql = (col) => `btrim(regexp_replace(lower(regexp_replace(COALESCE(${col},''), '\\.', '', 'g')), '\\s+', ' ', 'g'))`;
  try {
    const { rows: parishRows } = await pool.query(
      `SELECT 1 FROM priests WHERE status='approved' AND ${ACTIVE_WHERE}
       AND ${normSql('parish')}=$1 AND ${normSql('city')}=$2 AND ${normSql('state')}=$3 LIMIT 1`,
      [normPart(parish), normPart(city), normPart(state)]);
    if (!parishRows.length) return res.status(400).json({ error: 'unknown parish' });
  } catch (e) { return res.status(500).json({ error: 'save failed' }); }
  const rate = await scoreRateCheck(sourceTokenHash(req), game, score);
  if (!rate.ok) return res.status(429).json({ error: 'too fast', retryAfterMs: rate.retryAfterMs });
  if (!consumeNonce(session.nonce, session.exp)) return res.status(400).json({ error: 'invalid session' });
  await scoreRateRecord(sourceTokenHash(req), game, score);
  const key = parishKey(parish, city, state);
  const day = easternDateStr();
  const token = sourceTokenHash(req);
  try {
    const { rows: oldRows } = await pool.query(
      `SELECT contributed FROM parish_daily_contrib WHERE day=$1 AND token_hash=$2 AND game=$3`,
      [day, token, game]);
    const before = oldRows.length ? Number(oldRows[0].contributed) : 0;
    const added = Math.max(0, Math.min(score, DAILY_PARISH_CAP - before));
    await pool.query(
      `INSERT INTO parish_daily_contrib (day, token_hash, game, contributed)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (day, token_hash, game) DO UPDATE SET
         contributed = LEAST(parish_daily_contrib.contributed + EXCLUDED.contributed, $5),
         updated_at = NOW()`,
      [day, token, game, added, DAILY_PARISH_CAP]);
    // Dec 15, 2026 (games audit bug 6): the daily cap bounds only
    // the credited total. best_score is the score the player
    // actually got, not the credited amount, and a fully capped
    // play still counts as a game played; both used to read low.
    await pool.query(
      `INSERT INTO parish_scores (game, parish_key, parish, city, state, total_score, games_played, best_score)
       VALUES ($1,$2,$3,$4,$5,$6::bigint,1,$7::integer)
       ON CONFLICT (game, parish_key) DO UPDATE SET
         total_score = parish_scores.total_score + EXCLUDED.total_score,
         games_played = parish_scores.games_played + 1,
         best_score = GREATEST(parish_scores.best_score, EXCLUDED.best_score),
         updated_at = NOW()`, [game, key, parish, city, state, added, score]);
    res.json({ ok: true, added, capped: added < score, dailyTotal: before + added, dailyCap: DAILY_PARISH_CAP });
  } catch (e) { res.status(500).json({ error: 'save failed' }); }
});

// ---- Daily trivia leaderboard (homepage, shared) ----
// Server-scored round (Batch 1, Dec 8, 2026, P1-1). The homepage
// ships no questions or answers. POST /api/trivia/start mints an
// opaque signed round token and returns only the first question
// (answers shuffled server-side); POST /api/trivia/answer accepts an
// answer index, computes correctness and speed-decayed points on the
// server (lib/trivia.js triviaPoints, the same 500-1,000 decay as
// before), and only then reveals the correct answer and explanation.
// POST /api/trivia/next issues the following question when the player
// taps Next, so feedback-reading time never eats into the next
// question's decay. Each token is single-use (consumed nonce), so a
// submitted answer cannot be retried with a different choice, and
// the final token carries the server-computed points/correct/ms:
// POST /api/trivia/score ignores any client-claimed score fields
// entirely. One best row per (day, name), case-insensitive, as
// before; names are validated server side; the day is the round's
// Eastern date, so a round started before midnight still counts for
// its day within the 15-minute token expiry.
const TRIVIA_TOKEN_MS = 15 * 60 * 1000;
const triviaStartLimiter = makeRateLimiter({ windowMs: 60 * 60 * 1000, max: 60, message: 'Too many requests. Please try again later.' });
function triviaShuffleOrder() {
  const order = [0, 1, 2, 3];
  for (let i = order.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}
function triviaQuestionPayload(round, step, orders) {
  const q = round.questions[step];
  return { topic: q.topic, q: q.q, answers: orders[step].map((i) => q.answers[i]) };
}
// Rebuild the round a token claims and check it matches the token's
// question ids and answer orders exactly.
function triviaRoundFromToken(p) {
  if (!p || typeof p.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)) return null;
  if (!Array.isArray(p.qids) || p.qids.length !== 3) return null;
  if (!Array.isArray(p.orders) || p.orders.length !== 3) return null;
  for (const order of p.orders) {
    if (!Array.isArray(order) || order.length !== 4) return null;
    if (new Set(order).size !== 4 || order.some((v) => !Number.isInteger(v) || v < 0 || v > 3)) return null;
  }
  const round = dailyTriviaQuestions(p.date);
  if (round.questions.some((q, i) => q.id !== p.qids[i])) return null;
  return round;
}
app.post('/api/trivia/start', publicCsrf, triviaStartLimiter, (req, res) => {
  const round = dailyTriviaQuestions();
  const orders = round.questions.map(() => triviaShuffleOrder());
  const now = Date.now();
  const token = signToken('trivia-answer', {
    date: round.date, qids: round.questions.map((q) => q.id), orders,
    step: 0, points: 0, correct: 0, startedAt: now, qIssuedAt: now,
    exp: now + TRIVIA_TOKEN_MS, nonce: newNonce(),
  });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, date: round.date, index: 0, total: 3, points: 0, correct: 0, question: triviaQuestionPayload(round, 0, orders), token });
});
app.post('/api/trivia/next', publicCsrf, (req, res) => {
  const p = verifyToken((req.body || {}).token, 'trivia-next');
  const round = triviaRoundFromToken(p);
  if (!p || !round || !Number.isInteger(p.step) || p.step < 1 || p.step > 2
    || !consumeNonce(p.nonce, p.exp)) {
    return res.status(400).json({ error: 'bad submission' });
  }
  const now = Date.now();
  const token = signToken('trivia-answer', {
    date: p.date, qids: p.qids, orders: p.orders, step: p.step,
    points: p.points, correct: p.correct, startedAt: p.startedAt, qIssuedAt: now,
    exp: now + TRIVIA_TOKEN_MS, nonce: newNonce(),
  });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, index: p.step, total: 3, points: p.points, correct: p.correct, question: triviaQuestionPayload(round, p.step, p.orders), token });
});
app.post('/api/trivia/answer', publicCsrf, (req, res) => {
  const p = verifyToken((req.body || {}).token, 'trivia-answer');
  const answerIndex = (req.body || {}).answerIndex;
  const round = triviaRoundFromToken(p);
  if (!p || !round || !Number.isInteger(p.step) || p.step < 0 || p.step > 2
    || !Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex > 3
    || !Number.isFinite(p.qIssuedAt) || !Number.isFinite(p.startedAt)
    || !consumeNonce(p.nonce, p.exp)) {
    return res.status(400).json({ error: 'bad submission' });
  }
  const now = Date.now();
  const q = round.questions[p.step];
  const right = p.orders[p.step][answerIndex] === q.correct;
  const earned = triviaPoints(right, now - p.qIssuedAt);
  const points = p.points + earned;
  const correct = p.correct + (right ? 1 : 0);
  const out = {
    ok: true, index: p.step, total: 3, right, earned, points, correct,
    correctIndex: p.orders[p.step].indexOf(q.correct), why: q.why,
  };
  if (p.step < 2) {
    out.nextToken = signToken('trivia-next', {
      date: p.date, qids: p.qids, orders: p.orders, step: p.step + 1,
      points, correct, startedAt: p.startedAt,
      exp: now + TRIVIA_TOKEN_MS, nonce: newNonce(),
    });
  } else {
    out.ms = now - p.startedAt;
    out.finalToken = signToken('trivia-final', {
      date: p.date, points, correct, ms: out.ms,
      exp: now + TRIVIA_TOKEN_MS, nonce: newNonce(),
    });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json(out);
});
app.post('/api/trivia/score', publicCsrf, async (req, res) => {
  // Only the server-issued final token counts. Any points/correct/ms
  // fields in the request body are ignored, so a forged claim (for
  // example 3,000 points without playing) has nothing to attach to.
  const p = verifyToken((req.body || {}).token, 'trivia-final');
  if (!p || typeof p.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)
    || !Number.isInteger(p.points) || p.points < 0 || p.points > 3000
    || !Number.isInteger(p.correct) || p.correct < 0 || p.correct > 3
    || !Number.isFinite(p.ms) || p.ms < 0) {
    return res.status(400).json({ error: 'bad submission' });
  }
  const { points, correct, ms } = p;
  // Same total-time bound as before server scoring: ms spans round
  // start to the final answer including feedback dwell, so 120 s
  // rejects absurd rounds without rejecting genuine slow readers.
  if (ms > 120000) return res.status(400).json({ error: 'too slow' });
  const checked = cleanTriviaName(req.body.name);
  // Auto-published display name (edge pass 2): profanity alone was
  // not enough -- 20 chars can name a priest plus a label. Any
  // screening signal, a digit run, or a domain shape refuses it.
  if (checked.ok && ((screenBody(checked.name).signalCodes || []).length
    || /\d{7,}/.test(checked.name)
    || /(?:[a-z0-9-]+\.)+(?:com|org|net|io|co|me|info|biz|xyz|site|online|church|us|gov|edu)\b/i.test(checked.name)
    || /\bwww\./i.test(checked.name))) checked.ok = false;
  if (!checked.ok) {
    // Token deliberately not consumed: the player may retry with a
    // different name, exactly as before.
    return res.status(400).json({ error: 'bad name', message: 'Please choose a different name for the leaderboard.' });
  }
  const name = checked.name;
  if (!consumeNonce(p.nonce, p.exp)) return res.status(400).json({ error: 'bad submission' });
  if (!(await scoreRateOk(sourceTokenHash(req), 'trivia', points))) return res.status(429).json({ error: 'too fast' });
  const day = p.date;
  try {
    await pool.query(
      `INSERT INTO trivia_daily_scores (day, name, points, correct, ms)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (day, lower(name)) DO UPDATE SET
         points = GREATEST(trivia_daily_scores.points, EXCLUDED.points),
         correct = CASE WHEN EXCLUDED.points > trivia_daily_scores.points THEN EXCLUDED.correct ELSE trivia_daily_scores.correct END,
         ms = CASE WHEN EXCLUDED.points > trivia_daily_scores.points THEN EXCLUDED.ms
                   WHEN EXCLUDED.points = trivia_daily_scores.points THEN LEAST(trivia_daily_scores.ms, EXCLUDED.ms)
                   ELSE trivia_daily_scores.ms END,
         name = EXCLUDED.name,
         updated_at = NOW()`,
      [day, name, points, correct, Math.round(ms)]);
    const { rows: top } = await pool.query(
      `SELECT name, points, correct, ms FROM trivia_daily_scores WHERE day=$1 ORDER BY points DESC, ms ASC LIMIT 5`,
      [day]);
    const { rows: rk } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM trivia_daily_scores WHERE day=$1 AND (points > $2 OR (points = $2 AND ms < $3))`,
      [day, points, Math.round(ms)]);
    const rank = rk[0].n + 1;
    const best = top[0] || { name, points, correct, ms: Math.round(ms) };
    res.json({ ok: true, best: { name: best.name, points: best.points, correct: best.correct, ms: best.ms, score: best.correct }, isNewBest: rank === 1 && points > 0, rank, top: top.map((r) => ({ name: r.name, points: r.points, correct: r.correct, ms: r.ms })) });
  } catch (e) { res.status(500).json({ error: 'save failed' }); }
});

app.get('/games', async (req, res) => {
  // This page is just the games (Dec 1, 2026): the scored daily trivia
  // round moved back to the homepage at the owner's direction, because
  // it sat in the way of the arcade here.
  // The closing section is the games-to-directory cross link (growth
  // pass B, Dec 2, 2026): this page previously gave a games visitor
  // no path into the directory beyond the nav, even though games
  // traffic is a researched acquisition channel. It is server
  // rendered, so crawlers see the links too.
  res.send(page('Games', `
  <div class="section-head">
  <h1>Games</h1>
  <p class="lede">Twelve games for the Twelve Apostles, made for the pews.</p>
  </div>
  <section class="home-section">
  <div id="arcade-root"><p class="small">Loading games&hellip;</p><div class="skeleton skeleton-120"></div><div class="skeleton skeleton-120"></div></div>
  <noscript><p class="notice">The arcade needs JavaScript enabled to play. Turn JavaScript on and reload the page.</p></noscript>
  <script src="/arcade.js?v=${ARCADE_VERSION}"></script>
  <script${cspNonceAttr()}>(function () {
    // If the games shelf never renders (script blocked or failed), say so
    // and offer a retry instead of leaving "Loading games…" up forever.
    setTimeout(function () {
      var root = document.getElementById('arcade-root');
      if (!root || root.querySelector('.arcade-shelf, .game-stage, .pastor-wrap, .pilgrim-wrap')) return;
      root.innerHTML = '<p class="notice">The games did not load. Check your connection and try again.</p><p><button type="button" id="games-retry">Try again</button></p>';
      var rb = document.getElementById('games-retry');
      if (rb) rb.addEventListener('click', function () { location.reload(); });
    }, 6000);
  })();</script>
  </section>
  <section class="home-section">
  <div class="section-head">
  <h2>Find your own priest</h2>
  <p class="lede">The games are the warm-up act; the directory is the point. Current US parish priests can be rated by the people in their pews, on pace of Mass, homily, and warmth. Find your parish priest, see what his parishioners say, and share your own honest experience.</p>
  <p><a class="btn btn--gold btn-pill" href="/browse">Find your priest</a> <a class="tap-link" href="/how">How ratings work</a></p>
  </div>
  </section>`, '', { canonical: '/games', description: 'The RateMyFather arcade: twelve games for the Twelve Apostles, with a leaderboard for every game.' }));
});

// Saved priests: the list lives in the visitor's own browser (localStorage),
// so this page is a shell that public/saved.js fills in. No account,
// nothing leaves the browser.
app.get('/saved', (req, res) => res.send(page('Saved priests', `
    <div class="section-head">
    <h1>Saved priests</h1>
    <p class="lede">Priests you saved while browsing. Saved only in this browser, on this device. No account, nothing leaves your browser.</p>
    </div>
    <div id="saved-root"><p>Loading your saved priests&hellip;</p><div class="skeleton skeleton-96"></div><div class="skeleton skeleton-96"></div></div>
    <noscript><p class="notice">Saved priests live in this browser, so this page needs JavaScript to show them.</p></noscript>`, '', { canonical: '/saved', noindex: true, description: 'Your saved priests on RateMyFather, stored only in this browser.' })));

// Batch lookup for saved priests: full rows (with review stats) for ids
// stored in the visitor's own browser. Public directory data only; no auth,
// no writes.
app.get('/api/priests/batch', async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map((s) => Number(s.trim()))
    .filter((n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647);
  const unique = [...new Set(ids)].slice(0, 50);
  if (!unique.length) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.parish, p.city, p.state, p.diocese_code, p.ordination_year, p.user_added, p.life_status, p.verification_status, p.vf_assignment_current, p.vf_source_date, p.vf_current_as_of, p.vf_evidence_basis, p.vf_current_label, p.vf_life_verified, p.assignment_location_type,
              COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability,
              COUNT(r.id) FILTER (WHERE r.church_beauty IS NOT NULL)::int AS church_n,
              AVG(r.church_beauty) AS church_avg
       FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
       WHERE p.status='approved' AND COALESCE(p.life_status,'') NOT IN ('deceased','removed','opted_out','laicized') AND p.id = ANY($1) GROUP BY p.id ORDER BY array_position($1, p.id)`, [unique]);
    // assignment + verified are computed server-side so the saved page
    // renders exactly what the rest of the site renders (it used to
    // hardcode "Listed at" for every priest).
    res.json(rows.map((r) => ({ ...r, name: displayName(r), diocese_name: r.diocese_code ? dioceseName(r.diocese_code) : null, assignment: assignmentText(r), verified: isVerifiedCurrent(r), canReview: canReview(r) })));
  } catch (e) { console.error('batch priests failed', e.message); res.status(500).json([]); }
});

// Search and browse list only priests who may currently be serving.
// life_status comes from the Nov 8, 2026 verification sweep; the parish
// label is the 2017 directory's own status word. A priest is excluded when
// the sweep found him deceased, retired, laicized, removed, suspended, on
// leave, or a bishop, or when the 2017 listing itself labels the parish
// Retired, Laicized, Suspended, or Leave of Absence. A sweep-confirmed
// active priest is always listed, even if the 2017 parish label says
// Retired. Priests the sweep could not verify (life_status NULL) stay
// listed as 2017 listings.
// Bishop browse is an owner site choice (Dec 8, 2026): the persisted
// app_settings value 'bishop_browse' = 'include' admits bishops to
// browse/search; anything else keeps the long-standing exclusion.
// Default is unchanged (bishops out) until the owner flips it on
// /owner. The WHERE fragments are rebuilt when the setting changes
// and refreshed from the database once a minute.
let bishopBrowseInclude = false;
let INACTIVE_LIFE = `'deceased','retired','laicized','removed','opted_out','suspended','on_leave','bishop'`;
let ACTIVE_WHERE = '';
let ACTIVE_WHERE_P = '';
function rebuildActiveWhere() {
  INACTIVE_LIFE = bishopBrowseInclude
    ? `'deceased','retired','laicized','removed','opted_out','suspended','on_leave'`
    : `'deceased','retired','laicized','removed','opted_out','suspended','on_leave','bishop'`;
  ACTIVE_WHERE = `(COALESCE(life_status,'') NOT IN (${INACTIVE_LIFE}) AND ((parish IS DISTINCT FROM 'Retired' AND parish IS DISTINCT FROM 'Laicized' AND parish IS DISTINCT FROM 'Suspended' AND parish IS DISTINCT FROM 'Leave of Absence') OR life_status = 'active'))`;
  ACTIVE_WHERE_P = `(COALESCE(p.life_status,'') NOT IN (${INACTIVE_LIFE}) AND ((p.parish IS DISTINCT FROM 'Retired' AND p.parish IS DISTINCT FROM 'Laicized' AND p.parish IS DISTINCT FROM 'Suspended' AND p.parish IS DISTINCT FROM 'Leave of Absence') OR p.life_status = 'active'))`;
}
rebuildActiveWhere();
async function refreshSiteChoices() {
  try {
    const { rows } = await pool.query(`SELECT key, value FROM app_settings WHERE key IN ('bishop_browse','auto_verify_mode')`);
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const inc = map.bishop_browse === 'include';
    if (inc !== bishopBrowseInclude) { bishopBrowseInclude = inc; rebuildActiveWhere(); }
    if (map.auto_verify_mode) autoVerifyModeSetting = map.auto_verify_mode;
  } catch (e) { /* settings table may not exist before first migration */ }
}
// Automatic checker mode is likewise an owner site choice persisted
// in app_settings ('auto_verify_mode': off|research|apply). Until
// the owner sets it on /owner, the AUTO_VERIFY env flag decides,
// exactly as before (absent = off). The owner switch never turns
// itself on; only his click writes the setting.
let autoVerifyModeSetting = null;
function effectiveAutoVerifyMode() {
  if (autoVerifyModeSetting === 'apply' || autoVerifyModeSetting === 'research' || autoVerifyModeSetting === 'off') return autoVerifyModeSetting;
  return process.env.AUTO_VERIFY === 'on' ? 'apply' : (process.env.AUTO_VERIFY === 'research' ? 'research' : 'off');
}
const INACTIVE_LIFE_SET = new Set(['deceased', 'retired', 'laicized', 'removed', 'opted_out', 'suspended', 'on_leave', 'bishop']);
// THE ratability predicate (Dec 15, 2026): profile, cards, saved,
// meta, review GET and review POST all read this one function, so a
// form can never be offered where the submit 404s. Retired ratings
// closed Dec 16, 2026 with the current-US-parish separation (deceased
// were already closed); existing reviews stay visible, and unverified
// men stay ratable, labelled. Directory-section ratability is an
// owner decision, not changed here.
function canReview(p) {
  return !!p && !INACTIVE_LIFE_SET.has(p.life_status);
}
const FILTERS = { quick: 'pace', homily: 'homily', lovable: 'likability' };
// Multi-word search helpers. A query like "Erie Saint George" is split into
// words; each word is matched against name, parish, or city, and rows are
// ranked by how many words they match, so a row matching all words outranks
// a row matching only one. "Saint" and "St." are the same word: the field is
// normalised so a whole-word St. or St becomes Saint, and the search word is
// normalised the same way, so "Saint George" finds "St. George" and vice versa.
// Normalize the standard US place-name abbreviations so "Mt Calvary",
// "Ft Wayne", and "Ste Anne" match "Mount Calvary", "Fort Wayne", and
// "St. Anne" exactly like the full forms do. Both the query words and the
// stored columns are normalized the same way, so the phrase place gate and
// the field-weighted matching treat abbreviations and full forms
// identically. Whole words only, so names like Stephen, Clifton, or
// Stevens are untouched. Dotted forms are replaced before bare forms:
// a trailing word boundary after an optional period does not match when
// the period is followed by a space, so a single optional-period pattern
// would leave the period behind ("St. Paul" -> "Saint. Paul") and the
// phrase gate would then miss every row stored in abbreviated form.
function searchNormField(col) {
  const subs = [
    ['\\ySt\\.', 'Saint'],
    ['\\ySte\\.', 'Saint'],
    ['\\ySt\\y', 'Saint'],
    ['\\ySte\\y', 'Saint'],
    ['\\ySainte\\y', 'Saint'],
    ['\\yMt\\.', 'Mount'],
    ['\\yMt\\y', 'Mount'],
    ['\\yFt\\.', 'Fort'],
    ['\\yFt\\y', 'Fort'],
  ];
  let expr = col;
  for (const [pat, rep] of subs) expr = `regexp_replace(${expr}, '${pat}', '${rep}', 'gi')`;
  return expr;
}
function searchNormWord(w) {
  // Periods and commas are typed separators, not word characters:
  // "St. Paul" loses its period (the field side expands the dotted
  // abbreviation), and "Manhattan, KS" / "White, Paul" lose the comma
  // that separates the parts. A comma left in the word made the
  // pattern "manhattan," match nothing at all — the city field holds
  // no comma — so the natural City, ST form returned zero results
  // while the same query without the comma worked (perfection pass,
  // Dec 5, 2026; the miss log's "Manhattan, ks" is the case in point).
  const t = w.replace(/[.,]/g, '').toLowerCase();
  if (t === 'st' || t === 'ste' || t === 'sainte') return 'saint';
  if (t === 'mt') return 'mount';
  if (t === 'ft') return 'fort';
  return t;
}
function searchLikeEscape(s) {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}
function searchRegexEscape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
// Qualify bare priest column names for the FILTERS join (p.name, p.parish...).
function qualifyPriestFragment(w) {
  return w
    .replace(/\blife_status\b/g, 'p.life_status')
    .replace(/\bstatus\b/g, 'p.status').replace(/\bstate\b/g, 'p.state')
    .replace(/\bname\b/g, 'p.name').replace(/\bparish\b/g, 'p.parish')
    .replace(/\bcity\b/g, 'p.city').replace(/\bdiocese_code\b/g, 'p.diocese_code')
    .replace(/\buser_added\b/g, 'p.user_added')
    .replace(/\bzip\b/g, 'p.zip');
}
const FILTER_LABELS = { quick: 'Pace of Mass (speed only)', homily: 'Homily averages', lovable: 'Warmest welcome' };
// Secondary name lookup (Dec 16, 2026): the guarantee that a man
// outside the current US parish directory is still findable by name.
// Its OWN SQL and params, name field only. It inherits nothing from
// the browse main list: not the browse-visible population, not an
// explicit state/city/diocese/region, not the relevance floor, the
// place-phrase or city gates, dominant-city or ZIP restriction, the
// too-general dead end, and not rated/kind/category conditions. Those
// decide what the main list is, not whether a man exists.
// Population: approved, not removed/opted-out/laicized, not primary
// (unverified, stale, moved, user-added, non-parish, non-US, missing
// state, retired, deceased, bishop, suspended, on leave). Matching is
// scored, never all-words-AND, so an extra place word ("John Smith
// Erie") costs nothing: qualify on two whole-word name tokens, any
// exact surname, or a lone 3+ letter name substring. Two-letter
// tokens are exact-surname only. A role word ranks bishops first
// rather than hard-filtering on a possibly stale life status. Known
// trade-off, accepted: a place query can surface a few men who share
// the place's name, capped and labelled below the primary list.
function secondaryNameLookupQuery(rawWords, limit) {
  const stop = new Set(['the', 'and', 'for', 'with', 'from']);
  const input = Array.isArray(rawWords) ? rawWords : String(rawWords || '').trim().split(/\s+/).filter(Boolean);
  const tokens = [...new Set(input.map(searchNormWord).filter((w) => w.length >= 2 && !stop.has(w)))].slice(0, 10);
  if (!tokens.length) return null;
  const params = [];
  const whole = [];
  const surnames = [];
  let singleSubstring = '';
  for (const w of tokens) {
    params.push(`%${searchLikeEscape(w)}%`);
    const likePh = `$${params.length}`;
    const surname = browseSurnameSql(likePh);
    surnames.push(surname);
    if (w.length === 2) { whole.push(surname); continue; }
    params.push(`\\y${searchRegexEscape(w)}\\y`);
    whole.push(`(${searchNormField('name')} ~* $${params.length})`);
    if (tokens.length === 1) singleSubstring = `(${searchNormField('name')} ILIKE ${likePh})`;
  }
  const matched = `(${whole.map((e) => `(CASE WHEN ${e} THEN 1 ELSE 0 END)`).join(' + ')})`;
  const surnameAny = `(${surnames.join(' OR ')})`;
  const qualify = `(${matched} >= 2 OR ${surnameAny}${singleSubstring ? ` OR ${singleSubstring}` : ''})`;
  const where = `status='approved' AND COALESCE(life_status,'') NOT IN (${GONE_LIFE_SQL}) AND NOT (${CURRENT_US_PARISH_SQL}) AND ${qualify}`;
  const bishopBoost = tokens.some((w) => ['bishop', 'archbishop', 'eparch'].includes(w))
    ? `(CASE WHEN life_status = 'bishop' THEN 1 ELSE 0 END) DESC, ` : '';
  const lim = Math.max(1, Math.min(25, parseInt(limit, 10) || 10));
  return {
    tokens, params,
    sql: `SELECT * FROM priests WHERE ${where} ORDER BY ${matched} DESC, ${bishopBoost}(CASE WHEN ${surnameAny} THEN 1 ELSE 0 END) DESC, name, id LIMIT ${lim}`,
    countSql: `SELECT COUNT(*)::int AS n FROM priests WHERE ${where}`,
  };
}
async function secondaryNameLookup(rawWords, limit) {
  const q = secondaryNameLookupQuery(rawWords, limit);
  if (!q) return { rows: [], total: 0 };
  const [rows, total] = await Promise.all([
    pool.query(q.sql, q.params).then((r) => r.rows),
    pool.query(q.countSql, q.params).then((r) => r.rows[0].n),
  ]);
  return { rows, total };
}

// /search is the address a visitor guesses for the search box; the
// search itself lives at /browse. Keep the query, land on the real
// page (so /search?q=owner reaches sign-in like every other route).
app.get('/search', (req, res) => {
  const qs = new URLSearchParams();
  if (req.query.q) qs.set('q', String(req.query.q));
  res.redirect(302, '/browse' + (qs.toString() ? `?${qs.toString()}` : ''));
});
app.get('/browse', async (req, res) => {
  const { q = '', city = '', diocese: rawDiocese = '', region = '', zip: legacyZip = '', filter: rawFilter = '' } = req.query;
  // A bare search for the exact word "owner" goes straight to owner
  // sign-in: that is the first page the search shows, before any
  // directory query runs. Only the bare word with no place or
  // category filter beside it, so a filtered directory search that
  // happens to carry the word still searches the directory.
  if (String(q).trim().toLowerCase() === 'owner' && !city && !rawDiocese && !region && !legacyZip && !rawFilter && !req.query.state) {
    return res.redirect(302, '/owner/login');
  }
  // Query enums are allowlisted once at the boundary: an unknown
  // filter is no filter, never HTML in a canonical or "undefined".
  const filter = Object.prototype.hasOwnProperty.call(FILTERS, rawFilter) ? rawFilter : '';
  const diocese = canonicalDioceseCode(rawDiocese);
  // state is a let, not part of the destructure: a state named in the
  // search box itself ("Erie Pennsylvania") is folded into it below.
  let state = String(req.query.state || '');
  // Optional visitor-chosen ordering for the plain directory list. The
  // category filters keep their own ranking and ignore this. Unknown
  // values fall back to the default (best matches with a query, else
  // name order), exactly as before sorting existed.
  const SORTS = ['top', 'most', 'recent', 'name'];
  const sort = SORTS.includes(String(req.query.sort || '')) ? String(req.query.sort) : '';
  // Pagination: 50 priests a page. A page past the end redirects to the
  // last page instead of showing an empty list.
  const PAGE_SIZE = 50;
  const pageReq = parseInt(req.query.page, 10);
  const pageNum = Number.isFinite(pageReq) && pageReq > 0 ? pageReq : 1;
  const offset = (pageNum - 1) * PAGE_SIZE;
  const where = [`status='approved'`, ACTIVE_WHERE];
  const params = [];
  let note = '';
  // Unified search: a 5-digit number typed anywhere in the single box
  // (alone or beside words) is pulled out and resolved to its metro
  // area behind the scenes; the remaining words match name, parish, or
  // city as before. A legacy ?zip= parameter is folded in the same
  // way, so old links keep working. The ZIP and the word list are
  // computed here, before the place filters are pushed, because the
  // state detection below reads and rewrites the word list.
  const zipMatch = q.match(/\b\d{5}\b/);
  const zip = zipMatch ? zipMatch[0] : legacyZip;
  let rawWords = q.trim().split(/\s+/).filter(Boolean).filter((t) => !/^\d{5}$/.test(t)).slice(0, 10);
  // Captured before state stripping mutates rawWords: the secondary
  // name lookup below searches the name as typed, place words included.
  const secondaryRawWords = [...rawWords];
  // Operator audit (Dec 17, 2026): the secondary name section is
  // independent of the primary search construction and results, so
  // start it now and collect it below. Same query, same population,
  // same failure fallback; it simply overlaps the primary work
  // instead of adding its latency after it.
  const secondaryPromise = q && secondaryRawWords.length
    ? secondaryNameLookup(secondaryRawWords, 10).catch((e) => {
      console.error('secondary name lookup failed', e.message);
      return { rows: [], total: 0 };
    })
    : Promise.resolve({ rows: [], total: 0 });
  // A state named in the search box ("Erie Pennsylvania", "Springfield
  // Illinois", or just "Pennsylvania") is a place filter, not a name
  // word: the word matcher only looks at name, parish, and city, so a
  // state name used to match almost nothing. Detect a state name (or
  // an unambiguous trailing state code) at the END of the query, strip
  // it from the words, and apply it as the state filter — unless the
  // visitor already picked a state explicitly. Mirrors the chatbot's
  // state handling, including its ambiguous-code exclusions.
  if (!state && rawWords.length) {
    const lowerRaw = rawWords.map((w) => w.toLowerCase().replace(/[^a-z]/g, ''));
    const stateEntries = Object.entries(STATE_NAMES)
      .sort((x, y) => (y[1].split(' ').length - x[1].split(' ').length) || (y[1].length - x[1].length));
    for (const [code, nm] of stateEntries) {
      const parts = nm.toLowerCase().split(' ');
      if (parts.length <= lowerRaw.length && parts.every((p, i) => lowerRaw[lowerRaw.length - parts.length + i] === p)) {
        state = code;
        rawWords = rawWords.slice(0, rawWords.length - parts.length);
        break;
      }
    }
    if (!state && rawWords.length >= 2) {
      const last = rawWords[rawWords.length - 1].toUpperCase().replace(/[^A-Z]/g, '');
      if (last.length === 2 && STATE_NAMES[last] && !['IN', 'OR', 'ME', 'AM', 'AS', 'AT', 'HI', 'OK', 'ID'].includes(last)) {
        state = last;
        rawWords = rawWords.slice(0, rawWords.length - 1);
      }
    }
    // A bare state code typed in capitals ("AL", "MN") is the state,
    // not a two-letter surname: it used to return the one priest whose
    // surname starts with those letters. Capitals only, so a lowercase
    // name search ("al") keeps its surname behaviour, and the same
    // ambiguous-code exclusions as the trailing-code rule apply. The
    // secondary name lookup above still runs on the typed word, so a
    // man actually named Al remains findable in the labelled section.
    if (!state && rawWords.length === 1 && /^[A-Z]{2}$/.test(rawWords[0])
      && STATE_NAMES[rawWords[0]] && !['IN', 'OR', 'ME', 'AM', 'AS', 'AT', 'HI', 'OK', 'ID'].includes(rawWords[0])) {
      state = rawWords[0];
      rawWords = [];
    }
  }
  // Filler words a visitor naturally types around the real query
  // ("priests in Alabama", "Father Smith", "Catholic priests near
  // Erie") are not name, parish, or city words: left in, "priests in
  // Alabama" matched nobody at all, because no field contains the
  // word "priests" and the state filter then had nothing to show.
  // Strip them before the word matching and place-phrase logic, but
  // only when something searchable remains (a word, a state, or a
  // ZIP), so a bare "church" or "father" keeps its old behaviour
  // instead of silently becoming the whole directory.
  {
    const FILLER = new Set(['priest', 'priests', 'father', 'fathers', 'fr', 'reverend', 'rev',
      'catholic', 'church', 'parish', 'parishes', 'mass', 'masses',
      'in', 'near', 'at', 'a', 'an', 'the']);
    const kept = rawWords.filter((w) => !FILLER.has(searchNormWord(w)));
    if (kept.length !== rawWords.length && (kept.length || state || /^\d{5}$/.test(zip))) {
      rawWords = kept;
    }
  }
  if (state) {
    if (state.toLowerCase() === OUTSIDE_US || isNonUsState(state)) { params.push(NON_US_STATES); where.push(`state = ANY($${params.length})`); }
    else { params.push(state); where.push(`UPPER(state) = UPPER($${params.length})`); }
  }
  if (city) { params.push(searchLikeEscape(city)); where.push(`city ILIKE $${params.length}`); }
  if (diocese) { params.push(diocese); where.push(`UPPER(diocese_code) = UPPER($${params.length})`); }
  if (region) {
    const states = REGIONS[region];
    if (states) { params.push(states); where.push(`state = ANY($${params.length})`); }
    else if (region === 'Other listings') {
      const all = Object.values(REGIONS).flat();
      params.push(all); where.push(`(state IS NULL OR NOT (state = ANY($${params.length})))`); // SQL NULL is not false
    } else {
      // An unknown region used to be silently ignored, which returned the
      // whole directory with no explanation. Say so and show nothing.
      note = `<p class="notice">We do not have a region called &ldquo;${esc(region)}&rdquo;. Try Northeast, Midwest, South, West, or Other listings.</p>`;
      where.push('false');
    }
  }
  // Find by place options depend only on the place parameters, which
  // are final at this point (a state named in the search box was folded
  // into `state` above). Start them now so their queries run alongside
  // the search processing below instead of after it; the panel renders
  // much later (search improvement pass, Dec 1, 2026). placeOptions
  // catches its own errors, so this promise never rejects unhandled.
  const placeOptsPromise = placeOptions(state, city, diocese);
  // Multi-word search: each word is matched against name, parish, or city.
  // A row matching any word is returned; rows matching more words rank first
  // (see the relevance score below). "Erie Saint George" therefore finds the
  // St. George priests in Erie, even though "Erie" is the city and
  // "St. George" is the parish, in different fields.
  // Words shorter than 3 letters, and a few filler words, are dropped before
  // matching: as substrings they match nearly everything ("no" alone matched
  // 3,323 priests, "of" 9,217), so a nonsense query like "Zzqx No Such"
  // returned thousands of results. "St" still works because it normalizes
  // to "saint" first; real place phrases ("El Paso", "De La Salle") still
  // work because the remaining word carries them.
  const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'from']);
  let words = rawWords.map(searchNormWord).filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  // Anti-noise floors need name-aware exceptions: Li/Wu/Ng are real
  // surnames. A lone two-letter word matches the surname exactly,
  // never as a substring flood.
  const shortSurname = !words.length && rawWords.length === 1 && /^[a-z]{2}$/.test(searchNormWord(rawWords[0]))
    ? searchNormWord(rawWords[0]) : null;
  if (shortSurname) words = [shortSurname];
  let relevance = null;
  if (words.length) {
    const matchParts = [];
    const relParts = [];
    const wordPhs = [];
    for (const w of words) {
      params.push(`%${searchLikeEscape(w)}%`);
      const ph = `$${params.length}`;
      wordPhs.push(ph);
      // Field-weighted match: a word in the city outranks the same word in
      // the parish, which outranks it in the name. A place query ("San
      // Diego") therefore surfaces place matches instead of priests who
      // merely share a name ("Diego"), and a parish query ("St. Michael")
      // surfaces that parish instead of priests named Michael elsewhere.
      const cityM = `${searchNormField('city')} ILIKE ${ph}`;
      const parishM = `${searchNormField('parish')} ILIKE ${ph}`;
      const nameM = `${searchNormField('name')} ILIKE ${ph}`;
      if (shortSurname) {
        // Derived from ph, no extra parameters: see browseSurnameSql.
        const sm = browseSurnameSql(ph);
        matchParts.push(sm); relParts.push(`(CASE WHEN ${sm} THEN 8 ELSE 0 END)`);
      } else {
        matchParts.push(`(${cityM} OR ${parishM} OR ${nameM})`);
        relParts.push(`(CASE WHEN ${cityM} THEN 3 WHEN ${parishM} THEN 2 WHEN ${nameM} THEN 1 ELSE 0 END)`);
        // A lone exact surname outranks place substrings (Smith the
        // man before Fort Smith). Single-word only, so multi-word
        // parish/place queries keep their field weighting.
        if (words.length === 1) {
          // Relevance only, so it must reuse the WHERE parameter:
          // its own parameters broke count and name/top sorts.
          relParts.push(`(CASE WHEN ${browseSurnameSql(ph)} THEN 8 ELSE 0 END)`);
        }
      }
    }
    // A role word is a role, not a place: "Bishop" / "Bishop Dolan"
    // must reach bishop rows even though no field spells the word.
    const roleWord = words.some((w) => ['bishop', 'archbishop', 'eparch'].includes(w));
    where.push(roleWord ? `((${matchParts.join(' OR ')}) OR life_status = 'bishop')` : `(${matchParts.join(' OR ')})`);
    relevance = `(${relParts.join(' + ')})`;
    if (roleWord) relevance += ` + (CASE WHEN life_status = 'bishop' THEN 12 ELSE 0 END)`;
    // Relevance floor for multi-word searches (Workstream 1.3): the OR
    // matching above has no floor, so a nonsense query whose words only
    // occur mid-word inside longer words ("Zzqx No Such" — "such" sits
    // inside Bandsuch, Osuch, Sucharski) was presented as a counted
    // result set. A word-start floor is not enough (Sucharski passes
    // it), so the floor is whole-word effectiveness: if NO search word
    // occurs as a whole word in any visible name, parish, or city, the
    // query matches nobody and the page renders its honest zero state
    // with the did-you-mean path below, exactly as the chatbot already
    // answers the same input. Genuine multi-word searches always have
    // at least one whole-word hit (a surname, a parish word, a city),
    // so their results are untouched; single-word searches keep their
    // substring behaviour, which is what makes a misspelling like
    // "Demartinos" findable. When the floor trips, the phrase gates and
    // place resolution below are skipped: there is no place in a query
    // that matches nothing.
    let searchDead = false;
    if (words.length >= 2) {
      // Each word check is independent. Run them together, preserving
      // the old semantics exactly: any whole-word hit or any query
      // failure leaves the search alive; only all-miss is dead.
      const checks = await Promise.allSettled(words.map((w) => pool.query(
        `SELECT EXISTS(SELECT 1 FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND (${searchNormField('name')} ~* $1 OR ${searchNormField('parish')} ~* $1 OR ${searchNormField('city')} ~* $1)) AS yes`,
        [`\\y${searchRegexEscape(w)}\\y`])));
      const failed = checks.find((c) => c.status === 'rejected');
      if (failed) console.error('search relevance floor failed', failed.reason.message);
      searchDead = !failed && !checks.some((c) => c.status === 'fulfilled' && c.value.rows[0]?.yes);
      if (searchDead) where.push('false');
    }
    // The place phrase this query resolved to, if any: the full phrase
    // when the whole query is a place, a subsequence when a place hides
    // inside a longer query, or the single word when it names a city.
    // Used by place resolution below.
    let placePhrase = null;
    let placeRaw = null;
    if (rawWords.length >= 2 && !searchDead) {
      // A multi-word query that matches a city or parish as a phrase is a
      // place query, not a name query: restrict to rows matching the phrase
      // in city or parish, so priests who merely share a word of the place
      // name (a Diego for "San Diego", a Paul for "St. Paul") do not show
      // up at all. When no place phrase matches, boost a row whose name
      // contains every word instead, so a real full-name search
      // ("Michael DeMartinis", stored "DeMartinis, Michael") still ranks
      // first. The name bonus reuses the word params already pushed, so
      // the count query's parameter list stays in sync.
      // The phrase is built from the raw words, not the filtered ones:
      // short words are dropped from matching, but "De La Salle" is still
      // a parish phrase, and "El Paso" is still a city phrase.
      const phrase = rawWords.map(searchNormWord).join(' ');
      const phraseLike = `%${searchLikeEscape(phrase)}%`;
      let phraseIsPlace = false;
      try {
        const ex = await pool.query(
          `SELECT EXISTS(SELECT 1 FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND (${searchNormField('city')} ILIKE $1 OR ${searchNormField('parish')} ILIKE $1)) AS yes`,
          [phraseLike]);
        phraseIsPlace = !!ex.rows[0]?.yes;
      } catch (e) { console.error(e.message); }
      if (phraseIsPlace) {
        params.push(phraseLike);
        const pph = `$${params.length}`;
        where.push(`(${searchNormField('city')} ILIKE ${pph} OR ${searchNormField('parish')} ILIKE ${pph})`);
        placePhrase = phrase;
        placeRaw = rawWords.join(' ');
      } else {
        const nameAll = wordPhs.map((ph) => `${searchNormField('name')} ILIKE ${ph}`).join(' AND ');
        relevance += ` + (CASE WHEN (${nameAll}) THEN 6 ELSE 0 END)`;
      }
      // A place phrase can hide inside a longer query ("San Diego CA",
      // "St Paul Minnesota", "Fort Worth Texas"): the full-phrase gate
      // above only fires when the whole query is the place, so the extra
      // word lets the place words split across fields again and the
      // result set explodes (15,609 for "St Paul Minnesota" against 416
      // for "St. Paul" alone). Try contiguous subsequences of the query,
      // longest first, against the city field only. A city phrase is
      // never part of a priest's name, so this cannot gate a name search
      // the way a parish phrase ("John Paul") could. The first city
      // phrase found restricts results to that place, exactly like the
      // full-phrase gate. Capped at 6 existence checks.
      if (!phraseIsPlace && rawWords.length >= 3) {
        const normWords = rawWords.map(searchNormWord);
        let subGate = null;
        let subGateRaw = null;
        let checks = 0;
        outer: for (let len = normWords.length - 1; len >= 2 && checks < 6; len--) {
          for (let i = 0; i + len <= normWords.length && checks < 6; i++) {
            const sub = normWords.slice(i, i + len).join(' ');
            checks++;
            try {
              const ex = await pool.query(
                `SELECT EXISTS(SELECT 1 FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${searchNormField('city')} ILIKE $1) AS yes`,
                [`%${searchLikeEscape(sub)}%`]);
              if (ex.rows[0]?.yes) { subGate = sub; subGateRaw = rawWords.slice(i, i + len).join(' '); break outer; }
            } catch (e) { console.error(e.message); }
          }
        }
        if (subGate) {
          params.push(`%${searchLikeEscape(subGate)}%`);
          const sph = `$${params.length}`;
          where.push(`(${searchNormField('city')} ILIKE ${sph} OR ${searchNormField('parish')} ILIKE ${sph})`);
          placePhrase = subGate;
          placeRaw = subGateRaw;
        }
      }
    } else if (rawWords.length === 1) {
      // A single word can still be a place ("Erie"). The word-level
      // matching already ran; place resolution below tests it against
      // the city list.
      placePhrase = searchNormWord(rawWords[0]);
      placeRaw = rawWords[0];
    }
    // Place resolution: a place name can be ambiguous in two ways the
    // phrase gates above do not fix. (1) Wrong field: a single word
    // matches as a substring where it does not belong, so "Erie" pulls
    // in "Deaneries" (parish), "Valerie" and "Ceriello" (names), and
    // "Cemeteries" (parish). (2) Wrong place: a name shared by several
    // cities, so "Erie" mixes Erie, PA with Erie, MI and Erie, KS.
    // When the query resolved to a place phrase, test whether the place
    // interpretation clearly dominates: C is the priest count in the
    // largest city exactly by that name, P is every other priest
    // matching the phrase in city or parish, N is priests with the
    // phrase as a whole word in their name. Resolve to the largest city
    // only when C beats both P and N, so a parish name ("St. George",
    // "St. Paul") and a personal name ("George", "Lawrence") keep their
    // current behavior, and a fragmented name ("Springfield", thirteen
    // cities, none dominant) stays mixed. Only for a bare place search:
    // an explicit state, city, region, or ZIP is the visitor's own
    // disambiguation, so it is left alone.
    if (placePhrase && !state && !city && !region && !/^\d{5}$/.test(zip)) {
      try {
        const normCityExpr = `BTRIM(${searchNormField('city')})`;
        // Group by the normalized city, not the raw spelling, so
        // "St. Louis" and "Saint Louis" count as one place instead of
        // the note pointing at a spelling twin as a different city.
        const cityRows = (await pool.query(
          `SELECT MAX(city) AS city, state, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${normCityExpr} ILIKE $1 GROUP BY ${normCityExpr}, state ORDER BY n DESC`,
          [placePhrase])).rows;
        if (cityRows.length) {
          const dom = cityRows[0];
          const C = dom.n;
          const namePhrase = placePhrase.replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
          // Place-match and name-match counts are independent; fetch
          // together so place searches pay one round trip, not two.
          const [tRow, nRow] = await Promise.all([
            pool.query(
              `SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND (${searchNormField('city')} ILIKE $1 OR ${searchNormField('parish')} ILIKE $1)`,
              [`%${searchLikeEscape(placePhrase)}%`]),
            pool.query(
              `SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND (' ' || regexp_replace(${searchNormField('name')}, '[^a-z0-9]+', ' ', 'gi') || ' ') ILIKE $1`,
              [`% ${namePhrase} %`]),
          ]);
          const T = tRow.rows[0]?.n || 0;
          const N = nRow.rows[0]?.n || 0;
          const P = T - C;
          if (C > P && C > N) {
            params.push(placePhrase);
            const cph = `$${params.length}`;
            params.push(dom.state);
            const sph = `$${params.length}`;
            where.push(`(${normCityExpr} ILIKE ${cph} AND state = ${sph})`);
            const others = cityRows.slice(1);
            if (others.length) {
              const links = others.map((o) => `<a href="/browse?q=${encodeURIComponent(placeRaw)}&amp;state=${esc(o.state)}">${esc(o.city)}, ${esc(o.state)} (${o.n} priest${o.n === 1 ? '' : 's'})</a>`).join(', ');
              note += `<p class="notice">Showing priests in ${esc(dom.city)}, ${esc(dom.state)}. Also listed under this name: ${links}.</p>`;
            }
          } else if (cityRows.length > 1) {
            const links = cityRows.map((o) => `<a href="/browse?q=${encodeURIComponent(placeRaw)}&amp;state=${esc(o.state)}">${esc(o.city)}, ${esc(o.state)} (${o.n})</a>`).join(', ');
            note += `<p class="notice">That name is listed in several states, and these results mix them (plus name and parish matches): ${links}. Pick one to narrow it.</p>`;
          }
        }
      } catch (e) { console.error('place resolution failed', e.message); }
    }
  }
  if (/^\d{5}$/.test(zip)) {
    const area = areaForZip(zip);
    if (area) {
      note = `<p class="notice">Showing priests in the ${esc(area.city)}, ${esc(area.state)} area.</p>`;
      params.push(area.city, area.state, zip);
      where.push(`((city ILIKE $${params.length - 2} AND state = $${params.length - 1}) OR (user_added = true AND zip = $${params.length}))`);
    } else if (words.length) {
      note = `<p class="notice">The 5-digit number in your search did not match a known area, so it was ignored. Results below are from the rest of your search.</p>`;
    } else {
      note = `<p class="notice">We could not match that number to a known area, so no results are shown. Try a name, parish, or city search instead.</p>`;
      where.push('false');
    }
  }
  // The visitor typed words, but every one was too short or a filler word to
  // match on (and no ZIP resolved to an area): show nothing with a plain
  // explanation instead of the whole directory, which is what an empty
  // search used to return here.
  if (rawWords.length && !words.length && !/^\d{5}$/.test(zip)) {
    note = `<p class="notice">That search was too general to match anything. Try a full name, parish, or city.</p>`;
    where.push('false');
  }
  // Directory refinement filters (canonical-integrity pass): rating
  // status, a minimum review count, assignment currency, and listing
  // type. Each is an explicit visitor choice carried in the URL. The
  // conditions are built twice — once against the bare priests table
  // (plain, relevance, and aggregate-sort paths) and once against the
  // p. alias (category-filter join path) — from the same definitions,
  // with the listing kind coming from listingKindSql, the SQL mirror
  // of the display classifier, so a filter can never disagree with
  // the label on the card.
  const ratedParam = ['rated', 'unrated'].includes(String(req.query.rated || '')) ? String(req.query.rated) : '';
  const minrevRaw = parseInt(req.query.minrev, 10);
  const minrev = Number.isFinite(minrevRaw) && minrevRaw >= 1 && minrevRaw <= 50 ? minrevRaw : 0;
  const assignExplicit = ['current', 'listing', 'all'].includes(String(req.query.assign || '')) ? String(req.query.assign) : '';
  const kindParam = LISTING_KINDS.includes(String(req.query.kind || '')) ? String(req.query.kind) : '';
  // Primary by default (Dec 16, 2026), including text search, category
  // and rated views: assign=current is now current US parish priests,
  // assign=listing the other browse-visible listings, assign=all the
  // explicit full browse directory, labelled as mixed wherever it
  // prints. An explicitly non-US place or non-parish listing type
  // cannot be primary, so those explicit choices open secondary.
  const secondaryImplied = (state && (state.toLowerCase() === OUTSIDE_US || isNonUsState(state))) || (kindParam && kindParam !== 'parish');
  const assignParam = assignExplicit || (secondaryImplied ? 'listing' : 'current');
  const dirCondsFor = (idRef, colRef, lifeRef, verifRef, vfRef, dateRef, typeRef) => {
    const conds = [];
    const existsRv = `EXISTS (SELECT 1 FROM reviews rv WHERE rv.priest_id = ${idRef} AND rv.status='approved')`;
    const countRv = `(SELECT COUNT(*) FROM reviews rv WHERE rv.priest_id = ${idRef} AND rv.status='approved')`;
    if (ratedParam === 'rated') conds.push(existsRv);
    if (ratedParam === 'unrated') conds.push(`NOT ${existsRv}`);
    if (minrev) conds.push(`${countRv} >= ${minrev}`);
    const kindExpr = listingKindSql(colRef);
    // Assignment currency reads the migration-016 facts cache
    // (vf_assignment_current): the legacy life/verification test is
    // retained inside the vf derivation, and the kind test stays as
    // the SQL mirror of the card label.
    const primaryRef = currentUsParishSqlFor(idRef.startsWith('p.') ? 'p' : '');
    if (assignParam === 'current') conds.push(primaryRef);
    if (assignParam === 'listing') conds.push(`NOT ${primaryRef}`);
    if (kindParam) conds.push(`${kindExpr} = '${kindParam}'`);
    return conds;
  };
  const dirConds = dirCondsFor('priests.id', 'parish', 'life_status', 'verification_status', 'priests.vf_assignment_current', 'priests.vf_current_as_of', 'priests.assignment_location_type');
  const dirCondsP = dirCondsFor('p.id', 'p.parish', 'p.life_status', 'p.verification_status', 'p.vf_assignment_current', 'p.vf_current_as_of', 'p.assignment_location_type');
  const whereAll = [...where, ...dirConds];
  let cards = [];
  let totalCount = 0;
  const means = await globalMeans();
  if (FILTERS[filter]) {
    // Rank across ALL rated priests matching the search, not just the first
    // 200 alphabetical rows: join approved reviews and order by category
    // average, then review count. Bare column names in the where fragments
    // are qualified to the priests table for the join.
    const col = FILTERS[filter];
    const whereP = [...where.map(qualifyPriestFragment), ...dirCondsP];
    const relP = relevance ? qualifyPriestFragment(relevance) : null;
    const fsql = `SELECT p.*, ${relP ? `${relP} AS relevance, ` : ''}COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability FROM priests p JOIN reviews r ON r.priest_id = p.id AND r.status='approved' WHERE ${whereP.join(' AND ')} GROUP BY p.id ORDER BY ${relP ? 'relevance DESC, ' : ''}${shrunkSql(`AVG(r.${col})`, means[col])} DESC, COUNT(r.id) DESC, p.id LIMIT ${PAGE_SIZE} OFFSET ${offset}`;
    try {
      // The page rows and the total count are independent queries;
      // run them together (performance pass, Dec 3, 2026).
      const csql = `SELECT COUNT(*)::int AS n FROM (${fsql.replace(/ ORDER BY.*$/, '')}) t`;
      const [frows, fcount] = await Promise.all([
        pool.query(fsql, params).then((r) => r.rows),
        pool.query(csql, params).then((r) => r.rows[0].n),
      ]);
      cards = frows.map((p) => ({ p, st: { n: p.n, pace: p.pace, homily: p.homily, likability: p.likability } }));
      totalCount = fcount;
    } catch (e) { console.error(e.message); }
  } else if (sort === 'top' || sort === 'most' || sort === 'recent') {
    // Rated-first orderings: a LEFT JOIN of per-priest approved-review
    // aggregates keeps unrated priests in the list, after the rated ones.
    // This only orders rows; the averages are the same ones statsFor and
    // the profile compute, and no score is created or changed here.
    const order = sort === 'top'
      ? `(CASE WHEN s.n IS NULL THEN 1 ELSE 0 END), s.rank_score DESC, s.n DESC, ${nameSortSql('priests.name')}, priests.id`
      : sort === 'most'
        ? `(CASE WHEN s.n IS NULL THEN 1 ELSE 0 END), s.n DESC, s.rank_score DESC, ${nameSortSql('priests.name')}, priests.id`
        : `(CASE WHEN s.n IS NULL THEN 1 ELSE 0 END), s.latest DESC NULLS LAST, ${nameSortSql('priests.name')}, priests.id`;
    const sql = `SELECT priests.*, s.n AS n, s.pace AS pace, s.homily AS homily, s.likability AS likability FROM priests LEFT JOIN (SELECT priest_id, COUNT(*)::int AS n, AVG(pace) AS pace, AVG(homily) AS homily, AVG(likability) AS likability, MAX(created_at) AS latest, (AVG(homily) + AVG(likability)) / 2 AS overall, ((COUNT(*) * ((AVG(homily) + AVG(likability)) / 2) + ${RANK_PRIOR_WEIGHT} * ${meansOverallC(means).toFixed(4)}) / (COUNT(*) + ${RANK_PRIOR_WEIGHT})) AS rank_score FROM reviews WHERE status='approved' GROUP BY priest_id) s ON s.priest_id = priests.id WHERE ${whereAll.join(' AND ')} ORDER BY ${order} LIMIT ${PAGE_SIZE} OFFSET ${offset}`;
    let rows = [];
    // The total count does not depend on the page rows; start it now
    // and collect it after (performance pass, Dec 3, 2026).
    const countPromise = cachedBrowseCount(`SELECT COUNT(*)::int AS n FROM priests WHERE ${whereAll.join(' AND ')}`, params)
      .then((n) => { totalCount = n; })
      .catch((e) => { console.error(e.message); });
    try { rows = (await pool.query(sql, params)).rows; } catch (e) { console.error(e.message); }
    cards = rows.map((p) => ({ p, st: p.n ? { n: p.n, pace: p.pace, homily: p.homily, likability: p.likability } : undefined }));
    await countPromise;
  } else {
    let sql = sort === 'name'
      ? `SELECT * FROM priests WHERE ${whereAll.join(' AND ')} ORDER BY ${nameSortSql('name')}, id LIMIT ${PAGE_SIZE} OFFSET ${offset}`
      : relevance
        ? `SELECT *, ${relevance} AS relevance FROM priests WHERE ${whereAll.join(' AND ')} ORDER BY relevance DESC, ${nameSortSql('name')}, id LIMIT ${PAGE_SIZE} OFFSET ${offset}`
        : `SELECT * FROM priests WHERE ${whereAll.join(' AND ')} ORDER BY EXISTS (SELECT 1 FROM reviews rv WHERE rv.priest_id = priests.id AND rv.status='approved') DESC, ${nameSortSql('name')}, id LIMIT ${PAGE_SIZE} OFFSET ${offset}`;
    let rows = [];
    // The total count does not depend on the page rows or their stats;
    // start it now and collect it after (performance pass, Dec 3, 2026).
    const countPromise = cachedBrowseCount(`SELECT COUNT(*)::int AS n FROM priests WHERE ${whereAll.join(' AND ')}`, params)
      .then((n) => { totalCount = n; })
      .catch((e) => { console.error(e.message); });
    try { rows = (await pool.query(sql, params)).rows; } catch (e) { console.error(e.message); }
    const stats = await statsFor(rows.map((r) => r.id));
    cards = rows.map((p) => ({ p, st: stats[p.id] }));
    await countPromise;
  }
  // A search that matches nobody is a dead end unless it offers the
  // closest real names. Candidates come from the longest search word's
  // first letters in the normalized name field; the nearest few by
  // edit distance are offered as profile links. Nothing is guessed:
  // only real directory records are ever suggested.
  // Secondary name section: runs on any text query, whatever the main
  // list holds, from its own lookup (see secondaryNameLookupQuery).
  const secondary = await secondaryPromise;
  const secondaryShown = secondary.rows.filter((r) => !cards.some((c) => c.p.id === r.id));
  let suggestHtml = '';
  if (!totalCount && !secondary.total && words.length && !FILTERS[filter]) {
    try {
      const longest = [...words].sort((a, b) => b.length - a.length)[0];
      const cand = (await pool.query(
        `SELECT * FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${searchNormField('name')} ILIKE $1 LIMIT 200`,
        [`%${searchLikeEscape(longest.slice(0, 4))}%`])).rows;
      const lev = (a, b) => {
        const m = a.length, n = b.length;
        const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
        for (let j = 1; j <= n; j++) d[0][j] = j;
        for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        return d[m][n];
      };
      const cleanName = (s) => s.toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
      // Distance is measured word against word (the typed words
      // against the name's own words, surname first in the stored
      // "Last, First" format): comparing against the whole name
      // string would bury a one-letter typo under the length of the
      // rest of the name and suggest nothing at all.
      const longestTarget = Math.max(...words.map((w) => w.length));
      const scored = cand.map((c) => {
        const tokens = cleanName(String(c.name || '')).split(' ').filter(Boolean);
        let d = Infinity;
        for (const tw of words) for (const ct of tokens) d = Math.min(d, lev(tw, ct));
        return { c, d };
      }).filter((s) => s.d <= Math.max(2, Math.floor(longestTarget / 3))).sort((a, b) => a.d - b.d).slice(0, 3);
      if (scored.length) suggestHtml = `<p class="notice">Did you mean: ${scored.map((s) => `<a href="/priest/${s.c.id}">${esc(displayName(s.c))} (${esc(assignmentText(s.c))})</a>`).join(', ')}?</p>`;
    } catch (e) { console.error('did-you-mean failed', e.message); }
  }
  // Region views are real hubs with their own title/H1/description
  // (P2-6, Batch 2), except "Other listings", a non-place catch-all
  // that canonicalizes to /browse and is noindex. Paginated views
  // carry a page suffix in title and H1 (P2-5).
  const regionValid = !!(REGIONS[region] || region === 'Other listings');
  const baseHeading = filter ? FILTER_LABELS[filter]
    : regionValid && region !== 'Other listings' ? `Catholic priests in the ${region}`
    : region === 'Other listings' ? 'Other listings'
    : 'Search & Browse';
  const heading = pageNum > 1 ? `${baseHeading} \u2014 Page ${pageNum}` : baseHeading;
  // Pagination bookkeeping. A page past the end redirects to the last
  // page, so a stale or hand-typed ?page= never shows an empty list.
  const pageCount = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const pageQs = (p) => {
    const parts = [];
    if (q) parts.push(`q=${encodeURIComponent(q)}`);
    if (state) parts.push(`state=${encodeURIComponent(state)}`);
    if (city) parts.push(`city=${encodeURIComponent(city)}`);
    if (diocese) parts.push(`diocese=${encodeURIComponent(diocese)}`);
    if (region) parts.push(`region=${encodeURIComponent(region)}`);
    if (FILTERS[filter]) parts.push(`filter=${encodeURIComponent(filter)}`);
    if (sort) parts.push(`sort=${encodeURIComponent(sort)}`);
    if (ratedParam) parts.push(`rated=${ratedParam}`);
    if (minrev) parts.push(`minrev=${minrev}`);
    if (assignParam) parts.push(`assign=${assignParam}`);
    if (kindParam) parts.push(`kind=${kindParam}`);
    if (p > 1) parts.push(`page=${p}`);
    return parts.length ? '/browse?' + parts.join('&') : '/browse';
  };
  if (pageNum > pageCount && totalCount > 0) return res.redirect(pageQs(pageCount));
  // The secondary section, below the main list and never mixed into
  // it: other and historical listings matching the name as typed,
  // each card carrying its population badge and reason. This replaces
  // the old zero-result-only full-directory note, which excluded
  // deceased men and could never reach unverified men in browse.
  let secondaryHtml = '';
  if (secondaryShown.length) {
    const secStats = await statsFor(secondaryShown.map((r) => r.id));
    secondaryHtml = `<section class="home-section"><div class="section-head"><h2>Other and historical listings matching this name</h2>`
      + `<p class="small">${secondary.total.toLocaleString()} other or historical listing${secondary.total === 1 ? '' : 's'} match${secondary.total === 1 ? 'es' : ''} this name. These are not current US parish priests: each card says why (not yet verified, a verified non-parish or non-US assignment, retired, deceased, or another resolved listing). Removed listings are never shown.</p></div>`
      + `<div class="cards">${secondaryShown.map((r) => priestCard(r, secStats[r.id]) + `<p class="small">${esc(secondaryPopulationLabel(r))}</p>`).join('')}</div>`
      + `<p class="section-more"><a href="/browse?q=${encodeURIComponent(q)}&amp;assign=listing">Browse other and historical listings for this search</a></p></section>`;
  }
  // A category filter with no results means nobody has been rated yet
  // (production has no reviews), not a broken search: say so plainly.
  const emptyHtml = FILTERS[filter]
    ? `<div class="empty-state"><p>No current US parish priests have been rated yet in this view.</p><p class="small">This ranking covers current US parish priests only. Share the first experience of a priest you know. If the priest is not listed, you can submit them for moderation review.</p><div class="btnrow"><a class="btn" href="/add-priest">Add this priest</a> <a class="btn btn-secondary" href="/browse">Clear search and filters</a></div></div>`
    : `<div class="empty-state"><p>${secondaryShown.length ? 'No current US parish priests matched that search. Other and historical listings matching the name are below.' : 'No priests matched that search.'}</p><p class="small">If the priest is not listed, you can submit them for moderation review.</p><div class="btnrow"><a class="btn" href="/add-priest">Add this priest</a> <a class="btn btn-secondary" href="/browse">Clear search and filters</a></div></div>`;
  const body = cards.length
    ? cards.map((c) => priestCard(c.p, c.st)).join('')
    : emptyHtml;
  const firstShown = totalCount ? offset + 1 : 0;
  const lastShown = Math.min(totalCount, offset + PAGE_SIZE);
  // A one-priest page reads "Showing 3,101 of 3,101", not "3,101–3,101".
  const shownRange = firstShown === lastShown ? firstShown.toLocaleString() : `${firstShown.toLocaleString()}&ndash;${lastShown.toLocaleString()}`;
  // The header names the actual sort: category filters use the
  // sample-size-adjusted category ranking, and an unrated set has
  // no highest rated, whatever the URL asked for.
  const sortNote = FILTERS[filter] ? ` &middot; ranked by ${FILTERS[filter] === 'pace' ? 'pace of Mass' : FILTERS[filter]}, adjusted for sample size`
    : ratedParam === 'unrated' && ['top', 'most', 'recent'].includes(sort) ? ' &middot; name, A to Z (nobody in this set is rated yet)'
    : sort === 'top' ? ' &middot; highest averages first' : sort === 'most' ? ' &middot; most reviewed first' : sort === 'recent' ? ' &middot; most recently reviewed first' : sort === 'name' ? ' &middot; name, A to Z' : words.length ? ' &middot; best matches first' : ' &middot; rated first, then A to Z';
  const populationNoun = assignParam === 'current' ? 'current US parish priest'
    : assignParam === 'listing' ? 'other or historical browse listing'
    : 'browse-directory listing (current, other, and unverified, mixed)';
  const matchLine = cards.length
    ? `<p class="match-count">Showing ${shownRange} of ${totalCount.toLocaleString()} ${populationNoun}${totalCount === 1 ? '' : 's'}${sortNote}${pageCount > 1 ? ` &middot; page ${pageNum} of ${pageCount}` : ''}</p>`
    : '';
  // Pager: previous / next plus a small window of page numbers around the
  // current page, so a common search (John: 3,101 priests, 63 pages) can
  // actually be walked through instead of stopping at the first 50.
  let pagerHtml = '';
  if (pageCount > 1) {
    const winStart = Math.max(1, Math.min(pageNum - 2, pageCount - 4));
    const winEnd = Math.min(pageCount, winStart + 4);
    const nums = [];
    for (let p = winStart; p <= winEnd; p++) {
      nums.push(p === pageNum ? `<span class="pager-num pager-current" aria-current="page">${p}</span>` : `<a class="pager-num" href="${pageQs(p)}">${p}</a>`);
    }
    if (winStart > 2) nums.unshift('<span class="pager-ellipsis" aria-hidden="true">&hellip;</span>');
    if (winStart > 1) nums.unshift(`<a class="pager-num" href="${pageQs(1)}">1</a>`);
    if (winEnd < pageCount - 1) nums.push('<span class="pager-ellipsis" aria-hidden="true">&hellip;</span>');
    if (winEnd < pageCount) nums.push(`<a class="pager-num" href="${pageQs(pageCount)}">${pageCount}</a>`);
    pagerHtml = `<nav class="pager" aria-label="More priests">
      ${pageNum > 1 ? `<a class="pager-btn" href="${pageQs(pageNum - 1)}">&larr; Previous</a>` : '<span class="pager-btn pager-disabled" aria-disabled="true">&larr; Previous</span>'}
      <span class="pager-pages">${nums.join('')}</span>
      ${pageNum < pageCount ? `<a class="pager-btn" href="${pageQs(pageNum + 1)}">Next &rarr;</a>` : '<span class="pager-btn pager-disabled" aria-disabled="true">Next &rarr;</span>'}
    </nav>`;
  }
  // The page lede: what this list is, in one line.
  const browseLede = assignParam !== 'current'
    ? 'Search by name, parish, or city in the population named below. Other and historical listings are always labelled and never counted as current US parish priests.'
    : filter === 'quick'
    ? 'Current US parish priests whose Sunday Mass moves briskly, ranked by pace of Mass, highest first. Pace of Mass is speed only, never a quality grade. Rankings are adjusted for sample size: priests with few reviews are weighted toward the overall average, and the averages shown are the actual averages with their review counts.'
    : filter === 'homily'
      ? 'Current US parish priests whose preaching is worth sitting still for, ranked by homily, highest first. Rankings are adjusted for sample size: priests with few reviews are weighted toward the overall average, and the averages shown are the actual averages with their review counts.'
      : filter === 'lovable'
        ? 'Current US parish priests people would cross town to see, ranked by warmth, highest first. Rankings are adjusted for sample size: priests with few reviews are weighted toward the overall average, and the averages shown are the actual averages with their review counts.'
        : regionValid && region !== 'Other listings'
          ? `Current US parish priests in the ${region} (${REGIONS[region].map((c) => stateName(c)).join(', ')}), verified against current sources, with ratings and reviews from the pews where they exist.`
          : region === 'Other listings'
            ? 'Current US parish priests outside the four census regions, including US territories. Other listings matching a name appear in their own labelled section.'
            : 'Search current US parish priests by name, parish, or city. A 5-digit ZIP in the box finds priests near that area. Other and historical listings matching a name appear below, labelled.';
  // Active filters, as removable chips: each chip links to the same search
  // minus that one filter, so a visitor can see what is narrowing the list
  // and drop one piece at a time. Place filters arrive by URL (home region
  // links, Find by place); the single search box stays the only text input.
  const qsWithout = (drop) => {
    const parts = [];
    if (q && drop !== 'q') parts.push(`q=${encodeURIComponent(q)}`);
    if (state && drop !== 'state') parts.push(`state=${encodeURIComponent(state)}`);
    if (city && drop !== 'city') parts.push(`city=${encodeURIComponent(city)}`);
    if (diocese && drop !== 'diocese') parts.push(`diocese=${encodeURIComponent(diocese)}`);
    if (region && drop !== 'region') parts.push(`region=${encodeURIComponent(region)}`);
    if (FILTERS[filter] && drop !== 'filter') parts.push(`filter=${encodeURIComponent(filter)}`);
    if (sort) parts.push(`sort=${encodeURIComponent(sort)}`);
    if (ratedParam && drop !== 'rated') parts.push(`rated=${ratedParam}`);
    if (minrev && drop !== 'minrev') parts.push(`minrev=${minrev}`);
    if (assignParam && drop !== 'assign') parts.push(`assign=${assignParam}`);
    if (kindParam && drop !== 'kind') parts.push(`kind=${kindParam}`);
    return parts.length ? '/browse?' + parts.join('&amp;') : '/browse';
  };
  const chipDefs = [];
  if (state) chipDefs.push(['state', state.toLowerCase() === OUTSIDE_US || isNonUsState(state) ? 'Outside the United States' : `State: ${esc(state.toUpperCase())}`]);
  if (city) chipDefs.push(['city', `City: ${esc(city)}`]);
  if (diocese) { const dc = diocese; chipDefs.push(['diocese', `${DIOCESE_NAMES[dc] ? 'Directory diocese: ' : ''}${esc(dioceseName(dc))}`]); }
  if (region) chipDefs.push(['region', `Region: ${esc(region)}`]);
  if (FILTERS[filter]) chipDefs.push(['filter', esc(FILTER_LABELS[filter])]);
  if (ratedParam) chipDefs.push(['rated', ratedParam === 'rated' ? 'Rated only' : UNRATED_LABEL]);
  if (minrev) chipDefs.push(['minrev', `At least ${minrev} review${minrev === 1 ? '' : 's'}`]);
  if (assignExplicit || FILTERS[filter] || ratedParam || q) chipDefs.push(['assign', assignParam === 'current' ? 'Current US parish priests' : assignParam === 'all' ? 'Full browse directory (mixed)' : 'Other and historical listings', !assignExplicit]);
  if (kindParam) chipDefs.push(['kind', `Listing type: ${KIND_LABELS[kindParam]}`]);
  const chipsHtml = chipDefs.length
    ? `<p class="filter-chips"><span class="filter-chips-label">Filtered by</span> ${chipDefs.map(([key, label, fixed]) => fixed ? `<span class="filter-chip">${label}</span>` : `<a class="filter-chip" href="${qsWithout(key)}" title="Remove this filter">${label} <span aria-hidden="true">&times;</span></a>`).join(' ')} <a class="filter-clear" href="/browse">Clear all</a></p>`
    : '';
  // With no search and no filters, offer the regions as Find by place
  // links, so the page still browses somewhere instead of listing 200
  // priests alphabetically with no way in.
  const regionLinks = (!q && !state && !city && !diocese && !region && !FILTERS[filter] && !ratedParam && !minrev && !assignExplicit && !kindParam)
    ? `<p class="region-links"><span class="filter-chips-label">Browse by region</span> ${['Northeast', 'Midwest', 'South', 'West'].map((r) => `<a class="chip" href="/browse?region=${encodeURIComponent(r)}">${r}</a>`).join(' ')}</p>`
    : '';
  // Internal linking toward the landing pages (growth initiative
  // Part 2, Dec 1, 2026): on the plain directory view, link the
  // largest city, diocese, and state directories — the priority
  // markets the keyword research named (Chicago, New York,
  // Philadelphia, Pittsburgh lead the city list on live counts) — so
  // the landing pages are reachable from the site's main index and
  // not only from search. Every list is computed live under the same
  // thresholds the landing routes themselves enforce.
  let directoryLinks = '';
  if (!q && !state && !city && !diocese && !region && !FILTERS[filter] && !ratedParam && !minrev && !assignExplicit && !kindParam) {
    try {
      // Three independent directory aggregates: fetch together
      // (search improvement pass, Dec 1, 2026). Results unchanged.
      // Cached 10 minutes (Dec 15, 2026), bishop toggle in the key,
      // like place options: these rows print NO counts, only which
      // landing pages are linked and in what order, so a few minutes
      // of staleness cannot print a wrong number. The listing and
      // its count above stay live (count 60 s, as before).
      const hubKey = String(bishopBrowseInclude);
      const hubHit = directoryLinksCache && directoryLinksCache.key === hubKey && Date.now() - directoryLinksCache.at < 10 * 60 * 1000;
      const [topCities, topDiosRaw, stateRows] = hubHit ? directoryLinksCache.rows : await Promise.all([
        pool.query(`SELECT state, city, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND city IS NOT NULL AND city <> '' AND state IS NOT NULL AND state <> '' GROUP BY state, city HAVING COUNT(*) >= ${CITY_PAGE_MIN} ORDER BY n DESC LIMIT 10`).then((r) => r.rows),
        pool.query(`SELECT diocese_code, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND diocese_code IS NOT NULL AND diocese_code <> '' GROUP BY diocese_code HAVING COUNT(*) >= ${DIOCESE_PAGE_MIN} ORDER BY n DESC LIMIT 8`).then((r) => r.rows),
        pool.query(`SELECT state, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND state IS NOT NULL AND state <> '' GROUP BY state HAVING COUNT(*) >= ${STATE_PAGE_MIN} ORDER BY n DESC`).then((r) => r.rows),
      ]);
      if (!hubHit) directoryLinksCache = { key: hubKey, at: Date.now(), rows: [topCities, topDiosRaw, stateRows] };
      const topDios = topDiosRaw.filter((r) => !SECTION_CODE_LABELS[r.diocese_code]);
      directoryLinks = `<div class="directory-links">
      <p class="region-links"><span class="filter-chips-label">Largest cities</span> ${topCities.map((c) => `<a class="chip" href="${cityLandingPath(c.state, c.city)}">${esc(c.city)}, ${esc(c.state)}</a>`).join(' ')}</p>
      <p class="region-links"><span class="filter-chips-label">Largest dioceses</span> ${topDios.map((d) => `<a class="chip" href="${dioceseLandingPath(d.diocese_code)}">${esc(dioceseName(d.diocese_code))}</a>`).join(' ')}</p>
      <p class="region-links"><span class="filter-chips-label">Largest states</span> ${stateRows.map((s) => `<a class="chip" href="${stateLandingPath(s.state)}">${esc(stateName(s.state))}</a>`).join(' ')}</p>
      </div>`;
    } catch (e) { console.error('directory links failed', e.message); }
  }
  const searchIcon = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>`;
  // Find by place: the visible state, city, and diocese selects carry the
  // place filter, so refining the text search cannot silently drop it.
  // places.js enhances them into searchable comboboxes and restores the
  // active values from the data attributes; the options are server-rendered
  // (see placeOptions) so they also work with no JavaScript. A 5-digit
  // number typed in the box still resolves to its metro area behind the
  // scenes.
  // The refinement filters ride along as hidden inputs in both forms,
  // so refining one control never silently drops the others.
  const dirHidden = [
    ratedParam ? `<input type="hidden" name="rated" value="${ratedParam}">` : '',
    minrev ? `<input type="hidden" name="minrev" value="${minrev}">` : '',
    assignParam ? `<input type="hidden" name="assign" value="${assignParam}">` : '',
    kindParam ? `<input type="hidden" name="kind" value="${kindParam}">` : '',
  ].join('');
  const placeOpts = await placeOptsPromise;
  // Find by place sits inside the browse controls panel (clean pass,
  // Dec 1, 2026), collapsed under a "Find by place" disclosure unless a
  // place filter is already active, in its own form: pick a
  // state, then a city, then a diocese, then Browse priests to filter.
  // The search form keeps the active place filter as hidden inputs, so
  // refining the text search cannot silently drop it (the selects used
  // to carry it while they sat inside the search form). The place form
  // likewise carries the text query and category filter, so picking a
  // place never drops those either. places.js works wherever the
  // .place-filters block sits in the page; it does not need the form.
  const placeSection = `<details class="place-details"${state || city || diocese ? ' open' : ''}>
    <summary>Find by place</summary>
    <form action="/browse" method="get" class="place-form">
    <div class="place-section">
    <p class="explainer">Pick a state, then a city, then a diocese. Type in any box to search the list.</p>
    ${placeFiltersHtml(placeOpts, state, city, diocese, true)}
    ${q ? `<input type="hidden" name="q" value="${esc(q)}">` : ''}${FILTERS[filter] ? `<input type="hidden" name="filter" value="${esc(filter)}">` : ''}${sort ? `<input type="hidden" name="sort" value="${esc(sort)}">` : ''}${dirHidden}
    <p class="section-more"><button type="submit" class="btn btn--gold btn-pill press">Browse priests</button></p>
    </div>
    </form>
  </details>`;
  // The category filter is a visible select in the filter grid below
  // (product upgrade, Dec 4, 2026: it used to ride along as a hidden
  // input with entry points only on the home page, which made "best
  // homilies in my diocese" undiscoverable from the directory itself).
  // The select carries the filter, so no hidden input is emitted here;
  // the place form still carries an active filter as its own hidden
  // input so picking a place never drops it.
  const placeHidden = [
    state ? `<input type="hidden" name="state" value="${esc(state)}">` : '',
    city ? `<input type="hidden" name="city" value="${esc(city)}">` : '',
    diocese ? `<input type="hidden" name="diocese" value="${esc(diocese)}">` : '',
  ].join('');
  // Canonical policy for browse (audit item 5, extended by the Part 1
  // batch, Dec 1, 2026): every non-search browse view names exactly
  // one canonical URL, and the sort and refinement variants of a
  // view point at that same base view (pagination is self-canonical
  // since Batch 2, see below), so the
  // filtered views stop competing with each other and with the
  // landing pages. Place-filtered views canonical to the place's
  // landing page where one exists (the same thresholds the landing
  // routes use); state views canonical to the state landing page
  // where the state clears STATE_PAGE_MIN and are self-canonical
  // below it; category and region views are self-canonical.
  // Search URLs (q present) and ZIP views canonical to the plain
  // /browse directory view (changed Dec 6, 2026: they previously got
  // no canonical at all, which left og:url falling back to the
  // homepage and let Google pick its own canonical for the site's
  // most-linked internal page type; /browse is never a wrong target
  // for a search view).
  let browseCanonical = null;
  if (q || zip) browseCanonical = '/browse';
  else {
    if (filter) browseCanonical = `/browse?filter=${encodeURIComponent(filter)}`;
    else if (diocese) {
      const dc = diocese;
      // The landing-page check is best-effort: if the count query
      // fails, fall back to the browse view's own URL rather than
      // failing the page over a canonical tag.
      let dn = 0;
      try {
        dn = (await pool.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND diocese_code=$1`, [dc])).rows[0].n;
      } catch (e) { console.error('browse canonical diocese count failed', e.message); }
      browseCanonical = (dn >= DIOCESE_PAGE_MIN || (await contentGateSets()).dioceses.has(dc)) && !SECTION_CODE_LABELS[dc]
        ? dioceseLandingPath(dc)
        : `/browse?diocese=${encodeURIComponent(dc)}`;
    } else if (state && city) {
      let cn = 0;
      try {
        cn = (await pool.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1 AND city ILIKE $2`, [state.toUpperCase(), searchLikeEscape(city)])).rows[0].n;
      } catch (e) { console.error('browse canonical city count failed', e.message); }
      browseCanonical = cn >= CITY_PAGE_MIN || (await contentGateSets()).cities.has(`${state.toUpperCase()}|${String(city).toUpperCase()}`)
        ? cityLandingPath(state, city)
        : `/browse?state=${encodeURIComponent(state.toUpperCase())}&city=${encodeURIComponent(city)}`;
    } else if (state && (state.toLowerCase() === OUTSIDE_US || isNonUsState(state))) {
      browseCanonical = '/state/outside-us';
    } else if (state) {
      let sn = 0;
      try {
        sn = (await pool.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1`, [state.toUpperCase()])).rows[0].n;
      } catch (e) { console.error('browse canonical state count failed', e.message); }
      browseCanonical = sn >= STATE_PAGE_MIN
        ? stateLandingPath(state)
        : `/browse?state=${encodeURIComponent(state.toUpperCase())}`;
    }
    else if (region && (REGIONS[region] || region === 'Other listings')) browseCanonical = `/browse?region=${encodeURIComponent(region)}`;
    else if (!zip) browseCanonical = '/browse';
  }
  // Zero-result searches (Phase 9, Dec 3, 2026): store the term alone
  // (no source token, nothing that identifies the searcher) so missing
  // listings are visible server-side, not only in GA4. Fire-and-forget:
  // a logging failure must never break the search page.
  if (q && totalCount === 0 && secondary.total === 0) {
    pool.query(`INSERT INTO search_misses (term) VALUES ($1)`, [q.slice(0, 200)])
      .catch((e) => console.error('search miss log failed', e.message));
  }
  // Pagination and search/region indexation (P2-5/P2-6/P2-7, Batch
  // 2). Page 2+ is self-canonical in its normalized browse form
  // (place/category/region parameters kept; sort and refinement
  // parameters still canonicalize away, as before), so deep pages
  // are crawlable under their own title instead of competing as
  // duplicates of page 1. Search and ZIP views keep canonicalizing
  // to /browse and are noindex. "Other listings" canonicalizes to
  // /browse and is noindex: it is a catch-all, not a place.
  // Refinement combinations are not the canonical content: noindex
  // them rather than canonicalizing page N refined to page N plain.
  const browseRefined = !!(sort || ratedParam || minrev || kindParam || assignExplicit);
  const browseNoindex = !!(q || zip || browseRefined || region === 'Other listings' || (region && !regionValid));
  if (region === 'Other listings' && !q && !zip) browseCanonical = '/browse';
  if (pageNum > 1 && !q && !zip && !browseRefined && region !== 'Other listings') {
    const selfParts = [];
    if (filter && FILTERS[filter]) selfParts.push(`filter=${encodeURIComponent(filter)}`);
    else if (diocese) selfParts.push(`diocese=${encodeURIComponent(diocese)}`);
    else if (state && city) selfParts.push(`state=${encodeURIComponent(state.toUpperCase())}`, `city=${encodeURIComponent(city)}`);
    else if (state) selfParts.push(`state=${encodeURIComponent(state.toUpperCase())}`);
    else if (regionValid) selfParts.push(`region=${encodeURIComponent(region)}`);
    selfParts.push(`page=${pageNum}`);
    browseCanonical = '/browse?' + selfParts.join('&');
  }
  const browseMeta = {
    gaEvent: q ? 'search' : undefined,
    gaCount: q ? totalCount : undefined,
    canonical: browseCanonical || undefined,
    noindex: browseNoindex || undefined,
    description: filter
      ? metaDescription(`${baseHeading} on RateMyFather: priests ranked by ${FILTERS[filter] === 'pace' ? 'pace of Mass' : FILTERS[filter]} from approved parishioner reviews.`, ['Review counts are always shown.'])
      : regionValid && region !== 'Other listings' && !state && !city && !diocese
        ? metaDescription(`Catholic priests listed in the ${region} on RateMyFather.`, ['Ratings and reviews from the pews where they exist.', 'Search by state, city, or diocese.'])
        : region === 'Other listings'
          ? metaDescription('Catholic priest listings outside the four census regions on RateMyFather.', ['Ratings and reviews from the pews where they exist.'])
          : (state || city || diocese
            ? metaDescription(`Priests listed ${diocese ? `under ${dioceseName(diocese)}` : `in ${[city, state ? state.toUpperCase() : ''].filter(Boolean).join(', ')}`} on RateMyFather.`, ['Ratings and reviews from the pews where they exist.'])
            : 'Browse the RateMyFather directory of Catholic priests by state, city, or diocese, with ratings and reviews from the pews.'),
  };
  res.send(page(heading, `<div class="section-head">
    <h1>${esc(heading)}</h1>
    <p class="lede">${browseLede}</p>
    ${assignParam === 'current' ? '<p class="small">Browse opens on current US parish priests only: verified current assignments at US parishes. Other and historical listings matching a name appear in their own labelled section below the results.</p>' : assignParam === 'all' ? '<p class="small">Full browse directory: current US parish priests mixed with other and unverified listings, each card labelled. The default directory is current US parish priests only.</p>' : '<p class="small">Other and historical browse listings only, each card labelled. The default directory is current US parish priests only.</p>'}
    </div>
    <div class="browse-controls">
    <form action="/browse" method="get" id="browse-form">
      <div class="search">
        <span class="search-field">${searchIcon}<input name="q" value="${esc(q)}" placeholder="Name, parish, city, state, or ZIP" aria-label="Search by name, parish, city, state, or ZIP" enterkeyhint="search" data-suggest autocomplete="off"></span>
        ${placeHidden}
        <button type="submit">Search</button>
      </div>
      <details class="browse-filters" open>
      <summary>Filters${(FILTERS[filter] || sort || ratedParam || minrev || assignExplicit || kindParam) ? ` (${[FILTERS[filter], sort, ratedParam, minrev, assignExplicit, kindParam].filter(Boolean).length} active)` : ''}</summary>
      <div class="filter-grid">
      <div class="filter-field"><label for="browse-filter">Category</label>
      <select id="browse-filter" name="filter">
        <option value="">All priests</option>
        <option value="quick"${filter === 'quick' ? ' selected' : ''}>Pace of Mass (speed only)</option>
        <option value="homily"${filter === 'homily' ? ' selected' : ''}>Homily averages</option>
        <option value="lovable"${filter === 'lovable' ? ' selected' : ''}>Warmest welcome</option>
      </select></div>
      ${FILTERS[filter] ? '' : `<div class="filter-field"><label for="browse-sort">Sort by</label>
      <select id="browse-sort" name="sort">
        <option value=""${sort === '' ? ' selected' : ''}>${words.length ? 'Best matches' : 'Rated first, then A to Z'}</option>
        <option value="name"${sort === 'name' ? ' selected' : ''}>Name, A to Z</option>
        <option value="top"${sort === 'top' ? ' selected' : ''}>Highest averages first</option>
        <option value="most"${sort === 'most' ? ' selected' : ''}>Most reviewed</option>
        <option value="recent"${sort === 'recent' ? ' selected' : ''}>Recently reviewed</option>
      </select></div>`}
      <div class="filter-field"><label for="browse-rated">Rating</label>
      <select id="browse-rated" name="rated">
        <option value="">Rated and unrated</option>
        <option value="rated"${ratedParam === 'rated' ? ' selected' : ''}>Rated only</option>
        <option value="unrated"${ratedParam === 'unrated' ? ' selected' : ''}>${UNRATED_LABEL}</option>
      </select></div>
      <div class="filter-field"><label for="browse-minrev">Reviews</label>
      <select id="browse-minrev" name="minrev">
        <option value="">Any number</option>
        ${[1, 2, 3, 5, 10].map((n) => `<option value="${n}"${minrev === n ? ' selected' : ''}>At least ${n}</option>`).join('')}
      </select></div>
      <div class="filter-field"><label for="browse-assign">Assignment</label>
      <select id="browse-assign" name="assign">
        <option value="current"${assignParam === 'current' ? ' selected' : ''}>Current US parish priests</option>
        <option value="all"${assignParam === 'all' ? ' selected' : ''}>Full browse directory (mixed)</option>
        <option value="listing"${assignParam === 'listing' ? ' selected' : ''}>Other and historical listings</option>
      </select></div>
      <div class="filter-field"><label for="browse-kind">Listing type</label>
      <select id="browse-kind" name="kind">
        <option value="">All types</option>
        ${LISTING_KINDS.map((k) => `<option value="${k}"${kindParam === k ? ' selected' : ''}>${KIND_LABELS[k]}</option>`).join('')}
      </select></div>
      </div>
      ${FILTERS[filter] ? '' : '<p class="controls-note small">Highest averages weights priests with few reviews toward the overall average; counts are on every card. An average describes visitors\u2019 experiences, never a priest\u2019s holiness or worth.</p>'}
      </details>
    </form>
    <script${cspNonceAttr()}>(function(){var f=document.getElementById('browse-form');if(!f)return;var d=f.querySelector('.browse-filters');if(d&&window.matchMedia('(max-width:639px)').matches)d.removeAttribute('open');f.querySelectorAll('select').forEach(function(s){s.addEventListener('change',function(){f.submit();});});})();</script>
    ${placeSection}
    </div>
    ${chipsHtml}${regionLinks || directoryLinks ? `<div class="browse-ways">${regionLinks}${directoryLinks}</div>` : ''}${note}${suggestHtml}${matchLine}
    ${cards.length ? '<div class="rule" aria-hidden="true"><span></span></div>' : ''}
    <div class="cards">${body}</div>${pagerHtml}${secondaryHtml}`, '', browseMeta));
});

// Attendance-duration answers for the review form (required dropdown).
// Kept as the exact option values; the form and the POST handler both use
// this list so a tampered value cannot be stored.
const ATTENDANCE_OPTIONS = [
  'Just visiting / first time', 'Less than 6 months', '6 months to 1 year',
  '1 to 3 years', '3 to 5 years', '5 to 10 years', 'More than 10 years',
  'Lifelong parishioner',
];

// Anchored rating scales: what each star means, so a reviewer picks from a
// real basis instead of guessing. `label` is the short tag shown on review
// cards and profiles; `text` is the full sentence shown under the dropdown
// in the form as the reviewer selects a star. Score math is unchanged: the
// priest's score is still pace, homily, and warmth only, and church
// beauty never enters it.
// Pace times are grounded in Catholic Index data (209,000 livestreamed
// Sunday Masses from 3,253 US parishes, published March 2026): Sunday Mass
// runs about 71 minutes at the median, and about 7 in 10 Sunday Masses fall
// between 60 and 90 minutes. The spread works out to a standard deviation of
// roughly 14 minutes, estimated from the published distribution, not a figure
// the source prints. Livestream timing includes a few minutes of camera
// setup, so time in the pew runs slightly shorter. Weekday Mass is a
// different world, about 43 minutes at the median.
const ANCHORS = {
  pace: {
    1: { label: 'Over 90 min', text: 'A long, slow Mass, usually over 90 minutes on a Sunday.' },
    2: { label: '75 to 90 min', text: 'Unhurried, about 75 to 90 minutes on a Sunday.' },
    3: { label: '60 to 75 min', text: 'About average, about 60 to 75 minutes on a Sunday.' },
    4: { label: '45 to 60 min', text: 'Brisk, about 45 to 60 minutes on a Sunday.' },
    5: { label: 'Under 45 min', text: 'Very quick, under 45 minutes on a Sunday.' },
  },
  homily: {
    1: { label: 'Hard to follow', text: 'I had trouble following it.' },
    2: { label: 'Little stayed with me', text: 'Little of it stayed with me after Mass.' },
    3: { label: 'Clear', text: 'Clear, and I could follow it throughout.' },
    4: { label: 'Memorable', text: 'Good preaching, I kept thinking about it after Mass.' },
    5: { label: 'Shapes my week', text: 'Preaching that shapes how I live the week.' },
  },
  likability: {
    1: { label: 'Hard to connect', text: 'I found it hard to connect that day.' },
    2: { label: 'Hard to approach', text: 'He seemed hard to approach that day.' },
    3: { label: 'Pleasant', text: 'Pleasant, though my impression was brief.' },
    4: { label: 'Warm', text: 'Warm and easy to speak with.' },
    5: { label: 'Deeply welcoming', text: 'I felt genuinely welcomed and cared for.' },
  },
  church_beauty: {
    1: { label: 'Simple', text: 'Simple and unadorned.' },
    2: { label: 'Modest', text: 'Modest, with a few details I noticed.' },
    3: { label: 'Welcoming', text: 'A welcoming space, with details worth noticing.' },
    4: { label: 'Beautiful', text: 'A beautiful church, the space itself helps prayer.' },
    5: { label: 'Deeply beautiful', text: 'Deeply beautiful; the space itself aided prayer.' },
  },
};
// Short label for one star, or '' when the value is not a 1-5 rating.
function anchorLabel(key, v) {
  const n = Number(v);
  const a = ANCHORS[key] && ANCHORS[key][n];
  return a ? a.label : '';
}
// Nearest-star label for an average (used on profile bars).
function anchorLabelForAvg(key, v) {
  if (v == null) return '';
  return anchorLabel(key, Math.max(1, Math.min(5, Math.round(Number(v)))));
}
const MASS_TIMING_NOTE = 'Typical Sunday Mass runs about 71 minutes (median), and about 7 in 10 fall between 60 and 90 minutes. The spread is roughly 14 minutes either way. Weekday Mass is shorter, about 43 minutes at the median. Figures: Catholic Index, 209,000 Masses from 3,253 US parishes, March 2026.';

// ---------- profile + rating ----------
// One review per priest per browser: opening the review form for a
// priest plants a random httpOnly cookie (a submission plants it too
// if it is somehow absent); a hash of it is stored with each review
// and the duplicate check refuses when either the IP+UA source hash
// or the browser cookie hash has already reviewed the priest. The
// cookie holds no personal information and is never used for tracking.
// It is deliberately not planted on profile views or anywhere else:
// only a visitor who goes to review a priest ever receives it.
function ensureSrcCookie(req, res) {
  const m = /(?:^|;\s*)__Host-rmf_src=([^;]+)/.exec(req.headers.cookie || '');
  if (m) { try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; } }
  const t = crypto.randomBytes(32).toString('hex');
  res.setHeader('Set-Cookie', `__Host-rmf_src=${t}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`);
  return t;
}
function srcCookieHash(raw) {
  return crypto.createHash('sha256').update('rmf_src:' + raw).digest('hex');
}

// The review form for one priest, rendered on its own page at
// GET /priest/:id/review (the review flow). One star-rating control:
// five radio inputs styled as stars (review.js paints the chosen
// stars and fills the anchor line under the group with what the
// chosen star means). Field names and values are exactly what
// the POST handler has always read, so submission behavior is
// unchanged.
// Accessible form errors (A-2, Batch 3): a summary with links to
// each field, per-field error text wired with aria-describedby and
// aria-invalid, and submitted values preserved (escaped) so a
// server-side refusal never discards what the visitor typed.
// Refused content returns only into the visitor's own field; it is
// never stored or shown publicly.
function formErrorsHtml(errors) {
  if (!errors || !errors.length) return '';
  const items = errors.map((e) => `<li><a href="#f-${esc(e.field)}">${esc(e.message)}</a></li>`).join('');
  return `<div class="form-errors" role="alert" tabindex="-1" autofocus id="form-errors"><h2>There is a problem</h2><ul>${items}</ul></div>`;
}
function errFor(errors, field) { return (errors || []).find((e) => e.field === field) || null; }
function fieldErrorHtml(errors, field) {
  const e = errFor(errors, field);
  return e ? `<p class="field-error" id="err-${esc(field)}">${esc(e.message)}</p>` : '';
}
function fieldAria(errors, field) {
  return errFor(errors, field) ? ` aria-invalid="true" aria-describedby="err-${esc(field)}"` : '';
}
function reviewFormHead() {
  return '<script' + cspNonceAttr() + '>window.RMF_ANCHORS = ' + JSON.stringify(ANCHORS).replace(/</g, '\\u003c') + ';</script><script src="' + assetUrl('review.js') + '"></script>';
}
function reviewFormHtml(p, values = {}, errors = []) {
  const val = (k) => (values[k] == null ? '' : String(values[k]));
  const starGroup = (name, legend, sub, prompt, required) => {
    const chosen = val(name);
    const anchor = ANCHORS[name] && ANCHORS[name][chosen];
    return `<fieldset class="star-field" id="f-${name}" tabindex="-1"${fieldAria(errors, name)}><legend>${legend}${sub ? ` <span class="small">(${sub})</span>` : ''}${required ? ' <span class="small">(required)</span>' : ''}</legend>
      <div class="star-input" data-star-group="${name}">
        ${[1, 2, 3, 4, 5].map((v) => `<label class="star-opt"><input type="radio" id="f-${name}-${v}" name="${name}" value="${v}"${required ? ' required' : ''}${chosen === String(v) ? ' checked' : ''} aria-label="${v} star, ${esc(ANCHORS[name][v].label)}. ${esc(ANCHORS[name][v].text)}"><span class="star-glyph" aria-hidden="true">&#9733;</span><span class="star-num" aria-hidden="true">${v}</span></label>`).join('')}
      </div>
      <div class="star-scale-ends" aria-hidden="true"><span>1 · ${esc(ANCHORS[name][1].label)}</span><span>5 · ${esc(ANCHORS[name][5].label)}</span></div>
      ${fieldErrorHtml(errors, name)}
      <p class="small" data-anchor="${name}" aria-live="polite">${anchor ? `${chosen} of 5 · ${esc(anchor.label)}: ${esc(anchor.text)}` : prompt}</p>
      </fieldset>`;
  };
  const churchChosen = val('church_beauty');
  const churchAnchor = ANCHORS.church_beauty[churchChosen];
  // P3-10 + growth #3 (Dec 11): all five meanings are available
  // before selection in one closed details, and every star's
  // accessible name carries its meaning. Optional fields live in
  // one Add more details that re-opens on a validation re-render
  // or whenever it holds a value, so errors can never hide.
  const meaningsHtml = `<details class="star-meanings"><summary>What each number means</summary>${[['pace', 'Pace of Mass (speed only)'], ['homily', 'Homily'], ['likability', 'Warmth'], ['church_beauty', 'Church beauty (optional, building only)']].map(([k, label]) => `<p><strong>${label}</strong></p><ul>${[1, 2, 3, 4, 5].map((v) => `<li>${v}, ${esc(ANCHORS[k][v].label)}: ${esc(ANCHORS[k][v].text)}</li>`).join('')}</ul>`).join('')}</details>`;
  const optionalFields = ['church_beauty', 'attendance_duration', 'mass_context', 'body'];
  const addMoreOpen = optionalFields.some((k) => errFor(errors, k) || val(k));
  return `  <section class="rate-section">
    <div class="section-head">
      ${p.parish || p.city ? `<p class="notice">You are sharing an experience of <strong>${esc(displayName(p))}</strong>${p.parish ? `, listed at <strong>${esc(p.parish)}</strong>` : ''}${p.city ? `, ${esc(p.city)}${p.state ? `, ${esc(p.state)}` : ''}` : ''}. If this is not the priest you mean, stop and search again.</p>` : ''}
      <p class="lede">Choose the description closest to your experience for pace, homily, and warmth. A written note is optional. Your review is anonymous: no name, no email, no account.</p>
      ${MASS_HOMILY_INTRO_HTML}
    </div>
    <form action="/priest/${p.id}/review" method="post" class="rate-form rate-card${['pace','homily','likability'].filter((k) => val(k)).length === 3 ? ' ratings-complete' : ''}">${formGuardFields()}
      ${formErrorsHtml(errors)}
      ${meaningsHtml}
      ${starGroup('pace', 'Pace of Mass', 'speed only, not a quality grade', 'Choose the description closest to your experience.', true)}
      <details class="pace-note"><summary>How long is a typical Mass?</summary><p class="small">${MASS_TIMING_NOTE}</p></details>
      ${starGroup('homily', 'Homily', '', 'Choose the description closest to your experience.', true)}
      ${starGroup('likability', 'Warmth', '', 'Choose the description closest to your experience.', true)}
      <details class="add-more"${addMoreOpen ? ' open' : ''}><summary>Add more (optional)</summary>
      <fieldset class="star-field church-fieldset" id="f-church_beauty" tabindex="-1"${fieldAria(errors, 'church_beauty')}><legend>Church beauty <span class="small">(the building itself)</span></legend>
      <div class="star-input" data-star-group="church_beauty">
        <label class="star-opt star-none"><input type="radio" id="f-church_beauty-none" name="church_beauty" value=""${churchChosen === '' ? ' checked' : ''}><span class="star-none-text">No rating</span></label>
        ${[1, 2, 3, 4, 5].map((v) => `<label class="star-opt"><input type="radio" id="f-church_beauty-${v}" name="church_beauty" value="${v}"${churchChosen === String(v) ? ' checked' : ''} aria-label="${v} star, ${esc(ANCHORS.church_beauty[v].label)}. ${esc(ANCHORS.church_beauty[v].text)}"><span class="star-glyph" aria-hidden="true">&#9733;</span><span class="star-num" aria-hidden="true">${v}</span></label>`).join('')}
      </div>
      <div class="star-scale-ends" aria-hidden="true"><span>1 · ${esc(ANCHORS.church_beauty[1].label)}</span><span>5 · ${esc(ANCHORS.church_beauty[5].label)}</span></div>
      ${fieldErrorHtml(errors, 'church_beauty')}
      <p class="small" data-anchor="church_beauty" aria-live="polite">${churchAnchor ? `${churchChosen} of 5 · ${esc(churchAnchor.label)}: ${esc(churchAnchor.text)}` : 'Optional. Choose the description closest to your experience.'}</p>
      <p class="small">This is about the building, not the priest. It never counts toward his averages, and it is shown separately on the profile.</p></fieldset>
      <p><label for="f-attendance_duration">How long have you attended this parish or known this priest? (optional)</label> <select id="f-attendance_duration" name="attendance_duration"${fieldAria(errors, 'attendance_duration')}>
        <option value="">Choose</option>${ATTENDANCE_OPTIONS.map((o) => `<option value="${esc(o)}"${val('attendance_duration') === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>${fieldErrorHtml(errors, 'attendance_duration')}</p>
      <p><label for="f-mass_context">Mass context (optional):</label> <input id="f-mass_context" name="mass_context" maxlength="120" placeholder="e.g. Sunday 10am Mass" value="${esc(val('mass_context'))}"></p>
      ${MASS_HOMILY_LEAVE_OUT_HTML}
      <div class="small"><p>Written review rules:</p><ul>
        <li>Keep it to your own firsthand experience and opinion, and speak of the priest with respect.</li>
        <li>No mockery, harassment, or comments on appearance, accent, age, or health.</li>
        <li>Do not present unverified claims as fact.</li>
        <li>Do not include phone numbers, email addresses, or bad language.</li>
      </ul><p>Reviews that break these rules may be refused, held for moderation, or removed. See the <a href="/moderation">Content &amp; Moderation Policy</a>.</p></div>
      <p class="small">If something at this Mass helped you, consider saying so. Gratitude is part of an honest account, and a priest reading this is a shepherd, not a service provider.</p>
      <p><label for="f-body">Written review (optional):</label><br><textarea id="f-body" name="body" rows="4" maxlength="2000"${fieldAria(errors, 'body')}>${esc(val('body'))}</textarea>${fieldErrorHtml(errors, 'body')}</p>
      </details>
      ${abuseReportHtml(false)}
      <p class="small">Reviews are anonymous. No name or email is collected, and details you provide, timing, and limited technical records could narrow who submitted it.</p>
      <p><label><input type="checkbox" id="f-attest" name="attest" required${values.attest ? ' checked' : ''}${fieldAria(errors, 'attest')}> I confirm I am 18 or older, this is my own firsthand honest opinion, I have the right to post it, it is not copied from another source, it contains no false statement of fact, I was not paid or asked to give a particular rating, any connection I have to the priest, parish, or RateMyFather is disclosed in the review, and I agree to the Terms of Use and Content &amp; Moderation Policy. (required)</label>${fieldErrorHtml(errors, 'attest')}</p>
      <p class="submit-row"><span class="rated-status" data-rated-status aria-live="polite">Choose all three to submit · ${['pace','homily','likability'].filter((k) => val(k)).length} of 3 chosen</span><button type="submit" class="btn btn--review">Submit review</button></p>
    </form>
  </section>`;
}


app.get('/priest/:id', async (req, res) => {
  const { rows } = await pool.query(`SELECT * FROM priests WHERE id=$1 AND status='approved'`, [req.params.id]);
  if (!rows.length) {
    // A merged loser's shared/indexed link redirects to the survivor.
    try {
      const m = (await pool.query(
        `SELECT (value->>'survivor_id')::int AS sid FROM owner_decisions
          WHERE key LIKE 'duplicate:%' AND value->>'decision'='merged' AND (value->>'loser_id')::int=$1 LIMIT 1`,
        [req.params.id])).rows[0];
      if (m && (await pool.query(`SELECT 1 FROM priests WHERE id=$1 AND status='approved'`, [m.sid])).rows.length) {
        return res.redirect(301, `/priest/${m.sid}`);
      }
    } catch (e) { /* decisions table absent: plain 404 */ }
    return sendErrorPage(res, 404, notFoundPage());
  }
  const p = rows[0];
  // Deceased priests are not served at all: no profile, no link to one
  // anywhere on the site, and a direct URL returns the 404 page exactly
  // as if the profile did not exist. The row and its memorial note stay
  // in the database for the record; only the page stops being served.
  // Retired priests are unaffected: their profiles still load.
  if (['removed', 'opted_out', 'laicized'].includes(p.life_status)) {
    return res.status(410).send(page('Gone', '<h1>Gone</h1><p>This page is no longer available.</p>', '', { noindex: true }));
  }
  // Everything after the priest row itself is independent of the
  // other pieces — the review stats, the review list, the church
  // average, the breadcrumb city count, the related priests, the
  // parish-page check, and any published responses all key off the
  // priest row alone — so they run concurrently instead of as a chain
  // of sequential round trips (performance pass, Dec 3, 2026; this
  // route previously made up to nine awaits in a row). The pieces
  // that had their own try/catch keep it, with the same failure mode
  // (that block is simply not rendered); the pieces that had none
  // still fail the request exactly as before.
  const parishKey = assignmentKind(p) === 'parish' && assignmentLocationType(p) === 'parish' ? (p.parish || '') : '';
  const [stats, revs, church, cityCount, rel, parishInfo, responses, verifFacts] = await Promise.all([
    statsFor([p.id]),
    pool.query(`SELECT id, pace, homily, likability, church_beauty, mass_context, attendance_duration, body, created_at FROM reviews WHERE priest_id=$1 AND status='approved' ORDER BY created_at DESC LIMIT 50`, [p.id]).then((r) => r.rows),
    // Church beauty is a separate average over the BUILDING only. It
    // never enters the priest's score, and it has its own review count.
    pool.query(`SELECT COUNT(*)::int AS n, AVG(church_beauty) AS avg FROM reviews WHERE priest_id=$1 AND status='approved' AND church_beauty IS NOT NULL`, [p.id]).then((r) => r.rows[0]),
    (p.city && p.state)
      ? pool.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1 AND city=$2`, [p.state, p.city]).then((r) => r.rows[0].n)
      : Promise.resolve(null),
    // Related priests (Workstream 1.1 fix): every tier is gated on the
    // priest's own state, so a same-name parish in another state can
    // never appear. Tier 0 is genuine parish identity — parish string
    // AND city AND state, the same key the parish landing pages use.
    // Tier 1 is the same city + state. Tier 2 is the same diocese code
    // within the same state (several diocese_code values are religious-
    // order or section codes spanning many states, so the code alone
    // is not geography). The old tier 0 matched the parish-name string
    // alone, which put same-name parishes from other states ahead of
    // genuinely nearby priests on about half of all profiles. When no
    // tier yields anyone, the block does not render at all — an empty
    // section is correct, filler from another state is not.
    (async () => {
      try {
        return (await pool.query(
          `SELECT p2.*, COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability,
              CASE WHEN $2 <> '' AND $3 <> '' AND $4 <> '' AND p2.parish = $2 AND p2.city = $3 AND p2.state = $4 THEN 0
                   WHEN $3 <> '' AND $4 <> '' AND p2.city = $3 AND p2.state = $4 THEN 1
                   ELSE 2 END AS tier
       FROM priests p2 LEFT JOIN reviews r ON r.priest_id = p2.id AND r.status='approved'
       WHERE p2.status='approved' AND (COALESCE(p2.life_status,'') NOT IN (${INACTIVE_LIFE}) AND ((p2.parish IS DISTINCT FROM 'Retired' AND p2.parish IS DISTINCT FROM 'Laicized' AND p2.parish IS DISTINCT FROM 'Suspended' AND p2.parish IS DISTINCT FROM 'Leave of Absence') OR p2.life_status = 'active'))
         AND p2.id <> $1
         AND (($2 <> '' AND $3 <> '' AND $4 <> '' AND p2.parish = $2 AND p2.city = $3 AND p2.state = $4)
              OR ($3 <> '' AND $4 <> '' AND p2.city = $3 AND p2.state = $4)
              OR ($5 <> '' AND $4 <> '' AND p2.diocese_code = $5 AND p2.state = $4))
       GROUP BY p2.id ORDER BY tier, (COUNT(r.id) > 0) DESC, p2.name LIMIT 6`,
          [p.id, parishKey, p.city || '', p.state || '', p.diocese_code || ''])).rows;
      } catch (e) { console.error('related priests failed', e.message); return null; }
    })(),
    (parishKey && p.city && p.state)
      ? (async () => { try { return await parishPageInfo(parishKey, p.city, p.state); } catch (e) { console.error('profile parish link failed', e.message); return null; } })()
      : Promise.resolve(null),
    (async () => {
      try { return (await pool.query(`SELECT body, created_at FROM priest_responses WHERE priest_id=$1 ORDER BY created_at`, [p.id])).rows; }
      catch (e) { console.error('priest responses failed', e.message); return null; }
    })(),
    // Verification facts for the public details block (remediation,
    // Dec 3, 2026): only the facts' own claims and gated source lines
    // are rendered publicly — the raw verification_source and
    // status_note columns never reach a public page. On failure the
    // block is simply omitted; the raw columns are never the fallback.
    (async () => {
      try { return (await pool.query(`SELECT f.id, f.fact_type, f.source_name, f.source_url, f.source_date, f.current_as_of, f.evidence_basis, f.current_as_of_label, f.evidence_class, f.status, f.verified_at, f.process, (COALESCE(f.what_it_proves,'') LIKE '%backfill date%') AS backfill_contaminated, (SELECT s.accessed_date FROM verification_staging s WHERE s.record_id=f.priest_id AND s.published AND s.source_url=f.source_url AND s.accessed_date=f.verified_at ORDER BY s.id DESC LIMIT 1) AS staging_accessed_date FROM verification_facts f WHERE f.priest_id=$1 AND f.status='current' ORDER BY f.id`, [p.id])).rows; }
      catch (e) { console.error('verification facts failed', e.message); return null; }
    })(),
  ]);
  const st = stats[p.id];
  const reviewHtml = revs.length ? revs.map((r) => {
    const ravg = (Number(r.homily) + Number(r.likability)) / 2;
    const date = siteDate(r.created_at); // America/New_York, never UTC-shifted
    return `<article class="review card--ruled">
    <div class="review-head"><span class="review-score">${fmtAvg(ravg)} out of 5</span>${starsHtml(ravg)}<span class="review-date">${date}${r.mass_context ? ` &middot; ${esc(r.mass_context)}` : ''}</span></div>
    <p class="review-cats">Pace of Mass <strong>${r.pace}</strong> <span class="small">${esc(anchorLabel('pace', r.pace))}</span> &middot; Homily <strong>${r.homily}</strong> <span class="small">${esc(anchorLabel('homily', r.homily))}</span> &middot; Warmth <strong>${r.likability}</strong> <span class="small">${esc(anchorLabel('likability', r.likability))}</span></p>
    ${r.church_beauty ? `<p class="review-church">Church beauty: <strong>${r.church_beauty} out of 5</strong> <span class="small">${esc(anchorLabel('church_beauty', r.church_beauty))} (the building, not the priest)</span></p>` : ''}
    ${r.attendance_duration ? `<p class="review-attendance">Attending this parish / knows this priest: <strong>${esc(r.attendance_duration)}</strong></p>` : ''}
    ${r.body ? `<p class="review-body">${esc(r.body)}</p>` : '<p class="review-body small">Star-only review (no written comment).</p>'}
    <div class="review-actions"><a href="/report?review=${r.id}&priest=${p.id}">Report this review</a></div></article>`;
  }).join('')
    : '<p>No published reviews for this priest yet.</p>';
  const avg = overallAvg(st);
  // Small-sample framing (Dec 22, 2026): with two or fewer reviews the
  // count rides inside the score box itself, so the number never reads
  // as a verdict before its context. Same rule for a lone 5.0.
  const scoreBoxLg = avg == null
    ? `<span class="score-box-lg unrated">${UNRATED_LABEL}</span>`
    : `<span class="score-box-lg"><span class="num">${fmtAvg(avg)}</span><span class="lbl">out of 5</span>${st && st.n <= 2 ? `<span class="lbl score-count">${st.n} review${st.n === 1 ? '' : 's'}</span>` : ''}</span>`;
  const bar = (label, key, v) => `<div class="bar-row"><span class="bar-label">${label}<span class="bar-desc">${esc(anchorLabelForAvg(key, v))}</span></span><span class="bar-track"><span class="bar-fill w-${Math.round(Number(v) / 5 * 100)}"></span></span><span class="bar-value">${fmtAvg(v)}</span></div>`;
  const barsHtml = st && st.n
    ? bar('Pace of Mass', 'pace', st.pace) + bar('Homily', 'homily', st.homily) + bar('Warmth', 'likability', st.likability)
    : '';
  // Editorial facts for the profile header: diocese, ordination year as
  // listed, and where the profile comes from. The parish and city stay in
  // assignment(), worded exactly as before ("Listed at ..." is a historical
  // listing from the directory, not a claim about today).
  const factRows = [];
  factRows.push(dioceseFactHtml(p, verifFacts));
  if (p.ordination_year) factRows.push(`<div><dt>Ordination year</dt><dd>${esc(p.ordination_year)} (as listed)</dd></div>`);
  // No separate Source row for directory profiles: the listing-status
  // sentence and its deduped source list already say it (P1-8).
  // User-added profiles have no verification block, so they keep one.
  if (p.user_added) factRows.push('<div><dt>Source</dt><dd>Added by a visitor who knew this priest and approved through moderation. This profile was not taken from the 2017 Official Catholic Directory.</dd></div>');
  // Verification status from the sweep columns (user-added profiles have
  // no sweep row, so they get no verification claim at all). The facts
  // list comes from verification_facts; the raw source/note columns
  // are never rendered publicly (see verificationHtml).
  // A user-added man who was later verified shows the same evidence
  // as anyone else; only the 2017 fallbacks stay suppressed for him.
  const verif = (p.user_added && p.verification_status !== 'verified') ? { badge: '', fact: '' } : verificationHtml(p, verifFacts);
  if (verif.fact) factRows.push(verif.fact);
  factRows.push(`<div><dt>Directory</dt><dd>${esc(isCurrentUsParish(p) ? 'Current US parish priests' : 'Other and historical listings: ' + secondaryPopulationLabel(p))}</dd></div>`);
  // Rating distribution: how the published reviews' overall scores spread
  // across the five stars. Shown only once there are enough reviews for a
  // spread to mean anything; the per-review overall is the same
  // homily-and-likability composite used everywhere else, rounded to the
  // nearest star for display only.
  let distHtml = '';
  if (st && st.n >= 3) {
    try {
      const dist = (await pool.query(
        `SELECT ROUND((homily + likability) / 2.0)::int AS stars, COUNT(*)::int AS n FROM reviews WHERE priest_id=$1 AND status='approved' GROUP BY 1`, [p.id])).rows;
      const byStar = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
      for (const r of dist) if (byStar[r.stars] !== undefined) byStar[r.stars] = r.n;
      const rowsHtml = [5, 4, 3, 2, 1].map((s) => {
        const n = byStar[s];
        const pct = st.n ? Math.round((n / st.n) * 100) : 0;
        return `<div class="dist-row"><span class="dist-star">${s} &#9733;</span><span class="bar-track"><span class="bar-fill w-${pct}"></span></span><span class="dist-n">${n} review${n === 1 ? '' : 's'}</span></div>`;
      }).join('');
      distHtml = `<div class="dist"><p class="dist-title">How the ${st.n} reviews break down</p>${rowsHtml}</div>`;
    } catch (e) { console.error('distribution query failed', e.message); }
  }
  // The review form lives on its own page (GET /priest/:id/review),
  // which is also the only place the review guard cookie is planted;
  // the profile links to it instead of embedding the form, so merely
  // viewing a profile sets no cookie.
  // Prayer invitation (Dec 20, 2026, after Fr. Gill's letter): the
  // shepherds need our prayers too. A quiet invitation only, no
  // button, counter, or tracking, and never tied to a rating.
  const praySection = `  <section class="rate-section" aria-labelledby="pray-heading">
    <div class="section-head">
      <h2 id="pray-heading">Keep this priest in your prayers</h2>
      <p class="lede">Before you rate a visit, consider saying a prayer for ${esc(displayName(p))} today. Priests carry a difficult and often lonely vocation, and the shepherds need our prayers too.</p>
    </div>
  </section>`;
  const rateSection = !canReview(p)
    ? `<p class="notice">New ratings are closed for this priest.</p>`
    : `  <section class="rate-section">
    <div class="section-head">
      <h2>${REVIEW_CTA_LABEL}</h2>
      <p class="lede">Share your experience from the pews: pace of Mass, homily, and warmth, plus an optional note. Your review is anonymous: no name, no email, no account.</p>
      <p><a class="btn btn--review" href="/priest/${p.id}/review">Share your Mass experience</a></p>
    </div>
  </section>`;
  // Breadcrumbs, related priests, and published responses (audit items
  // 10 and 14). The city breadcrumb links to the city's landing page
  // when the city qualifies for one, otherwise to the browse view.
  const crumbs = [{ label: 'Home', href: '/' }];
  if (p.state && (STATE_NAMES[p.state] || isNonUsState(p.state))) crumbs.push({ label: isNonUsState(p.state) ? 'Outside the United States' : stateName(p.state), href: stateLandingPath(p.state) });
  if (p.city && p.state && (STATE_NAMES[p.state] || isNonUsState(p.state))) crumbs.push({ label: `${p.city}, ${stateName(p.state)}`, href: cityLandingPath(p.state, p.city) });
  if (p.parish && p.city && p.state && locationKind(p.parish) !== 'section' && assignmentKind(p) !== 'office') {
    crumbs.push({ label: cleanLocationName(p.parish), href: locationLandingPath(p.state, p.city, p.parish, p.assignment_location_type) });
  }
  // P1-7 (Dec 11): a verified-current profile never carries an
  // unlabelled 2017 directory diocese in its breadcrumb. Use the
  // serving diocese the evidence names; if the evidence names none,
  // omit the diocese crumb rather than contradict the assignment.
  const servingName = servingDioceseName(p, verifFacts);
  const servingCode = servingName ? Object.keys(DIOCESE_NAMES).find((c) => DIOCESE_NAMES[c] === servingName) : null;
  if (servingCode) {
    crumbs.push({ label: dioceseOfficialName(servingCode), href: dioceseLandingPath(servingCode) });
  } else if (!isVerifiedCurrent(p) && p.diocese_code && (DIOCESE_NAMES[p.diocese_code] || EPARCHY_NAMES[p.diocese_code])) {
    crumbs.push({ label: dioceseOfficialName(p.diocese_code), href: dioceseLandingPath(p.diocese_code) });
  }
  crumbs.push({ label: displayName(p) });
  const breadcrumbs = breadcrumbsHtml(crumbs);
  let relatedHtml = '';
  if (rel) {
    let parishLinkHtml = '';
    if (parishInfo) parishLinkHtml = `<p class="small"><a class="tap-link" href="${parishLandingPath(p.state, p.city, parishKey)}">See every priest listed at ${esc(cleanLocationName(parishKey))}</a> &middot; ${parishInfo.n} listed, ${parishInfo.rated} rated.</p>`;
    if (rel.length) {
      // The heading may claim "at this parish" only when the parish
      // tier actually contributed someone; a block of city or diocese
      // neighbours is headed "Priests nearby" instead.
      const hasParishTier = rel.some((r) => Number(r.tier) === 0);
      relatedHtml = `<section class="related-block" id="related">
    <div class="section-head">
      <h2>${hasParishTier ? 'Other priests at this parish and nearby' : 'Priests nearby'}</h2>
    </div>
    ${parishLinkHtml}
    <div class="cards">${rel.map((q) => priestCard(q, q)).join('')}</div>
  </section>`;
    }
  }
  let responsesHtml = '';
  if (responses && responses.length) {
    responsesHtml = `<section class="response-block">
    <div class="section-head">
      <h2>Response from the priest or parish</h2>
      <p class="lede">Published by the site owner after review. A response is the priest's or parish's own words; it does not change any rating.</p>
    </div>
    ${responses.map((r) => `<blockquote class="priest-response">${esc(r.body)}</blockquote><p class="small">Published ${siteDate(r.created_at)}</p>`).join('')}
  </section>`;
  }
  // Per-profile SEO (audit item 5): the title carries the parish and
  // place context, and the description reflects whether the priest is
  // rated. Profiles carry Person structured data only — no
  // aggregateRating block (overhaul, Dec 5, 2026: the rating numbers
  // live on the page itself with their counts; Person is not a type
  // search engines attach review stars to, and embedding a
  // self-collected aggregate invites exactly the misreading the
  // site's trust posture exists to avoid).
  const profilePlace = [p.city, p.state].filter(Boolean).join(', ');
  const locName = p.parish ? cleanLocationName(p.parish) : '';
  const titleForms = [
    locName && p.city && p.state ? `${displayName(p)}, ${locName}, ${p.city} ${p.state} | RateMyFather` : null,
    locName && p.city && p.state ? `${displayName(p)}, ${locName}, ${p.city} ${p.state}` : null,
    p.city && p.state ? `${displayName(p)}, ${p.city} ${p.state} | RateMyFather` : null,
    p.city && p.state ? `${displayName(p)}, ${p.city} ${p.state}` : null,
    `${displayName(p)} | RateMyFather`,
    displayName(p),
  ].filter(Boolean);
  const profileTitle = titleForms.find((t) => t.length <= 65) || titleForms[titleForms.length - 1];
  // Under three reviews the search snippet carries no average at all
  // (Dec 22, 2026): a lone score in a Google result reads as a verdict
  // with no count attached. The numbers stay on the page, with counts.
  const profileDesc = st && st.n >= 3
    ? metaDescription(
      `Visitors shared ${st.n} Mass experiences of ${displayName(p)} on RateMyFather, averaging ${fmtAvg(overallAvg(st))} out of 5.`,
      [`Homily ${fmtAvg(st.homily)}, warmth ${fmtAvg(st.likability)}, pace of Mass ${fmtAvg(st.pace)}.`,
       canReview(p) ? 'Read the reviews or add your own.' : 'New ratings are closed for this priest.'])
    : st && st.n
    ? metaDescription(
      `Visitors shared ${st.n} Mass experience${st.n === 1 ? '' : 's'} of ${displayName(p)} on RateMyFather.`,
      [canReview(p) ? 'Read the reviews or add your own.' : 'New ratings are closed for this priest.'])
    : metaDescription(
      `Ratings and reviews for ${displayName(p)} on RateMyFather. ${assignmentText(p)}.`,
      [canReview(p) ? 'No reviews yet. Share the first Mass experience from the pews.' : 'No reviews yet. New ratings are closed for this priest.']);
  // Thin-profile indexation rule (canonical-integrity pass): a profile
  // with no approved reviews, no sweep verification, and no city on
  // record carries nothing a searcher can act on, so it is kept out of
  // the index and out of the sitemap (buildSitemap applies the same
  // rule). Every other profile — rated, verified, or located — stays
  // indexable. The page itself still works normally for direct visits.
  // Owner extension, Dec 3, 2026: a verified Retired-section listing
  // with no city or state (isRetiredSectionListing) is thin for the
  // same reason and joins the rule despite being verified.
  const profileNoindex = !(st && st.n > 0) && !isCurrentUsParish(p);
  // Structured data (audit item 5; S-4 safety pass, Batch 2): the
  // Person entity is built by profilePersonLd, which gates jobTitle
  // and worksFor on status and verified-current evidence and never
  // emits a historical address or affiliation. No aggregateRating
  // is emitted (overhaul, Dec 5,
  // 2026 — see the note above). Unrated profiles that the thin-profile
  // rule keeps out of the index get no Person block. A BreadcrumbList
  // mirroring the HTML breadcrumbs above rides along on every profile.
  const personLd = profilePersonLd(p);
  const profileLdParts = [];
  if ((st && st.n) || !profileNoindex) profileLdParts.push(personLd);
  profileLdParts.push(breadcrumbLd(crumbs, `/priest/${p.id}`));
  const profileLd = profileLdParts;
  // Church beauty box (owner hierarchy, Dec 3, 2026): the building's
  // rating renders AFTER the published reviews, in its own box, so it
  // can never be mistaken for part of the priest's score. The wording
  // no longer says "above" because the box moved.
  const churchHtml = church && church.n
    ? `<div class="church-box card--ruled"><h3>The church building</h3><p><strong>${fmtAvg(church.avg)} out of 5</strong> for church beauty, from ${church.n} review${church.n === 1 ? '' : 's'}. This rates the building, not the priest, and it never affects the priest's score.</p></div>`
    : ''; // No empty church-beauty box when nobody has rated the building (P1-8).
  res.send(page(profileTitle, `<article class="profile-card">
    ${breadcrumbs}
    <div class="profile-banner" aria-hidden="true"></div>
    <div class="profile-body">
      <header class="profile-head">
        <div class="profile-head-main">
        <h1 class="profile-name">${esc(displayName(p))}</h1>
        <p class="profile-meta">${assignment(p)}</p>
        ${safeHttpsUrl(p.website_url) ? `<p class="profile-website">Website: <a class="tap-link" href="${esc(safeHttpsUrl(p.website_url))}" target="_blank" rel="noopener noreferrer">${esc(p.website_label || safeHttpsUrl(p.website_url))} <span aria-hidden="true">&#8599;</span></a></p>` : ''}
        ${/\[[A-Z]{1,3}\]/.test(p.parish || '') ? '<p class="small">The bracket codes in this listing (such as [A] or [CC]) are shorthand printed in the 2017 directory itself. They are shown exactly as printed.</p>' : ''}
        ${lifeStatusHtml(p)}
        ${p.user_added ? '<p><span class="badge">Community-added profile</span></p><p class="small">Added by a visitor who knew this priest and approved through moderation. The assignment is not verified unless a verified badge below says so.</p>' : ''}
        ${verif.badge ? `<p>${verif.badge}</p>` : ''}
        </div>
        ${scoreBoxLg}
        ${!canReview(p) ? '' : `<p class="profile-head-review"><a class="btn btn--review" href="/priest/${p.id}/review">Share your Mass experience</a></p>`}
      </header>
      <section class="rating-summary band" aria-labelledby="rating-summary-heading">
        <h2 id="rating-summary-heading">What visitors shared</h2>
        ${st && st.n === 1 ? '<p class="small">This score reflects one visitor&rsquo;s Mass experience so far. A single visit is a beginning, not a verdict, and more experiences will round out the picture.</p>' : ''}
        ${barsHtml ? `<div class="score-row"><div class="bars">${barsHtml}</div></div>` : ''}
        ${st && st.n ? `<p class="profile-count">Based on ${st.n} review${st.n === 1 ? '' : 's'} &middot; ${reviewVolumeLabel(st.n)}.</p>` : `<p class="profile-count">No published reviews yet.${canReview(p) ? ' Share the first experience.' : ''}</p>`}
        ${distHtml}
        ${st && st.n ? '<p class="small">The overall score is the average of homily and warmth. Pace of Mass measures speed only, not quality, and is not part of the overall score. <a href="/how">How ratings and rankings work</a></p>' : ''}
        <p class="profile-note">${DISCLAIMER}</p>
      </section>
      <div class="profile-actions">
        <p>${saveBtn(p, 'Save this priest')}</p>
        <p>${shareBtnHtml({ label: 'Share this profile', path: `/priest/${p.id}`, medium: 'profile', text: `${displayName(p)} — ratings and reviews from the pews on RateMyFather`, title: profileTitle })}</p>
      </div>
      <div class="notice"><p><strong>Are you ${esc(displayName(p))}?</strong> Thank you for your ministry. Your voice belongs here too: <a href="/priest/${p.id}/correct?type=reply">publish a reply</a>, <a href="/priest/${p.id}/correct?type=correction">request a correction</a>, or <a href="/priest/${p.id}/correct?type=removal">request removal</a> (no reason needed, honored, never re-added unless you ask). <a href="/for-priests">Read our note to priests</a>.</p></div>
      <div class="rule" aria-hidden="true"><span></span></div>
    </div>
  </article>
  ${praySection}
  ${responsesHtml}
  <section class="reviews-section">
    <div class="section-head">
      <h2>Published reviews</h2>
      ${revs.length ? `<p class="lede">${st.n} published review${st.n === 1 ? '' : 's'}${st.n > revs.length ? `, showing the most recent ${revs.length}` : ', most recent first'}. Approved reviews only.</p>` : ''}
    </div>
    ${reviewHtml}
    <p class="correction-row"><a class="btn btn--ghost btn--sm" href="/priest/${p.id}/correct">Correction, right of reply, or removal request</a></p>
  </section>
  <details class="about-listing"><summary>About this listing</summary><dl class="profile-facts">${factRows.join('')}</dl></details>
  ${churchHtml}
  ${massTimesHtml(p)}
  ${rateSection}
  ${relatedHtml}`, '', { canonical: `/priest/${p.id}`, fullTitle: profileTitle, description: profileDesc, ogType: 'profile', ogImage: `${SITE_URL}/og/priest/${p.id}.png`, jsonLd: profileLd, noindex: profileNoindex || undefined, gaEvent: 'profile_view', gaLabel: String(p.id) }));
});

app.get('/priest/:id/review', async (req, res) => {
  const { rows } = await pool.query(`SELECT * FROM priests WHERE id=$1 AND status='approved'`, [req.params.id]);
  if (!rows.length) return sendErrorPage(res, 404, notFoundPage());
  const p = rows[0];
  if (['removed', 'opted_out', 'laicized'].includes(p.life_status)) {
    return res.status(410).send(page('Gone', '<h1>Gone</h1><p>This page is no longer available.</p>', '', { noindex: true }));
  }
  if (!canReview(p)) {
    return res.send(page(`Rate ${displayName(p)}`, `<p><a href="/priest/${p.id}">&larr; Back to the profile</a></p>
  <h1>Rate ${esc(displayName(p))}</h1>
  <p class="notice">New ratings are closed for this priest.</p>`, '', { canonical: `/priest/${p.id}/review`, noindex: true }));
  }
  // Opening the review form is the one place the review guard cookie
  // is planted. (A submission also plants it if it is somehow absent;
  // see the POST handler.)
  ensureSrcCookie(req, res);
  res.send(page(`Rate ${displayName(p)}`, `<p><a href="/priest/${p.id}">&larr; Back to the profile</a></p>
  <h1>Rate ${esc(displayName(p))}</h1>
${reviewFormHtml(p)}`, reviewFormHead(), { canonical: `/priest/${p.id}/review`, noindex: true, gaEvent: 'review_form_open', gaLabel: String(p.id), description: metaDescription(`Write an anonymous review of ${displayName(p)} on RateMyFather.`, ['Pace of Mass, homily, and warmth.']) }));
});


// Review POST carries the shared submit limiter (security audit
// F-05, Dec 6, 2026): 5 submissions/hour/IP, the same limiter every
// other public write endpoint carries. It runs before the handler, so
// it also bounds the token-keyed duplicate/burst checks' input; the
// duplicate and burst checks themselves are unchanged.
app.post('/priest/:id/review', publicCsrf, publicFormGuard, submitLimiter, async (req, res) => {
  const pid = Number(req.params.id);
  const { rows } = await pool.query(`SELECT * FROM priests WHERE id=$1 AND status='approved'`, [pid]);
  if (!rows.length) return res.status(404).send(page('Not found', '<h1>Priest not found</h1>'));
  if (['removed', 'opted_out', 'laicized'].includes(rows[0].life_status)) return res.status(410).send(page('Gone', '<h1>Gone</h1><p>This page is no longer available.</p>', '', { noindex: true }));
  if (!canReview(rows[0])) return res.status(403).send(page('Ratings closed', '<h1>New ratings are closed for this priest.</h1>', '', { noindex: true }));
  // A-2: validation failures re-render the form with the visitor's
  // own values preserved and an error summary; status codes and
  // audit calls are exactly as before.
  const fail = (status, errors, title = 'Review not submitted') => res.status(status).send(page(title,
    `<p><a href="/priest/${pid}">&larr; Back to the profile</a></p><h1>Rate ${esc(displayName(rows[0]))}</h1>${reviewFormHtml(rows[0], req.body, errors)}`,
    reviewFormHead(), { canonical: `/priest/${pid}/review`, noindex: true }));
  const ratingField = (v) => (typeof v === 'number' && Number.isInteger(v)) ? v
    : (typeof v === 'string' && /^[1-5]$/.test(v.trim())) ? Number(v.trim()) : NaN;
  const pace = ratingField(req.body.pace), homily = ratingField(req.body.homily), likability = ratingField(req.body.likability);
  const body = strField(req.body.body);
  const massContext = strField(req.body.mass_context);
  if (body.length > 2000 || massContext.length > 120) {
    return fail(400, [{ field: body.length > 2000 ? 'body' : 'mass_context',
      message: body.length > 2000 ? 'A written review must be 2000 characters or fewer; nothing was truncated or submitted.' : 'Mass context must be 120 characters or fewer.' }]);
  }
  const attendance = strField(req.body.attendance_duration);
  // Church beauty is optional and rates the BUILDING, not the priest. It is
  // stored on the review but never enters the priest's score.
  const churchRaw = String(req.body.church_beauty || '').trim();
  const churchBeauty = churchRaw === '' ? null : (/^[1-5]$/.test(churchRaw) ? Number(churchRaw) : NaN);
  if (churchBeauty !== null && !(Number.isInteger(churchBeauty) && churchBeauty >= 1 && churchBeauty <= 5)) {
    await audit('review_validation_failed', 'priest', pid, 'church_beauty');
    return fail(400, [{ field: 'church_beauty', message: 'Church beauty, if given, must be a whole number from 1 to 5.' }]);
  }
  const ratingErrors = [['pace', pace, 'Pace of Mass'], ['homily', homily, 'Homily'], ['likability', likability, 'Warmth']]
    .filter(([, v]) => !(Number.isInteger(v) && v >= 1 && v <= 5))
    .map(([field, , label]) => ({ field, message: `${label} must be a whole number from 1 to 5.` }));
  if (ratingErrors.length) {
    await audit('review_validation_failed', 'priest', pid, 'ratings');
    return fail(400, ratingErrors);
  }
  // Attendance is optional (audit item 7): empty stores NULL; a
  // non-empty value must still be one of the offered options, so the
  // stored vocabulary the profile display relies on cannot drift.
  if (attendance !== '' && !ATTENDANCE_OPTIONS.includes(attendance)) {
    await audit('review_validation_failed', 'priest', pid, 'attendance');
    return fail(400, [{ field: 'attendance_duration', message: 'That attendance choice is not one of the options. Please pick from the list or leave it blank.' }]);
  }
  // One combined attestation (audit item 7), replacing the two separate
  // checkboxes. The Terms page already states it as one confirmation.
  if (!(req.body.attest === true || ['on', 'true', '1', 'yes'].includes(String(req.body.attest || '').toLowerCase()))) {
    await audit('review_validation_failed', 'priest', pid, 'attestation');
    return fail(400, [{ field: 'attest', message: 'Please confirm you are 18 or older and that the review is your own honest opinion.' }]);
  }
  const token = sourceTokenHash(req);
  const bHash = srcCookieHash(ensureSrcCookie(req, res));
  const screen = screenReview(body, massContext, {homily, likability}); // every published field, one decision
  if (screen.outcome === 'refuse') {
    await audit('review_refused', 'priest', pid, screen.reason);
    const msg = refusedReviewMessage(screen.reason);
    return fail(400, [{ field: 'body', message: msg }], 'Review refused');
  }
  // Duplicate check: same priest, same source token (any non-rejected review).
  const dup = await pool.query(`SELECT id FROM reviews WHERE priest_id=$1 AND status <> 'rejected' AND (source_token_hash=$2 OR browser_token_hash=$3) LIMIT 1`, [pid, token, bHash]);
  if (dup.rows.length) {
    await audit('review_refused', 'priest', pid, 'duplicate');
    return fail(400, [{ field: 'body', message: 'You have already submitted a review of this priest. Repeat reviews of the same priest from the same source are not accepted.' }], 'Review refused');
  }
  // Burst check: more than BURST_LIMIT reviews in the last hour from this source.
  const burst = await pool.query(`SELECT COUNT(*)::int AS n FROM reviews WHERE source_token_hash=$1 AND created_at > NOW() - INTERVAL '1 hour'`, [token]);
  if (burst.rows[0].n >= BURST_LIMIT) {
    await audit('review_refused', 'priest', pid, 'burst');
    return fail(429, [{ field: 'body', message: `Too many reviews in a short time. After ${BURST_LIMIT} reviews in an hour from one source, further reviews are refused. Please try again later.` }], 'Review refused');
  }
  let status = screen.outcome === 'approve' ? 'approved' : 'pending';
  let abuseFlag = !!screen.abuseFlag;
  let flagReason = screen.outcome === 'hold' ? screen.reason : null;
  // Spike check: SPIKE_THRESHOLD+ reviews of this priest in 24h force-holds this one.
  const spike = await pool.query(`SELECT COUNT(*)::int AS n FROM reviews WHERE priest_id=$1 AND status IN ('pending','approved') AND created_at > NOW() - INTERVAL '24 hours'`, [pid]);
  if (spike.rows[0].n >= SPIKE_THRESHOLD) { status = 'pending'; flagReason = flagReason ? `${flagReason}+spike` : 'spike'; }
  const ins = await pool.query(
    `INSERT INTO reviews (priest_id, pace, homily, likability, church_beauty, mass_context, attendance_duration, body, status, source_token_hash, abuse_flag, flag_reason, browser_token_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [pid, pace, homily, likability, churchBeauty, massContext || null, attendance || null, body || null, status, token, abuseFlag, flagReason, bHash]);
  await audit(status === 'approved' ? 'review_auto_approved' : 'review_held', 'review', ins.rows[0].id, flagReason);
  // Post-review next steps (audit item 12): the confirmation page is a
  // working page, not a dead end — view the profile, rate another priest
  // at the same parish (the profile's related block), save the priest,
  // or keep browsing.
  const prow = (await pool.query(`SELECT name, parish, city, state, assignment_location_type FROM priests WHERE id=$1`, [pid])).rows[0] || {};
  // The "rate another" step goes to the parish page when the parish
  // has one (the T2 second door), and falls back to the profile's
  // related block when it does not.
  let parishHref = `/priest/${pid}#related`;
  let parishPriestCount = 0;
  if (prow.parish && prow.city && prow.state) {
    try {
      const info = await parishPageInfo(prow.parish, prow.city, prow.state);
      if (info) { parishHref = parishLandingPath(prow.state, prow.city, prow.parish, prow.assignment_location_type); parishPriestCount = info.n; }
    } catch (e) { console.error('confirmation parish link failed', e.message); }
  }
  const nextSteps = `<h2>What next?</h2><ul class="next-steps">
    <li><a href="/priest/${pid}">View the profile</a></li>
    <li>${saveBtn({ id: pid, name: prow.name || '' }, 'Save this priest')}</li>
    <li><a href="/browse">Browse more priests</a></li>
  </ul>`;
  // "Bring your pew" (review acquisition strategy T1, Dec 1, 2026):
  // the one person qualified to recruit the next reviewer of this
  // priest is the person who just reviewed him. The prompt asks them
  // to share his page with fellow parishioners and invite an honest
  // rating. Nothing is offered or rewarded, no sentiment is suggested,
  // and the prefilled text writes no rating for anyone. It appears on
  // the held confirmation too — the invitation is to share the
  // priest's page, and that page already states plainly that the
  // review itself is not public, so the prompt cannot imply otherwise.
  const surname = (prow.name || '').split(',')[0].trim();
  const fatherName = surname ? `Father ${surname}` : 'this priest';
  const parishBit = prow.parish && assignmentKind(prow) === 'parish' ? prow.parish : null;
  const shareIsParish = parishHref.startsWith('/parish/') || parishHref.startsWith('/location/');
  const pewShare = `<section class="pew-share card--ruled">
    <h2>Bring your pew</h2>
    <p>Others ${parishBit ? `at ${esc(parishBit)}` : 'in the pews'} know ${esc(fatherName)} better than any directory does. Share ${shareIsParish ? 'this parish page' : 'his page'} with someone who sits in those pews, and invite them to say what they found. Honest ratings, good or bad, are what make this useful.</p>
    <p class="thank-actions">${shareBtnHtml({ label: shareIsParish ? 'Share this parish' : 'Share his page', cls: 'btn btn--gold', path: shareIsParish ? parishHref : `/priest/${pid}`, medium: 'post_review', text: status === 'approved' ? `I just rated ${fatherName} on RateMyFather. If you sit in the pews${parishBit ? ` at ${parishBit}` : ''}, share your own honest experience.` : `If you sit in the pews${parishBit ? ` at ${parishBit}` : ''}, share your own honest experience of ${fatherName} on RateMyFather.`, title: displayName(prow) })}${parishPriestCount >= 2 ? ` <a class="btn--review" href="${parishHref}#listed-priests">Rate another priest here</a>` : ''}</p>
    <p class="small">RateMyFather is free and ad free. If it helped you, an optional <a href="https://ko-fi.com/ratemyfather" target="_blank" rel="noopener">tip on Ko-fi</a> helps cover hosting. It never affects ratings or placement.</p>
  </section>`;
  if (status === 'approved') {
    res.send(page('Review published', `${reviewConfirmationHtml(status, { pace, homily, likability })}${pewShare}${nextSteps}`, '', { gaEvent: 'review_submit', gaLabel: 'published', noindex: true }));
  } else {
    res.send(page('Your review is being reviewed', `${reviewConfirmationHtml(status, { pace, homily, likability })}${pewShare}${nextSteps}`, '', { gaEvent: 'review_submit', gaLabel: 'held', noindex: true }));
  }
});

// ---------- public feed-in: add priest, report, correction, legal ----------
// Public feed-in forms (A-2): one renderer per form, used by both
// the GET page and the validation-failure re-render, so preserved
// values, field ids, and error wiring cannot drift between them.
function addPriestFormHtml(values = {}, errors = []) {
  const v = (k) => esc(values[k] == null ? '' : String(values[k]));
  return `<h1>Add a priest</h1>
  <p>Submitted priests are held for moderation before going public. Approved community-added priests are marked as community-added.</p>
  <form action="/add-priest" method="post">${formGuardFields()}
    ${formErrorsHtml(errors)}
    <p><label for="f-name">Name (required):</label> <input id="f-name" name="name" required maxlength="200" value="${v('name')}"${fieldAria(errors, 'name')}>${fieldErrorHtml(errors, 'name')}</p>
    <p><label for="f-parish">Parish:</label> <input id="f-parish" name="parish" maxlength="200" value="${v('parish')}"></p>
    <p><label for="f-city">City:</label> <input id="f-city" name="city" maxlength="100" value="${v('city')}"></p>
    <p><label for="f-state">State (required):</label> <select id="f-state" name="state" required${fieldAria(errors, 'state')}><option value="">Choose a state</option>${Object.entries(STATE_NAMES).map(([code, name]) => `<option value="${code}"${String(values.state || '').toUpperCase() === code ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select>${fieldErrorHtml(errors, 'state')}</p>
    <p><label for="f-zip">ZIP (optional, only used for exact-ZIP matching of this user-added profile):</label> <input id="f-zip" name="zip" pattern="\\d{5}" value="${v('zip')}"${fieldAria(errors, 'zip')}>${fieldErrorHtml(errors, 'zip')}</p>
    <button type="submit">Submit for moderation</button></form>`;
}
function reportFormHtml(values = {}, errors = []) {
  const v = (k) => esc(values[k] == null ? '' : String(values[k]));
  return `<h1>Report a review</h1>
  <p>Reporting only flags the review for the moderation queue. It does not remove anything by itself.</p>
  ${abuseReportHtml(false)}
  <form action="/report" method="post">${formGuardFields()}
    ${formErrorsHtml(errors)}
    <input type="hidden" name="review_id" value="${v('review_id')}">
    <input type="hidden" name="priest_id" value="${v('priest_id')}">
    <p><label for="f-reason">Reason:</label> <select id="f-reason" name="reason" required${fieldAria(errors, 'reason')}><option value="">Choose</option>
      ${REPORT_REASONS.map((r) => `<option${values.reason === r ? ' selected' : ''}>${esc(r)}</option>`).join('')}</select>${fieldErrorHtml(errors, 'reason')}</p>
    <p><label for="f-details">Details (optional):</label><br><textarea id="f-details" name="details" rows="4" maxlength="2000"${fieldAria(errors, 'details')}>${v('details')}</textarea>${fieldErrorHtml(errors, 'details')}</p>
    <button type="submit">Submit report</button></form>`;
}
function correctionFormHtml(priestOrId, values = {}, errors = []) {
  const priest = priestOrId && typeof priestOrId === 'object' ? priestOrId : null;
  const priestId = priest ? priest.id : priestOrId;
  const v = (k) => esc(values[k] == null ? '' : String(values[k]));
  const type = values.type || 'correction';
  return `<h1>Correction, right of reply, or removal request</h1>
  ${priest ? `<p class="notice">You are acting on <strong>${esc(displayName(priest))}</strong>${priest.parish ? `, listed at <strong>${esc(priest.parish)}</strong>` : ''}${priest.city ? `, ${esc(priest.city)}${priest.state ? `, ${esc(priest.state)}` : ''}` : ''}. If this is not the priest you mean, stop and search again.</p>` : ''}
  <p>Use this form for a correction to a listing, a right of reply to a review, or a removal request. Submissions go to the moderation queue. Any contact details you provide are never published.</p>
  <p><strong>If you are this priest and want your profile removed:</strong> choose &ldquo;Removal request&rdquo; below. No reason is needed. This is a voluntary service, so a priest&rsquo;s own removal request is honored, his profile and reviews are unpublished, and he is not re-added unless he asks to return. Please leave an email address so we can confirm it is you and confirm the removal; we may verify through an official parish or diocese contact route where reasonably possible, and we never ask for identity documents.</p>
  <p>How it works: the owner reads every request, checks corrections against current diocese or parish sources, and verifies a priest's or parish's identity before publishing a reply. A published reply appears on the profile. Targets and the full process are in the <a href="/moderation">Content &amp; Moderation Policy</a>.</p>
  <form action="/correction" method="post">${formGuardFields()}
    ${formErrorsHtml(errors)}
    <input type="hidden" name="priest_id" value="${esc(priestId == null ? '' : String(priestId))}">
    <p><label for="f-type">Type:</label> <select id="f-type" name="type" required${fieldAria(errors, 'type')}><option value="correction"${type === 'correction' ? ' selected' : ''}>Correction</option><option value="reply"${type === 'reply' ? ' selected' : ''}>Right of reply</option><option value="removal"${type === 'removal' ? ' selected' : ''}>Removal request</option></select>${fieldErrorHtml(errors, 'type')}</p>
    <p><label for="f-details">Details (required for a correction or reply; optional for removal, no reason needed):</label><br><textarea id="f-details" name="details" rows="5" maxlength="3000"${fieldAria(errors, 'details')}>${v('details')}</textarea>${fieldErrorHtml(errors, 'details')}</p>
    <p><label for="f-contact">Email for confirmation (optional, never published):</label> <input id="f-contact" name="contact" maxlength="200" value="${v('contact')}"></p>
    <button type="submit">Submit</button></form>`;
}
function scheduleReportFormHtml(ent, values = {}, errors = []) {
  const v = (k) => esc(values[k] == null ? '' : String(values[k]));
  const intro = ent
    ? `<p>The Mass schedule shown for <strong>${esc(ent.name)}</strong> (${esc(ent.city)}, ${esc(ent.state)}) is copied from the parish's or diocese's own published schedule, with the source and the date it was checked shown under the times. If a time has changed, tell us here. Reports go to the moderation queue; a confirmed error gets the schedule corrected or hidden. Any contact details you provide are never published.</p>`
    : '<p>Reports go to the moderation queue. Any contact details you provide are never published.</p>';
  return `<h1>Report a wrong Mass time</h1>
  ${intro}
  <form action="/schedule-report" method="post">${formGuardFields()}
    ${formErrorsHtml(errors)}
    <input type="hidden" name="parish_id" value="${esc(ent ? ent.id : (values.parish_id || ''))}">
    <p><label for="f-details">What is wrong, and what should it be? (required):</label><br><textarea id="f-details" name="details" rows="5" maxlength="3000" required${fieldAria(errors, 'details')}>${v('details')}</textarea>${fieldErrorHtml(errors, 'details')}</p>
    <p><label for="f-contact">Contact (optional, never published):</label> <input id="f-contact" name="contact" maxlength="200" value="${v('contact')}"></p>
    <button type="submit">Submit report</button></form>`;
}
function legalFormHtml(values = {}, errors = []) {
  const v = (k) => esc(values[k] == null ? '' : String(values[k]));
  return `<h1>Legal notices</h1>
  ${statusLineHtml()}
  <p>Please identify the page address, the exact words or listing at issue, why you believe it is unlawful or inaccurate, the outcome you are requesting, and a contact address. A priest may simply ask to be removed. Serious concerns about crime or abuse should go to law enforcement or the diocese through proper channels, not this form.</p>
  <p>Use this form, or email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> with "Legal" in the subject line. Notices go to the moderation queue. We acknowledge them within 2 business days and decide them within 10 days.</p>
  <form action="/legal" method="post">${formGuardFields()}
    ${formErrorsHtml(errors)}
    <p><label for="f-category">Category:</label> <select id="f-category" name="category"><option value="accuracy">Accuracy or mistaken identity</option><option value="defamation">Allegedly unlawful statement</option><option value="privacy">Privacy or private information</option><option value="copyright">Copyright</option><option value="removal">Priest removal request</option><option value="other">Other</option></select></p>
    <p><label for="f-page">Page address:</label> <input id="f-page" name="page" maxlength="500" value="${v('page')}"></p>
    <p><label for="f-exact">Exact words or listing at issue:</label><br><textarea id="f-exact" name="exact" rows="3" maxlength="1500">${v('exact')}</textarea></p>
    <p><label for="f-outcome">Outcome requested:</label> <input id="f-outcome" name="outcome" maxlength="500" value="${v('outcome')}"></p>
    <p><label for="f-details">Notice and basis (required):</label><br><textarea id="f-details" name="details" rows="6" maxlength="5000" required${fieldAria(errors, 'details')}>${v('details')}</textarea>${fieldErrorHtml(errors, 'details')}</p>
    <p><label><input type="checkbox" name="good_faith" required> I confirm this notice is accurate and made in good faith, and I am the person affected or authorized to act for them, or I explain otherwise above.</label></p>
    <p><label for="f-contact">Email for acknowledgement (never published; without it we may be unable to acknowledge or ask follow-up questions):</label> <input id="f-contact" name="contact" type="email" maxlength="200" value="${v('contact')}"></p>
    <button type="submit">Submit notice</button></form>`;
}

app.get('/add-priest', (req, res) => res.send(page('Add a priest', addPriestFormHtml(), '', { canonical: '/add-priest', description: 'Add a priest who is missing from the RateMyFather directory. Submissions are held for moderation before going public.' })));
app.post('/add-priest', publicCsrf, publicFormGuard, submitLimiter, async (req, res) => {
  const name = strField(req.body.name);
  const fail = (errors) => res.status(400).send(page('Not submitted', addPriestFormHtml(req.body, errors), '', { canonical: '/add-priest', noindex: true }));
  if (!name) return fail([{ field: 'name', message: 'A name is required.' }]);
  if (name.length > 200) return fail([{ field: 'name', message: 'A name must be 200 characters or fewer.' }]);
  const zip = strField(req.body.zip);
  if (zip && !/^\d{5}$/.test(zip)) return fail([{ field: 'zip', message: 'ZIP must be five digits, or leave it blank.' }]);
  const parish = strField(req.body.parish, 200) || null;
  const city = strField(req.body.city, 100) || null;
  const stateRaw = strField(req.body.state).toUpperCase();
  if (!STATE_NAMES[stateRaw]) return fail([{ field: 'state', message: 'Choose the state or territory where he serves.' }]);
  const state = stateRaw;
  if (roleTitleAssignment(parish)) {
    return fail([{ field: 'parish', message: 'Please enter the parish or place itself, not his role title.' }]);
  }
  if (ownerActions.priestFieldProblem({ name, parish, city })) {
    return fail([{ field: 'name', message: 'Please enter only the priest and listing names, with no claims, contact details, or links.' }]);
  }
  // Voluntary opt-out / removal suppression: a STRONG recreation is
  // not even inserted; a plausible hold lands unpublished in the
  // owner queue, where every publish path refuses it. No reason named.
  if (await findSuppressedMatch((t, q) => pool.query(t, q), { name, parish, city, state, zip: zip || null }, null, { strongOnly: true })) {
    return fail([{ field: 'name', message: 'We cannot add this listing.' }]);
  }
  await pool.query(`INSERT INTO priests (name, parish, city, state, zip, source, user_added, status)
    VALUES ($1,$2,$3,$4,$5,'user_submitted',true,'pending')`,
    [name, parish, city, state, zip || null]);
  await audit('priest_submitted', 'priest', null, name);
  res.send(page('Submitted', '<h1>Thank you</h1><p>This priest has been submitted and is held for moderation. It will not appear publicly until an owner approves it.</p>'));
});

app.get('/report', async (req, res) => res.send(page('Report a review',
  reportFormHtml({ review_id: req.query.review || '', priest_id: req.query.priest || '' }),
  '', { canonical: '/report', noindex: true, description: 'Report a review on RateMyFather for the moderation queue.' })));
const REPORT_REASONS = ['Contains a factual allegation', 'Abusive or harassing', 'Private information', 'Wrong priest or mistaken identity', 'Impersonation', 'Copyright', 'Immediate safety concern', 'Spam', 'Other'];
app.post('/report', publicCsrf, publicFormGuard, submitLimiter, async (req, res) => {
  const fail = (errors) => res.status(400).send(page('Not submitted', reportFormHtml(req.body, errors), '', { canonical: '/report', noindex: true }));
  if (!REPORT_REASONS.includes(req.body.reason)) return fail([{ field: 'reason', message: 'Please choose a reason.' }]);
  if (strField(req.body.details).length > 2000) return fail([{ field: 'details', message: 'Details must be 2000 characters or fewer.' }]);
  const reason = req.body.reason;
  const details = strField(req.body.details, 2000) || null;
  // FKs are the last defense, not UX validation.
  const reviewId = numOrNull(req.body.review_id);
  let priestId = numOrNull(req.body.priest_id);
  if (reviewId) {
    const rv = (await pool.query(`SELECT priest_id FROM reviews WHERE id=$1 AND ${publicReviewSql()}`, [reviewId])).rows[0];
    if (!rv || (priestId && Number(rv.priest_id) !== priestId)) return fail([{ field: 'details', message: 'That review is not in the directory.' }]);
    priestId = Number(rv.priest_id);
  }
  if (priestId && !(await pool.query(`SELECT 1 FROM priests WHERE id=$1 AND status='approved' AND COALESCE(life_status,'') NOT IN (${GONE_LIFE_SQL})`, [priestId])).rows.length) {
    return fail([{ field: 'details', message: 'That priest is not in the directory.' }]);
  }
  await pool.query(`INSERT INTO reports (review_id, priest_id, reason, details) VALUES ($1,$2,$3,$4)`,
    [reviewId, priestId, reason, details]);
  await audit('report_submitted', 'report', null, reason);
  res.send(page('Report received', '<h1>Report received</h1><p>Thank you. The report has been flagged for the moderation queue. Nothing has been removed by this report alone.</p>'));
});

app.get('/priest/:id/correct', async (req, res) => {
  const hit = (await pool.query(`SELECT * FROM priests WHERE id=$1 AND status='approved' AND COALESCE(life_status,'') NOT IN (${GONE_LIFE_SQL})`, [req.params.id])).rows[0];
  if (!hit) return sendErrorPage(res, 404, notFoundPage());
  const type = ['correction', 'reply', 'removal'].includes(req.query.type) ? req.query.type : 'correction';
  return res.send(page('Correction or removal request',
    correctionFormHtml(hit, { type }), '', { canonical: `/priest/${esc(req.params.id)}/correct`, noindex: true, description: 'Correction, right of reply, or removal request for a RateMyFather priest profile.' }));
});
app.post('/correction', publicCsrf, publicFormGuard, submitLimiter, async (req, res) => {
  const priestId = numOrNull(req.body.priest_id);
  const details = strField(req.body.details);
  const fail = (errors) => res.status(400).send(page('Not submitted', correctionFormHtml(req.body.priest_id, req.body, errors), '', { noindex: true }));
  if (!priestId) return fail([{ field: 'details', message: 'Details and a priest are required. Please use the correction form on the priest profile.' }]);
  if (!['correction', 'reply', 'removal'].includes(req.body.type)) return fail([{ field: 'type', message: 'Please choose a type.' }]);
  if (!details && req.body.type !== 'removal') return fail([{ field: 'details', message: 'Details are required for a correction or reply. A removal request needs no reason.' }]);
  if (details.length > 3000) return fail([{ field: 'details', message: 'Details must be 3000 characters or fewer.' }]);
  const type = req.body.type;
  if (!(await pool.query(`SELECT 1 FROM priests WHERE id=$1 AND status='approved' AND COALESCE(life_status,'') NOT IN (${GONE_LIFE_SQL})`, [priestId])).rows.length) {
    return fail([{ field: 'details', message: 'That priest is not in the directory.' }]);
  }
  const contact = strField(req.body.contact, 200) || null;
  await pool.query(`INSERT INTO corrections (priest_id, type, details, contact) VALUES ($1,$2,$3,$4)`,
    [priestId, type, details || '(removal requested, no reason given)', contact]);
  await audit('correction_submitted', 'correction', null, type);
  res.send(page('Request received', type === 'removal'
    ? '<h1>Request received</h1><p>Thank you, Father, and thank you for your ministry. Your removal request needs no reason and will be honored. If you left an email address, we will confirm once your profile is unpublished. You will not be re-added unless you ask to return.</p>'
    : '<h1>Request received</h1><p>Thank you. Your request has been flagged for the moderation queue.</p>'));
});

// Wrong-time reports for parish Mass schedules (migration 017): the
// corrections queue with a parish target instead of a priest. Same
// moderation posture as everything else on the site: a report alone
// changes nothing; the owner re-checks against the parish or diocese
// and supersedes the stored schedule version if it is wrong.
app.get('/schedule-report/:parishId', async (req, res) => {
  const parishId = numOrNull(req.params.parishId);
  const ent = parishId ? (await pool.query(`SELECT id, name, city, state FROM parishes WHERE id=$1 AND status='active'`, [parishId])).rows[0] : null;
  if (!ent) return res.status(404).send(page('Not found', '<h1>Parish not found</h1><p>We do not have a listing for that parish. <a href="/browse">Browse the directory</a> instead.</p>'));
  res.send(page('Report a wrong Mass time', scheduleReportFormHtml(ent), '', { canonical: `/schedule-report/${ent.id}`, noindex: true, description: 'Report a wrong Mass time on RateMyFather for re-checking against the parish.' }));
});
app.post('/schedule-report', publicCsrf, publicFormGuard, submitLimiter, async (req, res) => {
  const parishId = numOrNull(req.body.parish_id);
  const details = strField(req.body.details);
  let ent = null;
  const fail = (errors) => res.status(400).send(page('Not submitted', scheduleReportFormHtml(ent, req.body, errors), '', { noindex: true }));
  if (!parishId) return fail([{ field: 'details', message: 'Details and a parish are required.' }]);
  if (!details) return fail([{ field: 'details', message: 'Details are required.' }]);
  if (details.length > 3000) return fail([{ field: 'details', message: 'Details must be 3000 characters or fewer.' }]);
  ent = (await pool.query(`SELECT id, name, city, state FROM parishes WHERE id=$1 AND status='active'`, [parishId])).rows[0] || null;
  if (!ent) return fail([{ field: 'details', message: 'That parish is not in the directory.' }]);
  const sched = await parishSchedule(parishId);
  const contact = strField(req.body.contact, 200) || null;
  await pool.query(`INSERT INTO corrections (priest_id, parish_id, schedule_version_id, type, details, contact) VALUES (NULL,$1,$2,'schedule',$3,$4)`,
    [parishId, sched ? sched.version.id : null, details, contact]);
  await audit('schedule_report_submitted', 'correction', null, 'schedule');
  res.send(page('Report received', '<h1>Report received</h1><p>Thank you. Your report has been flagged for the moderation queue. The schedule stays as published until it is re-checked against the parish or diocese.</p>'));
});

app.get('/legal', (req, res) => res.send(page('Legal notices', legalFormHtml(), '', { canonical: '/legal', description: 'Legal notices for RateMyFather: how to submit a notice about content on the site, and how notices are handled.' })));
app.post('/legal', publicCsrf, publicFormGuard, submitLimiter, async (req, res) => {
  const details = strField(req.body.details);
  const fail = (errors) => res.status(400).send(page('Not submitted', legalFormHtml(req.body, errors), '', { canonical: '/legal', noindex: true }));
  if (!details) return fail([{ field: 'details', message: 'Notice text is required.' }]);
  if (details.length > 5000) return fail([{ field: 'details', message: 'Notice text must be 5000 characters or fewer.' }]);
  const contact = strField(req.body.contact, 200) || null;
  if (contact && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) return fail([{ field: 'contact', message: 'Please enter a valid email address or leave it blank.' }]);
  if (!['on','true','1','yes'].includes(String(req.body.good_faith || '').toLowerCase())) return fail([{ field: 'details', message: 'Please confirm the notice is accurate and made in good faith.' }]);
  const structured = [`Category: ${strField(req.body.category, 80) || 'other'}`, `Page: ${strField(req.body.page, 500) || 'not supplied'}`, `Exact words or listing: ${strField(req.body.exact, 1500) || 'not supplied'}`, `Outcome requested: ${strField(req.body.outcome, 500) || 'not supplied'}`, '', details].join('\n');
  const pageRaw = strField(req.body.page, 500);
  const priestM = /\/priest\/(\d+)/.exec(pageRaw); const reviewM = /[?&#](?:review|review_id)=(\d+)/.exec(pageRaw);
  const inserted = await pool.query(`INSERT INTO legal_notices (details, contact, category, target_url, target_priest_id, target_review_id, severity) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [structured, contact, strField(req.body.category,80)||'other', pageRaw||null, priestM?Number(priestM[1]):null, reviewM?Number(reviewM[1]):null, ['defamation','privacy','removal','copyright','safety'].includes(req.body.category)?'high':'normal']);
  await audit('legal_notice_submitted', 'legal_notice', inserted.rows[0].id, '');
  // Interim hide (Dec 21, 2026): a specific notice (contact given,
  // exact words quoted from the review itself, serious category)
  // hides that review pending owner review, as Terms promise.
  // Quoted-words matching keeps this from becoming a heckler veto
  // on reviews the notice does not actually identify.
  let interimHidden = false;
  const exactWords = strField(req.body.exact, 1500).trim();
  if (reviewM && contact && exactWords.length >= 12 && ['defamation','privacy','copyright','safety'].includes(req.body.category)) {
    const rv = (await pool.query(`SELECT id, body FROM reviews WHERE id=$1 AND status='approved'`, [Number(reviewM[1])])).rows[0];
    if (rv && String(rv.body || '').toLowerCase().includes(exactWords.toLowerCase())) {
      await pool.query(`UPDATE reviews SET status='pending' WHERE id=$1 AND status='approved'`, [rv.id]);
      await audit('legal_interim_hide', 'review', rv.id, `legal_notice:${inserted.rows[0].id}`);
      interimHidden = true;
    }
  }
  res.send(page('Notice received', `<h1>Notice received</h1><p>Thank you. Your reference is <strong>RMF-${inserted.rows[0].id}</strong>. Save it for follow-up. ${interimHidden ? 'The identified review has been temporarily hidden while the notice is reviewed.' : 'The notice has been flagged for the moderation queue.'}</p>`));
});

// ---------- informational pages ----------

// Phase 3 trust copy (Dec 8, 2026): exact copy blocks A and F from the
// brief, shared so every surface says the same words.
const CONTACT_EMAIL = 'ratemyfather@gmail.com';
// Round 3 A5 / Phase 3 K-1: operator shown as RateMyFather, no
// personal name published. Pages are ready to take the legal name:
// set OPERATOR_LEGAL_NAME in the environment (owner-supplied only,
// never invented in code) and /terms, /contact and /privacy show it.
const OPERATOR_LEGAL_NAME = String(process.env.OPERATOR_LEGAL_NAME || '').trim();
function operatorLineHtml() {
  const who = OPERATOR_LEGAL_NAME
    ? `RateMyFather is operated by ${esc(OPERATOR_LEGAL_NAME)}, an independent operator.`
    : 'RateMyFather is an independent website run by a private operator.';
  return `<p>${who} It is not affiliated with, endorsed by or operated by the Catholic Church or any diocese, parish or religious order, and it is not affiliated with the publisher of the 2017 Official Catholic Directory. Contact: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>`;
}
function statusLineHtml() {
  return `<p class="small">Last updated: December 21, 2026. Operated by RateMyFather. Contact: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>`;
}
// One serious-concern source (lib/review-copy.js) for form, report,
// contact, moderation, How, held copy and chat.
function abuseReportHtml() { return SERIOUS_CONCERN_HTML; }
function infoPage(title, inner, opts = {}) { return page(title, `<div class="prose"><h1>${esc(title)}</h1>${opts.statusLine ? statusLineHtml() : ''}${inner}</div>`, '', opts); }
// ---------- place & diocese landing pages (audit items 10, 11) ----------
// Path-based landing pages exist only where the directory has real
// content: a city page needs at least CITY_PAGE_MIN listed priests
// (99 cities qualify) and a diocese or jurisdiction page needs at
// least DIOCESE_PAGE_MIN (89 qualify; the four directory-section codes
// are excluded — they are not places or jurisdictions). Below the
// threshold the route 404s and the place is reached through browse
// instead. Every figure on a landing page is computed live.
const CITY_PAGE_MIN = 30;
const DIOCESE_PAGE_MIN = 100;
// State landing pages (growth initiative Part 2, Dec 1, 2026): the
// keyword research found Pennsylvania's 1,562 listed priests make it
// the natural first state page, and the same meaningful-content test
// is applied as a general rule rather than a one-state special case —
// a state page exists only where the directory lists at least
// STATE_PAGE_MIN browse-visible priests. Seven states clear it today
// (NY, CA, IL, TX, PA, NJ, MA). Below it the route 404s, as the city
// and diocese routes do below theirs.
const STATE_PAGE_MIN = 1000;
// Parish pages (review acquisition strategy T2, Dec 1, 2026): a
// parish gets a page only where at least PARISH_PAGE_MIN priests are
// listed at it AND at least one of them is a verified current
// assignment or has an approved review — the anchor that keeps the
// page from being a bare name list. The page renders for every
// qualifying parish (it is the same-parish "second door" for
// reviewers), but only the indexable tier — PARISH_INDEX_MIN or more
// listed priests, or any rated priest — is indexed and listed in the
// sitemap; the rest render with noindex, the same discipline the
// thin-profile rule applies to profiles.
//
// Schedule path (owner-approved middle path, Dec 3, 2026): a parish
// holding a current, non-expired published Mass schedule (the
// content gate's own live-schedule test, PARISH_LIVE_SCHEDULE_SQL)
// also earns its page, whatever its listed priest count — the
// schedule is the page's content, rendered with its source and check
// date. The index tier does NOT move with it: a schedule page is
// indexed and sitemapped only where it independently clears
// PARISH_INDEX_MIN or has a rated priest, exactly as a count-gated
// page is. Today the path adds 52 pages, all in the Diocese of Erie
// (the only diocese with stored schedules), 51 of them noindex and
// exactly one sitemap URL (St. James, Erie). A parish whose schedule
// expires loses the page again unless it clears the count gate.
const PARISH_PAGE_MIN = 2;
const PARISH_INDEX_MIN = 3;
// Content gate (landing pages, Dec 3, 2026): the count gates above
// are a proxy for "this page has real content". A territory can also
// earn its page on the content itself, measured live from the data —
// never hardcoded to a place. Three tests, the same families at both
// levels, with the schedule count scaled to the territory (a diocese
// holds dozens of parishes; a city page needs a real local Mass-times
// section, not one token parish):
//   enrichedShare   — share of the territory's parish entities
//                     carrying identity data from an official source
//                     (address, website, phone, or a diocesan finder
//                     URL), not just the 2017 derivation
//   schedules       — parishes with a live stored schedule: a current
//                     version with at least one rule, checked within
//                     the year, so an expired schedule never counts
//   verifiedCurrent — browse-visible priests with a verified current
//                     assignment (vf_assignment_current)
// Only the Diocese of Erie qualifies today, at both levels (at the
// Dec 3, 2026 gate snapshot: diocese 63 of 67 parishes enriched, 55
// with live schedules, 63 verified current; Erie city: 19 of 21
// enriched, 17 with schedules, 22 verified current — these figures
// are a dated snapshot, not current values; the live metrics are
// whatever contentGateSets computes now, and public copy must take
// its numbers from there, never from this comment). The sets are
// recomputed from the data on a
// 10-minute cache: if the richness decays below the gate the pages go
// away again, and any territory that builds the same richness earns
// its pages the same way. The integrity battery mirrors this rule
// from these same constants (it extracts CONTENT_GATE from this
// file), so the gate lives in exactly one place.
const CONTENT_GATE = { enrichedShare: 0.6, dioceseSchedules: 50, citySchedules: 10, verifiedCurrent: 20 };
const PARISH_ENRICHED_SQL = `(par.address_line IS NOT NULL OR par.website_url IS NOT NULL OR par.phone IS NOT NULL OR par.diocese_finder_url IS NOT NULL)`;
const PARISH_LIVE_SCHEDULE_SQL = `EXISTS (SELECT 1 FROM worship_sites ws JOIN schedule_versions sv ON sv.worship_site_id = ws.id AND sv.status = 'current' AND sv.checked_at >= CURRENT_DATE - 365 WHERE ws.parish_id = par.id AND EXISTS (SELECT 1 FROM schedule_rules sr WHERE sr.schedule_version_id = sv.id))`;
let contentGateCache = { at: 0, dioceses: new Set(), cities: new Set(), dioList: [], cityList: [], dioMetrics: new Map(), cityMetrics: new Map() };
async function contentGateSets() {
  if (Date.now() - contentGateCache.at < 600e3) return contentGateCache;
  const sets = { at: Date.now(), dioceses: new Set(), cities: new Set(), dioList: [], cityList: [], dioMetrics: new Map(), cityMetrics: new Map() };
  try {
    const [dioPar, dioVc, cityPar, cityVc] = await Promise.all([
      pool.query(`SELECT par.diocese_code AS code, COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${PARISH_ENRICHED_SQL})::int AS enriched,
              COUNT(*) FILTER (WHERE ${PARISH_LIVE_SCHEDULE_SQL})::int AS scheduled
       FROM parishes par WHERE par.status = 'active' AND par.diocese_code IS NOT NULL AND par.diocese_code <> '' GROUP BY par.diocese_code`).then((r) => r.rows),
      pool.query(`SELECT diocese_code AS code, COUNT(*)::int AS vc FROM priests WHERE status = 'approved' AND ${ACTIVE_WHERE} AND ${verifiedCurrentSqlFor('')} AND diocese_code IS NOT NULL AND diocese_code <> '' GROUP BY diocese_code`).then((r) => r.rows),
      pool.query(`SELECT par.state, par.city, COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${PARISH_ENRICHED_SQL})::int AS enriched,
              COUNT(*) FILTER (WHERE ${PARISH_LIVE_SCHEDULE_SQL})::int AS scheduled
       FROM parishes par WHERE par.status = 'active' AND par.city IS NOT NULL AND par.city <> '' AND par.state IS NOT NULL AND par.state <> '' GROUP BY par.state, par.city`).then((r) => r.rows),
      pool.query(`SELECT state, city, COUNT(*)::int AS vc FROM priests WHERE status = 'approved' AND ${ACTIVE_WHERE} AND ${verifiedCurrentSqlFor('')} AND city IS NOT NULL AND city <> '' AND state IS NOT NULL AND state <> '' GROUP BY state, city`).then((r) => r.rows),
    ]);
    const dioVcMap = new Map(dioVc.map((r) => [r.code, r.vc]));
    for (const r of dioPar) {
      const m = { total: r.total, enriched: r.enriched, scheduled: r.scheduled, vc: dioVcMap.get(r.code) || 0 };
      sets.dioMetrics.set(r.code, m);
      if (!SECTION_CODE_LABELS[r.code] && m.total > 0 && m.enriched / m.total >= CONTENT_GATE.enrichedShare && m.scheduled >= CONTENT_GATE.dioceseSchedules && m.vc >= CONTENT_GATE.verifiedCurrent) {
        sets.dioceses.add(r.code); sets.dioList.push(r.code);
      }
    }
    const cityVcMap = new Map(cityVc.map((r) => [`${r.state}|${String(r.city).toUpperCase()}`, r.vc]));
    for (const r of cityPar) {
      const key = `${r.state}|${String(r.city).toUpperCase()}`;
      const m = { total: r.total, enriched: r.enriched, scheduled: r.scheduled, vc: cityVcMap.get(key) || 0 };
      sets.cityMetrics.set(key, m);
      if (m.total > 0 && m.enriched / m.total >= CONTENT_GATE.enrichedShare && m.scheduled >= CONTENT_GATE.citySchedules && m.vc >= CONTENT_GATE.verifiedCurrent) {
        sets.cities.add(key); sets.cityList.push({ state: r.state, city: r.city });
      }
    }
  } catch (e) { console.error('content gate failed', e.message); return contentGateCache; }
  contentGateCache = sets;
  return sets;
}
// The parish entities of one territory (a diocese, or one city), with
// the two content flags the landing sections render from. Only called
// for territories the content metrics say carry this content, so the
// sections below never list derived-only parishes.
async function territoryParishRows(whereSql, params) {
  try {
    return (await pool.query(
      `SELECT par.id, par.name, par.city, par.state, par.address_line, par.website_url, par.phone,
              ${PARISH_ENRICHED_SQL} AS enriched, ${PARISH_LIVE_SCHEDULE_SQL} AS scheduled
       FROM parishes par WHERE par.status = 'active' AND ${whereSql} ORDER BY par.city, par.name`, params)).rows;
  } catch (e) { console.error('territory parishes failed', e.message); return []; }
}
// Which of a territory's parish entities have a parish page: the
// parish route's own gate (parishPageInfo) evaluated in bulk over the
// priest groups the entities were derived from, keyed by the same
// normalized composite parishEntity uses.
async function parishLinkMap(whereSql, params) {
  const map = new Map();
  try {
    const rows = (await pool.query(
      `SELECT p.parish, p.city, p.state, COUNT(DISTINCT p.id)::int AS n,
              COUNT(DISTINCT p.id) FILTER (WHERE ${VERIFIED_CURRENT_SQL_P})::int AS vc,
              COUNT(DISTINCT r.priest_id)::int AS rated
       FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status = 'approved'
       WHERE p.status = 'approved' AND ${ACTIVE_WHERE_P} AND (p.parish, p.city, p.state) IN (SELECT par.name, par.city, par.state FROM parishes par WHERE par.status = 'active' AND ${whereSql})
       GROUP BY p.parish, p.city, p.state`, params)).rows;
    for (const g of rows) map.set(parishMatchKey(g.parish, g.city, g.state), g.n >= PARISH_PAGE_MIN && (g.vc >= 1 || g.rated >= 1));
  } catch (e) { console.error('parish link map failed', e.message); }
  // Schedule path (see PARISH_PAGE_MIN above): a territory parish
  // whose entity carries a live stored schedule has a page whatever
  // its priest count — including the parishes with no browse-visible
  // priest group at all, which the query above cannot see — so its
  // name links too.
  try {
    const entRows = (await pool.query(
      `SELECT par.name, par.city, par.state FROM parishes par WHERE par.status = 'active' AND ${whereSql} AND ${PARISH_LIVE_SCHEDULE_SQL}`, params)).rows;
    for (const e of entRows) {
      if (assignmentKind({ parish: e.name }) !== 'parish') continue;
      const k = parishMatchKey(e.name, e.city, e.state);
      if (!map.get(k)) map.set(k, true);
    }
  } catch (e) { console.error('parish link map schedule pass failed', e.message); }
  return map;
}
// The Mass-times section shared by the content-gated landing pages:
// the territory's parishes with live stored schedules, grouped by
// city, each linking to its parish page where that page exists (the
// schedule itself lives there, with its provenance and freshness).
function massTimesSectionHtml(terrParishes, linkMap, heading) {
  const sched = terrParishes.filter((r) => r.scheduled);
  if (!sched.length) return '';
  const byCity = new Map();
  for (const r of sched) { const k = [r.city, r.state].filter(Boolean).join(', ') || 'Other listings'; if (!byCity.has(k)) byCity.set(k, []); byCity.get(k).push(r); }
  const item = (r) => linkMap.get(parishMatchKey(r.name, r.city, r.state))
    ? `<li><a href="${parishLandingPath(r.state, r.city, r.name)}">${esc(r.name)}</a></li>`
    : `<li>${esc(r.name)}</li>`;
  const groups = [...byCity.entries()].map(([place, rs]) =>
    (byCity.size > 1 ? `<h3>${esc(place)}</h3>` : '') + `<ul class="landing-list">${rs.map(item).join('')}</ul>`).join('');
  return `<section class="home-section"><div class="section-head"><h2>${esc(heading)}</h2><p class="lede">Weekly Mass times for these parishes are gathered from diocesan and parish sources. Where a parish has its own page here, its times are shown there with the source they came from and the date they were last checked; a schedule that has not been rechecked within a year stops being shown.</p></div>${groups}</section>`;
}
// The parishes section on a content-gated diocese page: every parish
// entity of the diocese — enriched ones with the address, website,
// and phone an official source supplied; identity-only ones by name
// and city, as their parish pages present them — with a Mass-times
// marker on the parishes carrying a live schedule.
function dioceseParishesHtml(terrParishes, linkMap, kindLabel) {
  if (!terrParishes.length) return '';
  const item = (r) => {
    const nameHtml = linkMap.get(parishMatchKey(r.name, r.city, r.state))
      ? `<a href="${parishLandingPath(r.state, r.city, r.name)}">${esc(r.name)}</a>` : esc(r.name);
    const bits = [];
    if (r.enriched) {
      if (r.address_line) bits.push(esc([r.address_line, r.city, r.state].filter(Boolean).join(', ')));
      else if (r.city) bits.push(esc([r.city, r.state].filter(Boolean).join(', ')));
      if (r.website_url) bits.push(`<a href="${esc(safeHttpUrl(r.website_url) || '#')}" target="_blank" rel="noopener">Parish website <span aria-hidden="true">&#8599;</span></a>`);
      if (r.phone) bits.push(esc(r.phone));
    } else if (r.city) bits.push(esc([r.city, r.state].filter(Boolean).join(', ')));
    if (r.scheduled) bits.push(linkMap.get(parishMatchKey(r.name, r.city, r.state)) ? `<a href="${parishLandingPath(r.state, r.city, r.name)}">Mass times</a>` : 'Mass times');
    return `<li>${nameHtml}${bits.length ? ` &middot; ${bits.join(' &middot; ')}` : ''}</li>`;
  };
  return `<section class="home-section"><div class="section-head"><h2>Parishes of the ${esc(kindLabel)}</h2></div><ul class="landing-list">${terrParishes.map(item).join('')}</ul></section>`;
}
function slugifyPlace(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/['\u2019.]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
function oldSlugifyPlace(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
// Role text in parentheses is not part of a location name (P1-5).
function cleanLocationName(name) {
  return String(name || '').replace(/\s*\((?:pastor|administrator|in res\.?|in residence|associate pastor|parochial vicar|chaplain|rector)[^)]*\)\s*$/i, '').trim();
}
function locationKind(name) {
  const n = cleanLocationName(name);
  // R6-2: the typed classifier in lib/verification-facts.js decides
  // first, so a tribunal, abbey, priory or foundation can never be a
  // parish page here while typed non-parish there. The legacy rules
  // below only refine names the typed classifier leaves as parish.
  if (assignmentKind({ parish: n }) === 'section') return 'section';
  const typed = locationTypeOf(n);
  if (typed && typed !== 'parish') return typed === 'religious_house' || typed === 'monastery' || typed === 'abbey' ? 'residence' : typed;
  if (/\b(archdiocese|diocese) of\b|\bchancery\b|\bpastoral center\b|\bseminary\b|\bjesuit community\b|\bheadquarters\b/i.test(n)) return 'office';
  // Round 3 A3: non-parishes filed as parishes move to /location/.
  // Genuine parishes that merely contain a term stay: a church/parish/
  // cathedral/basilica name, "(Roman) Catholic Community" and
  // "Parish Community" parish names, ethnic Catholic Centers that are
  // parish missions, and place names like Center Ridge.
  const parishNamed = /\b(church|parish|cathedral|basilica)\b/i.test(n);
  if (/\bmission cent(er|re)\b/i.test(n)) return 'order';
  if (/\b(friary|motherhouse)\b/i.test(n) && !parishNamed) return 'residence';
  // R5-5: religious houses and archabbeys are residences, not
  // parishes. Catholic Community / Parish Community parish names
  // stay parishes.
  if (/\b(house|archabbey)\b/i.test(n) && !parishNamed
      && !/\b(roman catholic|catholic|parish) community\b/i.test(n)) return 'residence';
  if (/\binstitute\b/i.test(n)) return /correctional|corrections/i.test(n) ? 'chaplaincy' : 'education';
  if (/\bcommunity\b/i.test(n) && !parishNamed
      && !/\b(roman catholic|catholic|parish) community\b/i.test(n)) return 'order';
  if (/\b(center|centre)\b/i.test(n) && !parishNamed
      && !/\b(korean|vietnamese|haitian|spanish|eritrean|polish)[^,]*catholic cent(er|re)\b/i.test(n)
      && !/\bcenter ridge\b/i.test(n)) {
    if (/medical|health|nursing|rehabilitation|care cent/i.test(n)) return 'healthcare';
    if (/correction/i.test(n)) return 'chaplaincy';
    if (/student|newman|campus/i.test(n)) return 'education';
    return 'order';
  }
  return assignmentKind({ parish: n });
}
function consensusLocationType(types, parish) {
  const uniq = [...new Set((types || []).filter((t) => LOCATION_TYPES.includes(t)))];
  if (uniq.length > 1) return 'conflict';
  if (!uniq.length) return null;
  return resolveLocationType(parish, uniq[0]) || 'conflict';
}
function locationLandingPath(state, city, parish, explicitType) {
  const typed = explicitType === 'conflict' ? 'conflict' : (LOCATION_TYPES.includes(explicitType) ? (resolveLocationType(parish, explicitType) || 'conflict') : null);
  const base = typed ? (typed === 'parish' ? 'parish' : 'location') : (locationKind(parish) === 'parish' ? 'parish' : 'location');
  return `/${base}/${slugifyPlace(state)}/${slugifyPlace(city)}/${slugifyPlace(cleanLocationName(parish))}`;
}
function cityLandingPath(state, city) { return `/place/${slugifyPlace(state)}/${slugifyPlace(city)}`; }
// Resolve a URL state segment to the stored value: US codes, the
// outside-US group, and legacy aliases (d.c. for DC, it for Italy).
function resolveStateSegment(seg) {
  const raw = String(seg || '').toLowerCase();
  if (raw === OUTSIDE_US) return OUTSIDE_US;
  if (raw === 'd.c.' || raw === 'dc') return 'DC';
  if (raw === 'it') return 'Italy';
  const upper = raw.toUpperCase();
  if (STATE_NAMES[upper]) return upper;
  const hit = NON_US_STATES.find((v) => slugifyPlace(v) === raw);
  return hit || null;
}
const OFFICIAL_DIOCESE_NAMES = {
  ATL: 'Archdiocese of Atlanta', BAL: 'Archdiocese of Baltimore', BO: 'Archdiocese of Boston',
  CHI: 'Archdiocese of Chicago', CIN: 'Archdiocese of Cincinnati', DEN: 'Archdiocese of Denver',
  DET: 'Archdiocese of Detroit', GAL: 'Archdiocese of Galveston-Houston', HRT: 'Archdiocese of Hartford',
  IND: 'Archdiocese of Indianapolis', KCK: 'Archdiocese of Kansas City in Kansas', LA: 'Archdiocese of Los Angeles',
  MIA: 'Archdiocese of Miami', MIL: 'Archdiocese of Milwaukee', NEW: 'Archdiocese of Newark',
  NO: 'Archdiocese of New Orleans', NY: 'Archdiocese of New York', OM: 'Archdiocese of Omaha',
  P: 'Archdiocese of Portland in Oregon', PH: 'Archdiocese of Philadelphia', SAT: 'Archdiocese of San Antonio',
  SFE: 'Archdiocese of Santa Fe', SFR: 'Archdiocese of San Francisco', SEA: 'Archdiocese of Seattle',
  SJN: 'Archdiocese of San Juan de Puerto Rico', STL: 'Archdiocese of St. Louis',
  STP: 'Archdiocese of Saint Paul and Minneapolis', WDC: 'Archdiocese of Washington',
  MO: 'Archdiocese for the Military Services, USA', KC: 'Diocese of Kansas City-St. Joseph',
  VEN: 'Diocese of Venice in Florida', JOL: 'Diocese of Joliet in Illinois', ORG: 'Diocese of Orange in California',
  // R2-2 (Dec 11 re-audit): archdioceses the live site was calling
  // dioceses, plus the Byzantine eparchy the code comments already
  // establish. Names keep the stored short name so slugs do not move.
  L: 'Archdiocese of Louisville', DUB: 'Archdiocese of Dubuque',
  OKL: 'Archdiocese of Oklahoma City', AGN: 'Archdiocese of Agaña',
  ANC: 'Archdiocese of Anchorage', MOB: 'Archdiocese of Mobile',
  LAV: 'Archdiocese of Las Vegas', PSC: 'Eparchy of Passaic (Byzantine)',
};
function dioceseOfficialName(code) {
  if (OFFICIAL_DIOCESE_NAMES[code]) return OFFICIAL_DIOCESE_NAMES[code];
  if (DIOCESE_NAMES[code]) return `Diocese of ${DIOCESE_NAMES[code]}`;
  return dioceseName(code);
}
function dioceseSlug(code) {
  if (code === 'MO') return 'military-services';
  const official = dioceseOfficialName(code);
  const short = official.replace(/^(Archdiocese|Diocese|Eparchy|Archeparchy|Ordinariate) (of|for the) /, '');
  return slugifyPlace(short);
}
function dioceseCodeForSlug(slug) {
  const want = String(slug || '').toLowerCase();
  for (const code of [...Object.keys(DIOCESE_NAMES), ...Object.keys(EPARCHY_NAMES)]) {
    if (dioceseSlug(code) === want) return code;
  }
  return null;
}
function dioceseLandingPath(code) { return `/diocese/${dioceseSlug(code)}`; }
function stateLandingPath(state) {
  if (isNonUsState(state)) return '/state/outside-us';
  return `/state/${slugifyPlace(state)}`;
}
function parishLandingPath(state, city, parish, explicitType) { return locationLandingPath(state, city, parish, explicitType); }
// Whether one parish entity carries a live stored schedule, under
// exactly the content gate's definition (PARISH_LIVE_SCHEDULE_SQL:
// a current version with at least one rule, checked within the
// year — past that the schedule block's own Expired band hides it,
// so an expired schedule never counts here either). Every failure
// degrades to false, the same discipline as parishEntity.
async function parishEntityHasLiveSchedule(ent) {
  if (!ent || !ent.id) return false;
  try {
    const r = (await pool.query(
      `SELECT ${PARISH_LIVE_SCHEDULE_SQL} AS live FROM parishes par WHERE par.id = $1`, [ent.id])).rows[0];
    return !!(r && r.live);
  } catch (e) { console.error('parish schedule gate failed', e.message); return false; }
}
// The parish-page gate, in one place so the route, the sitemap, and
// every link to a parish page agree. Returns the group's figures when
// the parish qualifies, null when it does not (including when the
// stored listing is not a parish at all under the site's own
// classification).
async function parishPageInfo(parish, city, state) {
  if (!parish || !city || !state) return null;
  const r = (await pool.query(
    `SELECT COUNT(DISTINCT p.id)::int AS n,
            COUNT(DISTINCT p.id) FILTER (WHERE ${VERIFIED_CURRENT_SQL_P})::int AS vc,
            COUNT(DISTINCT r.priest_id)::int AS rated
     FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
     WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.parish=$1 AND p.city=$2 AND p.state=$3`,
    [parish, city, state])).rows[0];
  const n = r ? r.n : 0, vc = r ? r.vc : 0, rated = r ? r.rated : 0;
  if (n >= 1) {
    return { n, vc, rated, indexable: vc >= 1 || rated >= 1 };
  }
  // Schedule path (see PARISH_PAGE_MIN above): a live published
  // schedule earns the page on its own content. The indexable test
  // is the same expression as the count path's — the tier does not
  // move — so a schedule page is indexed only where it independently
  // clears PARISH_INDEX_MIN or has a rated priest.
  const ent = await parishEntity(parish, city, state);
  if (ent && await parishEntityHasLiveSchedule(ent)) {
    return { n, vc, rated, indexable: vc >= 1 || rated >= 1, viaSchedule: true };
  }
  return null;
}
// The parish entity (migration 015, Mass schedules proposal Phase 0):
// identity data for a parish — address, website, phone, and its page
// on the diocese's official finder — keyed by the same normalized
// (parish|city|state) composite the derivation groups priest rows
// on. Returns null when no entity covers the group (non-parish
// listings have none) or when the table is not there yet, so every
// surface degrades to exactly its pre-entity rendering.
function parishMatchKey(parish, city, state) {
  const part = (s) => String(s || '').trim().toLowerCase();
  return part(parish) + '|' + part(city) + '|' + String(state || '').trim().toUpperCase();
}
async function parishEntity(parish, city, state) {
  try {
    const r = (await pool.query(
      `SELECT id, name, address_line, city, state, zip, website_url, phone, diocese_code, diocese_finder_url
       FROM parishes WHERE match_key = $1 AND status = 'active'`,
      [parishMatchKey(parish, city, state)])).rows[0];
    return r || null;
  } catch (e) { console.error('parish entity lookup failed', e.message); return null; }
}
// The identity line on a parish page: the parish's street address and
// its own website, where an official source supplied them. Renders
// nothing when the entity carries neither, so an identity-only parish
// page looks exactly as it did before Phase 0.
function parishIdentityHtml(ent) {
  if (!ent) return '';
  const parts = [];
  if (ent.address_line) {
    const addr = [ent.address_line, ent.city, ent.state].filter(Boolean).join(', ') + (ent.zip ? ' ' + ent.zip : '');
    parts.push(esc(addr));
  }
  if (ent.website_url) {
    parts.push(`<a class="tap-link" href="${esc(safeHttpUrl(ent.website_url) || '#')}" target="_blank" rel="noopener">Parish website <span aria-hidden="true">&#8599;</span></a>`);
  }
  if (!parts.length) return '';
  return `<p class="small parish-identity">${parts.join(' &middot; ')}</p>`;
}
// ---------- Mass schedules (migration 017, proposal Phase 1: Erie pilot) ----------
// A parish's current stored schedule, read through its primary
// worship site. Returns null when the parish has no current version
// with rules, so the page renders exactly its pre-pilot form (the
// link-out box only). Every failure degrades silently to null, the
// same discipline as parishEntity.
async function parishSchedule(parishId) {
  try {
    const site = (await pool.query(
      `SELECT id, name FROM worship_sites WHERE parish_id=$1 ORDER BY is_primary DESC, id LIMIT 1`, [parishId])).rows[0];
    if (!site) return null;
    const version = (await pool.query(
      `SELECT * FROM schedule_versions WHERE worship_site_id=$1 AND status='current' ORDER BY id DESC LIMIT 1`, [site.id])).rows[0];
    if (!version) return null;
    const rules = (await pool.query(
      `SELECT * FROM schedule_rules WHERE schedule_version_id=$1 ORDER BY day_of_week NULLS LAST, start_time`, [version.id])).rows;
    if (!rules.length) return null;
    return { site, version, rules };
  } catch (e) { console.error('parish schedule lookup failed', e.message); return null; }
}
// Staleness bands (proposal section 5.2): a schedule is only as good
// as its last check. Fresh up to 90 days, Aging to 180, Stale to 365;
// past that it is Expired and the block hides entirely, falling back
// to the link-out behavior the site has always had.
function scheduleAgeDays(checkedAt) {
  if (!checkedAt) return Infinity;
  const d = checkedAt instanceof Date ? checkedAt : new Date(String(checkedAt).slice(0, 10) + 'T00:00:00');
  if (isNaN(d.getTime())) return Infinity;
  const ymd = (x) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate());
  return Math.floor((ymd(new Date()) - ymd(d)) / 86400000);
}
function scheduleFreshness(checkedAt) {
  const days = scheduleAgeDays(checkedAt);
  if (days <= 90) return 'fresh';
  if (days <= 180) return 'aging';
  if (days <= 365) return 'stale';
  return 'expired';
}
function fmtTimeVal(t) {
  if (!t) return '';
  const m = String(t).match(/^(\d{1,2}):(\d{2})/);
  if (!m) return String(t);
  let h = Number(m[1]);
  const suffix = h >= 12 ? 'p.m.' : 'a.m.';
  h = h % 12; if (h === 0) h = 12;
  return `${h}:${m[2]} ${suffix}`;
}
function fmtCheckedDate(d) {
  if (!d) return '';
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  if (d instanceof Date) return `${months[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
  const m = String(d).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(d);
  return `${months[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}
const SCHED_DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SCHED_LANG_LABELS = { es: 'Spanish', la: 'Latin', pl: 'Polish', vi: 'Vietnamese', tl: 'Tagalog', fr: 'French', it: 'Italian', pt: 'Portuguese', de: 'German', ko: 'Korean' };
// The schedule block on a parish page: weekly Mass times grouped
// Sunday first (the Saturday vigil labelled as the vigil it is),
// then weekdays, then the holy-day pattern exactly as published.
// The provenance badge uses the site's verification language and
// names the source; Aging and Stale schedules carry a visible
// may-be-out-of-date note; Expired renders nothing at all.
function scheduleBlockHtml(sched, ent) {
  if (!sched || !ent) return '';
  const { version, rules } = sched;
  const fresh = scheduleFreshness(version.checked_at);
  if (fresh === 'expired') return '';
  const mass = rules.filter((r) => r.service_type === 'mass');
  if (!mass.length) return '';
  const timesList = (rs) => rs.slice().sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)))
    .map((r) => {
      const extra = [];
      if (r.language && SCHED_LANG_LABELS[r.language]) extra.push(SCHED_LANG_LABELS[r.language]);
      if (r.note) extra.push(r.note);
      return fmtTimeVal(r.start_time) + (extra.length ? ` (${esc(extra.join('; '))})` : '');
    }).join('; ');
  const byDay = (d) => mass.filter((r) => r.day_of_week === d && !r.is_vigil);
  const rows = [];
  const sun = byDay(0);
  if (sun.length) rows.push(['Sunday', sun]);
  const vigil = mass.filter((r) => r.is_vigil);
  if (vigil.length) rows.push(['Saturday vigil', vigil]);
  const wd = [1, 2, 3, 4, 5].map((d) => byDay(d));
  if (wd.some((rs) => rs.length)) {
    const sig = wd.map((rs) => rs.map((r) => String(r.start_time)).join(','));
    if (wd[0].length && sig.every((s) => s === sig[0])) rows.push(['Monday to Friday', wd[0]]);
    else [1, 2, 3, 4, 5].forEach((d, i) => { if (wd[i].length) rows.push([SCHED_DAY_NAMES[d], wd[i]]); });
  }
  const sat = byDay(6);
  if (sat.length) rows.push(['Saturday', sat]);
  const hdv = mass.filter((r) => r.occasion === 'holy_day_vigil');
  if (hdv.length) rows.push(['Vigil of holy day', hdv]);
  const hd = mass.filter((r) => r.occasion === 'holy_day');
  if (hd.length) rows.push(['Holy day', hd]);
  if (!rows.length) return '';
  const checked = fmtCheckedDate(version.checked_at);
  let badge;
  if (version.source_type === 'diocese_site') {
    const dio = ent.diocese_code ? dioceseOfficialName(ent.diocese_code) : '';
    badge = `Schedule from the ${dio ? esc(dio) : 'diocesan'} parish page &middot; Checked ${esc(checked)}`;
  } else if (version.source_type === 'official_site') {
    badge = `Schedule from the parish website &middot; Checked ${esc(checked)}`;
  } else if (version.source_type === 'parish_submitted') {
    badge = `Schedule provided by the parish &middot; Updated ${esc(checked)}`;
  } else {
    badge = `Schedule checked ${esc(checked)}`;
  }
  const staleNote = fresh === 'fresh' ? ''
    : `<p class="small"><strong>May be out of date:</strong> this schedule was last checked on ${esc(checked)}. Schedules change, so please confirm with the parish before you go.</p>`;
  return `<section class="mass-schedule-box card--ruled" aria-label="Mass schedule">
    <h3>Mass times at ${esc(ent.name)}</h3>
    <dl class="sched-list">${rows.map(([label, rs]) => `<div class="sched-row"><dt>${esc(label)}</dt><dd>${timesList(rs)}</dd></div>`).join('')}</dl>
    ${version.notes ? `<p class="small">${esc(version.notes)}</p>` : ''}
    <p class="small">${badge} &middot; <a class="tap-link" href="${esc(safeHttpUrl(version.source_url) || '#')}" target="_blank" rel="noopener">Source <span aria-hidden="true">&#8599;</span></a></p>
    ${staleNote}
    <p class="small">Wrong time? <a class="tap-link" href="/schedule-report/${ent.id}">Report a wrong time</a> and it will be re-checked against the parish.</p>
  </section>`;
}
const PROFILE_LASTMOD_SQL = `GREATEST(COALESCE(p.vf_current_as_of, DATE '1900-01-01'), COALESCE(p.verified_at, DATE '1900-01-01'), COALESCE((SELECT MAX(rv.created_at)::date FROM reviews rv WHERE rv.priest_id = p.id AND rv.status='approved'), DATE '1900-01-01'), p.created_at::date)`;
// Sitemap/indexation (Dec 16, 2026): primary profiles, plus the
// rated-secondary exception so review history stays indexed. Unrated
// verified non-parish / non-US / historical profiles leave the
// sitemap; their pages still work and stay findable by name.
const INDEXABLE_PROFILE_SQL = `((${CURRENT_US_PARISH_SQL_P}) OR EXISTS (SELECT 1 FROM reviews rv WHERE rv.priest_id = p.id AND rv.status='approved'))`;
async function landingPaths() {
  const cities = (await pool.query(
    `SELECT p.state, p.city, MAX(${PROFILE_LASTMOD_SQL}) AS lastmod FROM priests p
     WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.city IS NOT NULL AND p.city <> '' AND p.state IS NOT NULL AND p.state <> ''
     GROUP BY p.state, p.city
     HAVING COUNT(*) FILTER (WHERE ${INDEXABLE_PROFILE_SQL}) >= 3 ORDER BY p.state, p.city`)).rows;
  const dioceses = (await pool.query(
    `SELECT p.diocese_code, MAX(${PROFILE_LASTMOD_SQL}) AS lastmod FROM priests p
     WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.diocese_code IS NOT NULL AND p.diocese_code <> ''
     GROUP BY p.diocese_code ORDER BY p.diocese_code`)).rows
    .filter((r) => !SECTION_CODE_LABELS[r.diocese_code] && (DIOCESE_NAMES[r.diocese_code] || EPARCHY_NAMES[r.diocese_code]));
  const stateRows = (await pool.query(
    `SELECT p.state, MAX(${PROFILE_LASTMOD_SQL}) AS lastmod FROM priests p
     WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.state IS NOT NULL AND p.state <> ''
     GROUP BY p.state`)).rows;
  const stateMap = new Map(stateRows.map((r) => [r.state, r.lastmod]));
  const states = Object.keys(STATE_NAMES).map((state) => ({ state, lastmod: stateMap.get(state) || null }));
  const parishGroups = (await pool.query(
    `SELECT p.parish, p.city, p.state, COUNT(DISTINCT p.id)::int AS n,
            COUNT(DISTINCT p.id) FILTER (WHERE ${VERIFIED_CURRENT_SQL_P})::int AS vc,
            COUNT(DISTINCT r.priest_id)::int AS rated,
            (array_agg(DISTINCT p.assignment_location_type) FILTER (WHERE p.assignment_location_type IS NOT NULL)) AS location_types,
            MAX(${PROFILE_LASTMOD_SQL}) AS lastmod
     FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
     WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.parish IS NOT NULL AND p.parish <> '' AND p.city IS NOT NULL AND p.city <> '' AND p.state IS NOT NULL AND p.state <> ''
     GROUP BY p.parish, p.city, p.state
     HAVING COUNT(DISTINCT p.id) FILTER (WHERE ${VERIFIED_CURRENT_SQL_P}) >= 1 OR COUNT(DISTINCT r.priest_id) >= 1`)).rows;
  const seenLoc = new Set();
  const parishes = [];
  for (const g of parishGroups) {
    if (locationKind(g.parish) === 'section') continue;
    g.location_type = consensusLocationType(g.location_types, g.parish);
    const path = locationLandingPath(g.state, g.city, g.parish, g.location_type);
    if (seenLoc.has(path)) continue;
    seenLoc.add(path);
    parishes.push(g);
  }
  return { cities, dioceses, states, parishes };
}
function breadcrumbsHtml(items) {
  const parts = items.map((it, i) => {
    const last = i === items.length - 1;
    if (last || !it.href) return `<span aria-current="page">${esc(it.label)}</span>`;
    return `<a href="${it.href}">${esc(it.label)}</a>`;
  });
  return `<nav class="breadcrumbs" aria-label="Breadcrumb">${parts.join(' <span aria-hidden="true">&rsaquo;</span> ')}</nav>`;
}
// BreadcrumbList JSON-LD twin of breadcrumbsHtml (Part 1 batch,
// Dec 1, 2026): same labels, same order; the last item, which has no
// href in the HTML crumbs, points at the page's own canonical path.
function breadcrumbLd(items, lastPath) {
  return {
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => {
      const el = { '@type': 'ListItem', position: i + 1, name: it.label };
      const href = it.href || lastPath;
      if (href) el.item = SITE_URL + href;
      return el;
    }),
  };
}
async function landingTopRated(extraWhere, params, means) {
  return (await pool.query(
    `SELECT p.*, COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability
     FROM priests p JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
     WHERE p.status='approved' AND ${CURRENT_US_PARISH_SQL_P} AND ${extraWhere}
     GROUP BY p.id ORDER BY ${shrunkSql('(AVG(r.homily) + AVG(r.likability)) / 2', meansOverallC(means))} DESC, COUNT(r.id) DESC, p.id LIMIT 6`, params)).rows;
}
app.get('/state/:state/priests/:letter', async (req, res) => {
  const state = String(req.params.state || '').toUpperCase().slice(0, 2);
  const letter = String(req.params.letter || '').toUpperCase().slice(0, 1);
  if (!STATE_NAMES[state] || !/^[A-Z]$/.test(letter)) {
    return res.status(404).send(page('Not found', '<h1>Not found</h1><p>We do not have that page. <a href="/browse">Browse the directory</a> instead.</p>'));
  }
  const rows = (await pool.query(
    `SELECT p.id, p.name, p.parish, p.city, p.state, p.user_added, p.vf_assignment_current, p.vf_source_date, p.vf_current_as_of, p.vf_evidence_basis, p.vf_current_label, p.verification_status, p.life_status, p.assignment_location_type FROM priests p
     WHERE p.status='approved' AND p.state=$1 AND UPPER(LEFT(p.name, 1))=$2
       AND COALESCE(p.life_status,'') NOT IN ('removed','opted_out','laicized')
       AND ${INDEXABLE_PROFILE_SQL.replaceAll('p.', 'p.')}
     ORDER BY p.name LIMIT 5000`, [state, letter])).rows;
  const crumbs = [{ label: 'Home', href: '/' }, { label: stateName(state), href: stateLandingPath(state) }, { label: `Priests: ${letter}` }];
  const listHtml = rows.map((r) => `<li><a href="/priest/${r.id}">${esc(displayName(r))}</a>${r.parish ? ` &middot; ${esc(cleanLocationName(r.parish))}` : ''}${r.city ? `, ${esc(r.city)}` : ''}${populationBadge(r)}</li>`).join('');
  res.send(page(`Priests in ${stateName(state)}: ${letter}`, `
    ${breadcrumbsHtml(crumbs)}
    <div class="section-head"><h1>Catholic priests in ${esc(stateName(state))}: ${letter}</h1>
    <p class="small">Current US parish priests, plus rated other or historical listings so their reviews stay findable. Each row is labelled.</p><p>${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((L) => `<a href="/state/${state.toLowerCase()}/priests/${L.toLowerCase()}">${L}</a>`).join(' &middot; ')}</p></div>
    <ul class="landing-list">${listHtml || '<li>No indexable profiles under this letter.</li>'}</ul>
  `, '', { canonical: `/state/${state.toLowerCase()}/priests/${letter.toLowerCase()}`,
    description: metaDescription(`Catholic priests in ${stateName(state)} whose surnames begin with ${letter}, on RateMyFather.`, ['Ratings and reviews from the pews where they exist.']) }));
});
app.get('/place/:state/:city', async (req, res) => {
  const state = resolveStateSegment(req.params.state);
  if (!state || state === OUTSIDE_US) {
    return res.status(404).send(page('Not found', '<h1>Place not found</h1><p>We do not have a landing page for that place. <a href="/browse">Browse the directory</a> instead.</p>'));
  }
  const slug = slugifyPlace(req.params.city);
  const cityRows = (await pool.query(
    `SELECT city, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND state=$1 AND city IS NOT NULL AND city <> '' GROUP BY city`, [state])).rows;
  const match = cityRows.filter((r) => slugifyPlace(r.city) === slug || oldSlugifyPlace(r.city) === slug).sort((a, b) => b.n - a.n)[0];
  if (match && (slug !== slugifyPlace(match.city) || String(req.params.state).toLowerCase() !== slugifyPlace(state))) return res.redirect(301, cityLandingPath(state, match.city));
  if (!match) {
    return res.status(404).send(page('Not found', '<h1>Place not found</h1><p>We do not have a landing page for that place. <a href="/browse">Browse the directory</a> instead.</p>'));
  }
  // Below the landing-page threshold (Workstream 1.6): the city exists
  // in the directory but has no landing page, so a guessed or shared
  // /place/ URL redirects to the equivalent browse view — the same
  // fallback profile breadcrumbs already use — instead of a hard 404.
  // A 302, not a 301: the city may cross the threshold later and earn
  // its page, and a cached permanent redirect would keep bypassing it.
  // The content gate (CONTENT_GATE above) is the one other way in: a
  // city whose parishes are enriched and schedule-bearing and whose
  // assignments are verified earns its page on that content.
  const gate = await contentGateSets();
  const city = match.city;
  const means = await globalMeans();
  // Once the city is known, the page's six queries are independent of
  // each other; run them concurrently instead of in sequence
  // (performance pass, Dec 3, 2026). The parish-groups query keeps its
  // own try/catch and failure mode (headings simply go unlinked).
  const [stats, top, list, parishGroups, dioRows, stateCount] = await Promise.all([
    pool.query(
      `SELECT COUNT(DISTINCT p.id) FILTER (WHERE r.id IS NOT NULL)::int AS rated,
            COUNT(DISTINCT p.id) FILTER (WHERE ${VERIFIED_CURRENT_SQL_P})::int AS verified_current,
            COUNT(DISTINCT p.id) FILTER (WHERE ${CURRENT_US_PARISH_SQL_P})::int AS current_us_parish,
            COUNT(DISTINCT p.id) FILTER (WHERE ${INDEXABLE_PROFILE_SQL})::int AS indexable,
            COUNT(DISTINCT p.parish)::int AS parishes
     FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
     WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.state=$1 AND p.city=$2`, [state, city]).then((r) => r.rows[0]),
    landingTopRated('p.state=$1 AND p.city=$2', [state, city], means),
    pool.query(
      `SELECT id, name, parish, state, user_added, vf_assignment_current, vf_source_date, vf_current_as_of, vf_evidence_basis, vf_current_label, verification_status, life_status, assignment_location_type FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1 AND city=$2 ORDER BY vf_assignment_current DESC, parish NULLS LAST, name LIMIT 5000`, [state, city]).then((r) => r.rows),
    (async () => {
      try {
        return (await pool.query(
          `SELECT p.parish, COUNT(DISTINCT p.id)::int AS n,
              COUNT(DISTINCT p.id) FILTER (WHERE ${VERIFIED_CURRENT_SQL_P})::int AS vc,
              COUNT(DISTINCT r.priest_id)::int AS rated
       FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
       WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.state=$1 AND p.city=$2 AND p.parish IS NOT NULL AND p.parish <> ''
       GROUP BY p.parish`, [state, city])).rows;
      } catch (e) { console.error('city parish links failed', e.message); return null; }
    })(),
    pool.query(
      `SELECT diocese_code, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1 AND city=$2 AND diocese_code IS NOT NULL AND diocese_code <> '' GROUP BY diocese_code ORDER BY n DESC LIMIT 3`, [state, city]).then((r) => r.rows),
    pool.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1`, [state]).then((r) => r.rows[0].n),
  ]);
  const cityListHtml = (rows) => {
    const byParish = new Map();
    for (const r of rows) { const k = cleanLocationName(r.parish) || 'Other listings'; if (!byParish.has(k)) byParish.set(k, []); byParish.get(k).push(r); }
    return [...byParish.entries()].map(([parish, rs]) =>
      `${parishInfos.has(parish) ? `<h3><a href="${parishLandingPath(state, city, parish)}">${esc(parish)}</a></h3>` : `<h3>${esc(parish)}</h3>`}<ul class="landing-list">${rs.map((r) => `<li><a href="/priest/${r.id}">${esc(displayName(r))}</a>${populationBadge(r)}${canReview(r) ? ` &middot; <a href="/priest/${r.id}/review">${REVIEW_CTA_LABEL}</a>` : ''}</li>`).join('')}</ul>`).join('');
  };
  // Parish headings link to the parish page where the parish clears
  // the parish gate (the same rule the route and sitemap use).
  const parishInfos = new Map();
  if (parishGroups) {
    for (const g of parishGroups) {
      parishInfos.set(cleanLocationName(g.parish), g);
    }
  }
  // Schedule path (see PARISH_PAGE_MIN above): a parish in this city
  // with a live stored schedule has a page whatever its priest
  // count, so its heading links too.
  try {
    const schedRows = (await pool.query(
      `SELECT par.name FROM parishes par WHERE par.status='active' AND par.state=$1 AND par.city=$2 AND ${PARISH_LIVE_SCHEDULE_SQL}`, [state, city])).rows;
    for (const s of schedRows) {
      if (!parishInfos.has(s.name)) parishInfos.set(s.name, { n: 0, vc: 0, rated: 0 });
    }
  } catch (e) { console.error('city parish schedule links failed', e.message); }
  // Every row also carries a direct Rate link (growth pass B,
  // Dec 2, 2026): parish pages have had a per-priest rate path since
  // Dec 1, but the city and diocese lists were name-only walls, so a
  // parishioner who found their priest here still had to detour
  // through the profile to rate him. Safe unconditionally: the list
  // query filters on ACTIVE_WHERE, which already excludes every
  // INACTIVE_LIFE_SET status the review form refuses.
  const listHtml = cityListHtml(list.filter((r) => isCurrentUsParish(r)));
  const unverifiedHtml = cityListHtml(list.filter((r) => !isCurrentUsParish(r)));
  const dioLinks = dioRows.map((d) => !SECTION_CODE_LABELS[d.diocese_code]
    ? `<a href="${dioceseLandingPath(d.diocese_code)}">${esc(dioceseName(d.diocese_code))}</a>`
    : `<a href="/browse?diocese=${encodeURIComponent(d.diocese_code)}">${esc(dioceseName(d.diocese_code))}</a>`).join(' &middot; ');
  const totalReviews = await approvedReviewTotal();
  const qualifier = await rankingQualifier();
  const topHtml = top.length ? `<section class="home-section"><div class="section-head"><h2>Warmest averages so far in ${esc(city)}</h2><p class="lede">${earlyRankingLede(totalReviews, qualifier)}</p></div><div class="cards">${top.map((p) => priestCard(p, p)).join('')}</div></section>` : '';
  const cityCrumbs = [{ label: 'Home', href: '/' }, { label: stateName(state), href: stateLandingPath(state) }, { label: `${city}, ${stateName(state)}` }];
  // Landing-page structured data (Part 1 batch, Dec 1, 2026): a
  // BreadcrumbList mirroring the HTML breadcrumbs, and an ItemList of
  // the priests actually listed on the page — the same rows the page
  // renders, nothing added.
  // The Mass-times section renders only where the city's parishes
  // actually carry live stored schedules (the content gate's data);
  // everywhere else the page is exactly as before.
  const cityM = gate.cityMetrics.get(`${state}|${city.toUpperCase()}`);
  let massHtml = '';
  if (cityM && cityM.scheduled > 0) {
    const [terrParishes, linkMap] = await Promise.all([
      territoryParishRows('par.state=$1 AND par.city=$2', [state, city]),
      parishLinkMap('par.state=$1 AND par.city=$2', [state, city]),
    ]);
    massHtml = massTimesSectionHtml(terrParishes, linkMap, `Mass times in ${city}`);
  }
  const cityLd = [
    breadcrumbLd(cityCrumbs, cityLandingPath(state, city)),
    {
      '@context': 'https://schema.org', '@type': 'ItemList', name: `Catholic priests in ${city}, ${state}`,
      numberOfItems: list.length, // true total; elements below are capped at 100
      itemListElement: list.slice(0, 100).map((r, i) => ({ '@type': 'ListItem', position: i + 1, name: nameParts(r).plain, url: `${SITE_URL}/priest/${r.id}` })),
    },
  ];
  res.send(page(`Priests in ${city}, ${state}`, `
    ${breadcrumbsHtml(cityCrumbs)}
    <div class="section-head"><h1>Catholic priests in ${esc(city)}, ${esc(state)}</h1>
    <p class="lede">${Number(stats.current_us_parish).toLocaleString()} current US parish priest${stats.current_us_parish === 1 ? '' : 's'} in ${esc(city)}, ${esc(state)}, plus ${Number(match.n - stats.current_us_parish).toLocaleString()} other or historical browse listing${match.n - stats.current_us_parish === 1 ? '' : 's'} below, across ${stats.parishes} parishes and listings. ${stats.rated === 1 ? '1 listed priest has an approved review' : `${stats.rated} listed priests have approved reviews`}.</p>
    ${dioLinks ? `<p class="small">Dioceses and jurisdictions: ${dioLinks}</p>` : ''}
    <p><a class="btn btn--gold btn-pill" href="/browse?state=${state}&amp;city=${encodeURIComponent(city)}&amp;assign=current">Browse current ${esc(city)} parish priests</a></p>
    <p class="small">Been to Mass in ${esc(city)} recently? Find your priest below and add an honest rating, and keep him in your prayers. Know ${esc(city)}? Share this page with someone who sits in its pews. ${shareBtnHtml({ label: 'Share this page', path: cityLandingPath(state, city), medium: 'place', text: `Catholic priests in ${city}, ${state} — ratings and reviews from the pews on RateMyFather`, title: `Priests in ${city}, ${state}` })}</p></div>
    ${topHtml}
    ${massHtml}
    <section class="home-section"><div class="section-head"><h2>Current parish priests</h2></div>${listHtml || '<p class="small">No current US parish priests are verified here yet.</p>'}</section>
    ${unverifiedHtml ? `<section class="home-section"><div class="section-head"><h2>Other and historical listings</h2><p class="small">Verified non-parish assignments, checked-but-stale assignments, and unchecked 2017 listings, each labelled on its row. Not in the current US parish directory.</p></div>${unverifiedHtml}</section>` : ''}
  `, '', {
    canonical: cityLandingPath(state, city),
    noindex: (stats.indexable >= 3) ? undefined : true,
    jsonLd: cityLd,
    description: metaDescription(`${stats.current_us_parish} current US parish priests in ${city}, ${state} on RateMyFather, plus other and historical listings kept separate.`, ['Ratings and reviews from the pews where they exist.', `${stats.rated} listed priests rated.`]),
  }));
});
app.get('/diocese/:code', async (req, res) => {
  const param = String(req.params.code || '').toLowerCase();
  const code = dioceseCodeForSlug(param) || param.toUpperCase();
  if (code && !SECTION_CODE_LABELS[code] && (DIOCESE_NAMES[code] || EPARCHY_NAMES[code]) && param !== dioceseSlug(code)) {
    return res.redirect(301, dioceseLandingPath(code));
  }
  if (!code || SECTION_CODE_LABELS[code] || (!DIOCESE_NAMES[code] && !EPARCHY_NAMES[code])) {
    const why = SECTION_CODE_LABELS[code] ? 'That code is a directory section, not a diocese.' : 'We do not have a diocese by that code.';
    return res.status(404).send(page('Not found', `<h1>Not found</h1><p>${why} <a href="/browse">Browse the directory</a> instead.</p>`));
  }
  const count = (await pool.query(
    `SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND diocese_code=$1`, [code])).rows[0].n;
  // The content gate (CONTENT_GATE above) is the one other way in: a
  // diocese whose parishes are enriched and schedule-bearing and
  // whose assignments are verified earns its page on that content.
  const gate = await contentGateSets();
  if (count < 1 && !gate.dioceses.has(code)) {
    return res.status(404).send(page('Not found', '<h1>Not found</h1><p>We do not have a landing page for that diocese. <a href="/browse">Browse the directory</a> instead.</p>'));
  }
  const name = dioceseName(code);
  const kindLabel = dioceseOfficialName(code);
  const means = await globalMeans();
  const stats = (await pool.query(
    `SELECT COUNT(DISTINCT p.id) FILTER (WHERE r.id IS NOT NULL)::int AS rated,
            COUNT(DISTINCT p.id) FILTER (WHERE ${VERIFIED_CURRENT_SQL_P})::int AS verified_current,
            COUNT(DISTINCT p.id) FILTER (WHERE ${CURRENT_US_PARISH_SQL_P})::int AS current_us_parish
     FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
     WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.diocese_code=$1`, [code])).rows[0];
  const top = await landingTopRated('p.diocese_code=$1', [code], means);
  const cityRows = (await pool.query(
    `SELECT state, city, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND diocese_code=$1 AND city IS NOT NULL AND city <> '' AND state IS NOT NULL AND state <> '' GROUP BY state, city ORDER BY n DESC LIMIT 24`, [code])).rows;
  const cityLinks = cityRows.map((c) => true
    ? `<li><a href="${cityLandingPath(c.state, c.city)}">${esc(c.city)}, ${esc(c.state)}</a> (${c.n})</li>`
    : `<li><a href="/browse?state=${c.state}&city=${encodeURIComponent(c.city)}">${esc(c.city)}, ${esc(c.state)}</a> (${c.n})</li>`).join('');
  const list = (await pool.query(
    `SELECT id, name, parish, city, state, user_added, vf_assignment_current, vf_source_date, vf_current_as_of, vf_evidence_basis, vf_current_label, verification_status, life_status, assignment_location_type FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND diocese_code=$1 ORDER BY vf_assignment_current DESC, city NULLS LAST, name LIMIT 5000`, [code])).rows;
  const dioListHtml = (rows) => {
    const byCity = new Map();
    for (const r of rows) { const k = [r.city, r.state].filter(Boolean).join(', ') || 'Other listings'; if (!byCity.has(k)) byCity.set(k, []); byCity.get(k).push(r); }
    return [...byCity.entries()].map(([place, rs]) =>
      `<h3>${esc(place)}</h3><ul class="landing-list">${rs.map((r) => `<li><a href="/priest/${r.id}">${esc(displayName(r))}</a>${r.parish ? ` &middot; ${esc(cleanLocationName(r.parish))}` : ''}${populationBadge(r)}${canReview(r) ? ` &middot; <a href="/priest/${r.id}/review">${REVIEW_CTA_LABEL}</a>` : ''}</li>`).join('')}</ul>`).join('');
  };
  const listHtml = dioListHtml(list.filter((r) => isCurrentUsParish(r)));
  const unverifiedHtml = dioListHtml(list.filter((r) => !isCurrentUsParish(r)));
  const totalReviews = await approvedReviewTotal();
  const qualifier = await rankingQualifier();
  const topHtml = top.length ? `<section class="home-section"><div class="section-head"><h2>Warmest averages so far</h2><p class="lede">${earlyRankingLede(totalReviews, qualifier)}</p></div><div class="cards">${top.map((p) => priestCard(p, p)).join('')}</div></section>` : '';
  // The two content sections render only where the territory carries
  // the content (enriched parishes, live schedules — today only the
  // Diocese of Erie, via the pilot); everywhere else the page is
  // exactly as before. The intro's schedule sentence prints only
  // while schedule coverage holds at the content gate's level.
  const dioM = gate.dioMetrics.get(code);
  let massHtml = '';
  let parishesHtml = '';
  let scheduleSentence = '';
  if (dioM && (dioM.scheduled > 0 || dioM.enriched > 0)) {
    const [terrParishes, linkMap] = await Promise.all([
      territoryParishRows('par.diocese_code=$1', [code]),
      parishLinkMap('par.diocese_code=$1', [code]),
    ]);
    massHtml = massTimesSectionHtml(terrParishes, linkMap, `Mass times in the ${kindLabel}`);
    if (dioM.enriched > 0) parishesHtml = dioceseParishesHtml(terrParishes, linkMap, kindLabel);
    if (dioM.scheduled >= CONTENT_GATE.dioceseSchedules) {
      scheduleSentence = ` Its parishes also publish their weekly Mass times here: ${dioM.scheduled} of them, each gathered from diocesan or parish sources and shown with the date it was last checked.`;
    }
  }
  const dioceseCrumbs = [{ label: 'Home', href: '/' }, { label: 'Browse', href: '/browse' }, { label: kindLabel }];
  // Same structured-data pair as the city pages (Part 1 batch,
  // Dec 1, 2026): BreadcrumbList plus an ItemList of the listed rows.
  const dioceseLd = [
    breadcrumbLd(dioceseCrumbs, dioceseLandingPath(code)),
    {
      '@context': 'https://schema.org', '@type': 'ItemList', name: `Priests of the ${kindLabel}`,
      numberOfItems: list.length, // true total; elements below are capped at 100
      itemListElement: list.slice(0, 100).map((r, i) => ({ '@type': 'ListItem', position: i + 1, name: nameParts(r).plain, url: `${SITE_URL}/priest/${r.id}` })),
    },
  ];
  res.send(page(`${kindLabel} priests`, `
    ${breadcrumbsHtml(dioceseCrumbs)}
    <div class="section-head"><h1>Priests of the ${esc(kindLabel)}</h1>
    <p class="lede">${Number(stats.current_us_parish).toLocaleString()} current US parish priest${stats.current_us_parish === 1 ? '' : 's'} under the ${esc(kindLabel)}, plus ${Number(count - stats.current_us_parish).toLocaleString()} other or historical browse listing${count - stats.current_us_parish === 1 ? '' : 's'} below. ${stats.rated === 1 ? '1 listed priest has an approved review' : `${stats.rated} listed priests have approved reviews`}.${scheduleSentence}</p>
    <p><a class="btn btn--gold btn-pill" href="/browse?diocese=${encodeURIComponent(code)}&amp;assign=current">Browse current parish priests</a></p>
    <p class="small">Been to Mass here recently? Find your priest below and add an honest rating, and keep him in your prayers. Know this diocese? Share its page with someone who sits in its pews. ${shareBtnHtml({ label: 'Share this page', path: dioceseLandingPath(code), medium: 'diocese', text: `Priests of the ${kindLabel} — ratings and reviews from the pews on RateMyFather`, title: `${kindLabel} priests` })}</p></div>
    ${topHtml}
    ${massHtml}
    ${parishesHtml}
    <section class="home-section"><div class="section-head"><h2>Largest cities</h2><p class="small">Counts are current US parish priests.</p></div><ul class="landing-list">${cityLinks}</ul></section>
    <section class="home-section"><div class="section-head"><h2>Current parish priests</h2></div>${listHtml || '<p class="small">No current US parish priests are verified here yet.</p>'}</section>
    ${unverifiedHtml ? `<section class="home-section"><div class="section-head"><h2>Other and historical listings</h2><p class="small">Verified non-parish assignments, checked-but-stale assignments, and unchecked 2017 listings, each labelled on its row. Not in the current US parish directory.</p></div>${unverifiedHtml}</section>` : ''}
  `, '', {
    canonical: dioceseLandingPath(code),
    fullTitle: cappedTitle([`${kindLabel} priests | RateMyFather`, `${kindLabel} priests`, kindLabel]),
    jsonLd: dioceseLd,
    // Dec 11: the E1 Erie preserveDescription exception is no longer
    // in this route (a later run moved Erie to the capped builder);
    // it is not restored mid-experiment, which would change the meta
    // a second time. Every diocese uses the capped builder.
    description: metaDescription(`${stats.current_us_parish} current US parish priests under the ${kindLabel} on RateMyFather, plus other and historical listings kept separate.`, ['Ratings and reviews from the pews where they exist.', `${stats.rated} listed priests rated.`]),
  }));
});
app.get('/state/:state', async (req, res) => {
  const rawSeg = String(req.params.state || '').toLowerCase();
  const resolved = resolveStateSegment(rawSeg);
  // R5-1: legacy junk segments redirect to the one outside-US page;
  // d.c. merges into DC. /state/canada used to serve California.
  if (resolved && isNonUsState(resolved)) return res.redirect(301, '/state/outside-us');
  if (resolved === OUTSIDE_US) {
    const rows = (await pool.query(
      `SELECT id, name, parish, city, state, life_status, verification_status, vf_assignment_current, vf_current_as_of, assignment_location_type, user_added FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state = ANY($1) ORDER BY state, city, name`, [NON_US_STATES])).rows;
    const groups = new Map();
    for (const r of rows) {
      const k = [r.state, r.city].filter(Boolean).join(', ');
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    const listHtml = [...groups.entries()].map(([place, rs]) =>
      `<section class="home-section"><div class="section-head"><h2>${esc(place)}</h2></div><ul class="landing-list">${rs.map((r) => `<li><a href="/priest/${r.id}">${esc(displayName(r))}</a>${r.parish ? ` &middot; ${esc(cleanLocationName(r.parish))}` : ''} ${populationBadge(r)}</li>`).join('')}</ul></section>`).join('');
    return res.send(page('Priests outside the United States', `
    ${breadcrumbsHtml([{ label: 'Home', href: '/' }, { label: 'Browse', href: '/browse' }, { label: 'Outside the United States' }])}
    <div class="section-head"><h1>Catholic priests outside the United States</h1>
    <p class="lede">Other and historical listings: ${rows.length} ${rows.length === 1 ? 'priest is' : 'priests are'} listed outside the United States. None is in the current US parish directory. A listing is the 2017 directory record unless it is marked verified current.</p>
    <p><a class="btn btn--gold btn-pill" href="/browse?state=outside-us&amp;assign=listing">Browse these other listings</a></p></div>
    ${listHtml}
  `, '', { canonical: '/state/outside-us', noindex: true,
      description: 'Catholic priest listings outside the United States on RateMyFather.' }));
  }
  const state = resolved;
  if (!state || !STATE_NAMES[state]) {
    return res.status(404).send(page('Not found', '<h1>Not found</h1><p>We do not have a landing page for that state. <a href="/browse">Browse the directory</a> instead.</p>'));
  }
  if (rawSeg !== state.toLowerCase()) return res.redirect(301, stateLandingPath(state));
  const count = (await pool.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1`, [state])).rows[0].n;
  const name = stateName(state);
  const means = await globalMeans();
  const stats = (await pool.query(
    `SELECT COUNT(DISTINCT p.id) FILTER (WHERE r.id IS NOT NULL)::int AS rated,
            COUNT(DISTINCT p.id) FILTER (WHERE ${VERIFIED_CURRENT_SQL_P})::int AS verified_current,
            COUNT(DISTINCT p.id) FILTER (WHERE ${CURRENT_US_PARISH_SQL_P})::int AS current_us_parish,
            COUNT(DISTINCT p.parish)::int AS parishes,
            COUNT(DISTINCT p.city)::int AS cities
     FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
     WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.state=$1`, [state])).rows[0];
  const top = await landingTopRated('p.state=$1', [state], means);
  const gate = await contentGateSets();
  const cityRows = (await pool.query(
    `SELECT city, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1 AND city IS NOT NULL AND city <> '' GROUP BY city ORDER BY n DESC LIMIT 24`, [state])).rows;
  const cityLinks = cityRows.map((c) => true
    ? `<li><a href="${cityLandingPath(state, c.city)}">${esc(c.city)}</a> (${c.n})</li>`
    : `<li><a href="/browse?state=${state}&city=${encodeURIComponent(c.city)}">${esc(c.city)}</a> (${c.n})</li>`).join('');
  const dioRows = (await pool.query(
    `SELECT diocese_code, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${CURRENT_US_PARISH_SQL} AND state=$1 AND diocese_code IS NOT NULL AND diocese_code <> '' GROUP BY diocese_code ORDER BY n DESC LIMIT 12`, [state])).rows;
  const dioLinks = dioRows.map((d) => !SECTION_CODE_LABELS[d.diocese_code]
    ? `<li><a href="${dioceseLandingPath(d.diocese_code)}">${esc(dioceseName(d.diocese_code))}</a> (${d.n})</li>`
    : `<li><a href="/browse?diocese=${encodeURIComponent(d.diocese_code)}">${esc(dioceseName(d.diocese_code))}</a> (${d.n})</li>`).join('');
  const totalReviews = await approvedReviewTotal();
  const qualifier = await rankingQualifier();
  const topHtml = top.length ? `<section class="home-section"><div class="section-head"><h2>Warmest averages so far in ${esc(name)}</h2><p class="lede">${earlyRankingLede(totalReviews, qualifier)}</p></div><div class="cards">${top.map((p) => priestCard(p, p)).join('')}</div></section>` : '';
  const stateCrumbs = [{ label: 'Home', href: '/' }, { label: 'Browse', href: '/browse' }, { label: name }];
  // Same structured-data pair as the other landing pages: a
  // BreadcrumbList, and an ItemList of what the page actually lists —
  // here, its largest cities with their landing or browse URLs.
  const stateLd = [
    breadcrumbLd(stateCrumbs, stateLandingPath(state)),
    {
      '@context': 'https://schema.org', '@type': 'ItemList', name: `Catholic priests in ${name}`,
      numberOfItems: cityRows.length, // true total; elements below are capped at 100
      itemListElement: cityRows.slice(0, 100).map((c, i) => ({ '@type': 'ListItem', position: i + 1, name: `${c.city}, ${state}`, url: `${SITE_URL}${c.n >= CITY_PAGE_MIN || gate.cities.has(`${state}|${String(c.city).toUpperCase()}`) ? cityLandingPath(state, c.city) : `/browse?state=${state}&city=${encodeURIComponent(c.city)}`}` })),
    },
  ];
  res.send(page(`Priests in ${name}`, `
    ${breadcrumbsHtml(stateCrumbs)}
    <div class="section-head"><h1>Catholic priests in ${esc(name)}</h1>
    <p class="lede">${Number(stats.current_us_parish).toLocaleString()} current US parish priest${stats.current_us_parish === 1 ? '' : 's'} in ${esc(name)}, plus ${Number(count - stats.current_us_parish).toLocaleString()} other or historical browse listing${count - stats.current_us_parish === 1 ? '' : 's'} kept separate, across ${stats.cities} cities and ${stats.parishes} parishes and listings. ${stats.rated === 1 ? '1 listed priest has an approved review' : `${stats.rated} listed priests have approved reviews`}.</p>
    <p><a class="btn btn--gold btn-pill" href="/browse?state=${state}&amp;assign=current">Browse current ${esc(name)} parish priests</a></p>
    <p class="small">Know ${esc(name)}? Share this page with someone who sits in its pews. ${shareBtnHtml({ label: 'Share this page', path: stateLandingPath(state), medium: 'state', text: `Catholic priests in ${name} — ratings and reviews from the pews on RateMyFather`, title: `Priests in ${name}` })}</p></div>
    ${topHtml}
    <section class="home-section"><div class="section-head"><h2>Priests by surname</h2></div><p>${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((L) => `<a href="/state/${state.toLowerCase()}/priests/${L.toLowerCase()}">${L}</a>`).join(' &middot; ')}</p></section>
    <section class="home-section"><div class="section-head"><h2>Largest cities</h2><p class="small">Counts are current US parish priests.</p></div><ul class="landing-list">${cityLinks}</ul></section>
    <section class="home-section"><div class="section-head"><h2>Largest dioceses</h2><p class="small">Counts are current US parish priests.</p></div><ul class="landing-list">${dioLinks}</ul></section>
  `, '', {
    canonical: stateLandingPath(state),
    jsonLd: stateLd,
    description: metaDescription(`${stats.current_us_parish} current US parish priests in ${name} on RateMyFather, plus other and historical listings kept separate.`, ['Ratings and reviews from the pews where they exist.', `${stats.rated} listed priests rated.`]),
  }));
});
async function locationPage(req, res) {
  // R5-1: the House of Post-Graduate Studies was filed in Rome,
  // Nebraska; it is in Rome, Italy.
  if (String(req.params.state).toLowerCase() === 'ne'
      && String(req.params.city).toLowerCase() === 'rome'
      && String(req.params.parish).toLowerCase() === 'house-of-post-graduate-studies') {
    return res.redirect(301, '/location/italy/rome/house-of-post-graduate-studies');
  }
  const state = resolveStateSegment(req.params.state);
  if (!state || state === OUTSIDE_US) {
    return res.status(404).send(page('Not found', '<h1>Parish not found</h1><p>We do not have a page for that parish. <a href="/browse">Browse the directory</a> instead.</p>'));
  }
  const citySlug = String(req.params.city || '').toLowerCase();
  const parishSlug = String(req.params.parish || '').toLowerCase();
  const notFound = () => res.status(404).send(page('Not found', '<h1>Parish not found</h1><p>We do not have a page for that parish. <a href="/browse">Browse the directory</a> instead.</p>'));
  const cityRows = (await pool.query(
    `SELECT city, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1 AND city IS NOT NULL AND city <> '' GROUP BY city`, [state])).rows;
  const cityMatch = cityRows.filter((r) => slugifyPlace(r.city) === citySlug || oldSlugifyPlace(r.city) === citySlug).sort((a, b) => b.n - a.n)[0];
  let city = cityMatch ? cityMatch.city : null;
  let parish = null;
  let ent = null;
  let groupType = null;
  if (city) {
    const groups = (await pool.query(
      `SELECT parish, COUNT(*)::int AS n, (array_agg(DISTINCT assignment_location_type) FILTER (WHERE assignment_location_type IS NOT NULL)) AS location_types FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND state=$1 AND city=$2 AND parish IS NOT NULL AND parish <> '' GROUP BY parish`, [state, city])).rows;
    const slugMatches = (name) => slugifyPlace(cleanLocationName(name)) === parishSlug
      || oldSlugifyPlace(name) === parishSlug || oldSlugifyPlace(cleanLocationName(name)) === parishSlug
      || slugifyPlace(name) === parishSlug;
    const gMatch = groups.filter((r) => slugMatches(r.parish)).sort((a, b) => b.n - a.n)[0];
    if (gMatch) { parish = gMatch.parish; groupType = consensusLocationType(gMatch.location_types, parish); }
  }
  if (!parish) {
    try {
      const ents = (await pool.query(
        `SELECT id, name, address_line, city, state, zip, website_url, phone, diocese_code, diocese_finder_url FROM parishes par WHERE par.status='active' AND par.state=$1 AND ${PARISH_LIVE_SCHEDULE_SQL}`, [state])).rows;
      const eMatch = ents.filter((e) => (slugifyPlace(e.city) === citySlug || oldSlugifyPlace(e.city) === citySlug)
        && (slugifyPlace(cleanLocationName(e.name)) === parishSlug || oldSlugifyPlace(e.name) === parishSlug))
        .sort((a, b) => String(a.city).localeCompare(String(b.city)) || String(a.name).localeCompare(String(b.name)))[0];
      if (eMatch) { ent = eMatch; city = eMatch.city; parish = eMatch.name; }
    } catch (e) { console.error('parish entity route resolution failed', e.message); }
    if (!parish) {
      // R6: a renamed or merged-away group keeps its old URL working
      // through the persistent redirect map. A group that still
      // exists was served above, so a stale row can never shadow it,
      // and sitemaps are derived from current groups only.
      const moved = await lookupLocationRedirect((t, q) => pool.query(t, q), req.path);
      if (moved && moved.status === 301) return res.redirect(301, moved.to);
      if (moved && moved.status === 410) return res.status(410).send(page('Gone', '<h1>Gone</h1><p>That listing is no longer available.</p>', '', { noindex: true }));
      return notFound();
    }
  }
  const kind = groupType ? (groupType === 'parish' ? 'parish' : 'location') : locationKind(parish);
  // P1-5: a directory section heading was never a place; its old
  // URL is gone for good (410), not a missing page that might return.
  if (kind === 'section') return res.status(410).send(page('Gone', '<h1>Gone</h1><p>That was a directory section heading, not a parish. <a href="/browse">Browse the directory</a> instead.</p>', '', { noindex: true }));
  const displayParish = cleanLocationName(parish);
  const canonicalPath = locationLandingPath(state, city, parish, groupType);
  if (req.path !== canonicalPath) return res.redirect(301, canonicalPath);
  const info = await parishPageInfo(parish, city, state);
  if (!info) return notFound();
  if (kind !== 'parish') ent = null;
  if (!ent && kind === 'parish') ent = await parishEntity(parish, city, state);
  const sched = ent ? await parishSchedule(ent.id) : null;
  const finderOpts = ent && ent.diocese_finder_url
    ? { finderUrl: ent.diocese_finder_url, finderLabel: ent.diocese_code && DIOCESE_NAMES[ent.diocese_code] ? dioceseOfficialName(ent.diocese_code) : 'diocesan' }
    : undefined;
  const means = await globalMeans();
  const top = await landingTopRated('p.parish=$1 AND p.city=$2 AND p.state=$3', [parish, city, state], means);
  const priests = (await pool.query(
    `SELECT p.*, COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability
     FROM priests p LEFT JOIN reviews r ON r.priest_id = p.id AND r.status='approved'
     WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.parish=$1 AND p.city=$2 AND p.state=$3
     GROUP BY p.id ORDER BY p.name`, [parish, city, state])).rows;
  priests.sort((a, b) => (isCurrentUsParish(b) ? 1 : 0) - (isCurrentUsParish(a) ? 1 : 0) || b.n - a.n || String(a.name).localeCompare(String(b.name)));
  const rowHtml = (q) => {
    const avg = overallAvg(q);
    const tag = populationBadge(q);
    // Growth #4 (Dec 11): priests side by side, every score with its
    // count, pace labelled speed, no winner styling at any count.
    const scores = avg != null
      ? `<span class="parish-scores"><strong>Overall ${fmtAvg(avg)} of 5</strong> &middot; ${q.n} review${q.n === 1 ? '' : 's'}<span class="small">Homily ${fmtAvg(q.homily)} &middot; Warmth ${fmtAvg(q.likability)} &middot; Pace (speed only) ${fmtAvg(q.pace)}</span></span>`
      : `<span class="parish-scores"><span class="unrated">${UNRATED_LABEL}</span></span>`;
    return `<li class="parish-priest"><span class="parish-priest-main"><a href="/priest/${q.id}">${esc(displayName(q))}</a> ${tag}</span>${scores}${canReview(q) ? `<a class="btn--review parish-rate" href="/priest/${q.id}/review">Rate</a>` : ''}</li>`;
  };
  const rowsHtml = priests.filter((q) => isCurrentUsParish(q)).map(rowHtml).join('');
  const unverifiedRowsHtml = priests.filter((q) => !isCurrentUsParish(q)).map(rowHtml).join('');
  const parishCrumbs = [
    { label: 'Home', href: '/' },
    { label: isNonUsState(state) ? 'Outside the United States' : stateName(state), href: stateLandingPath(state) },
    { label: `${city}, ${stateName(state)}`, href: cityLandingPath(state, city) },
    { label: displayParish },
  ];
  const parishLabel = `${displayParish}, ${city}, ${state}`;
  const typedKind = LOCATION_TYPES.includes(groupType) ? groupType : (groupType === 'conflict' ? null : locationTypeOf(parish));
  const placeWord = kind === 'parish' ? 'parish' : typedKind ? LOCATION_TYPE_LABELS[typedKind].toLowerCase() : 'location';
  const orgLd = kind === 'parish'
    ? (parishChurchLd(ent, canonicalPath) ? [parishChurchLd(ent, canonicalPath)] : [])
    : [{ '@context': 'https://schema.org', '@type': 'Organization', name: displayParish, url: `${SITE_URL}${canonicalPath}` }];
  const parishLd = [
    breadcrumbLd(parishCrumbs, canonicalPath),
    ...orgLd,
    {
      '@context': 'https://schema.org', '@type': 'ItemList', name: `Priests at ${parishLabel}`,
      itemListElement: priests.map((q, i) => ({ '@type': 'ListItem', position: i + 1, name: nameParts(q).plain, url: `${SITE_URL}/priest/${q.id}` })),
    },
  ];
  const totalReviews = await approvedReviewTotal();
  const qualifier = await rankingQualifier();
  const verifiedPriests = priests.filter((q) => isVerifiedCurrent(q));
  const primaryPriests = priests.filter((q) => isCurrentUsParish(q));
  const reviewTotal = priests.reduce((a, q) => a + (Number(q.n) || 0), 0);
  // U-19 (Dec 11): the lede prints the real review total (never the
  // count of rated priests), says "serves here" only for a verified
  // current assignment, and carries the verified date.
  let locationLede;
  if (!priests.length) locationLede = `No priests are currently listed at this ${placeWord}.`;
  else if (priests.length === 1 && verifiedPriests.length === 1) {
    const d = currentEvidenceText(priests[0]);
    locationLede = `${esc(displayName(priests[0]))} serves here. Verified current assignment${d ? `, ${esc(d)}` : ''}. ${reviewTotal === 0 ? 'Not yet rated.' : `${reviewTotal} review${reviewTotal === 1 ? '' : 's'}.`}`;
  } else if (priests.length === 1) {
    locationLede = `${esc(displayName(priests[0]))} was listed here in the 2017 directory. That listing has not been verified as a current assignment. ${reviewTotal === 0 ? 'Not yet rated.' : `${reviewTotal} review${reviewTotal === 1 ? '' : 's'}.`}`;
  } else {
    locationLede = `${primaryPriests.length} current US parish priest${primaryPriests.length === 1 ? '' : 's'} at this ${placeWord}, plus ${priests.length - primaryPriests.length} other or historical listing${priests.length - primaryPriests.length === 1 ? '' : 's'} below. ${verifiedPriests.length} verified current assignment${verifiedPriests.length === 1 ? '' : 's'} in all, ${reviewTotal} review${reviewTotal === 1 ? '' : 's'} in total.`;
  }
  // Growth #2: one large review action, only where a current
  // assignment is verified. A 2017 listing never recruits a review
  // as if the priest serves there now.
  const rateCta = verifiedPriests.length === 1
    ? `<p class="parish-cta"><a class="btn--review" href="/priest/${verifiedPriests[0].id}/review">Rate ${esc(displayName(verifiedPriests[0]))}</a></p>`
    : verifiedPriests.length > 1
      ? '<p class="parish-cta"><a class="btn--review" href="#listed-priests">Rate a priest here</a></p>' : '';
  // S-6: other locations in the same city, and the diocese where the
  // records name one. Read-only, bounded, degrades to nothing.
  let nearbyHtml = '';
  try {
    const others = (await pool.query(
      `SELECT p.parish, COUNT(DISTINCT p.id)::int AS n FROM priests p
       WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.state=$1 AND p.city=$2 AND p.parish IS NOT NULL AND p.parish <> '' AND p.parish <> $3
       GROUP BY p.parish ORDER BY n DESC, p.parish LIMIT 24`, [state, city, parish])).rows
      .filter((r) => locationKind(r.parish) !== 'section').slice(0, 12);
    const dioCode = (ent && ent.diocese_code) || (priests.find((q) => q.diocese_code && (DIOCESE_NAMES[q.diocese_code] || EPARCHY_NAMES[q.diocese_code])) || {}).diocese_code;
    const dioLine = dioCode && (DIOCESE_NAMES[dioCode] || EPARCHY_NAMES[dioCode])
      ? `<p class="small">Diocese: <a class="tap-link" href="${dioceseLandingPath(dioCode)}">${esc(dioceseOfficialName(dioCode))}</a></p>` : '';
    if (others.length || dioLine) nearbyHtml = `<section class="home-section"><div class="section-head"><h2>More in ${esc(city)}</h2></div>${dioLine}${others.length ? `<ul class="landing-list">${others.map((r) => `<li><a href="${locationLandingPath(state, city, r.parish)}">${esc(cleanLocationName(r.parish))}</a> (${r.n})</li>`).join('')}</ul>` : ''}</section>`;
  } catch (e) { console.error('same-city locations failed', e.message); }
  const topHtml = (top.length && priests.length >= 3) ? `<section class="home-section"><div class="section-head"><h2>Warmest averages so far at ${esc(displayParish)}</h2><p class="lede">${earlyRankingLede(totalReviews, qualifier)}</p></div><div class="cards">${top.map((p) => priestCard(p, p)).join('')}</div></section>` : '';
  res.send(page(`${parishLabel}`, `
    ${breadcrumbsHtml(parishCrumbs)}
    <div class="section-head"><h1>${esc(displayParish)}, ${esc(city)}, ${esc(state)}</h1>
    <p class="lede">${locationLede}</p>
    ${rateCta}
    <p class="small">${kind === 'parish' ? 'Sit in these pews? Share this page with a fellow parishioner.' : `Share this ${esc(placeWord)} page.`} ${shareBtnHtml({ label: 'Share this page', path: canonicalPath, medium: 'parish', text: `The priests of ${parishLabel} on RateMyFather`, title: `${parishLabel}` })}</p>
    ${parishIdentityHtml(ent)}</div>
    ${scheduleBlockHtml(sched, ent)}
    ${topHtml}
    <section class="home-section" id="listed-priests"><div class="section-head"><h2>Current priests here</h2></div><ul class="parish-priests">${rowsHtml || `<li class="parish-priest">No current US parish priests are verified at this ${placeWord}.</li>`}</ul></section>
    ${unverifiedRowsHtml ? `<section class="home-section"><div class="section-head"><h2>Other and historical listings</h2><p class="small">Verified non-parish assignments, checked-but-stale assignments, and unchecked 2017 listings, each labelled on its row. Not in the current US parish directory.</p></div><ul class="parish-priests">${unverifiedRowsHtml}</ul></section>` : ''}
    ${nearbyHtml}
    ${kind === 'parish' ? massTimesHtml({ parish, city, state }, finderOpts) : ''}
  `, '', {
    canonical: canonicalPath,
    fullTitle: cappedTitle([`${parishLabel} | RateMyFather`, parishLabel, `${displayParish}, ${city}`, displayParish]),
    ogImage: `${SITE_URL}/og/parish/${canonicalPath.split('/').slice(2).join('/')}.png`,
    jsonLd: parishLd,
    noindex: info.indexable ? undefined : true,
    description: metaDescription(`${info.n} Catholic ${info.n === 1 ? 'priest' : 'priests'} listed at ${parishLabel} on RateMyFather.`, ['Ratings and reviews from the pews where they exist.', `${info.rated} rated, ${info.vc} with a verified current assignment.`]),
  }));
}
app.get('/parish/:state/:city/:parish', locationPage);
app.get('/location/:state/:city/:parish', locationPage);

// ---------- sitemap + robots (Phase 3 P2-4) ----------
// Sitemap index with child files by type; profiles in files of at
// most 10,000. Only 200, self-canonical, indexable URLs; no query
// strings; every entry carries a lastmod from the record.
let sitemapCache = { at: 0, files: null };
function xmlDate(v) {
  if (!v) return '2017-01-01';
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d.getTime()) ? '2017-01-01' : d.toISOString().slice(0, 10);
}
function urlsetXml(entries) {
  const lines = entries.map((e) => `  <url><loc>${SITE_URL}${e.path}</loc>${e.lastmod ? `<lastmod>${xmlDate(e.lastmod)}</lastmod>` : ''}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${lines.join('\n')}\n</urlset>\n`;
}
async function buildSitemaps() {
  const files = new Map();
  const staticPaths = ['/', '/browse', '/games', '/about', '/how', '/terms', '/privacy', '/moderation', '/legal', '/dmca', '/for-priests', '/contact', '/accessibility', '/add-priest'];
  // No per-page change date exists for the static pages, so no
  // lastmod is claimed for them: a hardcoded date went stale.
  files.set('sitemap-static.xml', urlsetXml(staticPaths.map((path) => ({ path }))));
  const landing = await landingPaths();
  files.set('sitemap-states.xml', urlsetXml(landing.states.map((r) => ({ path: stateLandingPath(r.state), lastmod: r.lastmod }))));
  files.set('sitemap-dioceses.xml', urlsetXml(landing.dioceses.map((r) => ({ path: dioceseLandingPath(r.diocese_code), lastmod: r.lastmod }))));
  files.set('sitemap-cities.xml', urlsetXml(landing.cities.map((r) => ({ path: cityLandingPath(r.state, r.city), lastmod: r.lastmod }))));
  files.set('sitemap-locations.xml', urlsetXml(landing.parishes.map((g) => ({ path: locationLandingPath(g.state, g.city, g.parish, g.location_type), lastmod: g.lastmod }))));
  const { rows } = await pool.query(
    `SELECT p.id, ${PROFILE_LASTMOD_SQL} AS lastmod FROM priests p
     WHERE p.status='approved' AND COALESCE(p.life_status,'') NOT IN ('removed','opted_out','laicized')
       AND ${INDEXABLE_PROFILE_SQL} ORDER BY p.id`);
  for (let i = 0; i < rows.length; i += 10000) {
    files.set(`sitemap-profiles-${Math.floor(i / 10000) + 1}.xml`,
      urlsetXml(rows.slice(i, i + 10000).map((r) => ({ path: `/priest/${r.id}`, lastmod: r.lastmod }))));
  }
  if (!rows.length) files.set('sitemap-profiles-1.xml', urlsetXml([]));
  const fileLastmod = new Map();
  const noteLastmod = (name, rows) => { const ds = rows.map((r) => xmlDate(r.lastmod)).filter((d) => d !== '2017-01-01').sort(); if (ds.length) fileLastmod.set(name, ds[ds.length - 1]); };
  noteLastmod('sitemap-states.xml', landing.states); noteLastmod('sitemap-dioceses.xml', landing.dioceses);
  noteLastmod('sitemap-cities.xml', landing.cities); noteLastmod('sitemap-locations.xml', landing.parishes);
  for (let i = 0; i < rows.length; i += 10000) noteLastmod(`sitemap-profiles-${Math.floor(i / 10000) + 1}.xml`, rows.slice(i, i + 10000));
  const indexLines = [...files.keys()].map((name) => `  <sitemap><loc>${SITE_URL}/${name}</loc>${fileLastmod.has(name) ? `<lastmod>${fileLastmod.get(name)}</lastmod>` : ''}</sitemap>`);
  files.set('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${indexLines.join('\n')}\n</sitemapindex>\n`);
  return files;
}
async function sitemapFile(name) {
  if (!sitemapCache.files || Date.now() - sitemapCache.at > 3600e3) {
    sitemapCache = { at: Date.now(), files: await buildSitemaps() };
  }
  return sitemapCache.files.get(name) || null;
}
app.get('/sitemap.xml', async (req, res) => {
  // Public, identical for every visitor; in-memory rebuild is hourly,
  // so a 1h shared cache adds no staleness beyond the existing cache.
  try {
    const xml = await sitemapFile('sitemap.xml');
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=300');
    res.type('application/xml').send(xml);
  }
  catch (e) { console.error('sitemap failed', e.message); res.status(500).type('text/plain').send('sitemap unavailable'); }
});
app.get('/sitemap-:part.xml', async (req, res) => {
  try {
    const xml = await sitemapFile(`sitemap-${req.params.part}.xml`);
    if (!xml) return res.status(404).type('text/plain').send('Not found');
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=300');
    res.type('application/xml').send(xml);
  } catch (e) { console.error('sitemap failed', e.message); res.status(500).type('text/plain').send('sitemap unavailable'); }
});
// O-4 health endpoint (Batch 5, Dec 8, 2026): bare status only,
// no version/counts/configuration. The database ping result is
// cached for 30s so frequent monitoring cannot amplify Neon
// wakeups; a failed ping reports degraded with 503 rather than
// claiming health. Exempt from the global rate limiter (above).
// Render's deploy health check is unchanged; uptime alerting on
// this endpoint is an owner/account step (docs/RUNBOOK.md).
let healthCache = { at: 0, ok: false };
// Deploy marker only: Render's commit SHA, hex-validated and cut to
// 12 chars. No branch, repo, counts, configuration, or environment.
function deployCommit() {
  const v = String(process.env.RENDER_GIT_COMMIT || '').trim().toLowerCase();
  return /^[0-9a-f]{12,64}$/.test(v) ? v.slice(0, 12) : 'unknown';
}
app.get('/healthz', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (Date.now() - healthCache.at > 30000) {
    let ok = false;
    try {
      await Promise.race([
        pool.query('SELECT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('health ping timeout')), 2000)),
      ]);
      ok = true;
    } catch (e) { ok = false; }
    healthCache = { at: Date.now(), ok };
  }
  res.status(healthCache.ok ? 200 : 503).json({ status: healthCache.ok ? 'ok' : 'degraded', commit: deployCommit() });
});
// R2-9 (Batch 1, Dec 8, 2026): RFC 9116 security contact. The
// contact is the existing site mailbox (already sent as the
// auto-verification crawler contact in lib/auto-verify.js), never a
// personal address. Explicit route because express.static ignores
// dotfile directories. Renew Expires before Dec 2027.
app.get('/.well-known/security.txt', (req, res) => { res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800'); return res.type('text/plain').send(
  'Contact: mailto:ratemyfather@gmail.com\n'
  + 'Expires: 2027-12-08T00:00:00Z\n'
  + 'Canonical: https://ratemyfather.com/.well-known/security.txt\n'
  + 'Preferred-Languages: en\n'); });
app.get('/robots.txt', (req, res) => { res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=300'); return res.type('text/plain').send(
  `User-agent: *\nAllow: /\nDisallow: /owner\nDisallow: /owner/\nDisallow: /api/\nDisallow: /*?q=\nDisallow: /*?filter=\nDisallow: /*?sort=\nDisallow: /*?page=\n\nSitemap: ${SITE_URL}/sitemap.xml\n`); });
// Search Console verification (audit item 6): the meta-tag method is
// wired into layout() via the GOOGLE_SITE_VERIFICATION env var, and the
// HTML-file method is served here when GOOGLE_SITE_VERIFICATION_FILE is
// set to the file name Google provides (e.g. "google0123abcd.html").
// The remaining step is the owner's: create the property in Search
// Console and set one of the two env vars in Render. Until then these
// routes correctly do nothing.
app.get('/google:id.html', (req, res) => {
  const want = String(process.env.GOOGLE_SITE_VERIFICATION_FILE || '').trim();
  const got = `google${req.params.id}.html`;
  if (want && want === got) return res.type('text/plain').send(`google-site-verification: ${got}`);
  res.status(404).type('text/plain').send('Not found');
});

// About figures (P1-10, Batch 2): one query returns five mutually
// exclusive buckets that partition every approved record, in this
// priority order: verified current (checked and vf_assignment_current),
// checked and resolved (checked, not verified current, life status
// not active), checked with assignment unconfirmed (the rest of the
// checked), unchecked in browse, unchecked outside browse. The
// table rows therefore sum exactly to the total, and changing one
// record's status moves exactly one bucket. aboutBucketRows is the
// single row definition the page and the tests both read.
function aboutBucketRows(r) {
  const n = (v) => Number(v) || 0;
  return [
    { key: 'verified_current', label: 'Checked, current assignment verified', count: n(r.bucket_verified_current), definition: 'Confirmed in the assignment shown against a current official listing checked within the last 12 months, or dated evidence from the last 12 months. How long a priest has served there does not matter; old announcements and old directory editions do not count.' },
    { key: 'resolved', label: 'Checked, listing resolved', count: n(r.bucket_resolved), definition: 'Checked and found retired, moved, a bishop, or otherwise no longer in the listed assignment.' },
    { key: 'checked_other', label: 'Checked, assignment not confirmed as current', count: n(r.bucket_checked_other), definition: 'Checked, but no current listing or dated evidence from the last 12 months confirms the current assignment, so the listing is shown without a verified current badge.' },
    { key: 'unchecked_browse', label: 'Not checked yet, in the browse directory', count: n(r.bucket_unchecked_browse), definition: 'Still listed in browse; the assignment shown is the 2017 listing.' },
    { key: 'unchecked_not_browse', label: 'Not checked yet, outside browse', count: n(r.bucket_unchecked_not_browse), definition: 'Not in the browse directory and not yet checked.' },
  ];
}

app.get('/contact', (req, res) => res.send(infoPage('Contact', `
  ${operatorLineHtml()}
  <p>Email is the only contact route, and a person reads every message.</p>
  <p>Email: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
  <p>Put one of these words in the subject line so your message reaches the right queue:</p>
  <ul>
    <li>Correction: a listing is wrong or out of date. The correction form on each profile is faster.</li>
    <li>Legal: a legal notice, a reply to a review or a removal request. You can also use the <a href="/legal">Legal notices</a> form.</li>
    <li>Privacy: a request about your personal information.</li>
    <li>Security: a vulnerability report. See <a href="/.well-known/security.txt">/.well-known/security.txt</a>.</li>
    <li>Accessibility: a problem using the site.</li>
  </ul>
  <h2>Response times</h2>
  <p>We acknowledge legal notices, replies and removal requests within 2 business days and decide them within 10 days. We review reports on reviews within 3 days and corrections within 7 days. We answer privacy requests within 30 days.</p>
  <h2>What we cannot do</h2>
  <p>We do not pass messages to priests or parishes, and we cannot give pastoral, legal or medical advice.</p>
  ${abuseReportHtml(false)}`, { canonical: '/contact', statusLine: true, description: 'Contact RateMyFather by email for corrections, legal notices, privacy, security and accessibility.' })));
app.get('/accessibility', (req, res) => res.send(infoPage('Accessibility', `
  <p>RateMyFather aims to meet the Web Content Accessibility Guidelines (WCAG) 2.2 at level AA.</p>
  <h2>How we check</h2>
  <p>The site was last tested with automated accessibility checks on December 21, 2026. Keyboard use of the search, the review form, the chat and the privacy panel is tested by hand.</p>
  <h2>Known gaps</h2>
  <ul>
    <li>The site has not yet had a full test by a person using a screen reader.</li>
    <li>The games on the Games page need a keyboard or a pointer and have not been tested with assistive technology.</li>
  </ul>
  <h2>Tell us about a problem</h2>
  <p>Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> with "Accessibility" in the subject line. Tell us the page and what happened. We answer within 7 days.</p>`, { canonical: '/accessibility', statusLine: true, description: 'Accessibility statement for RateMyFather: WCAG 2.2 AA aim, how the site is checked, known gaps, and how to report a problem.' })));

// Priest-friendly landing (Dec 21, 2026): the page a priest lands on
// when someone forwards him this site. Respect first, rights plain,
// removal one search away, no consumer framing.
app.get('/for-priests', (req, res) => res.send(page('For priests', `<div class="prose">
  <div class="section-head"><h1>For priests</h1>
  <p class="lede">Father, thank you for your ministry.</p></div>
  <p>If someone sent you this site, we are sorry if it landed as one more judgment in a difficult and often lonely vocation. That is not what it is meant to be. RateMyFather was built strictly for the congregation, takes no profits, and exists so someone new to a place can find a Mass with a little more confidence. A rating here describes one visitor&rsquo;s experience of one Mass and homily. It never measures your holiness, your worth, or your fitness for ministry, and every profile invites visitors to keep you in their prayers, because the shepherds need our prayers too.</p>
  <h2>Your choices, plainly</h2>
  <ul>
    <li><strong>Reply.</strong> Your own words can be published on your profile, above the reviews, not buried under them.</li>
    <li><strong>Correct.</strong> If your assignment or listing is wrong, tell us and it will be checked against current official sources.</li>
    <li><strong>Be removed.</strong> This is a voluntary service. A priest&rsquo;s own removal request is honored, no reason is needed, your profile and reviews are unpublished, and you are not re-added unless you ask to return.</li>
  </ul>
  <p>Negative written reviews are held for manual review before anything is published. Mockery, harassment, and unverified serious allegations do not belong here; serious concerns belong with the parish, diocese, or authorities, not in a review.</p>
  <h2>Find your profile</h2>
  <form action="/browse" method="get" class="hero-search"><div class="search"><span class="search-field"><input name="q" placeholder="Your name, parish, or city" aria-label="Search for your profile" enterkeyhint="search" autocomplete="off"></span><button type="submit">Search</button></div></form>
  <p>On your profile, use &ldquo;Are you this priest?&rdquo; to reply, correct, or request removal. Or simply email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> and ask; that is enough. We acknowledge requests within 2 business days and decide them within 10 days, and removal requests are handled first.</p>
  <p>Whatever you choose, please know you are prayed for here.</p>
  </div>`, '', { canonical: '/for-priests', description: 'A note to priests listed on RateMyFather: what ratings do and do not mean, and how to reply, request a correction, or be removed, no reason needed.' })));
app.get('/about', async (req, res) => {
  // The verification statistics are computed from the database at
  // render time, with the definitions the page itself states, so the
  // figures can never drift from the directory again (the previous
  // hardcoded "27,220 priests" went stale the day six duplicate
  // profiles were merged). If the query fails, the paragraph falls back
  // to the same wording without numbers rather than printing wrong ones.
  let statsPara = `<p>We have also gone through the directory and checked profiles against current diocese and parish sources, and that work is still going. The browse directory lists the records the directory review has not found to have retired, moved away, left ministry, or died; a listing is not proof that a priest still serves where it says, only that nothing yet shows otherwise. Profiles the directory review confirmed in their current assignment are marked verified; profiles it resolved the other way (the priest had retired, moved, or otherwise left the listed assignment) were updated to say so. The underlying directory is still the 2017 one, so please treat an unchecked assignment as a starting point, not a guarantee.</p>`;
  let statsTable = '';
  let statsCellsTable = '';
  try {
    const checkedSql = `(verification_status IS NOT NULL AND verification_status <> '')`;
    // R5-4: one canonical verified-current predicate, identical to
    // isVerifiedCurrent() and the Browse "Verified current" filter,
    // so About and Browse can never print different counts.
    const vcSql = verifiedCurrentSqlFor('');
    // Dec 15, 2026: predicates computed once per row in a
    // MATERIALIZED CTE instead of repeating the regex-heavy
    // verified-current predicate in five FILTERs and ACTIVE_WHERE
    // in four. Same predicates, same buckets, still live at render
    // time: deliberately NOT cached, because this page prints the
    // counts as current and verification writes land in waves.
    const r = (await pool.query(`WITH flags AS MATERIALIZED (
        SELECT life_status, user_added, state,
          (${ACTIVE_WHERE}) AS active,
          ${checkedSql} AS checked,
          ${vcSql} AS vc
        FROM priests WHERE status='approved' AND COALESCE(life_status,'') NOT IN (${GONE_LIFE_SQL}))
      SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE active)::int AS browse,
      COUNT(*) FILTER (WHERE vc)::int AS bucket_verified_current,
      COUNT(*) FILTER (WHERE checked AND NOT vc AND life_status IS NOT NULL AND life_status <> 'active')::int AS bucket_resolved,
      COUNT(*) FILTER (WHERE checked AND NOT vc AND (life_status IS NULL OR life_status = 'active'))::int AS bucket_checked_other,
      COUNT(*) FILTER (WHERE NOT checked AND active)::int AS bucket_unchecked_browse,
      COUNT(*) FILTER (WHERE NOT checked AND active IS NOT TRUE)::int AS bucket_unchecked_not_browse,
      COUNT(*) FILTER (WHERE user_added)::int AS user_added_count,
      COUNT(*) FILTER (WHERE active AND checked AND NOT vc AND life_status IS NOT NULL AND life_status <> 'active')::int AS resolved_in_browse,
      (SELECT COUNT(*)::int FROM parishes) AS parish_count,
      (SELECT COUNT(*)::int FROM reviews WHERE ${publicReviewSql()}) AS review_count,
      COUNT(*) FILTER (WHERE state IS NULL OR btrim(state) = '')::int AS no_state,
      COUNT(*) FILTER (WHERE state IS NOT NULL AND btrim(state) <> '' AND state NOT IN ('AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY','PR','GU','VI','AS','MP'))::int AS other_state
      FROM flags`)).rows[0];
    const buckets = aboutBucketRows(r);
    const checked = buckets[0].count + buckets[1].count + buckets[2].count;
    const fmt = (n) => n.toLocaleString();
    // Population cells (Dec 16, 2026): approved minus removed/
    // opted-out/laicized, so no removed man is counted here; the
    // cells sum to the full-directory total below. The main cell is
    // the headline, with its named denominator and territory split.
    const popRows = (await pool.query(
      `SELECT life_status, state, parish, assignment_location_type, user_added, status, ${vcSql} AS vc
       FROM priests WHERE status='approved' AND COALESCE(life_status,'') NOT IN (${GONE_LIFE_SQL})`)).rows;
    const pop = populationCells(popRows);
    const mainCount = pop.counts.main_verified_current_us_parish;
    const territoryCount = popRows.filter((x) => x.vc && isParishCoverageRow(x)
      && ['PR', 'GU', 'VI', 'AS', 'MP'].includes(String(x.state || '').trim().toUpperCase())).length;
    const mainPct = (100 * mainCount / US_PARISH_DENOMINATOR.count).toFixed(1);
    statsCellsTable = `<table class="about-stats"><caption>Directory records by population. The first row is the headline directory; every other record is in exactly one separate row, and the rows sum to the full-directory total.</caption><thead><tr><th scope="col">Group</th><th scope="col">Records</th><th scope="col">What it means</th></tr></thead><tbody>`
      + pop.cells.map((c) => `<tr data-cell="${c.key}" data-count="${c.count}"><th scope="row">${esc(c.label)}</th><td>${fmt(c.count)}</td><td>${esc(c.definition)}</td></tr>`).join('')
      + `<tr data-cell="total" data-count="${pop.sum}"><th scope="row">Full directory total</th><td>${fmt(pop.sum)}</td><td>Every approved record except removed, opted-out, and laicized records, which are never shown or counted here.</td></tr></tbody></table>`;
    statsPara = `<div class="about-stat-grid" aria-label="Directory at a glance">
      <div class="about-stat"><strong>${fmt(mainCount)}</strong><span>current verified US parish priests, the headline directory (${mainPct}% of ${US_PARISH_DENOMINATOR.label})</span></div>
      <div class="about-stat"><strong>${fmt(checked)}</strong><span>profiles checked against current official sources so far</span></div>
      <div class="about-stat"><strong>${fmt(r.review_count)}</strong><span>approved reviews published</span></div>
      <div class="about-stat"><strong>${fmt(r.parish_count)}</strong><span>parish records in the directory</span></div>
    </div>
    <p>Browse, search, and rankings open on the headline priests only. Every other record is kept in its own labelled group and is never counted in that number. The headline includes ${fmt(territoryCount)} priests in US territories; the rest are in the 50 states and DC.</p>
    <p>The full directory holds ${fmt(r.total)} approved records: ${fmt(r.total - r.user_added_count)} from the 2017 directory and ${fmt(r.user_added_count)} community-added. Of the profiles checked so far, ${fmt(buckets[0].count)} were confirmed in their current assignment and are marked verified, ${fmt(buckets[1].count)} had retired, moved, or otherwise left the listed assignment, and ${fmt(buckets[2].count)} could not have their current assignment confirmed. Another ${fmt(buckets[3].count)} browse listings have not been checked yet.</p>
    <p class="about-note">A listing is a starting point, not a guarantee that a priest still serves there. State pages list fewer priests than the full directory because ${fmt(r.no_state)} records have no state on file and ${fmt(r.other_state)} are filed outside the United States.</p>`;
    statsTable = `<table class="about-stats"><caption>Directory records by checking status. Every record is in exactly one row, and the rows sum to the total.</caption><thead><tr><th scope="col">Group</th><th scope="col">Records</th><th scope="col">What it means</th></tr></thead><tbody>`
      + buckets.map((b) => `<tr data-bucket="${b.key}" data-count="${b.count}"><th scope="row">${esc(b.label)}</th><td>${fmt(b.count)}</td><td>${esc(b.definition)}</td></tr>`).join('')
      + `<tr data-bucket="total" data-count="${buckets.reduce((a, b) => a + b.count, 0)}"><th scope="row">Total records</th><td>${fmt(buckets.reduce((a, b) => a + b.count, 0))}</td><td>Every approved record in the full directory.</td></tr></tbody></table>`;
  } catch (e) { console.error('about stats failed', e.message); }
  res.send(page('About', `<div class="prose about-page">
  <div class="section-head">
    <h1>About RateMyFather</h1>
    ${statusLineHtml()}
    <p class="lede">A guide to Sunday Mass, from the people in the pews.</p>
    <p class="about-intro">New to town, travelling, or looking for a parish that fits? RateMyFather collects honest, anonymous ratings of one visitor's experience of a priest's Mass and homily, so you can find a place to worship with a little more confidence.</p>
  </div>

  <section class="tip-box">
    <h2>Support the site</h2>
    <p>Free and ad free, kept that way by readers. If it helped you find a Mass you love, a small tip helps cover hosting.</p>
    <a class="tip-link" href="https://ko-fi.com/ratemyfather" target="_blank" rel="noopener">Buy the creator a coffee on Ko-fi</a>
  </section>

  <section class="about-section" aria-labelledby="about-rated">
    <h2 id="about-rated">What gets rated</h2>
    <div class="about-cards">
      <article class="about-card"><h3>Pace of Mass</h3><p>How quickly Mass moves. Speed only, never quality. A slow Mass is not a bad Mass.</p></article>
      <article class="about-card"><h3>Homily</h3><p>How the homily landed for that visitor, from hard to follow to shapes my week.</p></article>
      <article class="about-card"><h3>Warmth</h3><p>How warmly the priest came across in person. It describes an experience, never his holiness or worth.</p></article>
    </div>
    <p>Each category is rated 1 to 5, and every average is shown with its review count. One review is one person's Sunday, not a consensus. The church building can be rated separately, and that score never affects the priest's.</p>
    <p><a href="/how">See exactly how the ratings and anchors work</a></p>
  </section>

  <section class="about-section band" aria-labelledby="about-why">
    <h2 id="about-why">Why this exists</h2>
    <p>RateMyFather was built strictly for the use and benefit of the congregation, as a way of giving back to the community that raised its creator. It takes no profits, carries no ads, and accepts no paid placement or sponsored priests. A voluntary tip helps with hosting and never buys a better rating.</p>
    <p>The goal is not to be harsh to a priest. Negative written reviews go through manual review before anything is published, and mockery, harassment, and unverified serious allegations do not belong here. Every profile also invites visitors to keep that priest in their prayers, because the shepherds need our prayers too.</p>
  </section>

  <section class="about-section" aria-labelledby="about-priests">
    <h2 id="about-priests">For priests</h2>
    <p>This is a voluntary service. If you are a priest listed here, you can respond to a review, request a correction, or ask to be removed. Removal requests are honored, no reason is needed, and a removed profile is not re-added unless you ask to return.</p>
    <p>Start from your profile, or read the <a href="/legal">legal notices and removal page</a>. Serious concerns about a priest belong with the parish, diocese, or authorities, not in a review.</p>
  </section>

  <section class="about-section" aria-labelledby="about-directory">
    <h2 id="about-directory">Where the profiles come from</h2>
    <p>Most profiles began in the 2017 Official Catholic Directory Priests Index. A smaller number are community-added, submitted by visitors, approved through moderation, and labelled as such. An assignment shown as &ldquo;Listed at &hellip;&rdquo; is that historical listing, not a claim about where a priest serves today.</p>
    <p>Profiles are checked against current official diocese, parish, order, and school listings. Only a priest confirmed in his current assignment within the last 12 months carries the verified badge.</p>
    ${statsPara}
    ${statsCellsTable ? `<details class="about-details"><summary>See the full directory breakdown</summary>${statsCellsTable}</details>` : ''}
    ${statsTable ? `<details class="about-details"><summary>See records by checking status</summary>${statsTable}</details>` : ''}
    <p class="about-note">Search &amp; Browse opens on current US parish priests only. A name search can also show other and historical listings, always in their own labelled section.</p>
  </section>

  <section class="about-section" aria-labelledby="about-wrong">
    <h2 id="about-wrong">If something is wrong</h2>
    <p>Every profile has a correction form, and each correction is reviewed. ${DISCLAIMER}</p>
    <p class="about-note">RateMyFather is independent. It is not affiliated with, endorsed by, or operated by the Catholic Church or any diocese, parish, or religious order, and it is not affiliated with the publisher of the 2017 Official Catholic Directory.</p>
  </section>

  <section class="how-section"><h2>Find a parish priest</h2><p><a class="btn" href="/browse">Search current US parish priests</a></p></section>
  </div>`, '', { canonical: '/about', description: 'About RateMyFather: anonymous Mass and homily ratings from the pews, where the priest directory comes from, how profiles are verified, and priest reply and removal rights.' }));
});
// Star tables for the How page, built from ANCHORS itself so the page can
// never drift from what the review form shows. 5 first, 1 last.
// Pace rows drop the repeated "on a Sunday" (stripSunday): the Sunday basis
// is stated once, in the line above the pace list.
function anchorRows(key, stripSunday) {
  return [5, 4, 3, 2, 1].map(n => {
    const a = ANCHORS[key][n];
    let text = a.text;
    if (stripSunday) text = text.replace(/ on a Sunday\./, '.');
    return `<li>${starsHtml(n)}<span>${esc(text)}</span></li>`;
  }).join('');
}
app.get('/how', (req, res) => res.send(page('How ratings work', `<div class="prose how-page">
  <div class="section-head">
    <h1>How ratings work</h1>
    <p class="lede">Each rating is 1 to 5 in three categories.</p>
  </div>
  <div class="how-cats">
    <div class="how-cat-card card--ruled"><h2>Pace of Mass</h2><p><strong>Pace of Mass measures speed only.</strong> 5 is brisk and quick, 1 is very slow. Pace of Mass is not a quality grade: a slow Mass is not a bad Mass.</p></div>
    <div class="how-cat-card card--ruled"><h2>Homily</h2><p><strong>Homily:</strong> how the homily landed for you, from hard to follow to shapes my week.</p></div>
    <div class="how-cat-card card--ruled"><h2>Warmth</h2><p><strong>Warmth:</strong> how warmly he came across to you, from hard to connect with to a real shepherd. It describes your experience, never his holiness or worth.</p></div>
  </div>
  <section class="how-section"><h2>A Mass and homily guide</h2>${MASS_HOMILY_GUIDE_HTML}${SERIOUS_CONCERN_HTML}</section>
  <section class="how-section"><h2>What each number means</h2>
  <p>Each star has a plain description, the same one shown in the review form, so a reviewer picks from a real basis instead of guessing.</p>
  <h3>Pace of Mass</h3>
  <p>Pace of Mass times are for a Sunday Mass.</p>
  <ul class="anchor-list">${anchorRows('pace', true)}</ul>
  <p class="how-note">${esc(MASS_TIMING_NOTE)}</p>
  <h3>Homily</h3>
  <ul class="anchor-list">${anchorRows('homily')}</ul>
  <h3>Warmth</h3>
  <ul class="anchor-list">${anchorRows('likability')}</ul>
  <h3>Church beauty</h3>
  <ul class="anchor-list">${anchorRows('church_beauty')}</ul></section>
  <section class="how-section"><h2>How averages work</h2>
  <p>Every average score is shown with its review count, everywhere it appears. Averages use approved reviews only. A held review counts toward nothing.</p>
  <p><strong>The overall score is the average of homily and warmth only.</strong> Pace of Mass is a speed measurement, not a quality grade, so it is always shown as its own number and never enters the overall score.</p>
  <p>Ranked lists (highest rated, the category lists, the chatbot's answers) are ordered with small samples weighted toward the average: a priest's ranking score blends his own average with the site-wide average for that category, counting the site-wide average as three reviews. The weighting pulls a one-review score toward the average, but it does not keep a one-review priest off the top: with few reviews site-wide, most scores are still preliminary, and the number displayed is always his true average, with its review count.</p>
  <p>Category lists ("Pace of Mass (speed only)", "Homily averages", "Warmest welcome") show rated priests only, ranked by that category under the same weighting, tie-broken by review count. Every listing also carries a review-volume label next to its count: a single review is Preliminary, 2 to 4 reviews are Limited feedback, 5 to 9 are Developing feedback, 10 to 24 are Established feedback, and 25 or more are Substantial feedback.</p>
  <p>A reviewer may also say how long they have attended the parish or known the priest, from a first-time visitor to a lifelong parishioner. That field is optional; when it is given, it is printed on the review so readers can weigh it.</p></section>
  <section class="how-section"><h2>How reviews are checked</h2>
  <ul class="how-list">
    <li>Star-only and clearly clean reviews may auto-approve.</li>
    <li>Borderline reviews wait in the moderation queue.</li>
    <li>If a written review is held for any reason, the person who sent it is told plainly that it is being reviewed and is not live yet. A held review counts toward nothing, and publication is never promised.</li>
    <li>Possible unverified factual allegations, severe attacks, and threats are force-held and never auto-approved. Sensitive or factual wording that is not a clear claim waits for a human read.</li>
    <li>Reviews containing phone numbers, email addresses, links, or advertising are refused outright.</li>
    <li>Reviews containing bad language are refused outright.</li>
    <li>A repeat review of the same priest from the same source is refused.</li>
    <li>After 5 reviews in an hour from one source, further reviews are refused.</li>
    <li>If 10 or more reviews of one priest arrive in 24 hours, further reviews of that priest are force-held.</li>
  </ul></section>
  <section class="how-section band"><h2>Church beauty is separate</h2>
  <p><strong>Church beauty is separate from the priest's score.</strong> When you review, you can optionally rate how beautiful the church building is, from 1 (plain) to 5 (stunning). That rating is about the building, not the priest. It is shown on the profile in its own box with its own review count, and it never affects the priest's score, averages, rankings, or category lists. A priest is never punished because their church is not beautiful.</p></section>
  <section class="how-section"><h2>Anonymous reviews</h2>
  <p>Reviews are anonymous. No name or email is collected. For abuse prevention only, the site stores a hashed token derived from request data (see Privacy Policy).</p></section>
  <section class="how-section"><h2>Opinions, not verified facts</h2>
  <p>Reviews are user opinions, not verified facts. The site does not verify or endorse them. If you believe a review is unlawful or about you, use the <a href="/legal">Legal notices</a> page or the correction form on the priest's profile.</p></section><section class="how-section"><h2>Find a parish priest</h2><p><a class="btn" href="/browse">Search current US parish priests</a></p></section></div>`, '', { canonical: '/how', description: 'How RateMyFather ratings work: overall is homily and warmth, pace of Mass is speed only, rankings weight small samples, reviews are screened.' })));
app.get('/dmca', (req,res)=>res.send(infoPage('Copyright and DMCA', `<h2>Copyright notices</h2><p>RateMyFather respects copyright. Priest names, assignments, and other directory facts are compiled from the 2017 Official Catholic Directory Priests Index and later public diocese, parish, order, and school listings. RateMyFather is not affiliated with or endorsed by the directory publisher. If you believe expressive material, rather than facts, has been reproduced, use the copyright notice process below; reviews and replies belong to their authors. Scripture quotations are from the ESV® Bible (The Holy Bible, English Standard Version®), © 2001 by Crossway, a publishing ministry of Good News Publishers. ESV Text Edition: 2025. The ESV text may not be quoted in any publication made available to the public by a Creative Commons license. The ESV may not be translated in whole or in part into any other language. Used by permission. All rights reserved.</p><p>To report infringing material, use the <a href="/legal">Legal notices</a> form with category Copyright, or email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>. Include: identification of the copyrighted work; the exact page address and material; your contact details; a statement that you have a good faith belief the use is not authorized; a statement, under penalty of perjury, that the information is accurate and you are the owner or authorized to act; and your physical or electronic signature.</p><p>Complete notices are acknowledged within 2 business days. Material identified in a complete notice is expeditiously removed or disabled while reviewed. Repeat infringers may be barred from submitting.</p><h2>Counter notices</h2><p>If your material was removed and you believe that was a mistake or misidentification, send a counter notice through the same form including: the material and page address; your contact details; a statement under penalty of perjury that removal resulted from mistake or misidentification; consent to the jurisdiction of the federal district court for your address (or, if outside the United States, for New York); acceptance of service of process from the original complainant; and your physical or electronic signature. Counter notices, including the contact details you provide, are forwarded to the original complainant as part of the copyright process, so do not include contact details you do not want forwarded for that purpose. Counter notices are forwarded to the complainant, and material may be restored after 10 to 14 business days unless the complainant files a court action.</p><p>No designated agent registration is claimed on this page. Notices sent as above reach the operator directly.</p>`, {canonical:'/dmca', statusLine:true, description:'Copyright and DMCA notice and counter notice process for RateMyFather.'})));
app.get('/terms', (req, res) => res.send(infoPage('Terms of Use', `<h2>Purpose and respect</h2>
  <p>RateMyFather is a Mass and homily guide. Reviews describe one visitor's firsthand experience of the pace of Mass, the homily, and how warmly a priest came across. A rating is not a judgment of a priest's holiness, vocation, character, fitness for ministry, or worth, and nothing on this site should be read that way. Priests are to be spoken of with respect. This is a voluntary service: a priest who asks to be removed is removed, and not re-added unless he asks to return.</p>
  <h2>Reviews are opinions</h2>
  <p>Reviews are user-generated opinions. They are the individual reviewer's own opinion, not statements of fact, not verified by RateMyFather, and not endorsed by RateMyFather. Averages are arithmetic over small numbers of opinions, shown with their review counts. They are not findings about a priest.</p>
  <h2>What you promise when you submit</h2>
  <p>By submitting a review or any other content, you confirm you are 18 or older, the content is your own firsthand honest opinion, and it contains no false statement of fact. You are responsible for what you submit. You grant RateMyFather a non-exclusive, royalty-free license to store, reproduce, display, format, back up, and moderate your submission for operating, securing, and promoting the site, including search results and social-preview cards. You may ask for your own submission to be removed through the Legal notices page; copies may remain in backups, moderation, and legal records as described in the Privacy Policy.</p>
  <h2>Prohibited content</h2>
  <p>You must not submit: false or unverified factual allegations about an identifiable person; private contact details or other personal information; threats, harassment, slurs, or mockery, including comments on appearance, accent, ethnicity, age, health, or disability; sexual content or bad language; impersonation; advertising, links, spam, or copied text you do not have the right to post; paid, incentivized, or coordinated reviews; or a review of a priest whose Mass you have not attended. Serious concerns about crime or abuse do not belong in a review. Contact law enforcement or the diocese through proper channels.</p>
  <h2>Moderation and removal</h2>
  <p>The owner may approve, hold, reject, remove any content at any time, for any reason, under the Content and Moderation Policy. Nothing on this site is guaranteed to be published or to stay published. RateMyFather has no obligation to monitor content, and moderation decisions are final subject to the appeal process on the moderation page.</p>
  <h2>Notices, corrections, and right of reply</h2>
  <p>If you believe content is unlawful, inaccurate, or about you, use the <a href="/legal">Legal notices</a> page or the "Correction, right of reply, or removal request" form on the priest's profile. To help us act quickly, identify the page address, the exact words at issue, why you believe they are unlawful or inaccurate, and a contact address. We acknowledge legal notices, replies, and removal requests within 2 business days and decide them within 10 days. A notice does not by itself remove content. Where a specific notice identifies a credible risk of unlawful harm, the content may be temporarily hidden while it is reviewed. A priest's own removal request is honored as stated above, and a priest or parish reply, when published, is shown with the profile rather than buried.</p>
  <h2>Identity, mistaken listings, and notice integrity</h2>
  <p>Priests can share a name. Check the parish, city, and state shown on a profile before reviewing or requesting action. If a review or listing appears to concern the wrong person, say so in the notice and identify both listings where you can. Do not impersonate a priest, parish, diocese, reviewer, or representative, and do not submit a knowingly false, duplicate, or coercive notice to obtain removal. A priest's voluntary removal request is verified through an official parish or diocese contact route where reasonably possible, without asking for identity documents.</p>
  <p>Moderation backups and audit logs may retain copies of submissions, contact details, and before-and-after records for up to 3 years so decisions can be undone and disputes answered, unless a legal hold requires longer retention.</p>
  <p>When a priest opts out, his profile, reviews, and responses are unpublished and he is not re-added unless he asks to return. A minimal suppression record is retained while the opt-out stands so the request is honored. Search engines and third-party caches may retain copies outside our control.</p>
  <h2>Copyright</h2>
  <p>If you believe material on this site infringes your copyright, send a notice through the Legal notices page identifying the work, the page address, and your contact details. A complete notice should identify the copyrighted work, the material and page address, your contact details, a good-faith statement, and a statement that the information is accurate and you are authorized to act. Material found to infringe will be removed, and repeat infringers may be barred from submitting content. A person whose material is removed may send a counter notice through the same page identifying the material and page address, contact details, and a statement that removal resulted from mistake or misidentification.</p>
  <h2>Our own words and calculations</h2>
  <p>Directory facts, labels, rankings, and averages are prepared by RateMyFather from the sources and reviews described on this site. They can be wrong or out of date, especially where assignments change. Use the correction form and we will re-check against an official source. Averages and rankings are arithmetic summaries of the reviews shown, with counts, not findings of fact about a priest.</p>
  <h2>Fair review practices</h2>
  <p>RateMyFather does not create, buy, sell, or incentivize reviews, does not ask for a particular rating or sentiment, and does not suppress a review merely because it is negative. Reviews may be held or removed under the neutral rules in the Content and Moderation Policy. Anyone connected with operating the site who submits a review must disclose that connection in the review text.</p>
  <h2>Anonymous display</h2>
  <p>Reviews are displayed without a reviewer name or email. That is not a promise of absolute anonymity. Limited technical and moderation information is kept to operate the site, prevent abuse, and comply with law, as described in the Privacy Policy.</p>
  <h2>Records and legal process</h2>
  <p>We keep moderation and notice records to operate the site and respond to disputes. We do not publish contact details supplied in a notice, correction, reply, or removal request. We may disclose information where required by valid legal process or to protect safety, and we may preserve relevant records after receiving a specific dispute notice.</p>
  <h2>No paid placement</h2>
  <p>No priest, parish, or diocese can pay for placement, ranking, promotion, or removal of a review on this site.</p>
  <h2>Disclaimer and limitation</h2>
  <p>The site and its directory information are provided as is, without warranties of accuracy, completeness, or fitness for a particular purpose. Assignments change, and a listing may be out of date. To the fullest extent permitted by law, RateMyFather is not liable for user-submitted content or for indirect or consequential damages arising from use of the site. Nothing in these terms limits liability that cannot be limited by law, and this site does not claim that the site or its owner is immune from suit.</p>
  <h2>Your responsibility</h2>
  <p>To the fullest extent permitted by law, you agree to indemnify RateMyFather against claims arising from content you submit in breach of these terms.</p>
  <h2>Who operates this site</h2>
  ${operatorLineHtml()}
  <h2>Governing law and severability</h2>
  <p>These terms are governed by the laws of the State of New York, without regard to its conflict of law rules. If any part of these terms is held unenforceable, the rest remains in effect.</p>
  <h2>Changes to these terms</h2>
  <p>We may update these terms. The date at the top of this page shows the latest change. Continued use of the site after a change means you accept the updated terms.</p>`, { canonical: '/terms', statusLine: true, description: 'Terms of Use for RateMyFather: a respectful Mass and homily guide, reviews are anonymous opinions, rules for ratings, moderation, corrections, and removals.' })));
app.get('/privacy', (req, res) => res.send(infoPage('Privacy Policy', `<p>What is collected:</p>
  <ul><li><strong>Reviews:</strong> the three 1-5 ratings (pace of Mass, homily, warmth), an optional separate 1-5 rating of the church building's beauty (never part of the priest's score), how long you have attended the parish or known the priest, optional Mass context, and optional written review text you submit. No name or email is collected with reviews.</li>
  <li><strong>Daily trivia:</strong> an optional display name you type for the day's leaderboard, plus your points, how many questions you answered correctly, and how long the round took. No account, no email.</li>
  <li><strong>Arcade parish leaderboard:</strong> if you pick a home parish in the games, the parish name, city, and state you picked, together with your finished game scores, are sent to and stored on the server, and parish totals are shown on the public per-game leaderboards. The pick itself is kept only in your browser, and if you never pick a home parish, no scores are submitted. No name or account is attached to a score.</li>
  <li><strong>Abuse-prevention token:</strong> a keyed HMAC hash derived from request data (the IP address the request arrives from, plus the browser's user-agent string). Only the hash is stored, never the raw IP address or user agent string. The hash is stored on the review it came with and kept for as long as that review is kept; it is deleted only if the review itself is deleted. It is used to refuse a second review of the same priest from the same source, to enforce the hourly review limit, and to cap daily game scores and parish game contributions from the same source. Because the same hash is stored on each review from the same source, reviews from one source can be recognised as coming from one source; the hash is never displayed, published, or shared. A sudden burst of reviews of one priest is held for moderation by a separate per-priest count that does not use this token.</li>
  <li><strong>Review guard cookie:</strong> a random, httpOnly cookie set when you open the form to review a priest (merely viewing a profile does not set it). If it is somehow absent when a review is submitted, it is set at submission instead. It lasts up to a year. It contains no name or personal information and is not used for tracking or advertising. Only a hash of it is stored, alongside a review, and it is used only to enforce one review per priest per browser. Clearing this cookie does not by itself reset that protection, because the abuse-prevention token above is checked as well.</li>
  <li><strong>Moderation submissions:</strong> reports, corrections, right-of-reply and removal requests, and legal notices, including any optional contact details you choose to provide. Contact details are never published.</li>
  <li><strong>Owner session:</strong> a signed, httpOnly session cookie is set only when the owner signs in. It contains an expiry time, a random session id, and a signature. The session id is also recorded server-side so signing out revokes the session; nothing else is stored with it.</li>
  <li><strong>Search misses:</strong> when a directory search returns no results, the search text is stored on its own, with no source token and nothing that identifies the searcher, so the owner can see which priests, parishes, or places people looked for and did not find.</li>
  <li><strong>Directory chat:</strong> questions you type into the directory chat assistant are processed to answer them and are not stored. The abuse-prevention token above is used only to enforce the chat's hourly rate limit.</li>
  <li><strong>How long things are kept:</strong> see "How long data is kept" below. Failed owner sign-in attempts are recorded in the server's logs with a hash of the IP address, never the raw address, to slow guessing.</li>
  <li><strong>Review submission outcomes:</strong> when a review submission is refused or fails validation, the outcome and the reason category (for example, a missing confirmation, contact details in the text, or a repeat review) are recorded in the owner's internal moderation log, together with the profile's id only. The refused text is not stored, and no source token is recorded with these entries; they exist so the owner can count how many submissions are turned away and why.</li>
  <li><strong>Kept only in your browser:</strong> your saved priests list, arcade best scores, and your trivia display name are stored in your browser's local storage, on your own device. They are not accounts and are not uploaded; the saved priest ids are sent only when you open the Saved page, so it can show those profiles, and are not stored on the server.</li>
  <li><strong>Visit statistics:</strong> aggregate page-view counts through Google Analytics 4, only after you choose "Allow analytics" in the Privacy &amp; cookies control in the footer. If you have not chosen, choose "Essential only", or your browser sends a Global Privacy Control signal, the analytics script does not load and nothing is sent to Google. Until you choose Allow analytics, the Google script does not load and nothing is sent to Google.</li></ul>
  <p>Service providers that process data to run the site: Render (hosting), Neon (database), Cloudflare (network and security), Google Analytics (visit statistics, as described above), and Ko-fi (only if you choose to tip, on Ko-fi's own site). There is no advertising on this site, and personal information is not sold.</p>
  <p>When a priest opts out, the profile, reviews, and responses are unpublished and a suppression record is retained while the opt-out stands so he is not re-added. Held and rejected reviews are retained for moderation and dispute records and are not published.</p>
  <p>To request removal of personal information you submitted, use the <a href="/legal">Legal notices</a> page. Contact details you provide in a legal notice are never published.</p>
  <h2>Who operates this site</h2>
  ${operatorLineHtml()}
  <h2>Children</h2>
  <p>RateMyFather is not directed to children under 13, and we do not knowingly collect personal information from them. Only people aged 18 or older may submit a review. If you believe a child has sent us personal information, email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> and we will delete it.</p>
  <h2>How long data is kept</h2>
  <ul>
    <li>Published reviews, and the abuse-prevention hash stored with each one: for as long as the review is published. Both are deleted when the review is deleted.</li>
    <li>Contact details you give in a correction: deleted 12 months after the request is resolved. The report form collects no contact details.</li>
    <li>Legal notices and removal requests: deleted 3 years after the request is resolved.</li>
    <li>Search terms that returned no result: deleted after 90 days.</li>
    <li>Game and trivia scores and display names: deleted after 12 months.</li>
    <li>The log of refused review submissions: deleted after 12 months.</li>
    <li>Server logs: held by the hosting provider under its own retention, which the site does not control. The site keeps no separate log archive.</li>
  </ul>
  <p>A scheduled job deletes these records every day.</p>
  <h2>Your privacy rights</h2>
  <p>You can ask what personal information we hold about you, ask for a copy, ask us to correct it or ask us to delete it. Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> with "Privacy" in the subject line. We answer within 30 days, and we may need to confirm that the request comes from you. Reviews are anonymous, so to find a review you wrote we need the priest's name and the approximate date. We do not sell personal information or share it for advertising. Making a request never changes how you can use the site.</p>
  <h2>If you are a listed priest</h2>
  <p>Profiles come from a published 2017 directory and from public diocesan assignment lists. If you are listed, you can ask us to correct your listing, publish your reply to a review or remove your profile. Use the correction form on your profile, or email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> from a parish or diocesan address. We acknowledge these requests within 2 business days and decide them within 10 days.</p>`, { canonical: '/privacy', statusLine: true, description: 'Privacy Policy for RateMyFather: what is collected (very little), the abuse-prevention review token, analytics consent, and how to request removal.' })));
app.get('/moderation', async (req, res) => {
  // Public transparency counts (audit item 14): moderation work only —
  // reviews and requests — never directory size. Computed live so they
  // cannot drift; on failure the page renders without them.
  let countsHtml = '';
  var responseTimesHtml = '';
  try {
    const r = (await pool.query(`SELECT
      (SELECT COUNT(*) FROM reviews WHERE ${publicReviewSql()})::int AS published,
      (SELECT COUNT(*) FROM reviews WHERE status='pending')::int AS held,
      (SELECT COUNT(*) FROM reviews WHERE status='rejected')::int AS rejected,
      (SELECT COUNT(*) FROM corrections)::int AS corr_received,
      (SELECT COUNT(*) FROM corrections WHERE status='resolved')::int AS corr_resolved,
      (SELECT COUNT(*) FROM priest_responses WHERE ${publicResponseSql()})::int AS responses`)).rows[0];
    const med = (await pool.query(`SELECT
      (SELECT COUNT(*)::int FROM reports rp JOIN moderation_audit a ON a.action='report_resolved' AND a.target_id=rp.id WHERE a.created_at > NOW() - INTERVAL '90 days') AS report_n,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (a.created_at - rp.created_at))/86400) FROM reports rp JOIN moderation_audit a ON a.action='report_resolved' AND a.target_id=rp.id WHERE a.created_at > NOW() - INTERVAL '90 days') AS report_med,
      (SELECT COUNT(*)::int FROM corrections c JOIN moderation_audit a ON a.action='correction_resolved' AND a.target_id=c.id WHERE a.created_at > NOW() - INTERVAL '90 days') AS corr_n,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (a.created_at - c.created_at))/86400) FROM corrections c JOIN moderation_audit a ON a.action='correction_resolved' AND a.target_id=c.id WHERE a.created_at > NOW() - INTERVAL '90 days') AS corr_med,
      (SELECT COUNT(*)::int FROM legal_notices l JOIN moderation_audit a ON a.action='legal_resolved' AND a.target_id=l.id WHERE a.created_at > NOW() - INTERVAL '90 days') AS legal_n,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (a.created_at - l.created_at))/86400) FROM legal_notices l JOIN moderation_audit a ON a.action='legal_resolved' AND a.target_id=l.id WHERE a.created_at > NOW() - INTERVAL '90 days') AS legal_med`)).rows[0];
    const medCell = (n, v) => (Number(n) < 5 || v == null) ? 'Fewer than 5 requests' : `${Number(v).toFixed(1)} days`;
    responseTimesHtml = `<h2>Response times</h2>
  <table><thead><tr><th scope="col">Request</th><th scope="col">Target</th><th scope="col">Median over the last 90 days</th></tr></thead><tbody>
  <tr><th scope="row">Report on a review</th><td>3 days</td><td>${medCell(med.report_n, med.report_med)}</td></tr>
  <tr><th scope="row">Correction request</th><td>7 days</td><td>${medCell(med.corr_n, med.corr_med)}</td></tr>
  <tr><th scope="row">Legal notice, reply or removal request</th><td>acknowledged in 2 business days, decided in 10 days</td><td>${medCell(med.legal_n, med.legal_med)}</td></tr>
  <tr><th scope="row">Privacy request</th><td>30 days</td><td>Target only: privacy requests arrive by email and are not in the queue table, so no median is published</td></tr>
  </tbody></table>`;
    countsHtml = `<h2>Moderation counts</h2>
  <p>Computed from the moderation records each time this page loads (today: ${new Date().toISOString().slice(0, 10)}):</p>
  <ul>
    <li>Reviews published: ${r.published}</li>
    <li>Reviews currently held for moderation: ${r.held}</li>
    <li>Reviews not published: ${r.rejected}</li>
    <li>Correction, reply, and removal requests received: ${r.corr_received}</li>
    <li>Requests resolved: ${r.corr_resolved}</li>
    <li>Priest or parish responses published: ${r.responses}</li>
  </ul>`;
  } catch (e) { console.error('moderation counts failed', e.message); }
  res.send(infoPage('Content & Moderation Policy', `<p><strong>Respect first.</strong> Priests have given their lives to ministry. Reviews here describe a visitor's experience of Mass and a homily. They are not judgments of holiness, vocation, character, or worth, and content that mocks, harasses, or demeans a priest is not welcome. A priest who asks to be removed is removed and not re-added unless he asks to return. This is a voluntary service.</p>
  <p>All moderation is owner-only and enforced on the server. Public buttons (report, correction, legal notice) only flag the queue; they never approve, reject, or delete anything.</p>
  <p>Star-only and clearly clean reviews may auto-approve. Borderline reviews wait for a human owner decision. Possible unverified factual allegations, severe attacks, and threats are force-held and never auto-approved. Reviews with private contact details, links, or advertising are refused. Reviews with bad language are refused. Repeat reviews of the same priest from the same source are refused. Hourly bursts (over 5 per source) are refused. 24-hour spikes (10 or more per priest) are force-held.</p>
  <p>The owner can approve or reject pending reviews and user-added profiles, delete reviews and user-added profiles, and resolve reports, corrections, and legal notices. Directory profiles are never deleted through moderation.</p>
  <p>Review of reviews and deletion are owner-only functions, enforced server side, not merely hidden in the interface.</p>
  <h2>Prohibited content</h2>
  <p>A review is refused, held or removed if it contains any of these:</p>
  <ul>
    <li>An allegation of a crime, abuse or misconduct. See "To report abuse" on this page.</li>
    <li>A statement presented as fact that cannot be checked, about any identifiable person.</li>
    <li>Personal information: a home address, phone number, email address, photo or vehicle detail, or the name of a parishioner, staff member or child.</li>
    <li>Threats, harassment, slurs, hate speech, sexual content or bad language.</li>
    <li>Comments on a person's appearance, accent, ethnicity, age, health or disability.</li>
    <li>A review by the priest himself, or by someone who has not attended a Mass he celebrated.</li>
    <li>Advertising, links or copied text.</li>
    <li>A second review of the same priest by the same person.</li>
  </ul>
  <h2>How requests are handled</h2>
  <p>Reports, corrections, replies, removal requests and legal notices go to one moderation queue, and a person reads each one. Public buttons only flag an item. They never approve, reject or delete anything. If you give a contact address, you get an answer by email.</p>
  ${responseTimesHtml || '<h2>Response times</h2><p>Report on a review: 3 days. Correction request: 7 days. Legal notice, reply or removal request: acknowledged in 2 business days, decided in 10 days. Privacy request: 30 days.</p>'}
  <h2>Verifying a priest or parish</h2>
  <p>To correct a listing, reply to a review or ask for removal as a listed priest or as parish staff, write from an email address on the official domain of the parish or diocese. If you do not have one, we confirm through the contact address published on the parish or diocese website. Do not send identity documents.</p>
  <h2>Published replies</h2>
  <p>A listed priest, or his parish office, may send one reply to each review. After the sender is verified, the reply is published under the review and labelled as a response from the priest or the parish. Replies follow the same content rules as reviews.</p>
  <h2>Status of listed priests</h2>
  <p>A priest who has retired keeps his profile, labelled "Retired", and his reviews stay, and new reviews are closed. A priest who has died keeps his profile, labelled "Deceased", his reviews stay, and new reviews are closed. A profile is removed from the site, together with its reviews, when the priest is no longer in ministry or when a verified removal request is granted. No reason is shown for a removal.</p>
  <h2>Appeals</h2>
  <p>If your review was refused or removed, or your request was declined, you can appeal once within 30 days. Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> with 'Appeal' in the subject line. The decision is reviewed again and you get an answer within 10 days.</p>
  ${abuseReportHtml(true)}${countsHtml}<p><a href="/moderation/reports/2026-q4">Quarterly moderation report, 2026 Q4</a></p>`, { canonical: '/moderation', statusLine: true, description: 'How RateMyFather moderates reviews: owner-only review, what is held, refused, or published, and the public moderation counts.' }));
});


app.get('/moderation/reports/2026-q4', async (req, res) => {
  let body = '<p>Counts cover items created in 2026 Q4 (1 October to 31 December 2026) only, by their current status. They are computed from the moderation records each time this page loads; a frozen snapshot table is still staged, so a status decided after the quarter can still move a row between statuses, but no later item can enter these counts.</p>';
  try {
    const r = (await pool.query(`SELECT
      (SELECT COUNT(*) FROM reviews WHERE ${publicReviewSql()} AND created_at >= DATE '2026-10-01' AND created_at < DATE '2027-01-01')::int AS published,
      (SELECT COUNT(*) FROM reviews WHERE status='pending' AND created_at >= DATE '2026-10-01' AND created_at < DATE '2027-01-01')::int AS held,
      (SELECT COUNT(*) FROM reviews WHERE status='rejected' AND created_at >= DATE '2026-10-01' AND created_at < DATE '2027-01-01')::int AS rejected,
      (SELECT COUNT(*) FROM reports WHERE created_at >= DATE '2026-10-01' AND created_at < DATE '2027-01-01')::int AS reports,
      (SELECT COUNT(*) FROM corrections WHERE created_at >= DATE '2026-10-01' AND created_at < DATE '2027-01-01')::int AS corrections,
      (SELECT COUNT(*) FROM legal_notices WHERE created_at >= DATE '2026-10-01' AND created_at < DATE '2027-01-01')::int AS legal,
      (SELECT COUNT(*) FROM priest_responses WHERE ${publicResponseSql()} AND created_at >= DATE '2026-10-01' AND created_at < DATE '2027-01-01')::int AS responses`)).rows[0];
    body += `<ul><li>Reviews published: ${r.published}</li><li>Reviews held: ${r.held}</li><li>Reviews not published: ${r.rejected}</li><li>Reports received: ${r.reports}</li><li>Correction, reply and removal requests: ${r.corrections}</li><li>Legal notices: ${r.legal}</li><li>Priest or parish responses published: ${r.responses}</li></ul>`;
  } catch (e) { console.error('transparency snapshot failed', e.message); }
  res.send(infoPage('Moderation report 2026 Q4', body, { canonical: '/moderation/reports/2026-q4', statusLine: true, description: 'Quarterly moderation counts for RateMyFather, 2026 Q4.' }));
});

// ---------- chatbot: site data only, aggregated approved scores with counts ----------
// Chat place handling: the demo chatbot answered geographic questions
// against its static snapshot; the production bot originally could not.
// These helpers give production the same abilities from live queries,
// under the same place rule as directory search: a bare place name
// resolves to the largest same-named city only when that city clearly
// dominates (more priests than every other match combined and more than
// the priests matching the phrase as a personal name), and the other
// same-named cities are named in the answer. Directory facts in answers
// are phrased as listings; ratings are always labelled as averages of
// approved reviews, with counts, and no individual review is ever
// quoted or presented as fact.
function chatNormText(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').replace(/\s+/g, ' ').trim();
}
// A US state named in the message: a full state name anywhere, or a
// two-letter code as the final word (bare codes are too ambiguous
// mid-sentence: "in", "or", "me" are also Indiana, Oregon, Maine).
function chatFindState(norm, rawLower) {
  const entries = Object.entries(STATE_NAMES).sort((a, b) => b[1].length - a[1].length);
  const padded = ` ${norm} `;
  for (const [code, name] of entries) {
    if (padded.includes(` ${name.toLowerCase()} `)) return { code, name };
  }
  const tail = rawLower.replace(/[^a-z ]/g, ' ').trim().split(/\s+/).pop();
  if (tail && tail.length === 2) {
    const code = tail.toUpperCase();
    if (STATE_NAMES[code] && !['IN', 'OR', 'ME', 'AM', 'AS', 'AT', 'HI', 'OK', 'ID'].includes(code)) return { code, name: STATE_NAMES[code] };
  }
  return null;
}
// Resolve a normalized place phrase to one city, or return null when no
// city clearly dominates (the same test directory search applies).
async function chatResolveCity(phrase, stateCode) {
  // A stated state binds the city BEFORE ambiguity: "Springfield, MA"
  // must never loop back asking for the state it already gave.
  const normCityExpr = `BTRIM(${searchNormField('city')})`;
  const cityRows = (await pool.query(
    `SELECT MAX(city) AS city, state, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND ${normCityExpr} ILIKE $1 GROUP BY ${normCityExpr}, state ORDER BY n DESC`,
    [phrase])).rows;
  if (!cityRows.length) return null;
  if (stateCode) {
    const inState = cityRows.find((r) => r.state === stateCode);
    if (inState) return { city: inState.city, state: inState.state, others: cityRows.filter((r) => r.state !== stateCode).slice(0, 3) };
    return null;
  }
  const dom = cityRows[0];
  const tRow = await pool.query(
    `SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND (${searchNormField('city')} ILIKE $1 OR ${searchNormField('parish')} ILIKE $1)`,
    [`%${searchLikeEscape(phrase)}%`]);
  const T = tRow.rows[0]?.n || 0;
  const nRow = await pool.query(
    `SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND (' ' || regexp_replace(${searchNormField('name')}, '[^a-z0-9]+', ' ', 'gi') || ' ') ILIKE $1`,
    [`% ${phrase} %`]);
  const N = nRow.rows[0]?.n || 0;
  if (dom.n > T - dom.n && dom.n > N) return { city: dom.city, state: dom.state, others: cityRows.slice(1, 4) };
  if (cityRows.length > 1 && N <= T) return { ambiguous: cityRows.slice(0, 5) };
  return null;
}
// Diocese qualifier parsing (remediation, Dec 3, 2026 — audit P1-3):
// the chatbot had no diocese intent at all, so "Highest rated in the
// Diocese of Fresno?" fell through to the national ranking. A diocese
// is resolved against the same name table the diocese landing pages
// use (DIOCESE_NAMES + EPARCHY_NAMES), never guessed: an exact name
// match wins; a name that matches several jurisdictions is ambiguous
// (the answer must list them, not pick one); anything else is
// unresolvable (the answer must say so, never broaden to national).
// "Saint" and "St." spellings are the same name; a trailing state
// ("Diocese of Springfield in Illinois") is part of several stored
// names, so it is tried both with and without the state.
function chatNormDioceseName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\b(saint|st)\b/g, 'st').replace(/\s+/g, ' ').trim();
}
function chatParseDiocese(norm) {
  let phrase = null;
  const ofMatch = norm.match(/\b(?:diocese|archdiocese|eparchy)\s+of\s+(.+)$/);
  if (ofMatch) phrase = ofMatch[1].trim();
  else {
    const bareMatch = norm.match(/(?:^|\s)([a-z]+(?:\s+[a-z]+){0,2})\s+(?:diocese|archdiocese|eparchy)\b/);
    if (bareMatch) phrase = bareMatch[1].replace(/^((the|a|an|in|of)\s+)+/, '').trim();
  }
  if (!phrase || phrase.split(' ').length > 5) return null;
  return { phrase, words: phrase.split(' ') };
}
function chatResolveDiocese(phrase) {
  const target = chatNormDioceseName(phrase);
  if (!target) return null;
  const all = { ...DIOCESE_NAMES, ...EPARCHY_NAMES };
  const entries = Object.entries(all);
  const exact = entries.find(([, name]) => chatNormDioceseName(name) === target);
  if (exact) return { code: exact[0], name: exact[1] };
  // Try without a trailing state name ("fresno california" -> "fresno").
  const noState = target.replace(/\s+(alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming)$/, '');
  if (noState !== target) {
    const exact2 = entries.find(([, name]) => chatNormDioceseName(name) === noState);
    if (exact2) return { code: exact2[0], name: exact2[1] };
  }
  // Prefix matches ("springfield" -> the three Springfields): one is
  // an answer, several are a clarification question, never a pick.
  const cands = entries.filter(([, name]) => {
    const n = chatNormDioceseName(name);
    return n.startsWith(target + ' ') || n.startsWith(target + '-');
  }).map(([code, name]) => ({ code, name }));
  if (cands.length === 1) return cands[0];
  if (cands.length > 1) return { ambiguous: cands.slice(0, 5) };
  return null;
}
// Public label for a resolved diocese in chatbot answers.
function dioceseChatLabel(hit) {
  // Official-name map, same as the landing pages and profiles:
  // archdioceses must not read as dioceses ("Archdiocese of New
  // York", never "Diocese of New York"). Resolved from the code
  // alone, so callers that pass only { code } label correctly too.
  return `the ${dioceseOfficialName(hit.code)}`;
}
// Damerau-Levenshtein distance (optimal string alignment: one
// transposition counts as one edit, so "eire" -> "erie" is distance
// 1; "chigaco" -> "chicago" is distance 2). Used only for
// did-you-mean suggestions, never to silently substitute: a
// correction is applied only when exactly one known place or name
// sits at the minimum distance (or clearly dominates the tied
// names), and the answer always says which place or name it
// answered for.
function chatEditDistance(a, b) {
  const m = a.length, n = b.length;
  if (a === b) return 0;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[m][n];
}
// Distinct city names in the active directory population, with
// their priest counts, cached for an hour: the did-you-mean check
// runs only on a failed place resolution, but it must not pay a
// full scan per question. Counts are the tie-break (below).
let chatCityListCache = null;
let chatCityListAt = 0;
async function chatCityList() {
  if (chatCityListCache && Date.now() - chatCityListAt < 3600000) return chatCityListCache;
  try {
    const { rows } = await pool.query(
      `SELECT city, state, COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND city IS NOT NULL AND city <> '' GROUP BY city, state`);
    chatCityListCache = rows.map((r) => ({
      city: r.city, state: r.state, n: r.n,
      norm: chatNormText(r.city).split(' ').map(searchNormWord).join(' '),
    }));
    chatCityListAt = Date.now();
  } catch (e) { console.error('chat city list failed', e.message); }
  return chatCityListCache || [];
}
// Distinct surnames ("Surname" half of the stored "Surname, First"
// name), cached the same way, for near-miss name suggestions.
let chatSurnameCache = null;
let chatSurnameAt = 0;
async function chatSurnameList() {
  if (chatSurnameCache && Date.now() - chatSurnameAt < 3600000) return chatSurnameCache;
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT split_part(name, ',', 1) AS surname FROM priests WHERE status='approved' AND COALESCE(life_status,'') NOT IN ('deceased','removed','opted_out','laicized') AND name LIKE '%,%' AND split_part(name, ',', 1) <> ''`);
    chatSurnameCache = rows.map((r) => ({ raw: r.surname, norm: chatNormText(r.surname) }));
    chatSurnameAt = Date.now();
  } catch (e) { console.error('chat surname list failed', e.message); }
  return chatSurnameCache || [];
}
// Did-you-mean for a place phrase that resolved to no city.
// Returns null (no near miss), { unique } (one city name to
// correct to), or { options } (several names, no correction).
// The distance cap is 2: a one-letter slip, a transposition, or a
// two-letter slip ("chigaco" is distance 2 from Chicago) is a
// typo; anything further is a different place, and the honest
// answer is the unresolvable one ("Zzqxville" has nothing within
// 2). When several names tie at the minimum distance, the
// directory's own place rule decides: the name whose listings
// clearly dominate the rest combined (the chatResolveCity
// dominance test, applied across names) is the correction —
// "Chigaco" corrects to Chicago (612 listings) over Chico (3);
// with no dominance ("Billingham" between Dillingham and
// Bellingham, one listing each) there is no correction, only the
// offer. A correction is never silent: callers say which place
// they answered for.
async function chatPlaceSuggestion(phrase) {
  const target = String(phrase || '').trim();
  if (target.length < 3) return null;
  const cities = await chatCityList();
  if (!cities.length) return null;
  const byName = new Map();
  for (const c of cities) {
    const e = byName.get(c.norm) || { display: c.city, total: 0 };
    e.total += c.n;
    byName.set(c.norm, e);
  }
  let best = Infinity;
  const tied = [];
  for (const [norm, e] of byName) {
    const d = chatEditDistance(target, norm);
    if (d < best) { best = d; tied.length = 0; tied.push({ norm, display: e.display, total: e.total }); }
    else if (d === best) tied.push({ norm, display: e.display, total: e.total });
  }
  if (best > 2) return null;
  if (tied.length === 1) return { unique: { norm: tied[0].norm, display: tied[0].display } };
  tied.sort((a, b) => b.total - a.total || a.display.localeCompare(b.display));
  const top = tied[0];
  const rest = tied.slice(1).reduce((s, c) => s + c.total, 0);
  if (top.total > rest) return { unique: { norm: top.norm, display: top.display } };
  return { options: tied.slice(0, 4).map((c) => c.display) };
}
// Resolve a place phrase for a ranking or count question, applying
// a did-you-mean correction only when it is unambiguous. Returns
// { resolved, correction? } to answer for, { ambiguous } for a
// corrected name that itself spans several states, { options } when
// the typo is equidistant from several real places, or null when
// nothing resolves. The correction is never silent: callers prefix
// the answer with which place was substituted.
async function chatResolvePlaceForRanking(phrase, stateCode) {
  const resolved = await chatResolveCity(phrase, stateCode);
  if (resolved && resolved.ambiguous) return { ambiguous: resolved.ambiguous };
  if (resolved) return { resolved };
  const sugg = await chatPlaceSuggestion(phrase);
  if (sugg && sugg.unique) {
    const r2 = await chatResolveCity(sugg.unique.norm, stateCode);
    if (r2 && !r2.ambiguous) return { resolved: r2, correction: { from: phrase, norm: sugg.unique.norm, to: `${r2.city}, ${r2.state}` } };
    if (r2 && r2.ambiguous) return { ambiguous: r2.ambiguous };
  }
  if (sugg && sugg.options) return { options: sugg.options };
  return null;
}
function didYouMeanOptionsText(phrase, options) {
  const list = options.map((n) => `"${n}"`);
  const joined = list.length === 2 ? list.join(' or ') : `${list.slice(0, -1).join(', ')}, or ${list[list.length - 1]}`;
  return `I could not find a place called "${phrase}" in the directory. Did you mean ${joined}? Ask again with the corrected spelling and I will answer for that one.`;
}
// A bishop's office, from his own stored listing: the 2017
// directory files a bishop under his jurisdiction, parish "Diocese
// of Oakland" or "Archdiocese of Saint Paul and Minneapolis", so
// that text is the office claim. "The" is used only when the
// directory holds exactly one bishop listing under that code —
// with several, the data cannot say which one is the diocesan, so
// the answer says "a bishop listed under" instead.
function bishopOfficeText(p, dioceseBishopCount) {
  const m = String(p.parish || '').match(/^(Archdiocese|Diocese) of (.+)$/i);
  if (m) {
    const title = m[1].toLowerCase() === 'archdiocese' ? 'Archbishop' : 'Bishop';
    if (dioceseBishopCount === 1) return `the ${title} of ${m[2]}`;
    return `a bishop listed under the ${m[1]} of ${m[2]}`;
  }
  return `a bishop listed under ${dioceseChatLabel({ code: p.diocese_code })}`;
}
// The office phrase for each bishop ("the Bishop of Oakland"),
// with the per-diocese bishop count resolved once. Shared by the
// bishop-only answer and the multi-match disclosure below.
async function bishopOfficePhrases(bishops) {
  const counts = {};
  for (const p of bishops) {
    if (counts[p.diocese_code] === undefined) {
      const r = await pool.query(
        `SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND life_status='bishop' AND diocese_code = $1`, [p.diocese_code]);
      counts[p.diocese_code] = r.rows[0]?.n || 0;
    }
  }
  return bishops.map((p) => ({ name: nameParts(p).plain, office: bishopOfficeText(p, counts[p.diocese_code]), verified: p.verification_status === 'verified', p }));
}
// The answer for one or more bishops reached by direct name: office
// and diocese stated, verified listing noted where the record is
// verified, profile cards linked. Never claims a current office the
// listing does not support beyond the office the listing itself
// states.
async function bishopNameAnswer(bishops) {
  const phrases = await bishopOfficePhrases(bishops);
  const descs = phrases.map(({ name, office, verified, p }) =>
    `${name} is listed in the directory as ${office}: ${assignmentText(p)}`);
  const plural = bishops.length > 1;
  return `${descs.join('; ')}. ${bishopBrowseInclude ? 'Bishops currently appear in search and browse, but bishop listings are not parish assignments and ratings are closed for them.' : 'Bishop listings are kept for reference and currently sit outside the priest rankings and browse lists.'}`;
}
// Near-miss name suggestion (round two, Dec 6, 2026). Only for a
// question with at least two name terms, so the other term can
// disambiguate: a bare surname typo is unsafe — "DeMartinez" sits
// one edit from DeMartino and two from DeMartinis, and no distance
// rule can tell which priest the visitor meant. With a first name
// in the question, the surname candidates within two edits are
// checked against it, and a suggestion fires only when exactly one
// priest in the directory fits. The suggestion is a question, never
// an asserted match, and no card is returned with it.
async function chatNameSuggestion(terms) {
  if (!terms || terms.length < 2) return null;
  const surnames = await chatSurnameList();
  if (!surnames.length) return null;
  for (let i = 0; i < terms.length; i++) {
    const typo = terms[i];
    if (typo.length < 4) continue;
    const cands = surnames
      .map((s) => ({ s, d: chatEditDistance(typo, s.norm) }))
      .filter((x) => x.d <= 2)
      .sort((a, b) => a.d - b.d)
      .slice(0, 5);
    if (!cands.length || cands[0].d === 0) continue;
    const others = terms.filter((_, j) => j !== i);
    const matches = [];
    for (const { s } of cands) {
      // The corroborating terms must match as whole words, not
      // substrings: "Roberto" must not corroborate "Robert", or a
      // Martinez, Roberto blocks the DeMartino, Robert J. the
      // visitor nearly named. The surname itself is matched as the
      // exact first component ("DeMartino, ...").
      const conds = others.map((_, k) => `(' ' || regexp_replace(name, '[^a-z0-9]+', ' ', 'gi') || ' ') ILIKE $${k + 2}`).join(' AND ');
      const params = [`${searchLikeEscape(s.raw)},%`, ...others.map((t) => `% ${searchLikeEscape(t)} %`)];
      const { rows } = await pool.query(
        `SELECT id, name FROM priests WHERE status='approved' AND COALESCE(life_status,'') NOT IN ('deceased','removed','opted_out','laicized') AND name ILIKE $1 ${conds ? `AND (${conds})` : ''} ORDER BY name LIMIT 2`,
        params);
      for (const r of rows) matches.push(r);
      if (matches.length > 1) return null;
    }
    if (matches.length === 1) return matches[0];
  }
  return null;
}
// Tie disclosure (round two, Dec 6, 2026; audit item 20): a ranking
// whose top displayed average is shared is a tie, and the answer
// must say so and name the tied priests with their review counts —
// the shrunk ranking order among them is not a real lead. Compares
// the displayed (one-decimal) averages, the numbers the visitor
// actually sees on the cards.
function tieSentence(rows, valueOf, label, trueTotal) {
  if (!rows || rows.length < 2) return '';
  const topVal = valueOf(rows[0]);
  if (topVal == null) return '';
  const tied = rows.filter((r) => valueOf(r) === topVal);
  if (tied.length < 2 && !(trueTotal > 1)) return '';
  if (trueTotal > tied.length) return ` This is a tie at the top: ${trueTotal} priests in total average ${topVal} out of 5 for ${label}; the cards show only the first ${rows.length}.`;
  const names = tied.map((r) => `${displayName(r.p)} (${r.st.n} review${r.st.n === 1 ? '' : 's'})`);
  const list = names.length === 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
  return ` This is a tie at the top: ${list} all average ${topVal} out of 5 for ${label}.`;
}
function tieLabelFor(col) {
  if (col === 'pace') return 'pace of Mass';
  if (col === 'homily') return 'homily';
  if (col === 'likability') return 'likability';
  return 'overall';
}
// 'currently' and 'to' are scaffold, not place words (audit,
// Dec 6, 2026): without them, "which priests are currently assigned
// to Erie?" built the candidate place phrase "currently to erie",
// city resolution failed, and the question fell through to a false
// "could not find a matching priest" even though Erie lists 25
// priests. No US city in the directory is named "To", and multiword
// city names are single tokens by the time this set applies, so
// stripping 'to' cannot eat a real place name.
const CHAT_SCAFFOLD = new Set(['who', 'which', 'where', 'when', 'whose', 'whom', 'is', 'are', 'was', 'were', 'the', 'a', 'an', 'what', 'how', 'many', 'much', 'priest', 'priests', 'father', 'fathers', 'fr', 'reverend', 'rev', 'tell', 'me', 'about', 'show', 'find', 'search', 'for', 'list', 'listed', 'give', 'please', 'top', 'best', 'highest', 'rated', 'rating', 'ratings', 'review', 'reviews', 'in', 'at', 'near', 'around', 'from', 'there', 'any', 'some', 'catholic', 'directory', 'count', 'number', 'serve', 'serves', 'serving', 'assigned', 'currently', 'to', 'located', 'based', 'with', 'good', 'great', 'quick', 'mass', 'homily', 'lovable', 'likable', 'likeable', 'pace', 'know', 'does', 'do', 'can', 'you', 'i', 'want', 'get', 'got', 'has', 'have', 'had', 'been', 'being',
  // Category superlatives and framing words (Workstream 1.2): without
  // these, "quickest Mass in Philadelphia" built the candidate place
  // phrase "quickest philadelphia", city resolution failed, and the
  // question silently fell through to the national ranking — the place
  // was dropped with no disclosure. These words frame a question; they
  // are never part of a place or a name.
  // (Remediation, Dec 3, 2026: 'quicker' / 'slower' / 'masses' were
  // missing, so "Quicker Masses in Erie" built the place phrase
  // "quicker masses erie" and fell through the same way; 'reviewed'
  // is stripped so "most reviewed priest in Erie" leaves the place
  // phrase "erie"; diocese words are stripped because a diocese
  // qualifier is parsed separately, below, and must never leak into
  // a city phrase.)
  'quickest', 'fastest', 'slowest', 'shortest', 'longest', 'greatest', 'most', 'quicker', 'slower', 'masses', 'reviewed', 'diocese', 'archdiocese', 'eparchy',
  // Plural category and hyphenated superlative forms (overhaul,
  // Dec 5, 2026): "best-rated homilies in Erie" kept "best-rated" and
  // "homilies" as candidate place words, built the fake place phrase
  // "best-rated homilies erie", and refused a place that exists; the
  // plural filter word is in filterMap as well. 'parishes' and
  // 'churches' are stripped for the same reason — the parish-rating
  // clarification intent below reads them from the raw text before
  // this set is applied to place phrases.
  'homilies', 'parishes', 'churches', 'best-rated', 'highest-rated', 'top-rated', 'fast', 'faster', 'hello', 'hi', 'hey', 'thanks', 'thank']);

app.post('/api/chat', publicCsrf, chatLimiter, async (req, res) => {
  // F-13 (Iteration 2): the message is a single-line search box, so it
  // is capped at 500 chars server-side (truncated, not rejected — a
  // long paste still searches on its first 500 chars), and the search
  // terms built from it are capped at 5, so a crafted message cannot
  // build a query with thousands of ILIKE conditions.
  const msg = String(req.body.message || '').trim().slice(0, 500);
  const lower = msg.toLowerCase();
  // R5-7: abuse/misconduct questions get reporting guidance, never
  // a list, a name, or a place parse. The site holds no such
  // information and publishes no allegations.
  if (isSeriousConcernChat(lower)) {
    return res.json({ text: `I cannot identify or list priests accused of abuse or misconduct, and this site holds no such information and publishes no allegations. ${SERIOUS_CONCERN_TEXT}`, cards: [] });
  }
  if (/\b(remove|removal|opt out|take (me|my profile) (off|down))\b/.test(lower) && /\b(profile|site|priest|me)\b/.test(lower)) return res.json({text:'A priest may ask to be removed at any time, no reason needed. Use the correction and removal form on the profile, or the Legal notices page at /legal. Removal is honored under the voluntary rule and the profile is not re-added unless he asks to return.',cards:[]});
  if (/\b(how (do|can) i (review|rate)|leave a review|write a review)\b/.test(lower)) return res.json({text:'Find the priest by name or place, open his profile, and choose Share your Mass experience. Reviews are anonymous, need no account, and negative written reviews are read by a person before publication.',cards:[]});
  if (/\b(contact|email you|get in touch)\b/.test(lower)) return res.json({text:'Contact is ratemyfather@gmail.com. For a correction, reply, or removal, the form on the priest profile reaches the moderation queue fastest. Legal notices go to /legal.',cards:[]});
  // Whole words only, category named in the question: the site's
  // own "fast Mass" placeholder works, and "quickly tell me about
  // homilies" is a homily question, not a pace one.
  let filter = null;
  if (/\b(homily|homilies|preaching|sermons?)\b/.test(lower)) filter = 'homily';
  else if (/\b(lovable|likable|likeable|likability|warmth|warm|warmest|welcoming)\b/.test(lower)) filter = 'lovable';
  else if (/\b(fast|fastest|faster|quick|quickest|quicker|shortest|pace)\b/.test(lower)) filter = 'quick';
  if (/^\s*(hello|hi|hey|good (morning|afternoon|evening))\b[^a-z0-9]*$/i.test(msg)) {
    return res.json({ text: 'Hello. Ask me about priests in a city or diocese, a priest by name, or a ranking such as "fastest Masses in Erie" or "highest rated priests in Chicago".', cards: [] });
  }
  if (/\bhow many priests\b.*\b(on the site|in the directory|in total|total|do you have|listed here)\b/.test(lower) && !/\bin [a-z]+,/.test(lower)) {
    const t = (await pool.query(`SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE ${ACTIVE_WHERE})::int AS browse,
      (SELECT COUNT(DISTINCT priest_id)::int FROM reviews WHERE ${publicReviewSql()}) AS rated,
      (SELECT COUNT(*)::int FROM reviews WHERE ${publicReviewSql()}) AS reviews
      FROM priests WHERE status='approved' AND COALESCE(life_status,'') NOT IN (${GONE_LIFE_SQL})`)).rows[0];
    const f = (n) => Number(n).toLocaleString();
    return res.json({ text: `The full directory holds ${f(t.total)} approved priest records. The browse directory lists ${f(t.browse)} of them under the current browse rules. ${f(t.rated)} priests have approved reviews, from ${f(t.reviews)} approved reviews in total.`, cards: [] });
  }
  const col = filter ? FILTERS[filter] : null;

  // Mass-times questions (Stage 4 audit, Dec 3, 2026; corrected
  // Dec 6, 2026): the original answer claimed the site never stores
  // Mass times, which the Erie pilot made false — 59 Erie parishes
  // carry stored schedules with provenance. The truthful answer is
  // two-part: stored schedules exist for the Diocese of Erie pilot
  // (shown on those parish pages with source and last-checked date);
  // everywhere else the site links out to MassTimes.org and stores
  // nothing. Without this intent the question fell through to the
  // parish match and answered with the priest's assignment.
  if (/\bmass times?\b/.test(lower) || /\bwhen (is|are) (the )?mass/.test(lower) || /\bwhat time\b.*\bmass\b/.test(lower)) {
    const gate = await contentGateSets().catch(() => null);
    const erieM = gate && gate.dioMetrics ? (gate.dioMetrics.get('E') || gate.dioMetrics.get('e')) : null;
    const erieN = erieM ? erieM.scheduled : 0;
    const pilot = erieN > 0
      ? ` One exception: in the Diocese of Erie pilot, ${erieN} parishes publish their weekly Mass times here, on their parish pages, copied from diocesan and parish sources with the source and the date last checked shown on the page (see the Diocese of Erie page, /diocese/e).`
      : '';
    return res.json({ text: `For most parishes, RateMyFather does not store Mass times: each priest profile has a "Find Mass times" link to MassTimes.org, a separate site, under "Going to Mass".${pilot}`, cards: [] });
  }

  // Office-holder questions (Dec 6, 2026 audit): "Who is the bishop
  // (or archbishop) of X?" The directory holds a verified bishop
  // listing for every current US ordinary (completed Dec 4-5, 2026),
  // but no intent ever matched the question, so it fell through to a
  // false "could not find a matching priest" — for Hebda it even
  // invited a duplicate submission. Resolution reuses the diocese
  // resolver, never a guess. A diocese with exactly one bishop
  // listing gets a direct answer; a diocese with several (a diocesan
  // bishop plus auxiliaries share the code, and the data does not
  // distinguish them) gets all of them named with that limitation
  // stated; a resolved diocese with none gets the honest vacant /
  // unrecorded answer. The claim made is only what the verified
  // bishop listing supports.
  const officeMatch = lower.match(/\b(archbishop|bishop|eparch)\s+of\s+(.+?)[?.!\s]*$/);
  if (officeMatch && /\bwho\b|\bname\b/.test(lower)) {
    const titleWord = officeMatch[1] === 'eparch' ? 'Eparch' : (officeMatch[1] === 'archbishop' ? 'Archbishop' : 'Bishop');
    let hit = chatResolveDiocese(officeMatch[2]);
    // The directory's short jurisdiction names do not always carry
    // the full formal name: STP is stored as "Saint Paul", so
    // "Archbishop of Saint Paul and Minneapolis" resolves only on
    // its first segment. Retry on the segment before " and " before
    // giving up (never on a looser fuzzy match).
    if (!hit && /\s+and\s+/.test(officeMatch[2])) {
      hit = chatResolveDiocese(officeMatch[2].split(/\s+and\s+/)[0]);
    }
    if (hit && !hit.ambiguous) {
      const bishopTotal = (await pool.query(
        `SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND life_status='bishop' AND diocese_code=$1`, [hit.code])).rows[0].n;
      const rows = (await pool.query(
        `SELECT * FROM priests WHERE status='approved' AND life_status='bishop' AND diocese_code=$1 ORDER BY name, id LIMIT 4`,
        [hit.code])).rows;
      const bishopStats = await statsFor(rows.map((r) => r.id));
      // toCards is defined further down the handler, so build the
      // card shape inline here (same fields, unrated).
      const bishopCard = (p) => ({
        id: p.id, url: `/priest/${p.id}`, name: displayName(p),
        assignment: assignmentText(p),
        verified: isVerifiedCurrent(p), userAdded: !!p.user_added,
        reviewCount: bishopStats[p.id] ? bishopStats[p.id].n : 0,
        averages: bishopStats[p.id] ? { pace: fmtAvg(bishopStats[p.id].pace), homily: fmtAvg(bishopStats[p.id].homily), likability: fmtAvg(bishopStats[p.id].likability) } : null,
        ratedText: bishopStats[p.id] ? `${bishopStats[p.id].n} approved review${bishopStats[p.id].n === 1 ? '' : 's'}` : 'Not yet rated',
      });
      if (rows.length === 1) {
        const p = rows[0];
        return res.json({ text: `The directory lists ${nameParts(p).plain} as the bishop listing under ${dioceseChatLabel(hit)}: ${assignmentText(p)}. His profile is below.`, cards: [bishopCard(p)] });
      }
      if (rows.length > 1) {
        return res.json({ text: `The directory holds ${bishopTotal} bishop listings under ${dioceseChatLabel(hit)}${bishopTotal > rows.length ? ` (showing the first ${rows.length})` : ''}: ${rows.map((p) => displayName(p)).join('; ')}. The listings do not distinguish the diocesan bishop from auxiliary bishops, so I cannot honestly name one of them as the ${titleWord} from this data alone. Their profiles are below.`, cards: rows.map(bishopCard) });
      }
      return res.json({ text: `The directory does not currently list a bishop for ${dioceseChatLabel(hit)} — the see may be vacant, or its bishop is not yet recorded here. No listing is not proof the see is vacant.`, cards: [] });
    }
    if (hit && hit.ambiguous) {
      return res.json({ text: `More than one jurisdiction matches that name: ${hit.ambiguous.map((c) => c.name).join('; ')}. Ask again with the full name and I will answer for that one.`, cards: [] });
    }
  }

  const toCards = (list) => list.map(({ p, st }) => ({
    id: p.id, url: `/priest/${p.id}`, name: displayName(p),
    assignment: assignmentText(p),
    verified: isVerifiedCurrent(p),
    userAdded: !!p.user_added,
    reviewCount: st ? st.n : 0,
    averages: st ? { pace: fmtAvg(st.pace), homily: fmtAvg(st.homily), likability: fmtAvg(st.likability) } : null,
    ratedText: st ? `Pace of Mass ${fmtAvg(st.pace)}, homily ${fmtAvg(st.homily)}, warmth ${fmtAvg(st.likability)} (based on ${st.n} review${st.n === 1 ? '' : 's'})` : 'Not yet rated',
  }));
  const means = await globalMeans();
  const orderExpr = col ? shrunkSql(`AVG(r.${col})`, means[col]) : shrunkSql('(AVG(r.homily) + AVG(r.likability)) / 2', meansOverallC(means));
  // Ranked priests (approved reviews) inside an extra WHERE fragment,
  // plus how many are listed there and how many of them are rated.
  async function tieTotalFor(extraWhere, params, displayed) {
    if (displayed == null) return 0;
    const expr = col ? `AVG(r.${col})` : '(AVG(r.homily) + AVG(r.likability)) / 2';
    const r = await pool.query(
      `SELECT COUNT(*)::int AS n FROM (SELECT p.id FROM priests p JOIN reviews r ON r.priest_id=p.id AND r.status='approved'
        WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND ${extraWhere} GROUP BY p.id
        HAVING ROUND((${expr})::numeric, 1) = $${params.length + 1}) t`,
      [...params, displayed]);
    return r.rows[0] ? r.rows[0].n : 0;
  }
  async function placeData(extraWhere, params) {
    const total = (await pool.query(
      `SELECT COUNT(*)::int AS n FROM priests p WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND ${extraWhere}`, params)).rows[0].n;
    const ratedCount = (await pool.query(
      `SELECT COUNT(DISTINCT p.id)::int AS n FROM priests p JOIN reviews r ON r.priest_id = p.id AND r.status='approved' WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND ${extraWhere}`, params)).rows[0].n;
    const ratedRows = ratedCount ? (await pool.query(
      `SELECT p.*, COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability FROM priests p JOIN reviews r ON r.priest_id = p.id AND r.status='approved' WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND ${extraWhere} GROUP BY p.id ORDER BY ${orderExpr} DESC, COUNT(r.id) DESC, p.id LIMIT 5`, params)).rows : [];
    const sample = (await pool.query(
      `SELECT p.* FROM priests p WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND ${extraWhere} ORDER BY ${nameSortSql('p.name')} LIMIT 6`, params)).rows;
    const sampleStats = await statsFor(sample.map((p) => p.id));
    const topDisplayed = ratedRows.length ? fmtAvg(col ? ratedRows[0][col] : (Number(ratedRows[0].homily) + Number(ratedRows[0].likability)) / 2) : null;
    const tieTotal = ratedRows.length ? await tieTotalFor(extraWhere, params, topDisplayed) : 0;
    return { total, ratedCount, tieTotal,
      rated: ratedRows.map((p) => ({ p, st: { n: p.n, pace: p.pace, homily: p.homily, likability: p.likability } })),
      sample: sample.map((p) => ({ p, st: sampleStats[p.id] || null })) };
  }
  function placeAnswer(label, d, countOnly) {
    let text;
    if (!d.total) return null;
    if (!d.rated.length) {
      text = `${Number(d.total).toLocaleString()} priest${d.total === 1 ? ' is' : 's are'} listed in ${label} in the directory, but none has an approved review yet, so there are no ratings to compare.${d.total > d.sample.length ? ` Here are the first ${d.sample.length} by name.` : ''}`;
      return { text, cards: toCards(d.sample) };
    }
    if (!countOnly && !rankingIntent) {
      return { text: `${Number(d.total).toLocaleString()} priest${d.total === 1 ? ' is' : 's are'} listed in ${label} in the directory, and ${d.ratedCount} of them ha${d.ratedCount === 1 ? 's' : 've'} approved reviews.${d.total > d.sample.length ? ` Here are the first ${d.sample.length} by name; Browse shows the full list.` : ''}`, cards: toCards(d.sample) };
    }
    const top = d.rated[0];
    const topAvg = col ? fmtAvg(top.st[col]) : fmtAvg(overallAvg(top.st));
    if (countOnly) {
      text = `${Number(d.total).toLocaleString()} priest${d.total === 1 ? ' is' : 's are'} listed in ${label} in the directory, and ${d.ratedCount} of them ha${d.ratedCount === 1 ? 's' : 've'} approved reviews. The highest rated is ${displayName(top.p)} (${topAvg} out of 5 from ${top.st.n} review${top.st.n === 1 ? '' : 's'}).`;
      text += tieSentence(d.rated, (r) => (col ? fmtAvg(r.st[col]) : fmtAvg(overallAvg(r.st))), col ? tieLabelFor(col) : 'overall', d.tieTotal);
    } else if (filter) {
      text = `Top priests for ${FILTER_LABELS[filter]} in ${label} (approved reviews only, with review counts). Rankings are adjusted for sample size: priests with few reviews are weighted toward the overall average, and the averages shown are the actual averages with their review counts:`;
      text += tieSentence(d.rated, (r) => fmtAvg(r.st[col]), tieLabelFor(col), d.tieTotal);
    } else {
      text = `The highest rated priests in ${label}, from approved reviews (review counts are on the cards). Rankings are adjusted for sample size: priests with few reviews are weighted toward the overall average, and the averages shown are the actual averages with their review counts:`;
      text += tieSentence(d.rated, (r) => fmtAvg(overallAvg(r.st)), 'overall', d.tieTotal);
    }
    // Small-sample honesty (remediation, Dec 3, 2026): the old copy
    // claimed one review cannot top a list, while one-review priests
    // do top these lists. Say what the data actually supports.
    if (d.ratedCount === 1) text += ' Only one priest here has an approved review so far, so this is a first impression, not a ranking with depth.';
    else if (top.st.n === 1) text += ` The leading priest has only one approved review (${reviewVolumeLabel(1)}), so treat it as a first impression, not a consensus.`;
    return { text, cards: toCards(d.rated) };
  }
  // Most-reviewed ranking (remediation, Dec 3, 2026 — audit P1-3):
  // the bot had no most-reviews intent, so "which priest has the most
  // reviews?" answered that no priest exists. Ranked by approved
  // review count, ties broken by shrunk overall score, then by most
  // recent review — the count is the ranking, and the answer states
  // the count and the volume label, never just a name.
  async function mostReviewedData(extraWhere, params) {
    const rows = (await pool.query(
      `SELECT p.*, COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability, MAX(r.created_at) AS latest FROM priests p JOIN reviews r ON r.priest_id = p.id AND r.status='approved' WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND ${extraWhere} GROUP BY p.id ORDER BY COUNT(r.id) DESC, ${shrunkSql('(AVG(r.homily) + AVG(r.likability)) / 2', meansOverallC(means))} DESC, MAX(r.created_at) DESC, p.id LIMIT 5`, params)).rows;
    const out = rows.map((p) => ({ p, st: { n: p.n, pace: p.pace, homily: p.homily, likability: p.likability } }));
    if (rows.length) {
      out.tieTotal = (await pool.query(
        `SELECT COUNT(*)::int AS n FROM (SELECT p.id FROM priests p JOIN reviews r ON r.priest_id=p.id AND r.status='approved'
          WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND ${extraWhere} GROUP BY p.id HAVING COUNT(r.id) = $${params.length + 1}) t`,
        [...params, rows[0].n])).rows[0].n;
    }
    return out;
  }
  function mostReviewedAnswer(label, rows) {
    if (!rows.length) {
      return { text: `No priest${label ? ` in ${label}` : ' in the directory'} has an approved review yet, so there is no most-reviewed priest to name.`, cards: [] };
    }
    const top = rows[0];
    const scope = label ? ` in ${label}` : ' in the directory';
    let text = `${displayName(top.p)} has the most approved reviews${scope}: ${top.st.n} review${top.st.n === 1 ? '' : 's'} (${reviewVolumeLabel(top.st.n)}), averaging ${fmtAvg(overallAvg(top.st))} out of 5 overall.`;
    if (rows.tieTotal > 1) text += ` ${rows.tieTotal} priests in total are tied at ${top.st.n} review${top.st.n === 1 ? '' : 's'}${rows.tieTotal > rows.length ? `; the cards show only the first ${rows.length}` : ''}.`;
    text += ` With at most ${top.st.n} approved review${top.st.n === 1 ? '' : 's'} per priest${label ? ' here' : ' in the directory'}, every priest's feedback is still a small sample.`;
    return { text, cards: toCards(rows) };
  }

  // ---- geographic parsing ----
  const norm = chatNormText(msg);
  const zipHit = (msg.match(/\b\d{5}\b/) || [])[0] || null;
  const stateHit = chatFindState(norm, lower);
  const countOnly = /\bhow many\b/.test(norm);
  // Ranking questions are the ones a place/diocese qualifier must
  // survive through: a category ranking, a "highest/top/best/most"
  // ranking, or a count question. Anything else (a name lookup, a
  // parish question) is not a ranking and takes its own path below.
  const mostReviews = /\bmost\s+reviews?\b/.test(norm) || /\bmost\s+reviewed\b/.test(norm);
  const rankingIntent = !!filter || mostReviews || /\b(highest|top|best)\b[^.]*\brated\b/.test(lower) || /\bbest priests\b/.test(lower);
  const scopedQuestion = rankingIntent || countOnly;
  // A qualifier the question stated but the bot could not apply:
  // the answer must say so, never silently broaden to a wider list.
  // Set as parsing proceeds; checked before any national fallback.
  let unresolvedPlace = null;
  let unresolvedDiocese = null;
  // A bishop sharing the asked name, disclosed alongside the priest
  // matches (round two, Dec 6, 2026). Set in the name-search block;
  // read by the final answer block below.
  let bishopDisclosureText = null;
  let bishopDisclosureCards = [];
  const atMatch = norm.match(/\bat\s+(.+)$/);
  const parishMarker = /\b(parish|church|mission|cathedral|basilica|shrine|chapel)\b/.test(norm);
  const placeFraming = /\b(in|near|around|from)\b/.test(norm);
  // A place phrase the bot could not resolve, with a did-you-mean
  // offer when the typo is equidistant from several real places
  // (round two, Dec 6, 2026). A unique near miss is corrected by
  // the resolution sites, not here: this text only fires when there
  // is no correction to apply.
  const cannotApplyPlace = async (phrase, stateSuffix) => {
    const sugg = await chatPlaceSuggestion(phrase).catch(() => null);
    if (sugg && sugg.options) return didYouMeanOptionsText(phrase, sugg.options);
    return `I could not find a place called "${phrase}"${stateSuffix ? ` in ${stateSuffix}` : ''} in the directory, so I cannot rank priests there. Try adding the state, or ask about a nearby city.`;
  };
  const dioParse = chatParseDiocese(norm);
  let dioceseHit = null;
  let dioceseAmbiguous = null;
  if (dioParse) {
    const r = chatResolveDiocese(dioParse.phrase);
    if (r && r.code) dioceseHit = r;
    else if (r && r.ambiguous) dioceseAmbiguous = r.ambiguous;
    else unresolvedDiocese = dioParse.phrase;
  }
  let workWords = norm.split(' ').filter(Boolean);
  if (stateHit) {
    const nameWords = stateHit.name.toLowerCase().split(' ');
    workWords = workWords.filter((w) => !nameWords.includes(w) && w !== stateHit.code.toLowerCase());
  }
  if (zipHit) workWords = workWords.filter((w) => w !== zipHit);
  if (dioParse) {
    const drop = new Set([...dioParse.words, 'diocese', 'archdiocese', 'eparchy', 'of', 'the']);
    workWords = workWords.filter((w) => !drop.has(w));
  }
  const candWords = workWords.filter((w) => !CHAT_SCAFFOLD.has(w));
  const candPhrase = candWords.map(searchNormWord).join(' ').trim();

  // Most-reviews intent, answered before the place intents below so a
  // qualifier in the question scopes the count instead of the place
  // intent answering a different (top-rated) question. A parish
  // phrase ("most reviews at St. Patrick") stays with the parish
  // intent, which lists that parish's priests. A failure here falls
  // through to the normal flow below rather than erroring the chat.
  if (mostReviews && !atMatch && !parishMarker) {
    try {
    if (dioceseAmbiguous) {
      return res.json({ text: `That diocese name matches more than one jurisdiction: ${dioceseAmbiguous.map((o) => `${dioceseChatLabel(o)} (${o.code})`).join('; ')}. Add the state or the full name and I will answer for that one.`, cards: [] });
    }
    if (unresolvedDiocese) {
      return res.json({ text: `I do not recognize a diocese called "${unresolvedDiocese}". Diocese names on this site follow the 2017 directory — for example, "Diocese of Erie" or "Diocese of Fresno".`, cards: [] });
    }
    if (dioceseHit) {
      const rows = await mostReviewedData('p.diocese_code = $1', [dioceseHit.code]);
      return res.json(mostReviewedAnswer(dioceseChatLabel(dioceseHit), rows));
    }
    if (zipHit) {
      const area = areaForZip(zipHit);
      if (!area) return res.json({ text: `I do not recognize ZIP ${zipHit}, so I cannot rank priests there.`, cards: [] });
      const rows = await mostReviewedData('p.city ILIKE $1 AND p.state = $2', [area.city, area.state]);
      return res.json(mostReviewedAnswer(`${area.city}, ${area.state}`, rows));
    }
    if (candPhrase) {
      const pr = await chatResolvePlaceForRanking(candPhrase, stateHit ? stateHit.code : null);
      if (pr && pr.ambiguous) {
        return res.json({ text: `That place name is listed in several states, and none clearly dominates: ${pr.ambiguous.map((o) => `${o.city}, ${o.state} (${o.n})`).join('; ')}. Add the state, for example "most reviews in ${pr.ambiguous[0].city}, ${pr.ambiguous[0].state}", and I will answer for that one.`, cards: [] });
      }
      if (pr && pr.options) {
        return res.json({ text: didYouMeanOptionsText(candPhrase, pr.options), cards: [] });
      }
      if (pr && pr.resolved) {
        const rows = await mostReviewedData('p.city ILIKE $1 AND p.state = $2', [pr.resolved.city, pr.resolved.state]);
        const ans = mostReviewedAnswer(`${pr.resolved.city}, ${pr.resolved.state}`, rows);
        if (pr.correction) ans.text = `Did you mean ${pr.correction.to}? Answering for ${pr.correction.to}. ${ans.text}`;
        return res.json(ans);
      }
      if (placeFraming || stateHit) {
        return res.json({ text: await cannotApplyPlace(candPhrase, stateHit ? stateHit.name : null), cards: [] });
      }
    }
    if (stateHit) {
      const rows = await mostReviewedData('p.state = $1', [stateHit.code]);
      return res.json(mostReviewedAnswer(stateHit.name, rows));
    }
    return res.json(mostReviewedAnswer(null, await mostReviewedData('TRUE', [])));
    } catch (e) { console.error('chat most-reviews intent failed', e.message); }
  }

  // Parish-rating clarification (overhaul, Dec 5, 2026): "what are
  // the highest-rated parishes in Erie?" — parishes are not rated
  // here; parishioners rate priests. Say so plainly, then answer the
  // question the visitor can act on, the place's highest rated
  // priests, instead of refusing a place that exists (the words
  // "highest-rated parishes" used to become a fake place phrase).
  const parishRatingAsk = /\b(parishes|churches)\b/.test(norm) && /\b(highest|best|top|rated|rating|ratings)\b/.test(norm);
  if (parishRatingAsk && !atMatch) {
    try {
      const clarify = 'Parishes themselves are not rated on RateMyFather — parishioners rate the priests who serve them.';
      let ans = null;
      if (dioceseHit) {
        ans = placeAnswer(dioceseChatLabel(dioceseHit), await placeData('p.diocese_code = $1', [dioceseHit.code]), false);
      } else if (zipHit && areaForZip(zipHit)) {
        const area = areaForZip(zipHit);
        ans = placeAnswer(`${area.city}, ${area.state}`, await placeData('p.city ILIKE $1 AND p.state = $2', [area.city, area.state]), false);
      } else if (candPhrase) {
        const pr = await chatResolvePlaceForRanking(candPhrase, stateHit ? stateHit.code : null);
        if (pr && pr.options) {
          return res.json({ text: `${clarify} ${didYouMeanOptionsText(candPhrase, pr.options)}`, cards: [] });
        }
        if (pr && pr.resolved) {
          ans = placeAnswer(`${pr.resolved.city}, ${pr.resolved.state}`, await placeData('p.city ILIKE $1 AND p.state = $2', [pr.resolved.city, pr.resolved.state]), false);
          if (ans && pr.correction) ans.text = `Did you mean ${pr.correction.to}? Answering for ${pr.correction.to}. ${ans.text}`;
        }
      } else if (stateHit) {
        ans = placeAnswer(stateHit.name, await placeData('p.state = $1', [stateHit.code]), false);
      }
      if (ans) return res.json({ text: `${clarify} ${ans.text}`, cards: ans.cards });
      return res.json({ text: `${clarify} Ask for the highest rated priests in a city or diocese — for example, "highest rated priests in Erie" — and I will rank them from approved reviews.`, cards: [] });
    } catch (e) { console.error('chat parish-rating intent failed', e.message); }
  }

  // Verified-current intent (overhaul, Dec 5, 2026): "which priests
  // have verified current assignments in Chicago?" had no intent and
  // fell through to name search, which answered that no matching
  // priest exists — a false denial on the site's core trust claim,
  // while Browse with the same scope lists them by the hundred.
  // Answer from the same definition the badges use
  // (isVerifiedCurrent), scoped to the stated place when one is
  // stated. An unresolved place phrase falls through to the normal
  // flow rather than silently answering nationally.
  const verifiedAsk = /\bverified\b/.test(norm) && /\b(current|assignments?|serving|serves?)\b/.test(norm);
  if (verifiedAsk && !atMatch && !parishMarker) {
    try {
      let scopeWhere = 'TRUE';
      let scopeParams = [];
      let label = 'the directory';
      let scoped = false;
      let placeStated = false;
      let correctionNote = '';
      if (dioceseHit) {
        scopeWhere = 'p.diocese_code = $1'; scopeParams = [dioceseHit.code];
        label = dioceseChatLabel(dioceseHit); scoped = true;
      } else if (zipHit && areaForZip(zipHit)) {
        const area = areaForZip(zipHit);
        scopeWhere = 'p.city ILIKE $1 AND p.state = $2'; scopeParams = [area.city, area.state];
        label = `${area.city}, ${area.state}`; scoped = true;
      } else if (candPhrase) {
        // The intent's own framing words ride along in candPhrase
        // ("verified current assignments chicago"); strip them before
        // resolving the place or resolution fails on the framing.
        const placePhrase = candWords.filter((w) => !['verified', 'current', 'assignment', 'assignments', 'serving', 'serve', 'serves'].includes(w)).map(searchNormWord).join(' ').trim();
        if (placePhrase) {
          placeStated = true;
          const pr = await chatResolvePlaceForRanking(placePhrase, stateHit ? stateHit.code : null);
          if (pr && pr.ambiguous) {
            return res.json({ text: `That place name is listed in several states, and none clearly dominates: ${pr.ambiguous.map((o) => `${o.city}, ${o.state} (${o.n})`).join('; ')}. Add the state and I will answer for that one.`, cards: [] });
          }
          if (pr && pr.options) {
            return res.json({ text: didYouMeanOptionsText(placePhrase, pr.options), cards: [] });
          }
          if (pr && pr.resolved) {
            scopeWhere = 'p.city ILIKE $1 AND p.state = $2'; scopeParams = [pr.resolved.city, pr.resolved.state];
            label = `${pr.resolved.city}, ${pr.resolved.state}`; scoped = true;
            if (pr.correction) correctionNote = `Did you mean ${pr.correction.to}? Answering for ${pr.correction.to}. `;
          }
        } else if (stateHit) {
          scopeWhere = 'p.state = $1'; scopeParams = [stateHit.code];
          label = stateHit.name; scoped = true;
        }
      } else if (stateHit) {
        scopeWhere = 'p.state = $1'; scopeParams = [stateHit.code];
        label = stateHit.name; scoped = true;
      }
      // A stated place that cannot be resolved falls through to the
      // normal flow (placeStated && !scoped) rather than answering
      // nationally or denying that anyone matches.
      if (scoped || !placeStated) {
        const totalVc = (await pool.query(
          `SELECT COUNT(*)::int AS n FROM priests p WHERE p.status='approved' AND ${VERIFIED_CURRENT_SQL_P} AND ${scopeWhere}`, scopeParams)).rows[0].n;
        const rows = (await pool.query(
          `SELECT p.* FROM priests p WHERE p.status='approved' AND ${VERIFIED_CURRENT_SQL_P} AND ${scopeWhere} ORDER BY p.name LIMIT 5`, scopeParams)).rows;
        if (!totalVc) {
          return res.json({ text: `${correctionNote}No priest in ${label} has a verified current assignment yet. Verified means the assignment was confirmed against a current source; most listings are still the 2017 directory listing. Browse shows the verified ones under Assignment: Verified current.`, cards: [] });
        }
        const first = rows.slice(0, 5);
        const stats = await statsFor(first.map((p) => p.id));
        return res.json({
          text: `${correctionNote}${totalVc} priest${totalVc === 1 ? ' has' : 's have'} a verified current assignment in ${label} — confirmed against a current source, not just the 2017 listing.${totalVc > 5 ? ' Here are the first five by name; Browse shows the full list under Assignment: Verified current.' : ''}`,
          cards: toCards(first.map((p) => ({ p, st: stats[p.id] }))),
        });
      }
    } catch (e) { console.error('chat verified-current intent failed', e.message); }
  }

  try {
    // ZIP: resolve to its metro city/state, then answer for that area.
    if (zipHit) {
      const area = areaForZip(zipHit);
      if (area) {
        const d = await placeData('p.city ILIKE $1 AND p.state = $2', [area.city, area.state]);
        const ans = placeAnswer(`${area.city}, ${area.state}`, d, countOnly);
        // Exact-ZIP listings (user-added profiles carry the directory's
        // only ZIPs) belong in a ZIP answer even when they sit outside
        // the ZIP's metro city — browse shows them, so the chatbot
        // must not silently drop them (Stage 4 audit, Dec 3, 2026).
        const exact = (await pool.query(`SELECT p.* FROM priests p WHERE p.status='approved' AND ${ACTIVE_WHERE_P} AND p.zip = $1 ORDER BY p.name LIMIT 5`, [zipHit])).rows;
        if (ans) {
          const shown = new Set(ans.cards.map((c) => c.id));
          const extra = exact.filter((p) => !shown.has(p.id));
          if (extra.length) {
            const stats = await statsFor(extra.map((p) => p.id));
            ans.cards = ans.cards.concat(toCards(extra.map((p) => ({ p, st: stats[p.id] }))));
            ans.text += ` Also listed with that exact ZIP: ${extra.map((p) => `${displayName(p)} (${p.city}, ${p.state})`).join('; ')}.`;
          }
          return res.json({ text: `ZIP ${zipHit} is in the ${area.city}, ${area.state} area. ${ans.text}`, cards: ans.cards });
        }
        if (exact.length) {
          const stats = await statsFor(exact.map((p) => p.id));
          return res.json({ text: `ZIP ${zipHit} is in the ${area.city}, ${area.state} area. No priests are listed in ${area.city} itself, but ${exact.length} ${exact.length === 1 ? 'priest is' : 'priests are'} listed with that exact ZIP: ${exact.map((p) => `${displayName(p)} (${p.city}, ${p.state})`).join('; ')}.`, cards: toCards(exact.map((p) => ({ p, st: stats[p.id] }))) });
        }
        return res.json({ text: `ZIP ${zipHit} is in the ${area.city}, ${area.state} area, but no priests are listed there in the directory.`, cards: [] });
      }
      // A ZIP the directory does not recognize cannot scope a ranking
      // or count question: say so instead of answering nationally.
      if (scopedQuestion) return res.json({ text: `I do not recognize ZIP ${zipHit}, so I cannot rank priests there.`, cards: [] });
    }
    // Diocese intent (remediation, Dec 3, 2026 — audit P1-3 and the
    // Stage 4 open item): ranking and count questions scoped to a
    // diocese run against diocese_code, the same key browse and the
    // diocese landing pages use. A diocese the directory does not
    // recognize, or one matching several jurisdictions, is answered
    // with that fact — never with a national list. A parish question
    // ("who serves at St. Patrick in the Diocese of Fresno?") skips
    // this branch; the parish intent below applies the diocese as a
    // scope to its own query instead.
    if (dioceseHit && scopedQuestion) {
      const label = dioceseChatLabel(dioceseHit);
      const d = await placeData('p.diocese_code = $1', [dioceseHit.code]);
      const ans = placeAnswer(label, d, countOnly);
      if (ans) return res.json(ans);
      return res.json({ text: `No priests are listed in ${label} in the directory.`, cards: [] });
    }
    if (dioceseAmbiguous && scopedQuestion) {
      return res.json({ text: `That diocese name matches more than one jurisdiction: ${dioceseAmbiguous.map((o) => `${dioceseChatLabel(o)} (${o.code})`).join('; ')}. Add the state or the full name and I will answer for that one.`, cards: [] });
    }
    if (unresolvedDiocese && scopedQuestion) {
      return res.json({ text: `I do not recognize a diocese called "${unresolvedDiocese}". Diocese names on this site follow the 2017 directory — for example, "Diocese of Erie" or "Diocese of Fresno".`, cards: [] });
    }
    // Parish intent: "priests at <parish>", "who is at <parish>", or a
    // parish marker word. Historical listings count here (a priest who
    // has moved or retired still answers, labelled as historical);
    // deceased priests are excluded because their profiles are not
    // served. An "in <place>" tail scopes the parish to that place.
    if (atMatch || parishMarker) {
      let pPhrase = atMatch ? atMatch[1] : candPhrase;
      if (dioParse) {
        // "at St. Patrick Parish in the Diocese of Fresno": the
        // diocese tail is a scope (applied through dioceseHit in
        // parishQuery below), not part of the parish name. Strip it
        // before word-matching, or the diocese's name becomes a
        // required parish word and the query can never match
        // (chatbot regression case 28, Dec 3, 2026).
        const dioEsc = dioParse.phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        pPhrase = pPhrase
          .replace(new RegExp('\\s+in\\s+(the\\s+)?(archdiocese|diocese|eparchy)\\s+of\\s+' + dioEsc + '\\s*$'), '')
          .replace(new RegExp('\\s+' + dioEsc + '\\s+(archdiocese|diocese|eparchy)\\s*$'), '')
          .trim();
      }
      let scope = null;
      const inTail = pPhrase.match(/^(.+?)\s+in\s+(.+)$/);
      if (inTail && atMatch) {
        const tailCity = await chatResolveCity(inTail[2].split(' ').filter((w) => !CHAT_SCAFFOLD.has(w)).map(searchNormWord).join(' '));
        if (tailCity) { scope = tailCity; pPhrase = inTail[1]; }
      }
      pPhrase = pPhrase.split(' ').filter((w) => !CHAT_SCAFFOLD.has(w) && !/^(19|20)\d{2}$/.test(w) && !['parish', 'church', 'mission', 'cathedral', 'basilica', 'shrine', 'chapel'].includes(w)).map(searchNormWord).join(' ').trim();
      if (pPhrase.length >= 4) {
        async function parishQuery(phrase, sc, dio) {
          // Word-wise AND matching, not one contiguous substring: the
          // phrase has already had question-scaffold words stripped
          // ("the" among them), so "Christ the King" arrives here as
          // "christ king", and a single ILIKE '%christ king%' can
          // never match the stored "Christ the King Parish, Daphne" —
          // the Daphne failure. Requiring every remaining word to
          // appear somewhere in the parish name matches both shapes;
          // it is stricter than an OR (every word must be present),
          // and for a one-word phrase it is exactly the old query.
          const words = phrase.split(' ').filter(Boolean);
          const params = [];
          const conds = words.map((w) => {
            params.push(`%${searchLikeEscape(w)}%`);
            return `${searchNormField('p.parish')} ILIKE $${params.length}`;
          });
          let where = `p.status='approved' AND COALESCE(p.life_status,'') NOT IN ('deceased','removed','opted_out','laicized') AND ${conds.join(' AND ')}`;
          if (sc) { params.push(sc.city, sc.state); where += ` AND p.city ILIKE $${params.length - 1} AND p.state = $${params.length}`; }
          // A stated diocese scopes the parish the same way a stated
          // city does (remediation, Dec 3, 2026): "who serves at St.
          // Patrick in the Diocese of Fresno?" must not answer with
          // a St. Patrick from another diocese.
          if (dio) { params.push(dio); where += ` AND p.diocese_code = $${params.length}`; }
          const rows = (await pool.query(
            `SELECT p.* FROM priests p WHERE ${where} ORDER BY (p.vf_assignment_current) DESC, p.name LIMIT 25`, params)).rows;
          rows.total = (await pool.query(`SELECT COUNT(*)::int AS n FROM priests p WHERE ${where}`, params)).rows[0].n;
          return rows;
        }
        let rows = await parishQuery(pPhrase, scope, dioceseHit ? dioceseHit.code : null);
        if (!rows.length && !scope) {
          // "at St. George, Erie" without the word "in": try the last
          // one or two words as the place and the rest as the parish.
          const ws = pPhrase.split(' ');
          for (const tailLen of [1, 2]) {
            if (ws.length - tailLen < 2) break;
            const tailCity = await chatResolveCity(ws.slice(ws.length - tailLen).join(' '));
            if (tailCity && !tailCity.ambiguous) {
              const head = ws.slice(0, ws.length - tailLen).join(' ');
              const scoped = await parishQuery(head, tailCity, dioceseHit ? dioceseHit.code : null);
              if (scoped.length) { rows = scoped; scope = tailCity; break; }
            }
          }
        }
        if (rows.length) {
          const stats = await statsFor(rows.slice(0, 5).map((r) => r.id));
          const cards = toCards(rows.slice(0, 5).map((p) => ({ p, st: stats[p.id] })));
          const first = rows[0];
          let text;
          if (rows.length === 1) {
            const verifiedCurrent = isVerifiedCurrent(first);
            const historical = first.life_status && first.life_status !== 'active';
            if (verifiedCurrent) text = `${displayName(first)} currently serves ${atParishPlace(first)}, verified in the site's directory review. Ratings, where shown, are averages of approved reviews.`;
            else if (historical) text = `${displayName(first)} was listed ${atParishPlace(first)} in the directory, but the listing is historical (status: ${publicLifeLabel(first.life_status)}), not a current assignment.`;
            else text = `${displayName(first)} is listed ${atParishPlace(first)} in the 2017 directory listing; it has not been independently verified as current.`;
          } else {
            text = `${Number(rows.total || rows.length).toLocaleString()} ${(rows.total || rows.length) === 1 ? 'priest is' : 'priests are'} listed at parishes matching that name${scope ? ` in ${scope.city}, ${scope.state}` : dioceseHit ? ` in ${dioceseChatLabel(dioceseHit)}` : ''} in the directory. Current and historical listings are labelled on the cards${(rows.total || rows.length) > cards.length ? `; showing the first ${cards.length}` : ''}; ratings are averages of approved reviews.`;
          }
          return res.json({ text, cards });
        }
      }
    }
    // City intent, under the place-resolution rule.
    if (candPhrase) {
      const pr = await chatResolvePlaceForRanking(candPhrase, stateHit ? stateHit.code : null);
      const resolved = pr && pr.resolved ? pr.resolved : null;
      // A place phrase that resolves to no city is remembered: a
      // ranking or count question carrying it must be answered with
      // that fact below, never with a wider (state or national) list
      // the question did not ask for (remediation, Dec 3, 2026).
      // A did-you-mean correction IS a resolution, so nothing is
      // remembered then; tied suggestions are remembered so the
      // fallback below can offer them instead of a bare refusal.
      if (!pr || pr.options) unresolvedPlace = candPhrase;
      // An explicit state in the question binds the city (Stage 4
      // audit, Dec 3, 2026): "priests in Thomaston, GA" resolved to
      // Thomaston, CT because the dominant-city test ignores the
      // stated state. When the stated state has this city, answer for
      // it; when the resolved city is in a different state than the
      // one stated, say plainly that the stated place has no listings
      // instead of substituting another state's city. A corrected
      // phrase resolves against the corrected name, so "Eire, CO"
      // is tested as Erie, CO, not as the typo.
      const effectivePhrase = pr && pr.correction ? pr.correction.norm : candPhrase;
      if (stateHit && resolved) {
        const sd = await placeData('p.city ILIKE $1 AND p.state = $2', [effectivePhrase, stateHit.code]);
        if (sd.total) {
          const ans = placeAnswer(`${resolved.city}, ${stateHit.code}`, sd, countOnly);
          if (ans) {
            if (pr.correction) ans.text = `Did you mean ${pr.correction.to}? Answering for ${pr.correction.to}. ${ans.text}`;
            return res.json(ans);
          }
        } else if (resolved.state !== stateHit.code) {
          return res.json({ text: `No priests are listed in ${resolved.city}, ${stateHit.name} in the directory. (There are listings under the same city name in ${resolved.state}, but that is a different state from the one you asked about.)`, cards: [] });
        }
      }
      if (pr && pr.ambiguous) {
        const names = pr.ambiguous.map((o) => `${o.city}, ${o.state} (${o.n})`).join('; ');
        return res.json({ text: `That place name is listed in several states, and none clearly dominates: ${names}. Add the state, for example "priests in ${pr.ambiguous[0].city}, ${pr.ambiguous[0].state}", and I will answer for that one.`, cards: [] });
      }
      if (pr && pr.options) {
        return res.json({ text: didYouMeanOptionsText(candPhrase, pr.options), cards: [] });
      }
      if (resolved) {
        const d = await placeData('p.city ILIKE $1 AND p.state = $2', [resolved.city, resolved.state]);
        const ans = placeAnswer(`${resolved.city}, ${resolved.state}`, d, countOnly);
        if (ans) {
          if (pr.correction) ans.text = `Did you mean ${pr.correction.to}? Answering for ${pr.correction.to}. ${ans.text}`;
          if (resolved.others.length) ans.text += ` (Priests are also listed under the name ${resolved.city} in ${resolved.others.map((o) => o.state).join(', ')}; add the state to see those.)`;
          return res.json(ans);
        }
        // Resolved city, nothing listed there in the active
        // directory: an answer in its own right, not a reason to
        // fall through to the state or national list.
        return res.json({ text: `${pr.correction ? `Did you mean ${pr.correction.to}? Answering for ${pr.correction.to}. ` : ''}No priests are listed in ${resolved.city}, ${resolved.state} in the directory.`, cards: [] });
      }
    }
    // State intent.
    if (stateHit) {
      // The question named a city the directory could not resolve:
      // a ranking or count question must not silently broaden to
      // the whole state (remediation, Dec 3, 2026). A parish
      // question keeps its own path below.
      if (scopedQuestion && unresolvedPlace && !atMatch && !parishMarker) {
        return res.json({ text: await cannotApplyPlace(unresolvedPlace, stateHit.name), cards: [] });
      }
      const d = await placeData('p.state = $1', [stateHit.code]);
      const ans = placeAnswer(stateHit.name, d, countOnly);
      if (ans) return res.json(ans);
      return res.json({ text: `No priests are listed in ${stateHit.name} in the directory.`, cards: [] });
    }
  } catch (e) { console.error('chat place intent failed', e.message); }

  // A ranking or count question whose qualifier could not be applied
  // must not fall through to the national ranking below: the national
  // list is a different question, and answering it as if it were the
  // one asked silently drops the qualifier (remediation, Dec 3, 2026).
  if (scopedQuestion && !atMatch && !parishMarker) {
    if (unresolvedDiocese) {
      return res.json({ text: `I do not recognize a diocese called "${unresolvedDiocese}". Diocese names on this site follow the 2017 directory — for example, "Diocese of Erie" or "Diocese of Fresno".`, cards: [] });
    }
    if (dioceseAmbiguous) {
      return res.json({ text: `That diocese name matches more than one jurisdiction: ${dioceseAmbiguous.map((o) => `${dioceseChatLabel(o)} (${o.code})`).join('; ')}. Add the state or the full name and I will answer for that one.`, cards: [] });
    }
    if (unresolvedPlace && (placeFraming || stateHit || zipHit)) {
      return res.json({ text: await cannotApplyPlace(unresolvedPlace, stateHit ? stateHit.name : null), cards: [] });
    }
    if (zipHit && !areaForZip(zipHit)) {
      return res.json({ text: `I do not recognize ZIP ${zipHit}, so I cannot rank priests there.`, cards: [] });
    }
  }

  let priests = [];
  let nameMatchTotal = 0;
  let nationalTieTotal = 0;
  if (filter) {
    // Rank across ALL rated priests, not just the first 200 alphabetical rows.
    const { rows } = await pool.query(
      `SELECT p.*, COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability FROM priests p JOIN reviews r ON r.priest_id = p.id AND r.status='approved' WHERE p.status='approved' AND ${ACTIVE_WHERE_P} GROUP BY p.id ORDER BY ${shrunkSql(`AVG(r.${col})`, means[col])} DESC, COUNT(r.id) DESC, p.id LIMIT 5`);
    priests = rows.map((p) => ({ p, st: { n: p.n, pace: p.pace, homily: p.homily, likability: p.likability } }));
    if (priests.length) nationalTieTotal = await tieTotalFor('TRUE', [], fmtAvg(priests[0].st[col]));
  } else {
    // Comparison questions ("X vs Y", "X versus Y", "compare X and
    // Y"): answer with the best directory match for each side and both
    // sets of actual averages and counts, the same canonical figures
    // every other surface shows, with the sample-size caveat stated.
    let cmpParts = null;
    if (/\bvs\.?\b|\bversus\b/.test(lower)) cmpParts = lower.split(/\bvs\.?\b|\bversus\b/);
    else if (/^\s*compare\b/.test(lower)) cmpParts = lower.replace(/^\s*compare\s+/, '').split(/\s+and\s+|\s+or\s+/);
    if (cmpParts && cmpParts.length === 2) {
      const stopW = new Set(['who', 'is', 'are', 'better', 'best', 'worse', 'priest', 'priests', 'father', 'fathers', 'fr', 'rev', 'reverend', 'the', 'a', 'an', 'about', 'rated', 'rating', 'ratings', 'tell', 'me', 'show', 'find', 'search', 'for', 'and', 'any', 'please', 'good', 'great']);
      const sideTerms = (s) => [...new Set(s.replace(/[^a-z\s'-]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !stopW.has(w)))].slice(0, 5);
      const findSide = async (s) => {
        const t = sideTerms(s);
        if (!t.length) return null;
        const cond = t.map((_, i) => `name ILIKE $${i + 1}`).join(' AND ');
        const { rows } = await pool.query(`SELECT * FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND (${cond}) ORDER BY name LIMIT 10`, t.map((x) => `%${x}%`));
        if (!rows.length) return null;
        const stMap = await statsFor(rows.map((r) => r.id));
        rows.sort((a, b) => (stMap[b.id]?.n || 0) - (stMap[a.id]?.n || 0) || a.name.localeCompare(b.name));
        return { p: rows[0], st: stMap[rows[0].id] };
      };
      const sideA = await findSide(cmpParts[0]);
      const sideB = await findSide(cmpParts[1]);
      if (sideA || sideB) {
        const desc = (s) => (s.st && s.st.n)
          ? `${displayName(s.p)}: overall ${fmtAvg(overallAvg(s.st))} out of 5 from ${s.st.n} approved review${s.st.n === 1 ? '' : 's'} (pace of Mass ${fmtAvg(s.st.pace)}, homily ${fmtAvg(s.st.homily)}, likability ${fmtAvg(s.st.likability)})`
          : `${displayName(s.p)}: listed in the directory, with no approved reviews yet, so there is no rating to compare`;
        const found = [sideA, sideB].filter(Boolean);
        const text = found.length === 1
          ? `I could find only one of those two in the directory. ${desc(found[0])}. Averages are approved-review averages with their counts; more reviews mean a stronger basis for comparison.`
          : `Here is how the directory has them. ${desc(sideA)}. ${desc(sideB)}. Averages are approved-review averages with their counts; more reviews mean a stronger basis for comparison, and a single review is a first impression, not a consensus.`;
        return res.json({ text, cards: toCards(found) });
      }
    }
    // Bishop title words are not name words (round two, Dec 6,
    // 2026): without them, "Who is Bishop Barber?" searched the
    // name for "bishop" and found no one, even though the bishop
    // is listed. The title is read separately, below, as
    // bishopTitle.
    const stop = new Set(['who', 'what', 'where', 'about', 'priest', 'father', 'rated', 'rating', 'ratings', 'tell', 'show', 'find', 'search', 'for', 'the', 'and', 'any', 'dead', 'deceased', 'alive', 'died', 'still', 'living', 'bishop', 'archbishop', 'eparch']);
    const terms = chatNameTerms(lower, stop); // two-letter surnames kept, see lib/site-rules
    if (terms.length) {
      const like = terms.map((t) => `%${t}%`);
      // ALL terms must match the name. OR let one stray term (e.g. "such"
      // in "Zzqx No Such Priest") return an unrelated priest such as
      // "Bandsuch", instead of the no-match path with the add link.
      const cond = terms.map((t, i) => nameTermSql(t, `$${i + 1}`)).join(' AND ');
      let { rows } = await pool.query(`SELECT * FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND (${cond}) ORDER BY name LIMIT 10`, like);
      nameMatchTotal = (await pool.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND ${ACTIVE_WHERE} AND (${cond})`, like)).rows[0].n;
      let historical = false;
      if (!rows.length) {
        // Historical fallback: a priest who has moved, retired, or is
        // otherwise no longer listed as serving still answers a direct
        // name question, labelled as a historical listing. Deceased
        // priests stay excluded: their profiles are not served.
        const h = await pool.query(`SELECT * FROM priests WHERE status='approved' AND COALESCE(life_status,'') NOT IN ('deceased','removed','opted_out','laicized') AND (${cond}) ORDER BY name LIMIT 10`, like);
        nameMatchTotal = (await pool.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND COALESCE(life_status,'') NOT IN ('deceased','removed','opted_out','laicized') AND (${cond})`, like)).rows[0].n;
        rows = h.rows; historical = rows.length > 0;
      }
      // Rank by how many search terms the name actually contains, with a
      // bonus when the whole query phrase matches at a word boundary, so an
      // exact-name match (e.g. "Lech") outranks a mid-word substring match
      // (e.g. "Kelechi").
      const phrase = lower.replace(/[^a-z\s'-]/g, ' ').replace(/\s+/g, ' ').trim();
      const boundaryRe = phrase ? new RegExp('(^|[^a-z])' + phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')) : null;
      const stats0 = await statsFor(rows.map((r) => r.id));
      rows.sort((a, b) => {
        const score = (p) => {
          const ln = p.name.toLowerCase();
          return terms.filter((t) => ln.includes(t)).length + (boundaryRe && boundaryRe.test(ln) ? 2 : 0);
        };
        // Name-match score first, then review count (a rated match is more
        // informative than an unrated one), then alphabetical.
        return score(b) - score(a) || (stats0[b.id]?.n || 0) - (stats0[a.id]?.n || 0) || a.name.localeCompare(b.name);
      });
      const stats = stats0;
      priests = rows.slice(0, 5).map((p) => ({ p, st: stats[p.id] }));
      // Bishops by direct name (round two, Dec 6, 2026; audit Design
      // Gap 1): bishop rows sit outside the active set by design, so
      // a name question about a bishop either fell through to the
      // historical fallback, which mislabelled a sitting bishop as
      // a stale listing, or to a false no-match ("Who is Bishop
      // Barber?"). The bishop lookup runs on the same name terms:
      // a bishop title word in the question, or no non-bishop
      // match at all, answers the bishop alone, with his office
      // and diocese stated; a priest and a bishop sharing the name
      // are both disclosed (the two Michael Barbers). Browse,
      // typeahead, and sitemap populations are untouched — this is
      // the chatbot only, per the owner ruling.
      const bishopTitle = /\b(bishop|archbishop|eparch)\b/.test(lower);
      let bishopRows = [];
      if (terms.length) {
        const bcond = cond; // same terms, same exact short-surname rule
        bishopRows = (await pool.query(
          `SELECT * FROM priests WHERE status='approved' AND life_status='bishop' AND (${bcond}) ORDER BY name LIMIT 10`,
          like)).rows;
      }
      if (bishopRows.length) {
        const bishopIds = new Set(bishopRows.map((p) => p.id));
        const nonBishopPriests = priests.filter(({ p }) => !bishopIds.has(p.id));
        const bishopStats = await statsFor(bishopRows.map((r) => r.id));
        const bishopCards = toCards(bishopRows.map((p) => ({ p, st: bishopStats[p.id] })));
        if (bishopTitle || !nonBishopPriests.length) {
          return res.json({ text: await bishopNameAnswer(bishopRows), cards: bishopCards });
        }
        const phrases = await bishopOfficePhrases(bishopRows);
        const shortList = phrases.map(({ name, office }) => `${name}, ${office}`);
        const joined = shortList.length === 1 ? shortList[0] : shortList.length === 2 ? shortList.join(' and ') : `${shortList.slice(0, -1).join(', ')}, and ${shortList[shortList.length - 1]}`;
        bishopDisclosureText = `The directory also lists ${joined} under the same name; ${shortList.length === 1 ? 'his profile is' : 'their profiles are'} below.`;
        bishopDisclosureCards = bishopCards;
        priests = nonBishopPriests;
      }
      if (historical && priests.length) {
        const first = priests[0].p;
        const markerParish = ['Retired', 'Laicized', 'Suspended', 'Leave of Absence'].includes(first.parish);
        // Bishops sit in the historical bucket only because the
        // active set excludes them by design (audit, Dec 6, 2026):
        // a sitting bishop reached by name (Hebda, Barber, Persico)
        // was answered "not listed as currently serving there",
        // which mislabels a verified bishop as a stale listing.
        // Say what the record actually is: a bishop listing, outside
        // the priest rankings, not a parish assignment.
        if (first.life_status === 'bishop') {
          return res.json({
            text: `${displayName(first)} is listed in the directory as a bishop, not as a parish priest: ${assignmentText(first)}. ${bishopBrowseInclude ? 'Bishops currently appear in search and browse, but a bishop listing is not a parish assignment and ratings are closed for it.' : 'Bishop listings are kept for reference and currently sit outside the priest rankings and browse lists.'}`,
            cards: toCards(priests),
          });
        }
        return res.json({
          text: bishopDisclosureText
            ? `${markerParish
              ? `${displayName(first)} is in the directory's historical listings (status: ${publicLifeLabel(first.life_status)}), with no current parish assignment.`
              : `${displayName(first)} appears in the directory's historical listings: ${assignmentText(first)}. He is not listed as currently serving there.`} ${bishopDisclosureText}`
            : (markerParish
              ? `${displayName(first)} is in the directory's historical listings (status: ${publicLifeLabel(first.life_status)}), with no current parish assignment.`
              : `${displayName(first)} appears in the directory's historical listings: ${assignmentText(first)}. He is not listed as currently serving there.`),
          cards: bishopDisclosureCards.length ? toCards(priests).concat(bishopDisclosureCards) : toCards(priests),
        });
      }
      // Near-miss name suggestion (round two, Dec 6, 2026): no
      // priest matched at all, so offer the one priest the question
      // nearly named, as a question — never as an asserted match.
      if (!priests.length) {
        const nameSugg = await chatNameSuggestion(terms).catch(() => null);
        if (nameSugg) {
          return res.json({ text: `I could not find a matching priest in the directory. Did you mean ${displayName(nameSugg)}? Ask again with that name and I will look him up.`, cards: [] });
        }
      }
    }
  }
  if (!priests.length) {
    // National overall ranking (Stage 4 audit, Dec 3, 2026): "who are
    // the highest rated priests?" with no place and no category fell
    // through to the name search and answered "could not find", even
    // though rated priests exist. Answer it with the same shrunk
    // overall ranking every other surface uses.
    if (/\b(highest|top|best)\b[^.]*\brated\b/.test(lower) || /\bbest priests\b/.test(lower)) {
      const { rows } = await pool.query(
        `SELECT p.*, COUNT(r.id)::int AS n, AVG(r.pace) AS pace, AVG(r.homily) AS homily, AVG(r.likability) AS likability FROM priests p JOIN reviews r ON r.priest_id = p.id AND r.status='approved' WHERE p.status='approved' AND ${ACTIVE_WHERE_P} GROUP BY p.id ORDER BY ${orderExpr} DESC, COUNT(r.id) DESC, p.id LIMIT 5`);
      if (rows.length) {
        const top = rows.map((p) => ({ p, st: { n: p.n, pace: p.pace, homily: p.homily, likability: p.likability } }));
        // Small-sample honesty, as in placeAnswer: the leading priest
        // here has one approved review, and the copy must say so
        // instead of claiming one review cannot top the list.
        const note = top[0].st.n === 1 ? ` The leading priest has only one approved review (${reviewVolumeLabel(1)}), so treat it as a first impression, not a consensus.` : '';
        const tie = tieSentence(top, (r) => fmtAvg(overallAvg(r.st)), 'overall', await tieTotalFor('TRUE', [], fmtAvg(overallAvg(top[0].st))));
        return res.json({ text: `The highest rated priests across the whole directory, from approved reviews (review counts are on the cards). Rankings are adjusted for sample size: priests with few reviews are weighted toward the overall average, and the averages shown are the actual averages with their review counts:${note}${tie}`, cards: toCards(top) });
      }
    }
    // A place-framed question ("priests in Eire") whose place could
    // not be resolved gets the place answer, not the generic
    // no-match: the visitor asked about a place, and the honest
    // answer says the place was not found (or offers the near miss
    // the resolution sites found). Name questions without place
    // framing keep the generic no-match below.
    if (unresolvedPlace && placeFraming) {
      return res.json({ text: await cannotApplyPlace(unresolvedPlace, stateHit ? stateHit.name : null), cards: [] });
    }
    return res.json({ text: `I could not find a matching priest in the directory. You can add a priest for moderation review.`, cards: [], addLink: '/add-priest' });
  }
  let cards = toCards(priests);
  const first = cards[0];
  let text = filter
    ? `Top priests for ${FILTER_LABELS[filter]} across the whole directory (approved reviews only, with review counts). This ranking is national, not for one place. Rankings are adjusted for sample size: priests with few reviews are weighted toward the overall average, and the averages shown are the actual averages with their review counts:${first && first.reviewCount === 1 ? ` The leading priest has only one approved review (${reviewVolumeLabel(1)}), so treat it as a first impression, not a consensus.` : ''}${tieSentence(priests, (r) => fmtAvg(r.st[col]), tieLabelFor(col), nationalTieTotal)}`
    : priests.length > 1
      ? `I found ${Number(nameMatchTotal || priests.length).toLocaleString()} priests matching that name in the directory, so there is more than one match. The cards show the first ${priests.length}; add a city or a parish to narrow it down. First match: ${first.name}: ${assignmentText(priests[0].p)}.`
      : (first.reviewCount === 0
        ? `${displayName(first)} is listed but has no reviews yet: Not yet rated.`
        : `${first.name}: ${assignmentText(priests[0].p)}. Approved-review averages with counts are shown on the card.`);
  // A bishop sharing the asked name is disclosed alongside the
  // priest matches (round two, Dec 6, 2026): the visitor asked
  // about a name, not a status, so both listings belong in the
  // answer. Prepared in the name-search block below.
  if (bishopDisclosureText) {
    text += ` ${bishopDisclosureText}`;
    cards = cards.concat(bishopDisclosureCards);
  }
  res.json({ text, cards });
});

// ---------- owner moderation (every route gated server side) ----------
app.get('/owner/login', async (req, res) => {
  // Already signed in: no door to open again, straight to the queue.
  if (await isOwner(req)) return res.redirect('/owner');
  res.send(vaultLoginPage());
});

app.post('/owner/login', ownerCsrf, async (req, res) => {
  if (!OWNER_SECRET) return res.status(403).send(vaultLoginPage());
  const ip = realClientIp(req);
  if (loginBlocked(ip)) {
    return res.status(429).send('Too many failed sign-in attempts. Please wait and try again later.');
  }
  const supplied = String(req.body.secret || '');
  // Timing-safe comparison against the env secret (hash both first so lengths match).
  const a = crypto.createHash('sha256').update(supplied).digest();
  const b = crypto.createHash('sha256').update(OWNER_SECRET).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    recordLoginFailure(ip);
    return res.status(403).send(vaultLoginPage({ error: 'That secret did not match. Try again.' }));
  }
  resetLoginAttempts(ip);
  // New session: random sid, recorded server-side so logout can revoke
  // it (F-05). The cookie is set only after the row is written; if the
  // write fails, login fails rather than issuing an unrevocable token.
  const exp = Date.now() + 12 * 60 * 60 * 1000;
  const sid = crypto.randomUUID();
  try {
    await pool.query('INSERT INTO owner_sessions (sid, expires_at) VALUES ($1, $2)', [sid, new Date(exp)]);
    await pool.query('DELETE FROM owner_sessions WHERE expires_at < NOW()');
  } catch (e) {
    console.error('owner session create failed', e.message);
    return res.status(500).send(vaultLoginPage({ error: 'The sign-in could not be completed. Please try again.' }));
  }
  const cookie = signSession({ exp, sid });
  // __Host- prefix + Secure: the cookie is only ever sent over HTTPS and
  // cannot be shadowed by a subdomain cookie. This signs the owner out
  // once (the old rmf_owner cookie is no longer read); he must sign in
  // again with the secret saved in his password manager.
  res.setHeader('Set-Cookie', `__Host-rmf_owner=${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200`);
  // Correct secret: the door opens on screen first (wheel spin,
  // bolts, swing, sparks), then the page replaces itself with
  // /owner. The session cookie above is already set, so the
  // continue link and the meta refresh both land signed in.
  res.send(vaultLoginPage({ unlocked: true }));
});
app.post('/owner/logout', ownerCsrf, async (req, res) => {
  // Logout revokes: delete the session row, so the signed cookie stops
  // working even though its 12-hour expiry has not passed (F-05). The
  // browser copy is cleared as well. A missing/invalid cookie is still
  // cleared and redirected — logout never errors.
  try {
    const payload = parseSession(req.headers.cookie || '');
    if (payload && payload.sid) await pool.query('DELETE FROM owner_sessions WHERE sid=$1', [payload.sid]);
  } catch (e) { console.error('owner session revoke failed', e.message); }
  res.setHeader('Set-Cookie', '__Host-rmf_owner=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
  res.redirect('/');
});

// Queue page: owner-only. Showing an unauthenticated browser the
// sign-in door at /owner is presentation only; all data reads and
// writes below still pass requireOwner before touching anything.
// Owner page (simplified Dec 8, 2026): one answer first — "Do I
// need to do anything?" — then decision cards only. Every card
// carries a working control to make the change, reject it, park
// it, close it without applying, or undo after applying. Settled
// items, logs, and technical queues sit collapsed below. Nothing
// renders as information-only: a recommendation without a button
// is a bug on this page.
app.get('/owner', requireOwner, async (req, res) => {
  // Decisions load first so parked/held items are filtered in SQL
  // BEFORE the render caps: capping first and filtering after hid
  // actionable items behind a wall of parked ones (Dec 18, 2026).
  const decisions = new Map();
  try {
    (await pool.query(`SELECT key, value FROM owner_decisions`)).rows.forEach((r) => {
      decisions.set(r.key, typeof r.value === 'string' ? JSON.parse(r.value) : r.value);
    });
  } catch (e) { /* table arrives with migration 022 */ }
  const keysWhere = (pred) => [...decisions.entries()].filter(([, v]) => v && pred(v.decision)).map(([k]) => k);
  const parkedKeys = keysWhere((d) => d === 'parked');
  const legalHiddenKeys = keysWhere((d) => ['parked', 'hold', 'action-taken', 'closed'].includes(d));
  const recoveryHiddenKeys = keysWhere((d) => ['parked', 'closed'].includes(d));
  const pendingReviews = (await pool.query(`SELECT r.*, p.name AS priest_name FROM reviews r JOIN priests p ON p.id=r.priest_id WHERE r.status='pending' AND NOT (('review:' || r.id::text) = ANY($1)) ORDER BY r.created_at DESC LIMIT 100`, [parkedKeys])).rows;
  const pendingPriests = (await pool.query(`SELECT * FROM priests WHERE status='pending' AND NOT (('add:' || id::text) = ANY($1)) ORDER BY created_at DESC LIMIT 100`, [parkedKeys])).rows;
  const pendingReports = (await pool.query(`SELECT * FROM reports WHERE status='pending' AND NOT (('report:' || id::text) = ANY($1)) ORDER BY created_at DESC LIMIT 100`, [parkedKeys])).rows;
  const pendingCorrections = (await pool.query(`SELECT c.*, pa.name AS parish_name, pa.city AS parish_city, pa.state AS parish_state, pa.diocese_code AS parish_diocese FROM corrections c LEFT JOIN parishes pa ON pa.id = c.parish_id WHERE c.status='pending' AND NOT (('correction:' || c.id::text) = ANY($1)) ORDER BY c.created_at DESC LIMIT 100`, [parkedKeys])).rows;
  const pendingLegal = (await pool.query(`SELECT * FROM legal_notices WHERE status='pending' AND NOT (('legal:' || id::text) = ANY($1)) ORDER BY created_at DESC LIMIT 100`, [legalHiddenKeys])).rows;
  const dbQuery = (t, p) => pool.query(t, p);
  const avLog = (await pool.query(`SELECT * FROM auto_verification_log ORDER BY created_at DESC LIMIT 15`)).rows;
  const avNeedsOwner = (await pool.query(`SELECT * FROM auto_verification_log WHERE status IN ('needs_owner','applying') AND NOT (('recovery:' || id::text) = ANY($1)) ORDER BY created_at ASC LIMIT 10`, [recoveryHiddenKeys])).rows;
  // Same row the Publish-with-verification handler reads: the
  // latest researched log. A later applied/failed log must not
  // make the button appear when the handler would refuse it.
  const avAddLatest = (await pool.query(`SELECT DISTINCT ON (priest_id) priest_id, classification, evidence FROM auto_verification_log WHERE kind='add_priest' AND status='researched' ORDER BY priest_id, created_at DESC`)).rows;
  const avAddMap = new Map(avAddLatest.map((x) => [x.priest_id, x]));
  let ownerActionsLog = [];
  try {
    ownerActionsLog = (await pool.query(`SELECT * FROM owner_action_log ORDER BY created_at DESC LIMIT 20`)).rows;
  } catch (e) { /* table arrives with migration 022 */ }
  const parked = (key) => { const d = decisions.get(key); return d && d.decision === 'parked'; };
  let stagingPending = [];
  let stagingParked = [];
  let stagingPendingTotal = 0;
  let stagingNotFound = [];
  let stagingNotFoundTotal = 0;
  try {
    stagingPendingTotal = (await pool.query(
      `SELECT COUNT(*)::int AS n FROM verification_staging
        WHERE published = FALSE AND review_status = 'pending'
          AND (decision <> 'not_found' OR COALESCE(flags, '') ILIKE '%human_review%')`)).rows[0].n;
    stagingPending = (await pool.query(
      `SELECT * FROM verification_staging
        WHERE published = FALSE AND review_status = 'pending'
          AND (decision <> 'not_found' OR COALESCE(flags, '') ILIKE '%human_review%')
        ORDER BY (COALESCE(flags, '') ILIKE '%human_review%') DESC,
          CASE confidence WHEN 'low' THEN 0 WHEN 'medium' THEN 1 WHEN 'high' THEN 2 ELSE 3 END,
          id ASC LIMIT 250`)).rows;
    stagingParked = (await pool.query(
      `SELECT id, record_id, name, decision, flags FROM verification_staging
        WHERE published = FALSE AND review_status = 'parked' ORDER BY reviewed_at DESC NULLS LAST, id ASC LIMIT 250`)).rows;
    // Bare not_found rows carry no evidence and stay out of the
    // decision queue, but they are listed (own cap) with a close
    // control instead of piling up invisibly and unclosably.
    stagingNotFoundTotal = (await pool.query(
      `SELECT COUNT(*)::int AS n FROM verification_staging
        WHERE published = FALSE AND review_status = 'pending' AND decision = 'not_found'
          AND COALESCE(flags, '') NOT ILIKE '%human_review%'`)).rows[0].n;
    stagingNotFound = (await pool.query(
      `SELECT id, record_id, name, source_title, accessed_date FROM verification_staging
        WHERE published = FALSE AND review_status = 'pending' AND decision = 'not_found'
          AND COALESCE(flags, '') NOT ILIKE '%human_review%'
        ORDER BY id ASC LIMIT 50`)).rows;
  } catch (e) { console.error('staging queue query failed', e.message); }

  // True totals from ids, not rendered cards (cards cap at 100/10/250).
  const queueIds = async (sql) => (await pool.query(sql)).rows;
  const unparked = (rows, prefix) => rows.filter((r) => !parked(`${prefix}:${r.id}`)).length;
  const [allReviews, allPriests, allReports, allCorrections, allLegal, allRecovery] = await Promise.all([
    queueIds(`SELECT id, abuse_flag, body, mass_context FROM reviews WHERE status='pending'`),
    queueIds(`SELECT id FROM priests WHERE status='pending'`),
    queueIds(`SELECT id FROM reports WHERE status='pending'`),
    queueIds(`SELECT id FROM corrections WHERE status='pending'`),
    queueIds(`SELECT id FROM legal_notices WHERE status='pending'`),
    queueIds(`SELECT id FROM auto_verification_log WHERE status IN ('needs_owner','applying')`),
  ]);
  let stagingParkedTotal = stagingParked.length;
  try {
    stagingParkedTotal = (await pool.query(`SELECT COUNT(*)::int AS n FROM verification_staging WHERE published=FALSE AND review_status='parked'`)).rows[0].n;
  } catch (e) { /* staging absent */ }
  const priestIds = new Set();
  pendingCorrections.forEach((r) => { if (r.priest_id) priestIds.add(Number(r.priest_id)); });
  pendingLegal.forEach((r) => { if (r.target_priest_id) priestIds.add(Number(r.target_priest_id)); });
  pendingReports.forEach((r) => { if (r.priest_id) priestIds.add(Number(r.priest_id)); });
  pendingReviews.forEach((r) => priestIds.add(Number(r.priest_id)));
  pendingPriests.forEach((p) => priestIds.add(Number(p.id)));
  avNeedsOwner.forEach((l) => { if (l.priest_id) priestIds.add(Number(l.priest_id)); });
  stagingPending.forEach((st) => priestIds.add(Number(st.record_id)));
  stagingParked.forEach((st) => priestIds.add(Number(st.record_id)));
  stagingNotFound.forEach((st) => priestIds.add(Number(st.record_id)));
  decisions.forEach((v, k) => {
    const m = k.match(/^duplicate:(\d+):(\d+)$/);
    if (m && v && v.decision === 'hold') { priestIds.add(Number(m[1])); priestIds.add(Number(m[2])); }
  });

  let starClusters = (await pool.query(
    `SELECT priest_id, pace, homily, likability, COUNT(*)::int AS n, MIN(created_at) AS first_at, MAX(created_at) AS last_at,
       ARRAY_AGG(id ORDER BY id) AS review_ids
     FROM reviews WHERE status='approved' AND (body IS NULL OR btrim(body)='')
     GROUP BY priest_id, pace, homily, likability
     HAVING COUNT(*)>=3 AND MAX(created_at)-MIN(created_at) <= INTERVAL '24 hours'
     ORDER BY n DESC, MAX(created_at) DESC LIMIT 100`)).rows;
  // Decided clusters are filtered before the card cap, so settled
  // ones cannot hide open ones behind the limit. A keep/reject
  // ruling covers only the review ids it decided: a later
  // identical review is a new cluster and resurfaces. Legacy
  // rejected rulings carry no ids, but their reviews are no
  // longer approved, so any group still standing is new.
  const clusterDecided = (cl) => {
    const d = decisions.get(`cluster:${cl.priest_id}:${cl.pace}/${cl.homily}/${cl.likability}`);
    if (!d) return false;
    if (d.decision === 'parked') return true;
    if (!['keep', 'rejected'].includes(d.decision)) return false;
    if (Array.isArray(d.review_ids)) {
      const decided = new Set(d.review_ids.map(Number));
      return (cl.review_ids || []).every((id) => decided.has(Number(id)));
    }
    if (d.decision === 'rejected') return false;
    return String(cl.last_at instanceof Date ? cl.last_at.toISOString() : cl.last_at).slice(0, 10) <= String(d.at || '');
  };
  const clusterOpen = starClusters.filter((cl) => !clusterDecided(cl));
  const clusterCapped = clusterOpen.length > 5 || starClusters.length >= 100;
  starClusters = clusterOpen.slice(0, 5);
  const clusterDetail = new Map();
  for (const cl of starClusters) {
    const rs = (await pool.query(
      `SELECT id, created_at, source_token_hash, browser_token_hash FROM reviews
       WHERE priest_id=$1 AND status='approved' AND (body IS NULL OR btrim(body)='') AND pace=$2 AND homily=$3 AND likability=$4 ORDER BY created_at`,
      [cl.priest_id, cl.pace, cl.homily, cl.likability])).rows;
    clusterDetail.set(`${cl.priest_id}:${cl.pace}/${cl.homily}/${cl.likability}`, rs);
    if (cl.priest_id) priestIds.add(Number(cl.priest_id));
  }
  // Duplicate pairs needing a ruling: variant-name pairs where both
  // sides carry approved reviews, plus the Lucas pair by name.
  let variantPairs = (await pool.query(
    `SELECT a.id AS a_id, a.name AS a_name, b.id AS b_id, b.name AS b_name
     FROM priests a JOIN priests b ON a.id < b.id
     WHERE a.status='approved' AND b.status='approved'
     AND split_part(a.name, ',', 2) = split_part(b.name, ',', 2)
     AND left(split_part(a.name, ',', 1), 3) = left(split_part(b.name, ',', 1), 3)
     AND abs(length(split_part(a.name, ',', 1)) - length(split_part(b.name, ',', 1))) <= 2
     AND split_part(a.name, ',', 1) <> split_part(b.name, ',', 1)
     AND EXISTS (SELECT 1 FROM reviews r WHERE r.priest_id=a.id AND r.status='approved')
     AND EXISTS (SELECT 1 FROM reviews r WHERE r.priest_id=b.id AND r.status='approved')
     AND NOT EXISTS (SELECT 1 FROM owner_decisions d
       WHERE d.key = 'duplicate:' || a.id::text || ':' || b.id::text
         AND d.value->>'decision' IN ('hold','not-merge','merged','parked'))
     ORDER BY a.id, b.id LIMIT 50`)).rows;
  const lucasPair = (await pool.query(
    `SELECT id, name FROM priests WHERE id IN (21901, 21902) AND status='approved' ORDER BY id`)).rows;
  if (lucasPair.length === 2 && !variantPairs.some((p) => Number(p.a_id) === 21901 && Number(p.b_id) === 21902)) {
    variantPairs.unshift({ a_id: lucasPair[0].id, a_name: lucasPair[0].name, b_id: lucasPair[1].id, b_name: lucasPair[1].name });
  }
  const variantOpen = variantPairs.filter((pr) => {
    const d = decisions.get(`duplicate:${Math.min(pr.a_id, pr.b_id)}:${Math.max(pr.a_id, pr.b_id)}`);
    return !(d && (d.decision === 'hold' || d.decision === 'not-merge' || d.decision === 'merged' || d.decision === 'parked'));
  });
  const duplicateCapped = variantOpen.length > 5 || variantPairs.length >= 50;
  variantPairs = variantOpen.slice(0, 5);
  const variantIds = [...new Set(variantPairs.flatMap((p) => [Number(p.a_id), Number(p.b_id)]))];
  variantIds.forEach((id) => priestIds.add(id));
  const variantReviewCounts = new Map();
  if (variantIds.length) {
    const { rows: vrc } = await pool.query(
      `SELECT priest_id, COUNT(*)::int AS n FROM reviews WHERE priest_id = ANY($1) AND status='approved' GROUP BY priest_id`, [variantIds]);
    vrc.forEach((r) => variantReviewCounts.set(Number(r.priest_id), r.n));
  }
  // Pairs where a merge would always refuse (both carry a
  // current assignment): the card says so and offers Hold /
  // Do not merge instead of a Merge button that cannot clear.
  const variantCurrent = new Set();
  if (variantIds.length) {
    const { rows: vcf } = await pool.query(
      `SELECT DISTINCT priest_id FROM verification_facts
       WHERE priest_id = ANY($1) AND fact_type='assignment_current' AND status='current'`, [variantIds]);
    vcf.forEach((r) => variantCurrent.add(Number(r.priest_id)));
  }
  const settledCorrections = (await pool.query(
    `SELECT a.created_at AS settled_at, a.action, a.detail, c.id AS corr_id, c.priest_id, p.name AS priest_name
     FROM moderation_audit a JOIN corrections c ON c.id = a.target_id AND a.target_type='correction'
     JOIN priests p ON p.id = c.priest_id
     WHERE a.action IN ('correction_resolved','correction_applied','correction_applied_owner') AND a.created_at >= NOW() - INTERVAL '7 days'
     ORDER BY a.created_at DESC LIMIT 5`)).rows;
  const priestMap = new Map();
  const reportReviewMap = new Map();
  const reportReviewIds = pendingReports.map((r) => r.review_id).filter((x) => x != null);
  if (reportReviewIds.length) {
    const { rows: repReviews } = await pool.query(
      `SELECT id, priest_id, pace, homily, likability, church_beauty, body, status, created_at FROM reviews WHERE id = ANY($1)`,
      [reportReviewIds]);
    repReviews.forEach((r) => reportReviewMap.set(Number(r.id), r));
  }
  const priestById = (id) => priestMap.get(Number(id));
  const priestStatusText = (p) => {
    if (!p) return '';
    if (p.life_status === 'bishop') return 'Bishop';
    if (isVerifiedCurrent(p)) return 'Verified current assignment';
    if (p.life_status === 'retired' || isRetiredSectionListing(p)) return 'Retired';
    if (p.life_status === 'deceased') return 'Deceased';
    if (p.life_status === 'moved' || p.life_status === 'moved_out') return 'Moved — last listed in 2017';
    return 'Listed in the 2017 directory, not verified current';
  };
  const priestLine = (p) => {
    if (!p) return '<span class="owner-missing">Priest record not found — it may have been removed since this item arrived.</span>';
    return `<a href="/priest/${p.id}">${esc(p.name)}</a> &mdash; ${assignment(p)}${p.diocese_code ? ` &middot; ${esc(dioceseOfficialName(p.diocese_code))} (${esc(p.diocese_code)})` : ''} &middot; ${priestStatusText(p)}`;
  };
  const GENERIC_PARISH_WORDS_OWNER = new Set(['saint', 'st', 'church', 'parish', 'catholic', 'the', 'of', 'our', 'lady', 'holy', 'sacred', 'heart', 'christ', 'king', 'queen', 'school', 'center', 'centre', 'mission', 'chapel', 'cathedral', 'basilica']);
  const parishCandidates = async (corr, priest) => {
    if (!priest || !priest.state) return [];
    const text = ` ${String(corr.details || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
    const rows = (await pool.query(`SELECT id, name, city, state, diocese_code FROM parishes WHERE status='active' AND state=$1 ORDER BY id`, [priest.state])).rows;
    const cityInText = (c) => c ? text.includes(` ${String(c).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `) : false;
    return rows.filter((p) => {
      const toks = String(p.name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length >= 4 && !GENERIC_PARISH_WORDS_OWNER.has(w));
      return toks.length >= 2 && toks.every((t) => text.includes(` ${t} `) || text.includes(` ${t}s `));
    }).sort((a, b) => Number(cityInText(b.city)) - Number(cityInText(a.city))).slice(0, 5);
  };
  const starsLine = (r) => `Pace of Mass ${r.pace} &middot; Homily ${r.homily} &middot; Warmth ${r.likability}${r.church_beauty ? ` &middot; Church beauty ${r.church_beauty}` : ''}`;
  const submittedLine = (r) => {
    const ageDays = Math.max(0, Math.floor((Date.now() - new Date(r.created_at).getTime()) / 86400000));
    return `Submitted ${new Date(r.created_at).toISOString().slice(0, 10)}, waiting ${ageDays} day${ageDays === 1 ? '' : 's'}`;
  };
  const avPlain = (status) => ({
    verified: 'Checked: an official source confirms this change.',
    verified_no_change: 'Checked: the directory already matches the official source, so nothing needs to change.',
    verified_applied: 'Applied automatically by the checker (undo is listed below).',
    contradicted: 'Checked: an official source contradicts this request.',
    verified_blocked: 'Checked and confirmed, but a rule stops the automatic change — read the note. You can still apply it yourself below.',
    unresolved: 'Checked: no official source confirms it either way. You can still make the change yourself below.',
    out_of_scope: 'The checker does not handle this kind of request; it stays with you.',
  }[status] || 'The checker has not looked at this one yet. You can check it now, or decide it yourself below.');
  const avPaused = await autoVerify.isPaused(dbQuery);
  const rvStatus = await reverify.getStatus(dbQuery);
  const avModeNow = effectiveAutoVerifyMode();
  const act = (action, id, cls, label) => `<form action="/owner/${action}/${id}" method="post" class="inline-form"><button type="submit"${cls ? ` class="${cls}"` : ''}${label ? ` aria-label="${esc(label)}"` : ''}>`;
  const parkBtn = (key, label) => `<form action="/owner/park" method="post" class="inline-form"><input type="hidden" name="key" value="${esc(key)}"><input type="hidden" name="label" value="${esc(label)}"><button type="submit" aria-label="Park ${esc(label)}">Park it</button></form>`;
  const checkNowBtn = (kind, id, label) => `<form action="/owner/check-now" method="post" class="inline-form"><input type="hidden" name="kind" value="${kind}"><input type="hidden" name="id" value="${id}"><button type="submit" aria-label="Check ${esc(label)} now (item stays unless the checker settles it)">Check now (stays unless settled)</button></form>`;
  // Permanent fix row (Dec 21, 2026): every priest issue card
  // carries one-click rulings that apply the life status AND
  // close the linked item in the same action, so a button press
  // always makes the card go away. Undo lives in Activity.
  const rulingBtns = (p, ctx) => {
    if (!p || ['removed', 'opted_out', 'laicized'].includes(p.life_status)) return '';
    const hidden = Object.entries(ctx || {}).filter(([, v]) => v != null)
      .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(String(v))}">`).join('');
    const btn = (mode, label) => `<form action="/owner/priest-ruling/${p.id}" method="post" class="inline-form">${hidden}<input type="hidden" name="mode" value="${mode}"><button type="submit" aria-label="${label}: ${esc(p.name)} (closes this item)">${label}</button></form>`;
    return `<div class="owner-actions owner-rulings"><span class="small"><strong>Permanent fix (closes this item):</strong></span>
    <form action="/owner/priest-ruling/${p.id}" method="post" class="inline-form">${hidden}<input type="hidden" name="mode" value="deceased"><label class="sr-only" for="death-date-${p.id}-${(ctx && (ctx.staging_id || ctx.correction_id || ctx.reverify_id || ctx.legal_id || ctx.add_id)) || 'dq'}">Death date for ${esc(p.name)} (optional)</label><input type="date" id="death-date-${p.id}-${(ctx && (ctx.staging_id || ctx.correction_id || ctx.reverify_id || ctx.legal_id || ctx.add_id)) || 'dq'}" name="death_date" aria-label="Death date (optional)"> <button type="submit" aria-label="Mark ${esc(p.name)} deceased (closes this item)">Mark deceased</button></form>
    ${btn('retired', 'Mark retired')} ${btn('moved-out', 'Mark moved out')} ${btn('remove', 'Remove profile')}</div>`;
  };
  (rvStatus.flagged || []).forEach((l) => { if (l.priest_id) priestIds.add(Number(l.priest_id)); });
  (rvStatus.recent || []).forEach((l) => { if (l.priest_id) priestIds.add(Number(l.priest_id)); });
  if (priestIds.size) {
    const { rows: priestRowsAll } = await pool.query(
      `SELECT id, name, parish, city, state, diocese_code, life_status, verification_status, vf_assignment_current, vf_source_date, vf_current_as_of, vf_evidence_basis, vf_current_label, assignment_location_type, ordination_year, user_added, status FROM priests WHERE id = ANY($1)`,
      [[...priestIds]]);
    priestRowsAll.forEach((p) => priestMap.set(Number(p.id), p));
  }
  // What the verified Apply would do, stated in plain words.
  // Shown only when the handler would actually accept it: same
  // confirming evidence, parish destination, suppression, and
  // dependents gates as applyOwnerCorrection, checked here so
  // the button never promises a clear it cannot deliver.
  const parishDestOk = (name) => !!name && !roleTitleAssignment(name) && resolveLocationType(name, null) === 'parish';
  const applyWhat = new Map();
  for (const r of pendingCorrections) {
    if (r.type !== 'correction' || r.av_status !== 'verified' || r.parish_id) continue;
    const f = (typeof r.av_findings === 'string' ? JSON.parse(r.av_findings) : r.av_findings) || {};
    const priest0 = priestById(r.priest_id);
    if (!priest0 || ['removed', 'opted_out', 'laicized'].includes(priest0.life_status)) continue;
    if (!f.confirming || !f.confirming.org || !f.confirming.url) continue;
    let line = null;
    if (f.changeKind === 'assignment' && f.dest && parishDestOk(f.dest.name)) line = `Moves him to ${f.dest.name}, ${f.dest.city}, ${f.dest.state}.`;
    else if (f.changeKind === 'retirement') line = 'Marks him retired.';
    else if (f.changeKind === 'death' && f.deathDate) line = `Removes the profile — confirmed died ${f.deathDate}. The old record is backed up first and the removal can be undone.`;
    else {
      const p = priestById(r.priest_id);
      const details = String(r.details || '');
      if (/(died|deceased|passed away|obituary)/i.test(details) && f.deathDate) line = `Removes the profile — confirmed died ${f.deathDate}. The old record is backed up first and the removal can be undone.`;
      else if (/\bretir(?:e|ed|es|ement|ing)\b/i.test(details)) line = 'Marks him retired.';
      else if (p) {
        const named = await autoVerify._internal.resolveParishFromText(dbQuery, details, p);
        if (named && named !== 'ambiguous' && parishDestOk(named.name)) line = `Moves him to ${named.name}, ${named.city}, ${named.state}.`;
      }
    }
    if (line && /Removes the profile/.test(line)) {
      const deps = (await pool.query(`SELECT
        (SELECT COUNT(*) FROM reviews WHERE priest_id=$1)::int AS reviews,
        (SELECT COUNT(*) FROM priest_responses WHERE priest_id=$1)::int AS responses`, [r.priest_id])).rows[0];
      if (deps.reviews > 0 || deps.responses > 0) line = null;
    }
    if (line) applyWhat.set(Number(r.id), line);
  }
  // Destination candidates named in each priest correction, offered
  // as a select in the edit form (never auto-picked).
  const corrCandidates = new Map();
  for (const r of pendingCorrections) {
    if (r.priest_id && !r.parish_id) corrCandidates.set(Number(r.id), await parishCandidates(r, priestById(r.priest_id)));
  }
  // Current schedule lines for Mass-times reports, prefilled for editing.
  const scheduleLines = new Map();
  for (const r of pendingCorrections) {
    if (!r.parish_id) continue;
    const site = (await pool.query('SELECT id FROM worship_sites WHERE parish_id=$1 ORDER BY is_primary DESC, id ASC LIMIT 1', [r.parish_id])).rows[0];
    if (!site) { scheduleLines.set(Number(r.id), null); continue; }
    const rules = (await pool.query(
      `SELECT sr.day_of_week, sr.start_time, sr.is_vigil FROM schedule_rules sr
       JOIN schedule_versions sv ON sv.id = sr.schedule_version_id
       WHERE sv.worship_site_id=$1 AND sv.status='current' AND sr.service_type='mass' AND sr.day_of_week IS NOT NULL
       ORDER BY sr.day_of_week, sr.start_time`, [site.id])).rows;
    scheduleLines.set(Number(r.id), ownerActions.formatScheduleLines(rules));
  }
  // Group by a live re-screen, not only the flag stored at submission:
  // a row held under older rules must land in the blocked section if
  // current screening finds an allegation, severe attack, threat,
  // private data, or refused content in it.
  const reviewBlocked = (r) => !!r.abuse_flag || screenReview(r.body || '', r.mass_context || '').blocked;
  const abuseFlagged = pendingReviews.filter((r) => reviewBlocked(r) && !parked(`review:${r.id}`));
  const regularReviews = pendingReviews.filter((r) => !reviewBlocked(r) && !parked(`review:${r.id}`));
  const avFindingLine = (status, findings) => {
    const f = findings || {};
    const note = f.notes && f.notes.length ? ` ${esc(f.notes[f.notes.length - 1])}` : '';
    const src = f.confirming && f.confirming.url ? ` <a href="${esc(safeHttpUrl(f.confirming.url) || '#')}" target="_blank" rel="noopener">evidence</a>` : '';
    const contra = f.contradicting && f.contradicting.url ? ` <a href="${esc(safeHttpUrl(f.contradicting.url) || '#')}" target="_blank" rel="noopener">contradicting source</a>` : '';
    return `<p class="owner-why"><strong>What the checker found:</strong> ${esc(avPlain(status))}${note}${src}${contra}</p>`;
  };
  const LIFE_OPTS = [['', 'Unknown (not recorded)'], ['active', 'Active'], ['retired', 'Retired'], ['deceased', 'Deceased'], ['moved', 'Moved'], ['moved_out', 'Moved out'], ['on_leave', 'On leave'], ['suspended', 'Suspended'], ['removed', 'Removed / opted out (not published)'], ['laicized', 'Laicized'], ['bishop', 'Bishop']];
  // Contact details are collected for the owner, so the owner card
  // shows them (authenticated only, never public, never logged).
  const contactLine = (r) => r && r.contact ? `<p class="owner-meta small"><strong>Private contact (never published):</strong> ${esc(r.contact)}</p>` : '';
  // The editable priest fields every correction/add/ruling card
  // carries: name, destination parish select or custom entry, city,
  // state, diocese, role, life status.
  const editFields = (p, cands, idPrefix) => `
    <div class="owner-edit">
    <label>Name <input type="text" name="name" value="${esc(p ? p.name : '')}" maxlength="200"></label>
    ${cands && cands.length ? `<label>Destination parish named in the request <select name="parish_id"><option value="">Type it myself below</option>${cands.map((c) => `<option value="${c.id}">${esc(c.name)}, ${esc(c.city)}, ${esc(c.state)}</option>`).join('')}</select></label>` : ''}
    <label>Parish / listing <input type="text" name="parish" value="${esc(p ? p.parish || '' : '')}" maxlength="300"></label>
    <label>City <input type="text" name="city" value="${esc(p ? p.city || '' : '')}" maxlength="120"></label>
    <label>State <input type="text" name="state" value="${esc(p ? p.state || '' : '')}" maxlength="40" size="8"></label>
    <label>Diocese code <input type="text" name="diocese_code" value="${esc(p ? p.diocese_code || '' : '')}" maxlength="10" size="6" list="owner-dioceses"></label>
    <label>Role <input type="text" name="role" maxlength="120" placeholder="e.g. Pastor"></label>
    <label>Life status <select name="life_status">${LIFE_OPTS.map(([v, l]) => `<option value="${v}"${(p ? (p.life_status || '') : '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
    </div>`;
  const dioceseDatalist = `<datalist id="owner-dioceses">${Object.entries(DIOCESE_NAMES).map(([code, name]) => `<option value="${esc(code)}">${esc(name)}</option>`).join('')}</datalist>`;

  const reviewCard = (r) => {
    const p = priestById(r.priest_id);
    const screen = screenReview(r.body || '', r.mass_context || '');
    const isAllegation = !!r.abuse_flag || screen.abuseFlag;
    const isBlocked = !!r.abuse_flag || screen.blocked;
    const bodyText = r.body ? esc(r.body) : 'Star-only review (no written text).';
    const meta = `${r.mass_context ? `Mass context: ${esc(r.mass_context)} &middot; ` : ''}${r.attendance_duration ? `Attendance: ${esc(r.attendance_duration)} &middot; ` : ''}${submittedLine(r)}`;
    // Every current signal, plus the stored spike if there was one.
    // "Only" is said only when one signal is truly all there is.
    const signalCodes = [...(screen.signalCodes || [])];
    if (String(r.flag_reason || '').split('+').includes('spike') && !signalCodes.includes('spike')) signalCodes.push('spike');
    if (r.abuse_flag && !screen.abuseFlag) signalCodes.unshift('allegation_unspecified');
    const signalText = signalCodes.map((c) => c === 'length'
      ? `${SIGNAL_LABELS[c]} (${(r.body || '').trim().length} characters)` : SIGNAL_LABELS[c] || c).join('; ');
    let why = '';
    let verdict = '';
    if (isBlocked) {
      why = `Screening found: ${signalText || 'a stored abuse flag'}. A signal is about the wording, not proof that any claim is true. This text has no approve path and cannot become public.`;
      verdict = isAllegation
        ? '<strong>Recommendation: Reject.</strong> Publishing this would put an unproven claim, severe attack, or threat on a public profile. Steps: reject it here; the writer was already shown the reporting routes (911, law enforcement, Childhelp, diocesan victim assistance); if it names an immediate danger, contact law enforcement yourself; keep no copy outside this queue.'
        : '<strong>Recommendation: Reject.</strong> Private or refused content cannot be approved into public text.';
    } else if (signalCodes.includes('non_english_review')) {
      why = `Not in English, or a severe word in another language (${signalText}). This is an approvable human read, never an allegation finding.`;
      verdict = '<strong>Recommendation: read or translate it before deciding.</strong> Approve only if it is firsthand Mass and homily opinion with no unverified claims; otherwise Reject.';
    } else if (signalCodes.length === 1 && signalCodes[0] === 'spike') {
      why = 'This review was held only because a lot of reviews of this priest arrived in one day. The text itself passed every check.';
      verdict = '<strong>Recommendation: Approve if it reads genuine.</strong>';
    } else if (signalCodes.length === 1 && signalCodes[0] === 'length') {
      why = `This review was held only because the text is long (${(r.body || '').trim().length} characters). Length alone is not a problem.`;
      verdict = '<strong>Recommendation: read it, then approve if it sounds like a genuine parishioner.</strong>';
    } else {
      why = `Screening found: ${signalText || 'borderline wording under older rules'}. It needs a human read before it goes public.`;
      verdict = '<strong>Recommendation: read it carefully, then decide.</strong> Approve only if it reads as honest opinion with no unverified claims; otherwise Reject.';
    }
    if (p && ['suspended', 'on_leave', 'deceased', 'retired', 'bishop'].includes(p.life_status)) {
      why += ` Priest status now: ${p.life_status.replace('_', ' ')}${['suspended', 'on_leave'].includes(p.life_status) ? '; new reviews are closed, so this cannot be approved now' : '; the profile stays public, so a genuine pre-existing review is your call'}.`;
    }
    // Same gates as reviewDecision: never offer an Approve the
    // server would always refuse (gone/unapproved/suspended).
    const approveOk = !isBlocked && !!p && p.status === 'approved'
      && !['removed', 'opted_out', 'laicized', 'suspended', 'on_leave'].includes(p.life_status);
    if (!isBlocked && !approveOk) {
      verdict = '<strong>Recommendation: Reject or park it.</strong> This review cannot be approved now because the profile is not public or new reviews are closed for it.';
    }
    const dec = (mode, label, cls) => `<form action="/owner/review-decision/${r.id}" method="post" class="inline-form"><input type="hidden" name="mode" value="${mode}"><button type="submit"${cls ? ` class="${cls}"` : ''} aria-label="${label} review of ${esc(p ? p.name : 'this priest')}">${label}</button></form>`;
    return `<article class="owner-item">
    <h3>${esc(p ? p.name : 'Review')}</h3>
    <p class="owner-priest">${priestLine(p)}</p>
    <p class="owner-stars">${starsLine(r)}</p>
    <blockquote class="owner-quote">${bodyText}</blockquote>
    <p class="owner-meta small">${meta}</p>
    <p class="owner-why"><strong>Why it needs you:</strong> ${why}</p>
    <p class="owner-verdict">${verdict}</p>
    <div class="owner-actions">${approveOk ? dec('approve', 'Approve', 'owner-apply-btn') : ''} ${dec('reject', 'Reject', approveOk ? null : 'owner-apply-btn')} ${parkBtn(`review:${r.id}`, `review of ${p ? p.name : 'this priest'}`)}
    <details class="owner-more"><summary>More</summary>${dec('delete', 'Delete review entirely')}</details></div>
    ${rulingBtns(p, { review_id: r.id })}
    </article>`;
  };
  const abuseRows = abuseFlagged.map(reviewCard).join('');
  const reviewRows = regularReviews.map(reviewCard).join('');

  const suppressedRows = pendingPriests.length ? (await pool.query(
    `SELECT id, name, parish, city, state, zip, diocese_code, ordination_year FROM priests WHERE life_status IN ('removed','opted_out')`)).rows : [];
  const priestCards = pendingPriests.filter((p) => !parked(`add:${p.id}`)).map((p) => {
    const av = avAddMap.get(p.id);
    const avEv = av ? (typeof av.evidence === 'string' ? JSON.parse(av.evidence) : av.evidence) || {} : {};
    const avDest = avEv.dest || { name: p.parish, city: p.city, state: p.state };
    const suppressedHit0 = suppressedRows.map((r) => ({ r, tier: suppressionAssessment(p, r) })).find((x) => x.tier);
    // Same gates as applyOwnerAdd, so the verified button only
    // appears when pressing it would actually publish.
    const canApply = !!(av && av.classification === 'verified' && avEv.confirming && avEv.confirming.url
      && parishDestOk(avDest.name) && !suppressedHit0
      && !['removed', 'opted_out', 'laicized'].includes(p.life_status));
    let verdict = '';
    if (!av) verdict = '<strong>Recommendation: your call.</strong> The checker has not looked at this one yet. Check now, or edit the fields and publish as owner approved.';
    else if (av.classification === 'verified' && canApply) verdict = '<strong>Recommendation: publish with verification.</strong> An official source confirms this priest and his assignment.';
    else if (av.classification === 'verified') verdict = '<strong>Recommendation: your call.</strong> The checker verified this submission, but verified publish is unavailable for it (destination, evidence, or suppression gate). Edit the fields and publish as owner approved, or reject.';
    else if (av.classification === 'contradicted') verdict = '<strong>Recommendation: Reject.</strong> An official source contradicts this submission. You can still edit and publish as owner approved if you know better.';
    else verdict = '<strong>Recommendation: your call.</strong> No official source confirms this priest yet. Edit the fields and publish as owner approved, keep him unpublished, or reject.';
    const suppressedHit = suppressedHit0;
    if (suppressedHit) verdict = `<strong>Suppression ${suppressedHit.tier}:</strong> this resembles a removed or opted-out listing (${esc(suppressedHit.r.name)}${suppressedHit.r.city ? `, ${esc(suppressedHit.r.city)}` : ''}${suppressedHit.r.state ? `, ${esc(suppressedHit.r.state)}` : ''}), shown only here. Publishing is refused unless corrected fields show a different man; otherwise reject.`;
    return `<article class="owner-item">
    <h3>${esc(p.name)}</h3>
    <p class="owner-priest">${priestLine(p)}</p>
    <p class="owner-meta small">Added by a visitor &middot; ${submittedLine(p)}</p>
    ${av ? avFindingLine(av.classification, av.evidence) : avFindingLine(null, null)}
    <p class="owner-verdict">${verdict}</p>
    ${canApply ? `<div class="owner-actions">${act('priest-apply', p.id, 'owner-apply-btn', `Publish ${p.name} with verification`)}Publish with verification</button></form></div>` : ''}
    <form action="/owner/priest-publish-owner/${p.id}" method="post">
    ${editFields(p, null, `add-${p.id}`)}
    <div class="owner-actions"><button type="submit" class="owner-apply-btn">Publish as owner approved</button></div>
    </form>
    <div class="owner-actions">${act('priest-reject-owner', p.id, null, `Reject ${p.name}`)}Reject</button></form> ${parkBtn(`add:${p.id}`, `add ${p.name}`)} ${checkNowBtn('add', p.id, p.name)}</div>
    ${rulingBtns(p, { add_id: p.id })}
    </article>`;
  }).join('');

  const reportCards = pendingReports.filter((r) => !parked(`report:${r.id}`)).map((r) => {
    const p = priestById(r.priest_id);
    const rev = reportReviewMap.get(Number(r.review_id));
    const revLine = rev
      ? `<p class="owner-stars">${starsLine(rev)}</p><blockquote class="owner-quote">${rev.body ? esc(rev.body) : 'Star-only review (no written text).'}</blockquote><p class="owner-meta small">Review status: ${rev.status === 'approved' ? 'live on the site' : rev.status === 'pending' ? 'held, not public' : 'rejected, not public'}</p>`
      : '<p class="owner-why">The review this report is about is gone.</p>';
    const verdict = !rev
      ? '<strong>Recommendation: close the report.</strong> There is nothing left to act on.'
      : rev.status === 'approved'
        ? '<strong>Recommendation: read it.</strong> Reject the review itself if it breaks the rules, or keep it and close the report.'
        : '<strong>Recommendation: close the report.</strong> The review is already off the public site.';
    return `<article class="owner-item">
    <h3>Report — ${esc(p ? p.name : 'a review')}</h3>
    <p class="owner-priest">${priestLine(p)}</p>
    <p class="owner-why"><strong>Reported because:</strong> ${esc(r.reason)}${r.details ? `: ${esc(r.details)}` : ''}</p>
    ${revLine}
    <p class="owner-meta small">${submittedLine(r)}</p>
    <p class="owner-verdict">${verdict}</p>
    <div class="owner-actions">${rev && rev.status === 'approved' ? `${act('report-review-reject', r.id, 'owner-apply-btn', `Reject reported review of ${p ? p.name : 'this priest'} and close report`)}Reject review and close report</button></form> ` : ''}${act('report-keep', r.id, rev && rev.status === 'approved' ? null : 'owner-apply-btn', `Close report about ${p ? p.name : 'a review'}`)}${!rev ? 'Close report' : rev.status === 'approved' ? 'Keep review and close report' : rev.status === 'pending' ? 'Close report (review stays held)' : 'Close report (review stays rejected)'}</button></form> ${parkBtn(`report:${r.id}`, `report about ${p ? p.name : 'a review'}`)}</div>
    ${rulingBtns(p, { report_id: r.id })}
    </article>`;
  }).join('');

  const corrTypeWord = (t) => ({ correction: 'Correction request', reply: 'Right of reply', removal: 'Removal request', schedule: 'Mass times report' }[t] || t);
  const corrCards = pendingCorrections.filter((r) => !parked(`correction:${r.id}`)).map((r) => {
    if (r.parish_id) {
      return `<article class="owner-item">
      <h3>Mass times report — ${esc(r.parish_name || 'a parish')}</h3>
      <p class="owner-priest">${esc(r.parish_name || '')}${r.parish_city ? ` (${esc(r.parish_city)}, ${esc(r.parish_state || '')})` : ''}${r.parish_diocese ? ` &middot; ${esc(dioceseOfficialName(r.parish_diocese))}` : ''}</p>
      <blockquote class="owner-quote">${esc(r.details)}</blockquote>
      <p class="owner-meta small">${submittedLine(r)}</p>${contactLine(r)}
      ${r.av_status ? avFindingLine(r.av_status, r.av_findings) : ''}
      <p class="owner-why"><strong>Why it needs you:</strong> Someone says the Mass times for this parish are wrong. ${scheduleLines.get(Number(r.id)) === null ? 'No worship site is attached to this parish, so a schedule cannot be applied from here. Close it without applying, or park it.' : 'Edit the times below and apply, or close without applying.'}</p>
      ${scheduleLines.get(Number(r.id)) === null ? '' : `<form action="/owner/mass-schedule-apply/${r.id}" method="post">
      <label>Mass times, one per line (current schedule shown)
      <textarea name="schedule_lines" rows="6" cols="32">${esc(scheduleLines.get(Number(r.id)) || '')}</textarea></label>
      <label>Source URL (optional) <input type="url" name="source_url" maxlength="500" placeholder="parish or diocese page you checked"></label>
      <div class="owner-actions"><button type="submit" class="owner-apply-btn">Apply schedule</button></div>
      </form>`}
      <div class="owner-actions">${act('correction-close', r.id, null, `Close Mass times report for ${r.parish_name || 'this parish'} without applying`)}Close without applying</button></form> ${parkBtn(`correction:${r.id}`, `Mass times report for ${r.parish_name || 'a parish'}`)}</div>
      </article>`;
    }
    const p = priestById(r.priest_id);
    if (r.type === 'reply') {
      const replyOk = !!p && p.status === 'approved' && !['removed', 'opted_out', 'laicized'].includes(p.life_status);
      return `<article class="owner-item">
      <h3>Right of reply — ${esc(p ? p.name : 'a priest')}</h3>
      <p class="owner-priest">${priestLine(p)}</p>
      <p class="owner-meta small">${submittedLine(r)}</p>
      ${contactLine(r)}<p class="owner-why"><strong>Why it needs you:</strong> The priest asks for his own words to appear on his profile. ${replyOk ? 'Edit if needed, then publish, or close without publishing.' : 'The profile is not public, so this cannot be published. Close it without publishing, or park it.'}</p>
      ${replyOk ? `<form action="/owner/reply-publish/${r.id}" method="post">
      <label>Reply text <textarea name="body" rows="5" cols="60" maxlength="5000">${esc(r.details)}</textarea></label>
      <div class="owner-actions"><button type="submit" class="owner-apply-btn">Publish response</button></div>
      </form>` : `<blockquote class="owner-quote">${esc(r.details)}</blockquote>`}
      <div class="owner-actions">${act('reply-close', r.id, null, `Close reply from ${p ? p.name : 'this priest'} without publishing`)}Keep unpublished and close</button></form> ${parkBtn(`correction:${r.id}`, `reply from ${p ? p.name : 'a priest'}`)}</div>
      ${rulingBtns(p, { correction_id: r.id })}
      </article>`;
    }
    if (r.type === 'removal') {
      const verdict = r.av_status === 'verified'
        ? '<strong>Recommendation: apply the removal.</strong> The checker confirmed the reason with an official source.'
        : '<strong>Recommendation: your call.</strong> Apply the removal only if the reason is confirmed.';
      return `<article class="owner-item">
      <h3>Removal request — ${esc(p ? p.name : 'a priest')}</h3>
      <p class="owner-priest">${priestLine(p)}</p>
      <blockquote class="owner-quote">${esc(r.details)}</blockquote>
      <p class="owner-meta small">${submittedLine(r)}</p>${contactLine(r)}
      ${r.av_status ? avFindingLine(r.av_status, r.av_findings) : avFindingLine(null, null)}
      <p class="owner-verdict">${p ? `${verdict} Applying unpublishes the profile; reviews stay on record and the removal can be undone below.` : '<strong>Recommendation: close it.</strong> The priest record no longer exists, so there is nothing to remove.'}</p>
      ${p ? `<form action="/owner/removal-apply/${r.id}" method="post">
      <label>Record him as <select name="life_status">
        <option value="removed">Voluntary opt-out / removed (profile returns 410)</option>
        <option value="deceased">Deceased</option>
        <option value="laicized">Laicized (profile returns 410)</option>
        <option value="retired">Retired (profile stays, labelled)</option>
      </select></label>
      <label><input type="checkbox" name="confirm" value="yes" required> Yes, remove ${esc(p ? p.name : 'this priest')} from the public directory</label>
      <div class="owner-actions"><button type="submit" class="owner-apply-btn">Apply removal</button></div>
      </form>` : ''}
      <div class="owner-actions">${act('correction-close', r.id, null, `Keep ${p ? p.name : 'this priest'} and close removal request`)}Keep profile and close</button></form> ${act('correction-reject', r.id, null, `Reject removal request for ${p ? p.name : 'this priest'}`)}Reject request</button></form> ${parkBtn(`correction:${r.id}`, `removal request for ${p ? p.name : 'a priest'}`)} ${checkNowBtn('correction', r.id, `removal request for ${p ? p.name : 'a priest'}`)}</div>
      </article>`;
    }
    let verdict = '';
    if (r.av_status === 'verified') verdict = '<strong>Recommendation: apply this change.</strong> An official source confirms it.';
    else if (r.av_status === 'verified_no_change') verdict = '<strong>Recommendation: close it.</strong> The directory already matches the official source. You can still edit and apply below if you know better.';
    else if (r.av_status === 'contradicted') verdict = '<strong>Recommendation: do not make this change.</strong> An official source contradicts it. Reject or close it, or edit and apply anyway if you know better.';
    else if (r.av_status === 'verified_blocked') verdict = '<strong>Recommendation: read the note, then apply it yourself below if you agree.</strong>';
    else if (r.av_status === 'out_of_scope') verdict = '<strong>Recommendation: your call.</strong> This is about pace of Mass, which is review content, not a directory fact. Close it, or edit the listing below if a listing change is also needed.';
    else if (r.av_status === 'unresolved') verdict = '<strong>Recommendation: your call.</strong> No official source confirms it either way. Edit the fields and apply the requested change as owner approved, or reject/close it.';
    else verdict = '<strong>Recommendation: your call.</strong> Check now, or edit the fields and apply it yourself.';
    const whatLine = applyWhat.get(Number(r.id)) || null;
    const cands = corrCandidates.get(Number(r.id)) || [];
    const corrApplyOk = !!p && !['removed', 'opted_out', 'laicized'].includes(p.life_status);
    if (!corrApplyOk) verdict = '<strong>Recommendation: reject or close it.</strong> The priest record is gone or removed, so no listing change can be applied from here.';
    else if (r.av_status === 'verified' && !whatLine) verdict += ' Verified Apply is unavailable for this one (evidence, destination, or dependents gate); edit the fields and apply as owner approved, or reject/close it.';
    return `<article class="owner-item">
    <h3>${esc(corrTypeWord(r.type))} — ${esc(p ? p.name : 'a priest')}</h3>
    <p class="owner-priest">${priestLine(p)}</p>
    <blockquote class="owner-quote">${esc(r.details)}</blockquote>
    <p class="owner-meta small">${submittedLine(r)}</p>${contactLine(r)}
    ${r.av_status ? avFindingLine(r.av_status, r.av_findings) : avFindingLine(null, null)}
    <p class="owner-verdict">${verdict}</p>
    ${whatLine ? `<p class="owner-apply-what"><strong>What verified Apply does:</strong> ${esc(whatLine)} The old listing is backed up and the change can be undone below.</p>
    <div class="owner-actions">${act('correction-apply', r.id, 'owner-apply-btn', `Apply verified change for ${p ? p.name : 'this priest'}`)}Apply verified change</button></form></div>` : ''}
    ${corrApplyOk ? `<form action="/owner/correction-apply-owner/${r.id}" method="post">
    ${editFields(p, cands, `corr-${r.id}`)}
    <div class="owner-actions"><button type="submit" class="${whatLine ? '' : 'owner-apply-btn'}">Apply requested change as owner approved</button></div>
    </form>` : ''}
    <div class="owner-actions">${act('correction-reject', r.id, corrApplyOk ? null : 'owner-apply-btn', `Reject correction for ${p ? p.name : 'this priest'}`)}Reject request</button></form> ${act('correction-close', r.id, null, `Close correction for ${p ? p.name : 'this priest'} without applying`)}Close without applying</button></form> ${parkBtn(`correction:${r.id}`, `correction for ${p ? p.name : 'a priest'}`)} ${corrApplyOk ? checkNowBtn('correction', r.id, `correction for ${p ? p.name : 'a priest'}`) : ''} ${corrApplyOk ? ownerVerifyForm(r.priest_id, p.name) : ''}</div>
    ${rulingBtns(p, { correction_id: r.id })}
    </article>`;
  }).join('');

  const legalCards = pendingLegal.filter((r) => { const d = decisions.get(`legal:${r.id}`); return !(d && ['parked','hold','action-taken','closed'].includes(d.decision)); }).map((r) => {
    const d = decisions.get(`legal:${r.id}`);
    const state = d && d.decision === 'hold' ? ' Held for counsel.' : d && d.decision === 'action-taken' ? ' Marked action taken.' : '';
    const dec = (mode, label, cls) => `<form action="/owner/legal-decision/${r.id}" method="post" class="inline-form"><input type="hidden" name="mode" value="${mode}"><button type="submit"${cls ? ` class="${cls}"` : ''}>${label}</button></form>`;
    const ageD = Math.floor((Date.now()-new Date(r.created_at).getTime())/86400000);
    const due = ageD>=10 ? ' <strong>Decision due now (10 day promise).</strong>' : ageD>=2 && !r.acknowledged_at ? ' <strong>Acknowledgement due (2 business day promise).</strong>' : '';
    const target = r.target_priest_id ? `<p class="owner-meta small">Target: <a href="/priest/${r.target_priest_id}">priest ${r.target_priest_id}</a>${r.target_review_id?` review ${r.target_review_id}`:''} ${esc(r.category||'')} ${esc(r.severity||'')}</p>` : '';
    return `<article class="owner-item">
    <h3>Legal notice RMF-${r.id}</h3>${target}
    <blockquote class="owner-quote">${esc(r.details)}</blockquote>
    <p class="owner-meta small">${submittedLine(r)}${state}${due}</p>${contactLine(r)}
    <p class="owner-why"><strong>Why it needs you:</strong> Legal notices need your eyes — the system cannot judge them.</p>
    <div class="owner-actions">${dec('close', 'Close notice', 'owner-apply-btn')} ${dec('hold', 'Hold for counsel')} ${dec('action-taken', 'Mark action taken (stays in Parked)')} ${parkBtn(`legal:${r.id}`, 'legal notice')}</div>
    ${r.target_priest_id ? rulingBtns(priestById(r.target_priest_id), { legal_id: r.id }) : ''}
    </article>`;
  }).join('');

  const fmtShort = (d) => new Date(d).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const clusterCards = starClusters.filter((cl) => !clusterDecided(cl)).map((cl) => {
    const p = priestById(cl.priest_id);
    const rs = clusterDetail.get(`${cl.priest_id}:${cl.pace}/${cl.homily}/${cl.likability}`) || [];
    const srcHashes = new Set(rs.map((x) => x.source_token_hash).filter(Boolean)).size;
    const brHashes = new Set(rs.map((x) => x.browser_token_hash).filter(Boolean)).size;
    const spanMs = new Date(cl.last_at).getTime() - new Date(cl.first_at).getTime();
    const spanH = Math.floor(spanMs / 3600000);
    const spanM = Math.round((spanMs % 3600000) / 60000);
    const dec = (mode, label, cls) => `<form action="/owner/cluster-decision" method="post" class="inline-form"><input type="hidden" name="priest_id" value="${cl.priest_id}"><input type="hidden" name="pace" value="${cl.pace}"><input type="hidden" name="homily" value="${cl.homily}"><input type="hidden" name="likability" value="${cl.likability}"><input type="hidden" name="mode" value="${mode}"><button type="submit"${cls ? ` class="${cls}"` : ''}>${label}</button></form>`;
    return `<article class="owner-item">
    <h3>Identical reviews — ${esc(p ? p.name : 'a priest')}</h3>
    <p class="owner-priest">${priestLine(p)}</p>
    <p class="owner-why"><strong>What they are:</strong> ${cl.n} identical star-only reviews (Pace ${cl.pace}, Homily ${cl.homily}, Warmth ${cl.likability}), no written text, arrived ${fmtShort(cl.first_at)} – ${fmtShort(cl.last_at)} (${spanH}h ${spanM}m apart), from ${srcHashes} different source hashes and ${brHashes} different browser hashes. They are live on the site.</p>
    <p class="owner-verdict"><strong>Recommendation: reject them.</strong> Identical star-only ratings in a few hours reads as one person rating the same priest repeatedly.</p>
    <div class="owner-actions">${dec('reject', `Reject all ${cl.n}`, 'owner-apply-btn')} ${dec('keep', 'Keep all')} ${parkBtn(`cluster:${cl.priest_id}:${cl.pace}/${cl.homily}/${cl.likability}`, `identical reviews of ${p ? p.name : 'a priest'}`)}</div>
    </article>`;
  }).join('');

  const duplicateCards = variantPairs.filter((pr) => {
    const d = decisions.get(`duplicate:${Math.min(pr.a_id, pr.b_id)}:${Math.max(pr.a_id, pr.b_id)}`);
    return !(d && (d.decision === 'hold' || d.decision === 'not-merge' || d.decision === 'merged' || d.decision === 'parked'));
  }).map((pr) => {
    const pa = priestById(pr.a_id);
    const pb = priestById(pr.b_id);
    const na = variantReviewCounts.get(Number(pr.a_id)) || 0;
    const nb = variantReviewCounts.get(Number(pr.b_id)) || 0;
    const dec = (mode, label, cls, survivor, keepAssign) => `<form action="/owner/duplicate-decision" method="post" class="inline-form"><input type="hidden" name="a_id" value="${pr.a_id}"><input type="hidden" name="b_id" value="${pr.b_id}"><input type="hidden" name="mode" value="${mode}">${survivor ? `<input type="hidden" name="survivor_id" value="${survivor}">` : ''}${keepAssign ? `<input type="hidden" name="keep_assignment" value="${survivor}">` : ''}<button type="submit"${cls ? ` class="${cls}"` : ''}>${label}</button></form>`;
    return `<article class="owner-item">
    <h3>Possible duplicate — ${esc(pr.a_name)} / ${esc(pr.b_name)}</h3>
    <p class="owner-priest">${priestLine(pa)} &middot; ${na} approved review${na === 1 ? '' : 's'}</p>
    <p class="owner-priest">${priestLine(pb)} &middot; ${nb} approved review${nb === 1 ? '' : 's'}</p>
    <p class="owner-why"><strong>Why it needs you:</strong> The names look like variant spellings of one man, but no official source links them. A merge moves reviews and records to the surviving profile and unpublishes the other; it is backed up and can be undone below.</p>
    <p class="owner-verdict"><strong>Recommendation: hold</strong> unless you have transfer evidence. ${variantCurrent.has(Number(pr.a_id)) && variantCurrent.has(Number(pr.b_id)) ? 'Both profiles carry a current assignment. Merge into the profile whose assignment should stand; the other assignment is superseded, backed up, and undoable.' : 'Merge only if you are sure they are one man.'}</p>
    <div class="owner-actions">${dec('hold', 'Hold for evidence', 'owner-apply-btn')} ${dec('not-merge', 'Do not merge')} ${variantCurrent.has(Number(pr.a_id)) && variantCurrent.has(Number(pr.b_id))
      ? `${dec('merge', `Merge into ${esc(pr.a_name)}, keep that assignment`, null, pr.a_id, true)} ${dec('merge', `Merge into ${esc(pr.b_name)}, keep that assignment`, null, pr.b_id, true)}`
      : `${dec('merge', `Merge into ${esc(pr.a_name)}`, null, pr.a_id)} ${dec('merge', `Merge into ${esc(pr.b_name)}`, null, pr.b_id)}`}</div>
    </article>`;
  }).join('');

  const recoveryCards = avNeedsOwner.filter((l) => !parked(`recovery:${l.id}`)).map((l) => {
    const p = priestById(l.priest_id);
    const rec = (l.applied && l.applied.recovery) || null;
    const dec = (mode, label, cls) => `<form action="/owner/recovery-ruling/${l.id}" method="post" class="inline-form"><input type="hidden" name="mode" value="${mode}"><button type="submit"${cls ? ` class="${cls}"` : ''}>${label}</button></form>`;
    return `<article class="owner-item">
    <h3>Interrupted checker change — ${esc(l.priest_name || (p ? p.name : 'a priest'))}</h3>
    <p class="owner-priest">${priestLine(p)}</p>
    <p class="owner-why"><strong>Why it needs you:</strong> A checker change was interrupted (${esc(l.status)}) and recovery could not settle it safely.${rec && rec.note ? ` ${esc(rec.note)}` : ''}</p>
    <div class="owner-actions">${dec('rollback', 'Roll back to before-state', 'owner-apply-btn')} ${dec('complete', 'Complete if it fully landed (stays if not)')} ${dec('park', 'Park it')} ${dec('close', 'Close as-is')}</div>
    </article>`;
  }).join('');

  const rvFlaggedOpen = (rvStatus.flagged || []).filter((l) => {
    const d = decisions.get(`reverify:${l.id}`);
    return !(d && (d.decision === 'keep' || d.decision === 'park' || d.decision === 'applied' || d.decision === 'parked'));
  });
  const rvCapped = rvFlaggedOpen.length > 20 || (rvStatus.flagged || []).length >= 100;
  const rvFlaggedCards = rvFlaggedOpen.slice(0, 20).map((l) => {
    const p = priestById(l.priest_id);
    const ev = l.evidence || {};
    const contra = ev.contradicting && ev.contradicting.url ? ` <a href="${esc(safeHttpUrl(ev.contradicting.url) || '#')}" target="_blank" rel="noopener">contradicting source</a>` : '';
    const note = ev.notes && ev.notes.length ? ` ${esc(ev.notes[ev.notes.length - 1])}` : '';
    const dec = (mode, label, cls) => `<form action="/owner/reverify-ruling/${l.id}" method="post" class="inline-form"><input type="hidden" name="mode" value="${mode}"><button type="submit"${cls ? ` class="${cls}"` : ''}>${label}</button></form>`;
    return `<article class="owner-item">
    <h3>Stale-conflict — ${esc(p ? p.name : 'a priest')}</h3>
    <p class="owner-priest">${priestLine(p)}</p>
    <p class="owner-why"><strong>Why it needs you:</strong> An official source disagrees with the directory assignment.${contra}${note}</p>
    <form action="/owner/reverify-ruling/${l.id}" method="post"><input type="hidden" name="mode" value="apply">
    ${editFields(p, null, `rv-${l.id}`)}
    <div class="owner-actions"><button type="submit" class="owner-apply-btn">Apply official-source position as entered</button></div>
    </form>
    <div class="owner-actions">${dec('keep', 'Keep current listing')} ${dec('park', 'Park it')}</div>
    ${rulingBtns(p, { reverify_id: l.id })}
    </article>`;
  }).join('');

  // Directory verification staging review (migration 025): the
  // pilot's unpublished review rows, each with evidence and working
  // approve/save/reject/park controls. Bare not_found rows carry no
  // evidence and stay out of the queue. Human-review rows show only
  // safe fields (no quote, no match basis, no flag detail), and
  // not_listed rows never show a reason for the absence.
  const stagingCards = stagingPending.map((st) => {
    const p = priestById(st.record_id);
    const flags = String(st.flags || '');
    const humanReview = /human_review/.test(flags) || st.decision === 'human_review';
    const safeOnly = humanReview || st.decision === 'not_listed';
    const dateStr = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
    const srcDate = dateStr(st.source_date);
    const fresh = ownerActions.stagingQualifiesCurrent(st);
    const decisionLabel = {
      verified_current: 'Verified current assignment', verified_as_of: 'Assignment confirmed as of source date',
      moved: 'Moved to a new assignment', retired: 'Retired', deceased: 'Deceased',
      bishop: 'Bishop', not_listed: 'Not listed in source', listed_no_assignment: 'Listed, no assignment shown', on_leave: 'On leave (status only)', suspended: 'Suspended (status only)', laicized: 'Laicized (status only)', moved_out: 'Moved out (status only)', ambiguous: 'Ambiguous match',
      human_review: 'Needs human review',
    }[st.decision] || st.decision;
    let verdict = '';
    if (st.decision === 'ambiguous' || st.decision === 'human_review') {
      verdict = '<strong>Recommendation: your call.</strong> This match is not settled. Check the source, edit the decision and fields to what the evidence actually shows, then approve. It cannot publish as ambiguous.';
    } else if (st.decision === 'verified_current' && !fresh) {
      verdict = '<strong>Recommendation: publish as confirmed-as-of, not current.</strong> The evidence is neither a current listing checked within 12 months nor dated within 12 months, so a verified-current claim would not be honest. Change the decision below, or reject.';
    } else if (st.decision === 'deceased' && !st.death_date) {
      verdict = '<strong>Recommendation: hold unless you can add an explicit death date.</strong> Deceased cannot publish without one.';
    } else if (st.decision === 'not_listed') {
      verdict = '<strong>Recommendation: your call.</strong> Approving records only that he was not in that source on that date and drops any verified-current badge. It does not mark him moved, retired, or deceased, and no reason is recorded.';
    } else if (st.decision === 'listed_no_assignment') {
      verdict = '<strong>Recommendation: approve if the quote shows him listed.</strong> Approving records only that he was listed in that source with no assignment shown there. It does not mark him assigned, moved, retired, or deceased, and no reason is recorded.';
    } else if (st.confidence === 'high') {
      verdict = '<strong>Recommendation: approve if the quote matches the man.</strong> High-confidence held row; it was held only because the quote could not be re-verified automatically.';
    } else {
      verdict = '<strong>Recommendation: read the evidence, then decide.</strong> Edit any field that is wrong before approving.';
    }
    const evidence = safeOnly
      ? `<p class="owner-why"><strong>Evidence:</strong> ${humanReview ? 'Held for human review; only safe fields are shown here. ' : ''}Source: ${st.source_url ? `<a href="${esc(safeHttpUrl(st.source_url) || '#')}" target="_blank" rel="noopener">${esc(st.source_title || 'source')}</a>` : esc(st.source_title || 'no source link')}${srcDate ? `, dated ${esc(srcDate)}` : ', undated'}${st.source_tier ? ` &middot; tier ${esc(st.source_tier)}` : ''} &middot; confidence ${esc(st.confidence || 'not rated')}${st.accessed_date ? ` &middot; accessed ${esc(dateStr(st.accessed_date))}` : ''}</p>`
      : `<p class="owner-why"><strong>Evidence:</strong> Source: ${st.source_url ? `<a href="${esc(safeHttpUrl(st.source_url) || '#')}" target="_blank" rel="noopener">${esc(st.source_title || 'source')}</a>` : esc(st.source_title || 'no source link')}${srcDate ? `, dated ${esc(srcDate)}` : ', undated'}${fresh ? ' (qualifies as current)' : ' (does not qualify as current)'}${st.source_tier ? ` &middot; tier ${esc(st.source_tier)}` : ''} &middot; confidence ${esc(st.confidence || 'not rated')}${st.accessed_date ? ` &middot; accessed ${esc(dateStr(st.accessed_date))}` : ''}${flags ? ` &middot; flags: ${esc(flags)}` : ''}</p>
    ${st.quote ? `<blockquote class="owner-quote">${esc(st.quote)}</blockquote>` : ''}
    ${st.match_basis ? `<p class="owner-meta small">Match basis: ${esc(st.match_basis)}</p>` : ''}`;
    const proposed = [st.new_parish, st.new_city, st.new_state].filter(Boolean).join(', ');
    const lifeByDecision = { verified_current: 'active', verified_as_of: 'active', moved: 'active', retired: 'retired', deceased: 'deceased', bishop: 'bishop', on_leave: 'on_leave', suspended: 'suspended', laicized: 'laicized', moved_out: 'moved_out' };
    const lifeNow = lifeByDecision[st.decision] || (p ? p.life_status : '') || '';
    // A select must always represent stored state: human_review /
    // not_found render selected, so an untouched Approve is refused
    // by the server instead of publishing as verified_current.
    const decisionOpts = ['verified_current', 'verified_as_of', 'moved', 'retired', 'deceased', 'bishop', 'not_listed', 'listed_no_assignment', 'on_leave', 'suspended', 'laicized', 'moved_out', 'ambiguous', 'human_review', 'not_found']
      .map((d) => `<option value="${d}"${st.decision === d ? ' selected' : ''}>${['human_review', 'not_found', 'ambiguous'].includes(d) ? `${d} — choose a decision to publish` : d}</option>`).join('');
    const lifeOpts = LIFE_OPTS.map(([v, l]) => `<option value="${v}"${(lifeNow || '') === v ? ' selected' : ''}>${l}</option>`).join('');
    const dec = (mode, label, cls) => `<form action="/owner/staging-decision/${st.id}" method="post" class="inline-form"><input type="hidden" name="mode" value="${mode}"><button type="submit"${cls ? ` class="${cls}"` : ''} aria-label="${label} staging item for ${esc(p ? p.name : 'this priest')}">${label}</button></form>`;
    // Approve gates no edit on this card can fix (same checks as
    // stagingDecision): label them and drop the dead button.
    // Reject closes the item; Park defers it, labelled below.
    const approveBlocker = !p ? 'the priest record no longer exists'
      : p.status !== 'approved' ? 'the priest record itself is not approved yet'
      : ['removed', 'opted_out', 'laicized'].includes(p.life_status) ? 'the listing was removed or the priest opted out'
      : !(st.source_url && /^https?:\/\/\S+$/.test(String(st.source_url).trim())) ? 'the staged item has no source link to publish from'
      : null;
    if (approveBlocker) verdict = `<strong>Approve unavailable:</strong> ${approveBlocker}. Reject to close this item, or park it.`;
    return `<article class="owner-item">
    <h3>Directory verification — ${esc(p ? p.name : st.name || 'a priest')}</h3>
    <p class="owner-priest">${priestLine(p)}</p>
    <p class="owner-why"><strong>Staged decision:</strong> ${esc(decisionLabel)}${proposed ? ` &middot; proposed listing: ${esc(proposed)}` : ''}${st.new_role ? ` &middot; role: ${esc(st.new_role)}` : ''}${st.death_date ? ` &middot; death date: ${esc(dateStr(st.death_date))}` : ''} &middot; run ${esc(st.run_id)}</p>
    ${evidence}
    <p class="owner-verdict">${verdict}</p>
    ${rulingBtns(p, { staging_id: st.id })}
    <form action="/owner/staging-decision/${st.id}" method="post">
    <details class="owner-more"><summary>Edit fields before publishing</summary>
    <div class="owner-edit">
    <label>Decision <select name="decision">${decisionOpts}</select></label>
    <label>Parish / listing <input type="text" name="parish" value="${esc(st.new_parish || (p ? p.parish || '' : ''))}" maxlength="300"></label>
    <label>City <input type="text" name="city" value="${esc(st.new_city || (p ? p.city || '' : ''))}" maxlength="120"></label>
    <label>State <input type="text" name="state" value="${esc(st.new_state || (p ? p.state || '' : ''))}" maxlength="40" size="8"></label>
    <label>Role <input type="text" name="role" value="${esc(st.new_role || '')}" maxlength="120"></label>
    <label>Location type <select name="location_type"><option value="">Derive from name</option>${LOCATION_TYPES.map((t) => `<option value="${t}"${st.new_location_type === t ? ' selected' : ''}>${LOCATION_TYPE_LABELS[t]}</option>`).join('')}</select></label>
    <label>Life status <select name="life_status">${lifeOpts}</select></label>
    <label>Death date (deceased only) <input type="date" name="death_date" value="${esc(dateStr(st.death_date) || '')}"></label>
    </div></details>
    <div class="owner-actions">${approveBlocker ? '' : '<button type="submit" name="mode" value="approve" class="owner-apply-btn">Approve and publish</button>'} ${p ? '<button type="submit" name="mode" value="save">Save edits (item stays)</button>' : ''}</div>
    </form>
    <div class="owner-actions">${dec('reject', approveBlocker ? 'Reject and close' : 'Reject', approveBlocker ? 'owner-apply-btn' : null)} ${dec('park', 'Park it')}</div>
    </article>`;
  }).join('');


  // Standing site choices: changeable any time, defaults unchanged
  // until clicked. Not counted in "needs you".
  const bishopNow = bishopBrowseInclude ? 'Included' : 'Kept out';
  const checkerLabel = { apply: 'On — applies verified changes', research: 'Research only', off: 'Off' }[avModeNow];
  const seg = (choice, label, current, confirm) => current
    ? `<button type="button" class="od-seg-btn is-current" aria-pressed="true" disabled>${label} <span class="od-current-tag">Current</span></button>`
    : `<form action="/owner/site-choice" method="post" class="inline-form"${confirm ? ` data-confirm="${esc(confirm)}"` : ''}><input type="hidden" name="choice" value="${choice}"><button type="submit" class="od-seg-btn" aria-pressed="false">${label}</button></form>`;
  const configCards = `
    <article class="owner-item od-setting"><div class="od-setting-head"><h3>Bishops in Search &amp; Browse</h3><span class="od-state">${bishopNow}</span></div>
    <p class="owner-why">Controls whether bishop profiles appear in search and browse. Profiles open by direct link either way. Retired priests stay out regardless.</p>
    <div class="od-seg" role="group" aria-label="Bishops in search and browse">${seg('bishop-include', 'Include bishops', bishopBrowseInclude, 'Include bishops in search and browse? This changes public listings immediately.')}${seg('bishop-exclude', 'Keep bishops out', !bishopBrowseInclude)}</div></article>
    <article class="owner-item od-setting"><div class="od-setting-head"><h3>Automatic checker</h3><span class="od-state">${checkerLabel}${avPaused ? ' · Paused' : ''}</span></div>
    <p class="owner-why">On: verified changes from official sources apply on their own and can be undone in Activity. Research only: findings attach, nothing applies. Off: every change needs your hand. Never ratings, replies, duplicates, or anything ambiguous.</p>
    <div class="od-seg" role="group" aria-label="Automatic checker mode">${seg('checker-apply', 'On', avModeNow === 'apply', 'Turn automatic checker changes on? Verified changes will apply without your click and can be undone in Activity.')}${seg('checker-research', 'Research only', avModeNow === 'research')}${seg('checker-off', 'Off', avModeNow === 'off', 'Turn automatic checker changes off? Every change will need your hand.')}</div></article>`;
  const legalPacket = decisions.get('legal_packet');
  const legalKept = !!(legalPacket && legalPacket.decision === 'keep-unpublished');
  // The packet card stays labelled after the keep-unpublished
  // ruling, with a way to reopen it; it used to vanish entirely.
  const workflowCards = `
    <article class="owner-item od-workflow"><div class="od-setting-head"><h3>Owner / legal packet</h3><span class="od-state od-state-blocked">${legalKept ? 'Kept unpublished — your ruling' : 'Unpublished — blocked'}</span></div>
    <ol class="od-steps">
      <li class="is-blocked"><strong>Owner facts.</strong> Incomplete. Next step is yours, off-site: supply the complete owner facts.</li>
      <li class="is-blocked"><strong>Legal review and approval.</strong> Not done. No legal approval exists yet; this happens off-site with a lawyer.</li>
      <li class="is-blocked"><strong>Publication eligibility.</strong> Not eligible until steps 1 and 2 are complete.</li>
      <li><strong>Publication.</strong> Locked. Publish enables here only after eligibility is met.</li>
    </ol>
    <div class="owner-actions">${legalKept
      ? '<form action="/owner/site-choice" method="post" class="inline-form"><input type="hidden" name="choice" value="legal-reopen-ruling"><button type="submit" class="owner-defer-btn">Reopen this ruling</button></form>'
      : '<form action="/owner/site-choice" method="post" class="inline-form"><input type="hidden" name="choice" value="legal-keep-unpublished"><button type="submit" class="owner-defer-btn">Keep unpublished</button></form>'} <button type="button" disabled aria-disabled="true">Publish — locked</button></div></article>
    ${SESSION_SECRET ? '' : `<article class="owner-item od-workflow"><div class="od-setting-head"><h3>Account setup</h3><span class="od-state">External step</span></div>
    <p class="owner-why">SESSION_SECRET is set in Render, never on this page: Render → ratemyfather service → Environment → add SESSION_SECRET (fresh random value, 32+ characters), save, then Manual Deploy. Do not paste the secret here.</p></article>`}`;

  // Parked items, collapsed. Every parked type carries Unpark or
  // Reopen AND a labelled Close, so nothing parked is a dead end
  // (Dec 18, 2026). Duplicate holds and re-verification parks are
  // parked in substance, so they list here too instead of hiding.
  const parkedEntries = [...decisions.entries()].filter(([, v]) => v && v.decision === 'parked');
  const legalHeldEntries = [...decisions.entries()].filter(([k, v]) => /^legal:\d+$/.test(k) && v && ['hold','action-taken'].includes(v.decision));
  const duplicateHoldEntries = [...decisions.entries()].filter(([k, v]) => /^duplicate:\d+:\d+$/.test(k) && v && v.decision === 'hold');
  const reverifyParkEntries = [...decisions.entries()].filter(([k, v]) => /^reverify:\d+$/.test(k) && v && v.decision === 'park');
  const parkedTotal = parkedEntries.length + stagingParkedTotal + legalHeldEntries.length
    + duplicateHoldEntries.length + reverifyParkEntries.length;
  const parkedCloseLabel = (key) => ({
    review: 'Reject review and close', add: 'Reject submission and close',
    report: 'Close report', correction: 'Close without applying',
    legal: 'Close notice', cluster: 'Keep all and close',
    recovery: 'Close as-is', duplicate: 'Do not merge and close',
    reverify: 'Keep current listing and close',
  }[key.split(':')[0]] || 'Close');
  const parkedLabel = (key, v) => (v && v.label) || ({
    review: 'Parked review', add: 'Parked add-a-priest submission', report: 'Parked report',
    correction: 'Parked correction request', legal: 'Parked legal notice',
    cluster: 'Parked identical reviews', recovery: 'Parked interrupted checker change',
    duplicate: 'Parked possible duplicate', reverify: 'Parked stale-conflict',
  }[key.split(':')[0]] || 'Parked item') + (key.split(':')[1] ? ` #${key.split(':')[1]}` : '');
  const reverifyParkNames = new Map();
  if (reverifyParkEntries.length) {
    const ids = reverifyParkEntries.map(([k]) => Number(k.split(':')[1])).filter(Boolean);
    if (ids.length) (await pool.query(
      `SELECT id, priest_name FROM auto_verification_log WHERE id = ANY($1)`, [ids])).rows
      .forEach((r) => reverifyParkNames.set(Number(r.id), r.priest_name));
  }
  const legalHeldSnippets = new Map();
  if (legalHeldEntries.length) {
    const ids = legalHeldEntries.map(([k]) => Number(k.split(':')[1])).filter(Boolean);
    if (ids.length) (await pool.query(
      `SELECT id, details FROM legal_notices WHERE id = ANY($1)`, [ids])).rows
      .forEach((r) => legalHeldSnippets.set(Number(r.id), String(r.details || '').slice(0, 80)));
  }
  const unparkForm = (key, label, verb) => `<form action="/owner/unpark" method="post" class="inline-form"><input type="hidden" name="key" value="${esc(key)}"><input type="hidden" name="label" value="${esc(label)}"><button type="submit">${verb || 'Unpark'}</button></form>`;
  const parkedCloseForm = (key, label) => `<form action="/owner/parked-close" method="post" class="inline-form"><input type="hidden" name="key" value="${esc(key)}"><input type="hidden" name="label" value="${esc(label)}"><button type="submit">${parkedCloseLabel(key)}</button></form>`;
  const parkedHtml = parkedTotal ? `<ul>${parkedEntries.map(([key, v]) => `<li>${esc(parkedLabel(key, v))} ${unparkForm(key, parkedLabel(key, v))} ${parkedCloseForm(key, parkedLabel(key, v))}</li>`).join('')}${legalHeldEntries.map(([key, v]) => { const id = key.split(':')[1]; return `<li>Legal notice (${esc(v.decision)})${legalHeldSnippets.get(Number(id)) ? ` — ${esc(legalHeldSnippets.get(Number(id)))}` : ''} <form action="/owner/legal-decision/${id}" method="post" class="inline-form"><input type="hidden" name="mode" value="reopen"><button type="submit">Reopen</button></form> <form action="/owner/legal-decision/${id}" method="post" class="inline-form"><input type="hidden" name="mode" value="close"><button type="submit">Close notice</button></form></li>`; }).join('')}${duplicateHoldEntries.map(([key]) => { const [, a, b] = key.split(':'); const pa = priestById(a); const pb = priestById(b); const label = `Possible duplicate held for evidence${pa || pb ? ` — ${esc(pa ? pa.name : 'a priest')} / ${esc(pb ? pb.name : 'a priest')}` : ''}`; return `<li>${label} ${unparkForm(key, label, 'Reopen')} ${parkedCloseForm(key, label)}</li>`; }).join('')}${reverifyParkEntries.map(([key]) => { const nm = reverifyParkNames.get(Number(key.split(':')[1])); const label = `Stale-conflict parked${nm ? ` — ${nm}` : ''}`; return `<li>${esc(label)} ${unparkForm(key, label, 'Reopen')} ${parkedCloseForm(key, label)}</li>`; }).join('')}${stagingParked.map((st) => { const p = priestById(st.record_id); return `<li>Directory verification — ${esc(p ? p.name : st.name || 'a priest')} (${esc(st.decision)}) <form action="/owner/staging-decision/${st.id}" method="post" class="inline-form"><input type="hidden" name="mode" value="unpark"><button type="submit">${st.decision === 'not_found' && !/human_review/.test(String(st.flags || '')) ? 'Move to not-found list' : 'Unpark'}</button></form> <form action="/owner/staging-decision/${st.id}" method="post" class="inline-form"><input type="hidden" name="mode" value="reject"><button type="submit">Reject and close</button></form></li>`; }).join('')}</ul>${stagingParkedTotal > stagingParked.length ? `<p class="small">Parked directory-verification items: showing first ${stagingParked.length} of ${stagingParkedTotal}. Closing or unparking brings the next ones up.</p>` : ''}` : '<p>Nothing parked.</p>';
  // Bare not_found staging: no evidence, no decision card, but a
  // visible list with per-row and bulk close (Dec 18, 2026).
  const stagingNotFoundHtml = stagingNotFoundTotal ? `<details class="owner-collapse"><summary>Directory bookkeeping, no action needed (${stagingNotFoundTotal})</summary>
    <p class="small">Machine records from directory sweeps that found no listing. They claim nothing about the priest and need no decision from you. Bulk close is optional housekeeping; undo in Activity brings them back.</p>
    <form action="/owner/staging-close-not-found" method="post" class="inline-form"><button type="submit">Close all ${stagingNotFoundTotal} not-found items</button></form>
    <ul>${stagingNotFound.map((st) => { const p = priestById(st.record_id); return `<li>${esc(p ? p.name : st.name || 'a priest')}${st.source_title ? ` — not in ${esc(st.source_title)}` : ''} <form action="/owner/staging-decision/${st.id}" method="post" class="inline-form"><input type="hidden" name="mode" value="reject"><button type="submit">Reject and close</button></form></li>`; }).join('')}</ul>
    ${stagingNotFoundTotal > stagingNotFound.length ? `<p class="small">Showing first ${stagingNotFound.length} of ${stagingNotFoundTotal}.</p>` : ''}</details>` : '';
  // Done recently: settled corrections + owner actions with Undo.
  const settledLines = [];
  const settledSeen = new Set();
  for (const sc of settledCorrections) {
    const wording = sc.action === 'correction_applied' || sc.action === 'correction_applied_owner' ? 'applied by you' : (sc.detail === 'owner' ? 'closed by you without a change' : 'resolved by the checker');
    const line = `<li>${fmtShort(sc.settled_at)}: ${esc(sc.priest_name)} — correction ${wording}.</li>`;
    if (!settledSeen.has(line)) { settledSeen.add(line); settledLines.push(line); }
  }
  const ownerLogHtml = ownerActionsLog.length ? `<ul>${ownerActionsLog.map((l) => `<li>${fmtShort(l.created_at)}: ${esc(l.summary)}${l.undone_at ? ' (undone)' : ` <form action="/owner/action-undo/${l.id}" method="post" class="inline-form"><button type="submit" aria-label="Undo: ${esc(l.summary)}">Undo</button></form>`}</li>`).join('')}</ul>` : '<p>No owner actions recorded yet.</p>';

  const avRows = avLog.map((l) => {
    const ev = l.evidence || {};
    const note = ev.notes && ev.notes.length ? ` <span class="small">${esc(ev.notes[ev.notes.length - 1])}</span>` : '';
    const src = ev.confirming && ev.confirming.url ? ` <a href="${esc(safeHttpUrl(ev.confirming.url) || '#')}" target="_blank" rel="noopener">evidence</a>` : '';
    const rec = (l.applied && l.applied.recovery) || null;
    const recNote = rec && rec.note ? ` <span class="small">${esc(rec.note)}</span>` : '';
    const state = l.undone_at ? ' (undone)'
      : l.status === 'applied' ? ' (applied)'
      : l.status === 'recovered' ? ' (applied, recovered after an interrupted apply)'
      : l.status === 'rolled_back' ? ' (interrupted apply rolled back)'
      : l.status === 'needs_owner' ? ' (interrupted apply, needs your ruling above)'
      : l.status === 'applying' ? ' (apply interrupted, recovery pending)'
      : l.status === 'failed' ? ' (failed)' : '';
    const undoBtn = (l.status === 'applied' || l.status === 'recovered') && !l.undone_at ? ` ${act('auto-verify/undo', l.id, null, `Undo change for ${l.priest_name || 'this priest'}`)}Undo</button></form>` : '';
    const byOwner = l.process === autoVerify.OWNER_PROCESS ? ' <span class="small">(applied by you)</span>' : '';
    return `<li>${esc(new Date(l.created_at).toISOString().slice(0, 16).replace('T', ' '))} ${esc(l.kind)}: ${esc(l.priest_name || '')} &mdash; <strong>${esc(l.classification)}</strong>${state}${byOwner}${note}${recNote}${src}${undoBtn}</li>`;
  }).join('') || '<li>No auto-verification activity yet.</li>';
  const RV_LABELS = { verified: 'CONFIRMED', contradicted: 'STALE-CONFLICT', unresolved: 'UNRESOLVED' };
  const rvOutcomeLine = rvStatus.cycleStart
    ? `Checked ${rvStatus.checked} of ${rvStatus.total} re-verification cycle assignments this cycle. Outcomes: confirmed ${rvStatus.byOutcome.verified || 0}, stale-conflict ${rvStatus.byOutcome.contradicted || 0}, unresolved ${rvStatus.byOutcome.unresolved || 0}.${rvStatus.oldestUnchecked ? ` Oldest unchecked verification date: ${rvStatus.oldestUnchecked}.` : ' Cycle complete.'}`
    : 'No sweep cycle has started yet. The first run starts one.';
  const rvRecentRows = (rvStatus.recent || []).slice(0, 5).map((l) => {
    const ev = l.evidence || {};
    const note = ev.notes && ev.notes.length ? ` <span class="small">${esc(ev.notes[ev.notes.length - 1])}</span>` : '';
    const src = ev.confirming && ev.confirming.url ? ` <a href="${esc(safeHttpUrl(ev.confirming.url) || '#')}" target="_blank" rel="noopener">evidence</a>` : '';
    const state = l.undone_at ? ' (undone)' : (l.status === 'applied' ? ' (verification date refreshed)' : '');
    const undoBtn = l.status === 'applied' && !l.undone_at ? ` ${act('auto-verify/undo', l.id, null, `Undo change for ${(priestById(l.priest_id) || {}).name || 'this priest'}`)}Undo</button></form>` : '';
    return `<li>${esc(new Date(l.created_at).toISOString().slice(0, 16).replace('T', ' '))} ${priestLine(priestById(l.priest_id))} &mdash; <strong>${esc(RV_LABELS[l.classification] || l.classification)}</strong>${state}${note}${src}${undoBtn}</li>`;
  }).join('') || '<li>No re-verification checks yet this cycle.</li>';

  // Urgent/waiting split uses the same live blocked screen as the
  // cards, not only the flag stored at submission.
  const needsNowCount = unparked(allReviews.filter((r) => reviewBlocked(r)), 'review') + allLegal.filter((r) => { const d = decisions.get(`legal:${r.id}`); return !(d && ['parked','hold','action-taken','closed'].includes(d.decision)); }).length + unparked(allReports, 'report');
  const waitingCount = unparked(allReviews.filter((r) => !reviewBlocked(r)), 'review') + unparked(allPriests, 'add') + unparked(allCorrections, 'correction');
  const recoveryOpenCount = allRecovery.filter((r) => { const d = decisions.get(`recovery:${r.id}`); return !(d && ['parked', 'closed'].includes(d.decision)); }).length;
  // Open lengths, not rendered cards: cards cap at 5/5/20, so a
  // card count understated Needs you. Bare not-found staging is
  // closable work in Action required, so it counts too.
  // Bare not_found staging rows (19k+) are machine bookkeeping from
  // directory sweeps, not owner decisions: never count them as
  // needing attention. They stay collapsed below with bulk close.
  const decisionCount = clusterOpen.length + variantOpen.length + recoveryOpenCount
    + rvFlaggedOpen.length + stagingPendingTotal;
  const cappedSubqueues = clusterCapped || duplicateCapped || rvCapped;
  const waitingCapped = pendingReviews.length < unparked(allReviews, 'review') || pendingPriests.length < unparked(allPriests, 'add')
    || pendingReports.length < unparked(allReports, 'report') || pendingCorrections.length < unparked(allCorrections, 'correction')
    || avNeedsOwner.length < recoveryOpenCount;
  const needCount = needsNowCount + waitingCount + decisionCount;
  const s = (n) => (n === 1 ? '' : 's');
  const blockedCount = legalPacket && legalPacket.decision === 'keep-unpublished' ? 0 : 1;
  const overviewState = needsNowCount > 0 ? 'attention'
    : (needCount > 0 || cappedSubqueues ? 'decisions' : 'clear');
  const overviewTitle = overviewState === 'attention' ? 'Attention required' : overviewState === 'decisions' ? 'Decisions pending' : 'All clear';
  // True queue size: staging cards render only the first 250, so the
  // card count understates the staging backlog. Show both numbers.
  const stagingNote = stagingPendingTotal > stagingPending.length
    ? ` Directory verification queue: ${stagingPendingTotal} total, showing first ${stagingPending.length}.`
    : '';
  const stayingNote = `${parkedTotal ? ` ${parkedTotal} parked item${s(parkedTotal)} stay${parkedTotal === 1 ? 's' : ''} labelled in Parked below.` : ''}${blockedCount ? ' The owner/legal packet stays blocked below.' : ''}`;
  const overviewLine = overviewState === 'clear'
    ? `RateMyFather needs nothing from you right now.${stayingNote}`
    : needCount === 0
      ? `No open items in the capped decision lists shown, but more may sit beyond the caps. Closing items brings the next ones up.${stayingNote}`
      : `${cappedSubqueues ? 'At least ' : ''}${needCount} item${s(needCount)} need${needCount === 1 ? 's' : ''} you. Start with Action required below.${stagingNote}${cappedSubqueues ? ' Cluster, duplicate, and re-verification subqueues show a capped set, so more may follow.' : ''}${waitingCapped ? ' Each waiting queue shows its first items; closing items brings the next ones up.' : ''}${stayingNote}`;
  const lastActivity = ownerActionsLog[0] ? `${fmtShort(ownerActionsLog[0].created_at)}: ${esc(ownerActionsLog[0].summary)}` : 'No owner actions recorded yet.';
  const actionGroup = (title, html) => html ? `<h3 class="od-group-title">${title}</h3>${html}` : '';
  const actionHtml = actionGroup('Legal, reports, and flagged reviews', abuseRows + legalCards + reportCards)
    + actionGroup('Corrections, adds, and reviews waiting on you', corrCards + priestCards + reviewRows)
    + actionGroup('Decisions only you can make', clusterCards + duplicateCards + recoveryCards + rvFlaggedCards)
    + actionGroup(`Directory verification staging (${stagingPendingTotal} total${stagingPendingTotal > stagingPending.length ? `, showing first ${stagingPending.length}` : ''})`, stagingCards);
  res.send(page('Owner dashboard', `<div class="od">
    <div class="od-head"><h1>Owner dashboard</h1>
    <form action="/owner/logout" method="post" class="inline-form"><button type="submit" class="od-signout">Sign out</button></form></div>
    ${ownerBanner(req)}
    ${dioceseDatalist}
    <section class="od-overview od-${overviewState}" aria-label="Owner overview">
      <div class="od-overview-main"><p class="od-eyebrow">Owner overview</p>
      <h2>${overviewTitle}</h2><p>${overviewLine}</p></div>
      <dl class="od-stats">
        <div><dt>Needs you</dt><dd>${needCount}</dd></div>
        <div><dt>Urgent</dt><dd>${needsNowCount}</dd></div>
        <div><dt>Checker</dt><dd class="od-stat-text">${checkerLabel}${avPaused ? ' · Paused' : ''}</dd></div>
        <div><dt>Blocked</dt><dd>${blockedCount}</dd></div>
      </dl>
      <p class="od-last">Latest activity: ${lastActivity}</p>
    </section>
    <section aria-label="Action required"><h2 class="od-section-title">Action required</h2>
    ${actionHtml || (cappedSubqueues ? '<p class="od-empty">No decision cards are showing. Closable items below still need you.</p>' : '<p class="od-empty">Nothing requires your decision. New items will appear here, prioritized.</p>')}
    ${stagingNotFoundHtml}
    </section>
    <section aria-label="Site configuration"><h2 class="od-section-title">Site configuration</h2>
    ${configCards}
    </section>
    <section aria-label="Administrative workflows"><h2 class="od-section-title">Administrative workflows</h2>
    ${workflowCards}
    </section>
    <section aria-label="Activity and history"><h2 class="od-section-title">Activity and history</h2>
    <details class="owner-collapse"><summary>Parked (${parkedTotal})</summary>${parkedHtml}</details>
    <details class="owner-collapse"><summary>Recent activity</summary>
    ${settledLines.length ? `<ul>${settledLines.join('')}</ul>` : ''}
    <h3>Your actions (undoable)</h3>${ownerLogHtml}
    <p class="small"><a href="/owner/audit">Full moderation audit</a></p></details>
    <details class="owner-collapse"><summary>Site tools</summary>
    <p><a href="/owner/audit">Moderation audit</a> &middot; <a href="/owner/integrity">Directory integrity</a> &middot; <a href="/owner/data-quality">Data-quality queue</a></p>
    <h3>Automatic checker</h3>
    <p class="small">Mode: <strong>${esc(avModeNow)}</strong>. ${avPaused ? '<strong>Paused</strong> by the owner toggle.' : 'Not paused.'}</p>
    <form action="/owner/auto-verify/run" method="post" class="inline-form"><button type="submit">Run checker now${avModeNow === 'apply' ? ' (applies verified)' : ' (research only)'}</button></form>
    <form action="/owner/auto-verify/toggle" method="post" class="inline-form"><button type="submit">${avPaused ? 'Resume checker' : 'Pause checker'}</button></form>
    <form action="/owner/auto-verify/recover" method="post" class="inline-form"><button type="submit">Recover interrupted applies</button></form>
    <ul>${avRows}</ul>
    <h3>Re-verification cadence</h3>
    <p class="small">Mode: <strong>${esc(rvStatus.mode)}</strong>. ${esc(rvOutcomeLine)}</p>
    <form action="/owner/reverify/run" method="post" class="inline-form"><button type="submit">Run re-verification now (${esc(rvStatus.mode)} mode)</button></form>
    <form action="/owner/reverify/toggle" method="post" class="inline-form"><button type="submit">${rvStatus.paused ? 'Resume re-verification' : 'Pause re-verification'}</button></form>
    <form action="/owner/reverify/mode" method="post" class="inline-form"><button type="submit">Switch to ${rvStatus.mode === 'apply' ? 'research' : 'apply'} mode</button></form>
    <form action="/owner/reverify/seasonal" method="post" class="inline-form"><button type="submit">${rvStatus.seasonal ? 'Turn off seasonal auto-run' : 'Turn on seasonal auto-run'}</button></form>
    <form action="/owner/reverify/new-cycle" method="post" class="inline-form"><button type="submit">Start new cycle (open cards stay)</button></form>
    <h4>Recent checks this cycle</h4>
    <ul>${rvRecentRows}</ul>
    </details>
    </section>
    </div>`));
});
app.get('/owner/audit', requireOwner, async (req, res) => {
  const rows = (await pool.query(`SELECT * FROM moderation_audit ORDER BY created_at DESC LIMIT 200`)).rows;
  const list = rows.map((r) => `<li>${esc(r.created_at.toISOString())} ${esc(r.action)} ${esc(r.target_type)} ${esc(r.target_id == null ? '' : String(r.target_id))} ${esc(r.detail || '')}</li>`).join('') || '<li>No audit entries yet.</li>';
  let actionList = '<li>No owner actions recorded yet.</li>';
  try {
    const actions = (await pool.query(`SELECT * FROM owner_action_log ORDER BY created_at DESC LIMIT 50`)).rows;
    if (actions.length) actionList = actions.map((l) => `<li>${esc(l.created_at.toISOString())} ${esc(l.summary)}${l.undone_at ? ' (undone)' : ` <form action="/owner/action-undo/${l.id}" method="post" class="inline-form"><button type="submit">Undo</button></form>`}</li>`).join('');
  } catch (e) { /* table arrives with migration 022 */ }
  res.send(page('Moderation audit', `<h1>Moderation audit</h1><p>Includes auto-approved reviews.</p><h2>Your actions (undoable)</h2><ul>${actionList}</ul><h2>Audit rows</h2><ul>${list}</ul><p><a href="/owner">Back to queue</a></p>`));
});
// Directory integrity (initiative Part 4, Dec 1, 2026): the owner's
// standing view of data quality, every figure computed live from the
// database at render time so it cannot drift. The deep battery —
// cross-surface rating agreement, pagination walks, the JS/SQL
// classification mirror, the historical-case fixtures — is
// scripts/integrity-check.js (read-only); this page shows its last
// recorded run when one exists on the server, plus the aggregate
// checks that are cheap enough to run on every view. Nothing here
// writes, merges, or deletes.
app.get('/owner/integrity', requireOwner, async (req, res) => {
  const fig = (await pool.query(`SELECT
    COUNT(*)::int AS total,
    COUNT(*) FILTER (WHERE ${ACTIVE_WHERE})::int AS browse_visible,
    COUNT(*) FILTER (WHERE verification_status='verified' AND verification_source IS NOT NULL AND btrim(verification_source) <> '')::int AS verified,
    COUNT(*) FILTER (WHERE verification_status='verified' AND (verification_source IS NULL OR btrim(verification_source) = ''))::int AS verified_no_source,
    COUNT(*) FILTER (WHERE COALESCE(life_status,'') NOT IN ('active',''))::int AS historical,
    COUNT(*) FILTER (WHERE verification_status IS DISTINCT FROM 'verified')::int AS unverified
    FROM priests WHERE status='approved'`)).rows[0];
  const rev = (await pool.query(`SELECT COUNT(*)::int AS published, COUNT(DISTINCT priest_id)::int AS rated FROM reviews WHERE status='approved'`)).rows[0];
  // Population cells over every approved record (owner view, so
  // removed rows stay visible inside the historical cell).
  const popRows = (await pool.query(
    `SELECT life_status, state, parish, assignment_location_type, user_added, status, ${verifiedCurrentSqlFor('')} AS vc
     FROM priests WHERE status='approved'`)).rows;
  const pop = populationCells(popRows);
  const territoryCount = popRows.filter((x) => x.vc && isParishCoverageRow(x)
    && ['PR', 'GU', 'VI', 'AS', 'MP'].includes(String(x.state || '').trim().toUpperCase())).length;
  const dup = (await pool.query(`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM priests WHERE status='approved' GROUP BY name, city, parish HAVING COUNT(*)>1) t`)).rows[0].n;
  const guarded = (await pool.query(`SELECT COUNT(*)::int AS n FROM priests WHERE status='approved' AND parish='Retired' AND verification_status='verified' AND life_status='active'`)).rows[0].n;
  const orphans = (await pool.query(`SELECT COUNT(*)::int AS n FROM reviews r LEFT JOIN priests p ON p.id=r.priest_id WHERE p.id IS NULL`)).rows[0].n;
  const stacked = (await pool.query(`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM reviews WHERE status <> 'rejected' GROUP BY priest_id, source_token_hash HAVING COUNT(*)>1) t`)).rows[0].n;
  let lastRun = '<p class="small">No full battery run is recorded on this server yet. The battery is scripts/integrity-check.js in the repo; run it read-only and it writes scripts/integrity-last-run.json.</p>';
  try {
    const run = JSON.parse(fs.readFileSync(path.join(__dirname, 'scripts', 'integrity-last-run.json'), 'utf8'));
    lastRun = `<p class="small">Last full battery run: ${esc(run.at)} &mdash; findings by severity: ${esc(JSON.stringify(run.counts))}. The battery never merges, deletes, or repairs; it reports, and a human decides.</p>`;
  } catch (e) { /* no run recorded on this server */ }
  const figRow = (label, n, note) => `<tr><td>${label}</td><td><strong>${Number(n).toLocaleString()}</strong></td><td class="small">${note}</td></tr>`;
  res.send(page('Directory integrity', `<h1>Directory integrity</h1>
    <p><a href="/owner">Back to queue</a> &middot; <a href="/owner/data-quality">Data-quality queue</a></p>
    <h2>The directory, live</h2>
    <p class="small">The first ${pop.cells.length} rows partition every approved record and sum to ${pop.sum.toLocaleString()}. The context rows after them overlap and are never the headline.</p>
    <table>
    ${pop.cells.map((c, i) => figRow(c.label, c.count, i === 0
      ? `${(100 * c.count / US_PARISH_DENOMINATOR.count).toFixed(1)}% of ${US_PARISH_DENOMINATOR.label}; including ${territoryCount.toLocaleString()} in US territories; records, not persons`
      : c.definition)).join('')}
    ${figRow('All approved records (context)', fig.total, 'including historical and removed records; the cells above sum to this')}
    ${figRow('Browse-visible (context)', fig.browse_visible, 'verified plus unchecked listings; the secondary browse population, not the headline')}
    ${figRow('Ever marked verified, stored source (context)', fig.verified, 'verification_status = verified and a source on record; not necessarily current')}
    ${figRow('Ever marked verified, no stored source (context)', fig.verified_no_source, 'verified, but the evidence text lives elsewhere or was never stored; not necessarily current')}
    ${figRow('Historical / resolved (context)', fig.historical, 'a life status other than active or blank (retired, deceased, moved, and the rest)')}
    ${figRow('Not marked verified (context)', fig.unverified, 'verification_status is not verified')}
    ${figRow('Rated priests', rev.rated, 'priests with at least one approved review')}
    ${figRow('Published reviews', rev.published, 'approved reviews, sitewide')}
    </table>
    <h2>Standing findings, live</h2>
    <table>
    ${figRow('Suspected duplicate groups', dup, 'exact name + city + parish groups; individually resolved — most are different men, never merge on this alone')}
    ${figRow('Needs correction (guarded)', guarded, 'parish recorded as "Retired" with a verified active status; current-assignment claims are suppressed for these until you rule')}
    ${figRow('Orphan reviews', orphans, 'reviews pointing at a priest who does not exist; must always be 0')}
    ${figRow('Stacked-review pairs', stacked, 'one source holding more than one live review of the same priest; must always be 0')}
    </table>
    <p>Act on these in the <a href="/owner/data-quality">data-quality queue</a> (edit and apply, merge, do not merge, defer, dismiss) or on the <a href="/owner">owner page</a> decision cards.</p>
    <h2>Full battery</h2>
    ${lastRun}`));
});

// Data-quality queue (Dec 6, 2026): the audit's misleading-risk score
// (audit-2026-12-06-data-integrity.md §5) as a living owner-only queue.
// The score is an internal triage tool only: it is computed live from
// priests/reviews/verification_facts on every view, it is never shown
// on any public page, it is never presented as verified status, and it
// never alters public rendering. Components, unchanged from the design:
// rated by visitors +25, assignment not verified-current +20,
// non-workplace listing +20, exact-duplicate group member +15, no city
// +10, ordained before 1965 +10. Population: browse-visible only
// (ACTIVE_WHERE_P). The K test is listingKindSql, the server's own
// classification mirror, so the queue can never drift from how the
// site itself classifies a listing. Dismissals live in
// data_quality_dismissals (migration 019) and only hide a row from
// this queue; restoring is one click.
const DQ_COMPONENTS = [
  ['has_r', 'R', 'Rated by visitors', 25],
  ['has_v', 'V', 'Assignment not verified current', 20],
  ['has_k', 'K', 'Non-workplace listing', 20],
  ['has_d', 'D', 'Exact-duplicate group', 15],
  ['has_c', 'C', 'No city on record', 10],
  ['has_a', 'A', 'Ordained before 1965', 10],
];
function dqScoredSql() {
  // A duplicate pair the owner ruled do-not-merge stops carrying
  // the D flag (Dec 18, 2026): pressing Do not merge must visibly
  // change the row, not leave it sitting at the same score.
  const unruledDup = `EXISTS (SELECT 1 FROM priests q WHERE q.status='approved' AND q.id <> p.id
      AND q.name = p.name AND q.city IS NOT DISTINCT FROM p.city AND q.parish IS NOT DISTINCT FROM p.parish
      AND NOT EXISTS (SELECT 1 FROM owner_decisions d
        WHERE d.key = 'duplicate:' || LEAST(p.id, q.id)::text || ':' || GREATEST(p.id, q.id)::text
          AND d.value->>'decision' = 'not-merge'))`;
  return `WITH kind AS (
      SELECT id, ${listingKindSql('parish')} AS kind FROM priests WHERE status='approved'
    ),
    dup AS (
      SELECT name, city, parish FROM priests WHERE status='approved'
      GROUP BY name, city, parish HAVING COUNT(*)>1
    ),
    scored AS (
      SELECT p.id, p.name, p.parish, p.city, p.state, p.diocese_code, p.ordination_year, p.verified_at, p.verification_status, p.life_status, k.kind,
        (CASE WHEN EXISTS (SELECT 1 FROM reviews r WHERE r.priest_id = p.id AND r.status='approved') THEN 25 ELSE 0 END
         + CASE WHEN NOT ${VERIFIED_CURRENT_SQL_P} THEN 20 ELSE 0 END
         + CASE WHEN p.assignment_location_type IS NULL AND k.kind NOT IN ('parish','chaplaincy','education','healthcare') THEN 20 ELSE 0 END
         + CASE WHEN ${unruledDup} THEN 15 ELSE 0 END
         + CASE WHEN p.city IS NULL OR btrim(p.city) = '' THEN 10 ELSE 0 END
         + CASE WHEN p.ordination_year < 1965 THEN 10 ELSE 0 END) AS score,
        EXISTS (SELECT 1 FROM reviews r WHERE r.priest_id = p.id AND r.status='approved') AS has_r,
        (NOT ${VERIFIED_CURRENT_SQL_P}) AS has_v,
        (p.assignment_location_type IS NULL AND k.kind NOT IN ('parish','chaplaincy','education','healthcare')) AS has_k,
        ${unruledDup} AS has_d,
        (p.city IS NULL OR btrim(p.city) = '') AS has_c,
        (p.ordination_year < 1965) AS has_a,
        (SELECT COUNT(*)::int FROM reviews r WHERE r.priest_id = p.id AND r.status='approved') AS review_count,
        (SELECT array_agg(q.id ORDER BY q.id) FROM priests q WHERE q.status='approved' AND q.id <> p.id AND q.name = p.name AND q.city IS NOT DISTINCT FROM p.city AND q.parish IS NOT DISTINCT FROM p.parish
          AND NOT EXISTS (SELECT 1 FROM owner_decisions d
            WHERE d.key = 'duplicate:' || LEAST(p.id, q.id)::text || ':' || GREATEST(p.id, q.id)::text
              AND d.value->>'decision' = 'not-merge')) AS dup_ids
      FROM priests p
      JOIN kind k ON k.id = p.id
      LEFT JOIN dup d ON d.name = p.name AND d.city IS NOT DISTINCT FROM p.city AND d.parish IS NOT DISTINCT FROM p.parish
      WHERE p.status='approved' AND ${ACTIVE_WHERE_P}
    )`;
}
app.get('/owner/data-quality', requireOwner, async (req, res) => {
  const minRaw = parseInt(req.query.min, 10);
  const min = minRaw === 0 || minRaw === 60 ? minRaw : 50;
  const showDismissed = req.query.show === 'dismissed';
  const pageReq = parseInt(req.query.page, 10);
  const pageNum = Number.isFinite(pageReq) && pageReq > 0 ? pageReq : 1;
  const PAGE = 50;
  const base = dqScoredSql();
  const sum = (await pool.query(`${base} SELECT
    COUNT(*) FILTER (WHERE score > 0)::int AS queued,
    COUNT(*) FILTER (WHERE score >= 50)::int AS at_50,
    COUNT(*) FILTER (WHERE score >= 60)::int AS at_60,
    COUNT(*) FILTER (WHERE score > 0 AND has_r)::int AS c_r,
    COUNT(*) FILTER (WHERE score > 0 AND has_v)::int AS c_v,
    COUNT(*) FILTER (WHERE score > 0 AND has_k)::int AS c_k,
    COUNT(*) FILTER (WHERE score > 0 AND has_d)::int AS c_d,
    COUNT(*) FILTER (WHERE score > 0 AND has_c)::int AS c_c,
    COUNT(*) FILTER (WHERE score > 0 AND has_a)::int AS c_a,
    COUNT(*) FILTER (WHERE score >= $1 AND score > 0)::int AS filtered
    FROM scored s LEFT JOIN data_quality_dismissals dd ON dd.priest_id = s.id
    WHERE dd.priest_id IS NULL`, [min])).rows[0];
  const dismissedCount = (await pool.query(`SELECT COUNT(*)::int AS n FROM data_quality_dismissals`)).rows[0].n;
  const top = (await pool.query(`${base} SELECT id, name, score, review_count FROM scored s
    LEFT JOIN data_quality_dismissals dd ON dd.priest_id = s.id
    WHERE s.score > 0 AND dd.priest_id IS NULL
    ORDER BY s.score DESC, s.review_count DESC, s.id ASC LIMIT 1`)).rows[0];
  const here = `/owner/data-quality?min=${min}${showDismissed ? '&show=dismissed' : ''}&page=${pageNum}`;
  const reasonLine = (r) => DQ_COMPONENTS.filter(([f]) => r[f]).map(([, code, label, pts]) => `${code}: ${label} (+${pts})`).join(' &middot; ');
  const listingLine = (r) => {
    const place = [r.parish, r.city, r.state].filter((x) => x && String(x).trim()).join(', ') || 'No listing on record';
    return `${esc(place)}${r.diocese_code ? ` &mdash; ${esc(dioceseOfficialName(r.diocese_code))} (${esc(r.diocese_code)})` : ''} &middot; ${KIND_LABELS[r.kind] || esc(r.kind)} &middot; ordained ${r.ordination_year || 'year unknown'} &middot; ${r.review_count === 0 ? 'no approved reviews' : `${r.review_count} approved review${r.review_count === 1 ? '' : 's'}`}`;
  };
  let body = '';
  if (showDismissed) {
    const total = dismissedCount;
    const pages = Math.max(1, Math.ceil(total / PAGE));
    const rows = (await pool.query(`${base} SELECT dd.priest_id, dd.note, dd.dismissed_at, s.id, s.name, s.score, s.parish, s.city, s.state, s.diocese_code, s.ordination_year, s.kind, s.review_count
      FROM data_quality_dismissals dd LEFT JOIN scored s ON s.id = dd.priest_id
      ORDER BY dd.dismissed_at DESC, dd.priest_id ASC LIMIT $1 OFFSET $2`, [PAGE, (pageNum - 1) * PAGE])).rows;
    const rowHtml = rows.map((r) => {
      const name = r.name ? `<a href="/priest/${r.id}">${esc(r.name)}</a>` : `Priest ${r.priest_id} (no longer in the browse population)`;
      const score = r.score == null ? 'n/a' : String(r.score);
      return `<li><strong>${name}</strong> &mdash; score ${score}${r.note ? `: ${esc(r.note)}` : ''} <span class="small">(dismissed ${esc(new Date(r.dismissed_at).toISOString().slice(0, 10))})</span>
        <form action="/owner/data-quality/restore/${r.priest_id}" method="post" class="inline-form"><input type="hidden" name="return_to" value="${esc(here)}"><button type="submit" aria-label="Restore ${esc(r.name || 'this priest')} to the data-quality queue">Restore to queue</button></form></li>`;
    }).join('') || '<li>Nothing dismissed.</li>';
    const nav = `${pageNum > 1 ? `<a href="/owner/data-quality?min=${min}&show=dismissed&page=${pageNum - 1}">&larr; Previous</a>` : ''} ${pageNum < pages ? `<a href="/owner/data-quality?min=${min}&show=dismissed&page=${pageNum + 1}">Next &rarr;</a>` : ''}`;
    body = `<h2>Dismissed (${total})</h2><p class="small">Dismissed records leave the queue with your note. Restoring puts the record back at its live score.</p><ul>${rowHtml}</ul><p>${nav}</p>`;
  } else {
    const total = sum.filtered;
    const pages = Math.max(1, Math.ceil(total / PAGE));
    const rows = (await pool.query(`${base} SELECT s.* FROM scored s
      LEFT JOIN data_quality_dismissals dd ON dd.priest_id = s.id
      WHERE s.score >= $1 AND s.score > 0 AND dd.priest_id IS NULL
      ORDER BY s.score DESC, s.review_count DESC, s.id ASC LIMIT $2 OFFSET $3`, [min, PAGE, (pageNum - 1) * PAGE])).rows;
    // Duplicate-group members used to render as bare "#id" links.
    // Resolve them in one lookup so every member is readable, with
    // its own listing, so the owner can compare without leaving
    // the page.
    const dupIds = [...new Set(rows.flatMap((r) => r.dup_ids || []))];
    const dupMap = new Map();
    if (dupIds.length) {
      const { rows: dn } = await pool.query(`SELECT id, name, parish, city, state FROM priests WHERE id = ANY($1)`, [dupIds]);
      dn.forEach((x) => dupMap.set(Number(x.id), x));
    }
    // Inline evidence for the rated rows on this page: the two most
    // recent approved reviews each, so the owner can judge the
    // rating without opening the profile.
    const dqIds = rows.map((r) => r.id);
    const dqReviews = new Map();
    if (dqIds.length) {
      const { rows: dqr } = await pool.query(
        `SELECT priest_id, pace, homily, likability, body, created_at FROM reviews WHERE priest_id = ANY($1) AND status='approved' ORDER BY created_at DESC`, [dqIds]);
      dqr.forEach((rv) => {
        const list = dqReviews.get(Number(rv.priest_id)) || [];
        if (list.length < 2) list.push(rv);
        dqReviews.set(Number(rv.priest_id), list);
      });
    }
    const rowHtml = rows.map((r) => {
      const dups = (r.dup_ids && r.dup_ids.length)
        ? ` <span class="small">Duplicate group: ${r.dup_ids.map((id) => {
          const m = dupMap.get(Number(id));
          return m ? `<a href="/priest/${id}">${esc(m.name)}</a> (${esc([m.parish, m.city, m.state].filter(Boolean).join(', ') || 'no listing')})` : `<a href="/priest/${id}">#${id}</a>`;
        }).join(', ')}</span>` : '';
      const ev = [];
      if (r.has_r) {
        const rvs = dqReviews.get(Number(r.id)) || [];
        ev.push(rvs.length
          ? `Rated: ${rvs.map((x) => `${x.pace}/${x.homily}/${x.likability}${x.body ? ` “${esc(x.body.slice(0, 120))}${x.body.length > 120 ? '…' : ''}”` : ' (star-only)'} (${esc(new Date(x.created_at).toISOString().slice(0, 10))})`).join('; ')}${r.review_count > rvs.length ? ` — and ${r.review_count - rvs.length} more` : ''}`
          : 'Rated, but no approved review text was found.');
      }
      if (r.has_v) ev.push(`Last verified: ${r.verified_at ? esc(new Date(r.verified_at).toISOString().slice(0, 10)) : 'never'}${r.verification_status ? ` (${esc(r.verification_status)})` : ''}.`);
      const evLine = ev.length ? `<br><span class="small dq-evidence">${ev.join('<br>')}</span>` : '';
      return `<li><strong>${r.score}</strong> &mdash; <a href="/priest/${r.id}">${esc(r.name)}</a> (${listingLine(r)})<br>
        <span class="small">${reasonLine(r)}</span>${dups}${evLine}<br>
        <details class="owner-more"><summary>Edit and apply</summary>
        <form action="/owner/priest-edit/${r.id}" method="post"><input type="hidden" name="return_to" value="${esc(here)}">
        <div class="owner-edit">
        <label>Name <input type="text" name="name" value="${esc(r.name)}" maxlength="200"></label>
        <label>Parish / listing <input type="text" name="parish" value="${esc(r.parish || '')}" maxlength="300"></label>
        <label>City <input type="text" name="city" value="${esc(r.city || '')}" maxlength="120"></label>
        <label>State <input type="text" name="state" value="${esc(r.state || '')}" maxlength="40" size="8"></label>
        <label>Diocese code <input type="text" name="diocese_code" value="${esc(r.diocese_code || '')}" maxlength="10" size="6"></label>
        <label>Role <input type="text" name="role" maxlength="120" placeholder="e.g. Pastor"></label>
        <label>Life status <select name="life_status">${[['','Unknown (not recorded)'],['active','Active'],['retired','Retired'],['deceased','Deceased'],['moved','Moved'],['moved_out','Moved out'],['on_leave','On leave'],['suspended','Suspended'],['removed','Removed / opted out (not published)'],['laicized','Laicized'],['bishop','Bishop']].map(([v,l]) => `<option value="${v}"${(r.life_status || '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        </div>
        <button type="submit" class="owner-apply-btn">Apply edit as owner approved (row stays unless score drops)</button>
        </form></details>
        ${(r.dup_ids || []).map((id) => { const m = dupMap.get(Number(id)); return m ? `<form action="/owner/duplicate-decision" method="post" class="inline-form"><input type="hidden" name="return_to" value="${esc(here)}"><input type="hidden" name="a_id" value="${r.id}"><input type="hidden" name="b_id" value="${id}"><input type="hidden" name="mode" value="merge"><input type="hidden" name="survivor_id" value="${r.id}"><button type="submit">Merge ${esc(m.name)} into this profile</button></form> <form action="/owner/duplicate-decision" method="post" class="inline-form"><input type="hidden" name="return_to" value="${esc(here)}"><input type="hidden" name="a_id" value="${r.id}"><input type="hidden" name="b_id" value="${id}"><input type="hidden" name="mode" value="not-merge"><button type="submit">Do not merge with ${esc(m.name)}</button></form>` : ''; }).join(' ')}
        <span class="small"><strong>Permanent fix:</strong></span>
        <form action="/owner/priest-ruling/${r.id}" method="post" class="inline-form"><input type="hidden" name="return_to" value="${esc(here)}"><input type="hidden" name="mode" value="deceased"><input type="date" name="death_date" aria-label="Death date for ${esc(r.name)} (optional)"> <button type="submit" aria-label="Mark ${esc(r.name)} deceased">Mark deceased</button></form>
        <form action="/owner/priest-ruling/${r.id}" method="post" class="inline-form"><input type="hidden" name="return_to" value="${esc(here)}"><input type="hidden" name="mode" value="retired"><button type="submit" aria-label="Mark ${esc(r.name)} retired">Mark retired</button></form>
        <form action="/owner/priest-ruling/${r.id}" method="post" class="inline-form"><input type="hidden" name="return_to" value="${esc(here)}"><input type="hidden" name="mode" value="remove"><button type="submit" aria-label="Remove profile of ${esc(r.name)}">Remove profile</button></form>
        ${ownerVerifyForm(r.id, r.name, here)}
        <form action="/owner/data-quality/dismiss/${r.id}" method="post" class="inline-form"><input type="hidden" name="return_to" value="${esc(here)}"><label class="sr-only" for="dq-note-${r.id}">Dismiss note for ${esc(r.name)} (optional)</label><input type="text" id="dq-note-${r.id}" name="note" placeholder="Dismiss note (optional)" size="28" maxlength="500"> <button type="submit" aria-label="Dismiss ${esc(r.name)} from the data-quality queue">Dismiss</button></form>
        <form action="/owner/data-quality/dismiss/${r.id}" method="post" class="inline-form"><input type="hidden" name="return_to" value="${esc(here)}"><input type="hidden" name="note" value="Deferred by owner — no decision yet"> <button type="submit" class="owner-defer-btn" aria-label="Defer ${esc(r.name)} in the data-quality queue">Defer — park it, decide later</button></form></li>`;
    }).join('') || '<li>No records at this threshold.</li>';
    const nav = `${pageNum > 1 ? `<a href="/owner/data-quality?min=${min}&page=${pageNum - 1}">&larr; Previous</a>` : ''} ${pageNum < pages ? `<a href="/owner/data-quality?min=${min}&page=${pageNum + 1}">Next &rarr;</a>` : ''}`;
    body = `<h2>Queue &mdash; score ${min}+ (${Number(total).toLocaleString()} records, page ${pageNum} of ${pages})</h2>
      <p class="small">Show: ${min === 50 ? '<strong>50+</strong>' : `<a href="/owner/data-quality?min=50">50+</a>`} &middot; ${min === 60 ? '<strong>60+</strong>' : `<a href="/owner/data-quality?min=60">60+</a>`} &middot; ${min === 0 ? '<strong>all risk flags</strong>' : `<a href="/owner/data-quality?min=0">all risk flags</a>`}</p>
      <p class="small">Dismiss means you have decided this record is fine as it stands (reversible — see Dismissed). Defer parks it with no decision; it stays dismissed with a “deferred” note until you restore it.</p>
      <ol start="${(pageNum - 1) * PAGE + 1}">${rowHtml}</ol><p>${nav}</p>`;
  }
  const topLine = top ? `<a href="/priest/${top.id}">${esc(top.name)}</a> (${top.score})` : 'none';
  res.send(page('Data-quality queue', `<h1>Data-quality queue</h1>
    ${ownerBanner(req)}
    <p><a href="/owner">Back to queue</a> &middot; <a href="/owner/integrity">Directory integrity</a></p>
    <p class="small">Internal triage only. The misleading-risk score is computed live from the directory on every view; it is never shown on any public page, never presented as verified status, and never changes public rendering. Resolve a record by verifying it, correcting it through the correction flow, or dismissing it with a note (reversible).</p>
    <h2>Summary, live</h2>
    <table>
    <tr><td>Queued (any risk flag, not dismissed)</td><td><strong>${Number(sum.queued).toLocaleString()}</strong></td><td class="small">browse-visible records scoring above 0</td></tr>
    <tr><td>At 50+</td><td><strong>${Number(sum.at_50).toLocaleString()}</strong></td><td class="small">the audit&rsquo;s queue floor</td></tr>
    <tr><td>At 60+</td><td><strong>${Number(sum.at_60).toLocaleString()}</strong></td><td class="small">highest-risk tail</td></tr>
    <tr><td>Top record</td><td><strong>${topLine}</strong></td><td class="small">highest score, then most reviews, then lowest id</td></tr>
    <tr><td>Dismissed</td><td><strong>${Number(dismissedCount).toLocaleString()}</strong></td><td class="small"><a href="/owner/data-quality?min=${min}&show=dismissed">view dismissed</a></td></tr>
    </table>
    <h2>By top reason (queued records carrying each flag)</h2>
    <table>
    <tr><td>R &mdash; Rated by visitors (+25)</td><td><strong>${Number(sum.c_r).toLocaleString()}</strong></td></tr>
    <tr><td>V &mdash; Assignment not verified current (+20)</td><td><strong>${Number(sum.c_v).toLocaleString()}</strong></td></tr>
    <tr><td>K &mdash; Non-workplace listing (+20)</td><td><strong>${Number(sum.c_k).toLocaleString()}</strong></td></tr>
    <tr><td>D &mdash; Exact-duplicate group (+15)</td><td><strong>${Number(sum.c_d).toLocaleString()}</strong></td></tr>
    <tr><td>C &mdash; No city on record (+10)</td><td><strong>${Number(sum.c_c).toLocaleString()}</strong></td></tr>
    <tr><td>A &mdash; Ordained before 1965 (+10)</td><td><strong>${Number(sum.c_a).toLocaleString()}</strong></td></tr>
    </table>
    ${body}`));
});

// Every mutation below passes requireOwner BEFORE touching data.
// Data-quality queue dismiss/restore (Dec 6, 2026): dismissing only
// records the owner's decision in data_quality_dismissals (migration
// 019); it changes no priest, parish, or review data, and restoring
// deletes the row. return_to is accepted only as a path inside this
// queue, so a crafted form cannot bounce the owner elsewhere.
app.post('/owner/data-quality/dismiss/:id', ownerCsrf, requireOwner, async (req, res) => {
  const back = String(req.body.return_to || '');
  const target = back.startsWith('/owner/data-quality') && !back.includes('://') ? back : '/owner/data-quality';
  try {
    const priest = (await pool.query('SELECT id FROM priests WHERE id=$1', [req.params.id])).rows[0];
    if (!priest) return res.redirect(ownerResultUrl(target, { ok: false, reason: 'not-found' }));
    const note = String(req.body.note || '').slice(0, 500);
    await pool.query(`INSERT INTO data_quality_dismissals (priest_id, note) VALUES ($1, $2)
      ON CONFLICT (priest_id) DO UPDATE SET note = EXCLUDED.note, dismissed_at = NOW()`, [req.params.id, note]);
    await audit('dq_dismissed', 'priest', Number(req.params.id), note || 'owner');
    res.redirect(ownerResultUrl(target, { ok: true }));
  } catch (e) { console.error('dq dismiss failed', e.message); res.redirect(ownerResultUrl(target, null, true)); }
});
app.post('/owner/data-quality/restore/:id', ownerCsrf, requireOwner, async (req, res) => {
  const back = String(req.body.return_to || '');
  const target = back.startsWith('/owner/data-quality') && !back.includes('://') ? back : '/owner/data-quality';
  try {
    const r = await pool.query(`DELETE FROM data_quality_dismissals WHERE priest_id = $1`, [req.params.id]);
    if (!r.rowCount) return res.redirect(ownerResultUrl(target, { ok: false, reason: 'already-resolved' }));
    await audit('dq_restored', 'priest', Number(req.params.id), 'owner');
    res.redirect(ownerResultUrl(target, { ok: true }));
  } catch (e) { console.error('dq restore failed', e.message); res.redirect(ownerResultUrl(target, null, true)); }
});
// ONE guarded write path for owner actions. Legacy endpoint names
// are aliases into lib/owner-actions.js, never bare UPDATEs, so no
// route can bypass allegation/pending/type guards, backup, or undo.
const ownerQ = (t, p) => pool.query(t, p);
ownerQ.withTransaction = async (fn) => {
  const client = await pool.connect();
  const q = (t, p) => client.query(t, p);
  q._inTransaction = true;
  try {
    await client.query('BEGIN');
    const r = await fn(q);
    if (r && r.ok === false) { await client.query('ROLLBACK'); return r; }
    await client.query('COMMIT');
    return r;
  } catch (e) { try { await client.query('ROLLBACK'); } catch (_) {} throw e; }
  finally { client.release(); }
};
function ownerReturnTo(req) {
  const back = String((req.body || {}).return_to || '');
  return (back === '/owner' || back.startsWith('/owner/data-quality')) && !back.includes('://') ? back : '/owner';
}
async function legacyOwner(req, res, fn, back) {
  let r = null; let failed = false;
  try {
    r = await fn();
    if (r && r.ok) invalidatePublicCaches();
    if (r && r.ok === false) console.log('owner action refused', req.path, req.params.id || '', r.reason);
  } catch (e) { failed = true; console.error('owner action failed', req.path, e.message); }
  res.redirect(ownerResultUrl(back || '/owner', r, failed));
}
app.post('/owner/review-approve/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.reviewDecision(ownerQ, Number(req.params.id), 'approve')));
app.post('/owner/review-reject/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.reviewDecision(ownerQ, Number(req.params.id), 'reject')));
app.post('/owner/review-delete/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.reviewDecision(ownerQ, Number(req.params.id), 'delete')));
app.post('/owner/priest-approve/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.priestPublishOwner(ownerQ, Number(req.params.id), req.body || {})));
app.post('/owner/priest-website/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.priestWebsiteSet(ownerQ, Number(req.params.id), (req.body || {}).website_url, (req.body || {}).website_label)));
app.post('/owner/priest-reject/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.priestRejectOwner(ownerQ, Number(req.params.id))));
app.post('/owner/priest-delete/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ({ ok: false, reason: 'hard-delete-disabled-use-removal-or-reject' })));
// Owner verification action (Batch 4, D-4): mints the
// verification_fact(s) for what the owner states was verified,
// from the named source, recomputes the vf_* cache, and only then
// stamps the legacy verified fields. The previous bare action set
// verification_status='verified' with no fact behind it; that path
// no longer exists. Validation failures write nothing. The apply
// is logged with its before-state and is undoable from the
// auto-verification log like any owner apply. Auth and moderation
// are unchanged.
app.post('/owner/priest-verify/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, async () => {
  const r = await ownerVerify.applyOwnerVerify((t, p) => pool.query(t, p), Number(req.params.id), req.body || {});
  return r && r.ok !== false ? { ok: true, note: 'verification-recorded' } : r;
}, ownerReturnTo(req)));
app.post('/owner/report-resolve/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.reportDecision(ownerQ, Number(req.params.id), 'keep')));
// Auto-verification controls (Dec 6, 2026): run one pass now, undo
// an auto-applied action from its stored before-state, and the
// owner pause toggle (app_settings 'auto_verify_paused' = '1').
app.post('/owner/auto-verify/run', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, async () => {
  const r = await autoVerify.processQueue((t, p) => pool.query(t, p), { mode: effectiveAutoVerifyMode() === 'apply' ? 'apply' : 'research', dioceseName });
  if (r.busy) return { ok: false, reason: 'checker-busy' };
  if (r.paused) return { ok: false, reason: 'checker-paused' };
  return { ok: true, note: r.processed ? 'checker-ran' : 'checker-nothing' };
}));
app.post('/owner/auto-verify/undo/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, async () => { await autoVerify.undoAutoAction((t, p) => pool.query(t, p), Number(req.params.id)); return { ok: true, note: 'undone' }; }));
// Crash recovery (Dec 6, 2026): dispose of any auto-verification
// log rows stuck in 'applying' — a pass start does this too, but
// the owner can trigger it directly from the Auto-verification
// section when one is listed there.
app.post('/owner/auto-verify/recover', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, async () => {
  const r = await autoVerify.recoverStuckApplies((t, p) => pool.query(t, p));
  if (r.busy) return { ok: false, reason: 'checker-busy' };
  if (!r.checked) return { ok: true, note: 'recovery-nothing' };
  return { ok: true, note: r.needs_owner ? 'recovery-needs-owner' : 'recovery-ran' };
}));
app.post('/owner/auto-verify/toggle', ownerCsrf, requireOwner, async (req, res) => {
  const cur = (await pool.query(`SELECT value FROM app_settings WHERE key='auto_verify_paused'`)).rows[0];
  const next = cur && cur.value === '1' ? '0' : '1';
  await pool.query(`INSERT INTO app_settings (key, value) VALUES ('auto_verify_paused', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [next]);
  res.redirect(ownerResultUrl('/owner', { ok: true }));
});
// Re-verification cadence controls (Dec 6, 2026): run one batch
// now, pause/resume, switch research/apply mode, toggle the
// seasonal auto-run, and start a new sweep cycle. All settings live
// in app_settings; see lib/reverify.js. A manual run in research
// mode (the default) logs checks only and changes no fact.
async function reverifySettingToggle(key) {
  const cur = (await pool.query(`SELECT value FROM app_settings WHERE key=$1`, [key])).rows[0];
  const next = cur && cur.value === '1' ? '0' : '1';
  await pool.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, next]);
  return { ok: true };
}
app.post('/owner/reverify/run', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, async () => {
  const r = await reverify.processPass((t, p) => pool.query(t, p), { dioceseName });
  if (r.busy) return { ok: false, reason: 'reverify-busy' };
  if (r.paused) return { ok: false, reason: 'reverify-paused' };
  return { ok: true, note: r.processed ? 'reverify-ran' : 'reverify-nothing' };
}));
app.post('/owner/reverify/toggle', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => reverifySettingToggle('reverify_paused')));
app.post('/owner/reverify/mode', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, async () => { const cur = await reverify.getMode((t, p) => pool.query(t, p)); await pool.query(`INSERT INTO app_settings (key, value) VALUES ('reverify_mode', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [cur === 'apply' ? 'research' : 'apply']); return { ok: true }; }));
app.post('/owner/reverify/seasonal', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => reverifySettingToggle('reverify_seasonal')));
app.post('/owner/reverify/new-cycle', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, async () => { await reverify.resetCycle((t, p) => pool.query(t, p)); return { ok: true, note: 'reverify-new-cycle' }; }));
app.post('/owner/correction-resolve/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.correctionClose(ownerQ, Number(req.params.id), 'close')));
// Owner apply (Dec 7, 2026): the "Apply this change" button on a
// correction or an add. Applies the change the checker verified,
// with before-state backup and audit rows, and marks the item
// applied. A correction that is no longer pending (a second job
// resolved it already) is a graceful no-op: nothing is applied
// twice, and the owner simply lands back on the queue. Auth,
// moderation policy, and AUTO_VERIFY are untouched: this runs only
// on the owner's click, never on a schedule.
app.post('/owner/correction-apply/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => autoVerify.applyOwnerCorrection((t, p) => pool.query(t, p), Number(req.params.id)), '/owner#owner-corrections'));
app.post('/owner/priest-apply/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => autoVerify.applyOwnerAdd((t, p) => pool.query(t, p), Number(req.params.id)), '/owner#owner-adds'));
// Publish a right-of-reply as a priest response (audit item 14): the
// ONLY path into priest_responses. Copies the reply text onto the
// profile in the labelled response block and resolves the correction.
// Nothing is ever auto-published.
app.post('/owner/correction-publish-response/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.replyDecision(ownerQ, Number(req.params.id), 'publish', (req.body || {}).body)));
app.post('/owner/legal-resolve/:id', ownerCsrf, requireOwner, (req, res) => legacyOwner(req, res, () => ownerActions.legalDecision(ownerQ, Number(req.params.id), 'close')));

// Owner page simplification (Dec 8, 2026): every card control posts
// here. All writes go through lib/owner-actions.js (before-state
// backup, audit row, undo). Auth and CSRF are the same gates as
// every other owner route; nothing here runs without the owner's
// click. Every result is visible: saved, refused with the plain
// reason, or failed (lib/owner-feedback.js). Silent no-ops were
// the Dec 15, 2026 owner-page bug.
function ownerActionRoute(path, fn, back) {
  app.post(path, ownerCsrf, requireOwner, async (req, res) => {
    let r = null; let failed = false;
    try {
      r = await fn(req);
      if (r && r.ok) invalidatePublicCaches();
      if (r && r.ok === false) console.log('owner action refused', path, req.params.id || '', r.reason, r.message || '');
    } catch (e) { failed = true; console.error('owner action failed', path, e.message); }
    res.redirect(ownerResultUrl((typeof back === 'function' ? back(req) : back) || '/owner', r, failed));
  });
}
ownerActionRoute('/owner/correction-apply-owner/:id', (req) => ownerActions.correctionApplyOwner(ownerQ, Number(req.params.id), req.body || {}));
ownerActionRoute('/owner/correction-reject/:id', (req) => ownerActions.correctionClose(ownerQ, Number(req.params.id), 'reject'));
ownerActionRoute('/owner/correction-close/:id', (req) => ownerActions.correctionClose(ownerQ, Number(req.params.id), 'close'));
ownerActionRoute('/owner/removal-apply/:id', (req) => ownerActions.removalApply(ownerQ, Number(req.params.id), req.body || {}));
ownerActionRoute('/owner/mass-schedule-apply/:id', (req) => ownerActions.scheduleApply(ownerQ, Number(req.params.id), req.body || {}));
ownerActionRoute('/owner/reply-publish/:id', (req) => ownerActions.replyDecision(ownerQ, Number(req.params.id), 'publish', (req.body || {}).body));
ownerActionRoute('/owner/reply-close/:id', (req) => ownerActions.replyDecision(ownerQ, Number(req.params.id), 'close'));
ownerActionRoute('/owner/priest-publish-owner/:id', (req) => ownerActions.priestPublishOwner(ownerQ, Number(req.params.id), req.body || {}));
ownerActionRoute('/owner/priest-reject-owner/:id', (req) => ownerActions.priestRejectOwner(ownerQ, Number(req.params.id)));
ownerActionRoute('/owner/priest-edit/:id', (req) => ownerActions.priestEditOwner(ownerQ, Number(req.params.id), req.body || {}), (req) => ownerReturnTo(req) === '/owner' ? '/owner/data-quality' : ownerReturnTo(req));
ownerActionRoute('/owner/report-review-reject/:id', (req) => ownerActions.reportDecision(ownerQ, Number(req.params.id), 'reject-review'));
ownerActionRoute('/owner/report-keep/:id', (req) => ownerActions.reportDecision(ownerQ, Number(req.params.id), 'keep'));
ownerActionRoute('/owner/review-decision/:id', (req) => ownerActions.reviewDecision(ownerQ, Number(req.params.id), String((req.body || {}).mode || '')));
ownerActionRoute('/owner/cluster-decision', (req) => ownerActions.clusterDecision(ownerQ,
  Number(req.body.priest_id), Number(req.body.pace), Number(req.body.homily), Number(req.body.likability),
  String(req.body.mode || '')));
ownerActionRoute('/owner/duplicate-decision', (req) => ownerActions.duplicateDecision(ownerQ,
  Number(req.body.a_id), Number(req.body.b_id),
  String(req.body.mode || ''),
  Number(req.body.survivor_id), req.body || {}), (req) => ownerReturnTo(req));
ownerActionRoute('/owner/legal-decision/:id', (req) => ownerActions.legalDecision(ownerQ, Number(req.params.id),
  String((req.body || {}).mode || '')));
ownerActionRoute('/owner/reverify-ruling/:id', (req) => ownerActions.reverifyRuling(ownerQ, Number(req.params.id),
  String((req.body || {}).mode || ''), req.body || {}));
ownerActionRoute('/owner/staging-decision/:id', (req) => ownerActions.stagingDecision(ownerQ, Number(req.params.id),
  String((req.body || {}).mode || ''), req.body || {}));
ownerActionRoute('/owner/priest-ruling/:id', (req) => ownerActions.priestRuling(ownerQ, Number(req.params.id),
  String((req.body || {}).mode || ''), req.body || {}), (req) => ownerReturnTo(req));
const PARK_KEY_RE = /^(?:(?:review|add|report|correction|legal|recovery|reverify):\d+|cluster:\d+:\d\/\d\/\d|duplicate:\d+:\d+)$/;
ownerActionRoute('/owner/park', async (req) => {
  const key = String(req.body.key || '');
  if (!PARK_KEY_RE.test(key)) return { ok: false, reason: 'bad-mode' };
  // A stale Park form must not overwrite a standing ruling
  // (keep / not-merge / closed) and resurrect a settled item.
  const prior = await ownerActions.getDecision(ownerQ, key);
  if (prior && prior.decision !== 'parked') return { ok: false, reason: 'already-resolved' };
  return ownerActions.recordDecision(ownerQ, key,
    { decision: 'parked', at: new Date().toISOString().slice(0, 10), label: String(req.body.label || '').slice(0, 200) },
    `parked: ${String(req.body.label || key).slice(0, 200)}`, 'decision', null);
});
ownerActionRoute('/owner/unpark', async (req) => {
  const key = String(req.body.key || '');
  if (!PARK_KEY_RE.test(key)) return { ok: false, reason: 'bad-mode' };
  const prior = await ownerActions.getDecision(ownerQ, key);
  if (!prior || !['parked', 'hold', 'park'].includes(prior.decision)) {
    return { ok: false, reason: 'already-resolved' };
  }
  return ownerActions.recordDecision(ownerQ, key, null,
    `unparked: ${String(req.body.label || key).slice(0, 200)}`, 'decision', null);
});
ownerActionRoute('/owner/action-undo/:id', async (req) => {
  const r = await ownerActions.undoOwnerAction(ownerQ, Number(req.params.id));
  await refreshSiteChoices();
  return r && r.ok ? { ...r, note: 'undone' } : r;
});
// Site choices: bishop browse and the automatic checker switch.
// Persisted in app_settings with backup/audit/undo; defaults are
// unchanged until the owner clicks.
ownerActionRoute('/owner/site-choice', async (req) => {
  const choice = String((req.body || {}).choice || '');
  let r = { ok: false, reason: 'bad-choice' };
  if (choice === 'bishop-include') r = await ownerActions.recordSetting(ownerQ, 'bishop_browse', 'include', 'site choice: include bishops in search and browse');
  else if (choice === 'bishop-exclude') r = await ownerActions.recordSetting(ownerQ, 'bishop_browse', 'exclude', 'site choice: keep bishops out of search and browse');
  else if (choice === 'checker-apply') r = await ownerActions.recordSetting(ownerQ, 'auto_verify_mode', 'apply', 'site choice: turn automatic checker changes on');
  else if (choice === 'checker-research') r = await ownerActions.recordSetting(ownerQ, 'auto_verify_mode', 'research', 'site choice: checker research only, never applies');
  else if (choice === 'checker-off') r = await ownerActions.recordSetting(ownerQ, 'auto_verify_mode', 'off', 'site choice: keep automatic checker changes off');
  else if (choice === 'legal-keep-unpublished') r = await ownerActions.recordDecision(ownerQ, 'legal_packet', { decision: 'keep-unpublished', at: new Date().toISOString().slice(0, 10) }, 'site choice: keep owner/legal packet unpublished', 'decision', null);
  else if (choice === 'legal-reopen-ruling') r = await ownerActions.recordDecision(ownerQ, 'legal_packet', null, 'site choice: reopened owner/legal packet ruling', 'decision', null);
  await refreshSiteChoices();
  return r;
});
// Checker recovery ruling: complete/roll back run the existing
// recovery disposition for that log row; park records the decision;
// close accepts the current state as-is. Every outcome is visible:
// a Complete that did not fully land is a plain refusal, never a
// Done banner over a card that is still sitting there.
ownerActionRoute('/owner/recovery-ruling/:id', async (req) => {
  const mode = String((req.body || {}).mode || 'park');
  if (!['rollback', 'complete', 'park', 'close'].includes(mode)) return { ok: false, reason: 'bad-mode' };
  const row = (await pool.query('SELECT * FROM auto_verification_log WHERE id=$1', [req.params.id])).rows[0];
  if (!row) return { ok: false, reason: 'not-found' };
  if (!['needs_owner', 'applying'].includes(row.status)) return { ok: false, reason: 'already-resolved' };
  const priorRec = await ownerActions.getDecision(ownerQ, `recovery:${row.id}`);
  if (priorRec && ['parked', 'closed'].includes(priorRec.decision)) return { ok: false, reason: 'already-resolved' };
  if (mode === 'park') {
    return ownerActions.recordDecision(ownerQ, `recovery:${req.params.id}`,
      { decision: 'parked', at: new Date().toISOString().slice(0, 10), label: `Interrupted checker change — ${row.priest_name || 'a priest'}` },
      'parked interrupted checker apply', 'decision', Number(req.params.id));
  }
  if (mode === 'close') {
    const r = await ownerActions.recordDecision(ownerQ, `recovery:${req.params.id}`,
      { decision: 'closed', at: new Date().toISOString().slice(0, 10) },
      `closed interrupted checker change as-is for ${row.priest_name || 'a priest'}`, 'decision', Number(req.params.id));
    return { ...r, note: 'recovery-closed' };
  }
  if (mode === 'rollback' && row.before_state) {
    const before = typeof row.before_state === 'string' ? JSON.parse(row.before_state) : row.before_state;
    const applied = (typeof row.applied === 'string' ? JSON.parse(row.applied) : row.applied) || {};
    if (before && before.priest) {
      await autoVerify._internal.restoreFromBefore(ownerQ, { ...before, kind: row.kind }, applied,
        'Withdrawn: owner ruled roll back on the interrupted apply.');
      await pool.query(`UPDATE auto_verification_log SET status='rolled_back', undone_at=NOW() WHERE id=$1`, [row.id]);
      if (row.correction_id) {
        await pool.query(`UPDATE corrections SET av_status='unresolved', av_checked_at=NOW() WHERE id=$1 AND status='pending'`, [row.correction_id]);
      }
      await audit('auto_verify_rolled_back', 'priest', row.priest_id, `owner ruled roll back on interrupted apply for ${row.priest_name || 'this priest'}`);
      await ownerActions.clearDecision(ownerQ, `recovery:${row.id}`);
      return { ok: true, note: 'recovery-rolled-back' };
    }
  }
  // Complete (and roll back with no priest snapshot): let recovery
  // judge the stored state; map its disposition to plain words.
  const r = await autoVerify._internal.recoverOneApply(ownerQ, row);
  if (r.disposition === 'recovered') {
    await ownerActions.clearDecision(ownerQ, `recovery:${row.id}`);
    return { ok: true, note: 'recovery-completed' };
  }
  if (r.disposition === 'rolled_back') {
    await ownerActions.clearDecision(ownerQ, `recovery:${row.id}`);
    return { ok: true, note: 'recovery-rolled-back' };
  }
  return { ok: false, reason: 'recovery-incomplete' };
});
// Per-card checker run: re-check exactly the pressed item.
ownerActionRoute('/owner/check-now', async (req) => {
  const mode = effectiveAutoVerifyMode() === 'apply' ? 'apply' : 'research';
  return autoVerify.processOne(ownerQ, {
    kind: String((req.body || {}).kind || ''), id: Number((req.body || {}).id), mode, dioceseName,
  });
});
// Close a parked item with its natural close action. If the item
// was already settled elsewhere, the stale parked entry clears
// instead of sitting there refusing forever.
ownerActionRoute('/owner/parked-close', async (req) => {
  const key = String((req.body || {}).key || '');
  const label = String((req.body || {}).label || key).slice(0, 200);
  const parts = key.split(':');
  const kind = parts[0];
  const id = Number(parts[1]);
  let r = null;
  if (kind === 'review' && id) r = await ownerActions.reviewDecision(ownerQ, id, 'reject');
  else if (kind === 'add' && id) r = await ownerActions.priestRejectOwner(ownerQ, id);
  else if (kind === 'report' && id) r = await ownerActions.reportDecision(ownerQ, id, 'keep');
  else if (kind === 'correction' && id) r = await ownerActions.correctionClose(ownerQ, id, 'close');
  else if (kind === 'legal' && id) r = await ownerActions.legalDecision(ownerQ, id, 'close');
  else if (kind === 'cluster' && id) {
    const [pace, homily, likability] = String(parts[2] || '').split('/').map(Number);
    r = await ownerActions.clusterDecision(ownerQ, id, pace, homily, likability, 'keep');
  } else if (kind === 'duplicate' && id && Number(parts[2])) {
    r = await ownerActions.duplicateDecision(ownerQ, id, Number(parts[2]), 'not-merge', null, {});
  } else if (kind === 'reverify' && id) r = await ownerActions.reverifyRuling(ownerQ, id, 'keep', {});
  else if (kind === 'recovery' && id) {
    const row = (await pool.query('SELECT priest_name, status FROM auto_verification_log WHERE id=$1', [id])).rows[0];
    if (!row || !['needs_owner', 'applying'].includes(row.status)) {
      await ownerActions.clearDecision(ownerQ, key);
      return { ok: true, note: 'already-settled-cleared' };
    }
    const rec = await ownerActions.recordDecision(ownerQ, key,
      { decision: 'closed', at: new Date().toISOString().slice(0, 10) },
      `closed interrupted checker change as-is for ${row.priest_name || 'a priest'}`, 'decision', id);
    return { ...rec, note: 'recovery-closed' };
  } else {
    // Unknown or malformed parked entry: clear the stale entry
    // itself instead of refusing forever with no close path.
    await ownerActions.clearDecision(ownerQ, key);
    return { ok: true, note: 'already-settled-cleared' };
  }
  if (r && r.ok) {
    await ownerActions.clearDecision(ownerQ, key);
    return { ...r, note: r.note || 'parked-closed' };
  }
  if (r && (r.reason === 'already-resolved' || r.reason === 'not-found' || r.reason === 'already-merged')) {
    await ownerActions.clearDecision(ownerQ, key);
    return { ok: true, note: 'already-settled-cleared' };
  }
  return r;
});
// Bulk close for bare not_found staging rows (see owner-actions).
ownerActionRoute('/owner/staging-close-not-found', async () => ownerActions.stagingRejectNotFound(ownerQ));
// Global error handler. Express 4 does not catch async route rejections, so
// any error that escapes a route lands here as a 500 instead of hanging the
// request or crashing the process on an unhandled rejection.
app.use((err, req, res, next) => {
  console.error(err && err.stack ? err.stack : err);
  if (res.headersSent) return next(err);
  sendErrorPage(res, 500, errorPage({
    title: 'Something went wrong',
    heading: 'The server is having a moment',
    message: 'Our server is busy right now. Give it a minute, then try again — or play a round of the Lost Sheep while you wait.',
    actions: `<div class="btnrow"><button class="btn" type="button" id="err-retry">Try again</button> <a class="btn btn-secondary" href="/">Back to home</a></div>`,
  }));
});

// Catch-all 404: any URL that matches no route above gets the site's helpful
// 404 page (search box, Browse, Arcade, Add-a-priest), not Express's bare
// default "Cannot GET" page.
app.use((req, res) => sendErrorPage(res, 404, notFoundPage()));

// ---------- boot ----------
async function boot() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Set it to a Postgres connection string and restart.');
    process.exit(1);
  }
  if (!OWNER_SECRET) console.warn('WARNING: OWNER_SECRET is not set. Owner moderation will refuse all access until it is set.');
  // Bind the port first so the deploy health check passes even if the
  // database is slow to wake (Neon free tier suspends when idle). Then run
  // migrations in the background; all are idempotent (IF NOT EXISTS), so
  // re-running them on boot is safe.
  // Migration 027 columns are read by the verified-current predicate
  // on nearly every page, so that one idempotent migration runs before
  // listen; the rest keep the background pattern below.
  try { await pool.query(fs.readFileSync(path.join(__dirname, 'migrations', '027_verified_current_as_of.sql'), 'utf8')); await pool.query(fs.readFileSync(path.join(__dirname, 'migrations', '034_legal_incidents.sql'), 'utf8')); }
  catch (e) { console.error('migration 027 failed', e.message); }
  const server = app.listen(PORT, () => console.log(`RateMyFather listening on port ${PORT}`));
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  const migDir = path.join(__dirname, 'migrations');
  if (fs.existsSync(migDir)) {
    for (const f of fs.readdirSync(migDir).sort()) {
      if (!f.endsWith('.sql')) continue;
      try {
        await pool.query(fs.readFileSync(path.join(migDir, f), 'utf8'));
      } catch (e) {
        console.error('migration failed', f, e.message);
      }
    }
  }

  // Retention job (Phase 3 T-10, Dec 8, 2026): daily deletion of
  // records past the K-11 periods published on /privacy. Each run is
  // logged to retention_runs and the console with per-class counts.
  async function runRetention() {
    const counts = {};
    const del = async (key, sql) => {
      try { counts[key] = (await pool.query(sql)).rowCount; }
      catch (e) { counts[key] = `error: ${e.message}`; }
    };
    await del('correction_contacts_cleared', `UPDATE corrections SET contact=NULL WHERE status='resolved' AND resolved_at < NOW() - INTERVAL '12 months' AND contact IS NOT NULL`);
    await del('legal_notices_deleted', `DELETE FROM legal_notices WHERE status='resolved' AND resolved_at < NOW() - INTERVAL '3 years' AND COALESCE(legal_hold,false)=false`);
    await del('owner_log_purged', `DELETE FROM owner_action_log WHERE created_at < NOW() - INTERVAL '3 years'`);
    await del('score_limits_purged', `DELETE FROM score_rate_limits WHERE last_submit < NOW() - INTERVAL '12 months'`);
    await del('removal_requests_deleted', `DELETE FROM corrections WHERE type='removal' AND status='resolved' AND resolved_at < NOW() - INTERVAL '3 years'`);
    await del('search_misses_deleted', `DELETE FROM search_misses WHERE created_at < NOW() - INTERVAL '90 days'`);
    await del('trivia_scores_deleted', `DELETE FROM trivia_daily_scores WHERE created_at < NOW() - INTERVAL '12 months'`);
    await del('parish_scores_deleted', `DELETE FROM parish_scores WHERE updated_at < NOW() - INTERVAL '12 months'`);
    await del('parish_daily_contrib_purged', `DELETE FROM parish_daily_contrib WHERE day < to_char(CURRENT_DATE - INTERVAL '30 days','YYYY-MM-DD')`);
    await del('expired_owner_sessions_purged', `DELETE FROM owner_sessions WHERE expires_at < NOW()`);
    await del('refused_log_deleted', `DELETE FROM moderation_audit WHERE action IN ('review_refused','review_validation_failed') AND created_at < NOW() - INTERVAL '12 months'`);
    try {
      await pool.query(`INSERT INTO retention_runs (summary) VALUES ($1)`, [JSON.stringify(counts)]);
    } catch (e) { console.error('retention log failed', e.message); }
    console.log('retention run', new Date().toISOString(), JSON.stringify(counts));
    return counts;
  }
  setTimeout(() => runRetention().catch((e) => console.error('retention failed', e.message)), 60 * 1000);
  setInterval(() => runRetention().catch((e) => console.error('retention failed', e.message)), 24 * 60 * 60 * 1000);
  // Auto-verification scheduler (Dec 6, 2026): only when the
  // AUTO_VERIFY env flag enables it ('on' = apply verified changes,
  // 'research' = findings only). First pass ~3 minutes after boot,
  // then every 6 hours. The owner pause toggle in app_settings is
  // checked inside processQueue on every pass. With the flag absent
  // the system stays queue-only, exactly as before.
  // Mode is read fresh on every pass: the owner's on-site switch
  // (app_settings auto_verify_mode) wins; until he sets it, the
  // AUTO_VERIFY env flag decides and absent means off, as before.
  await refreshSiteChoices();
  // Hourly, not 60s (Dec 21, 2026, owner approved): the 60s query kept Neon awake 24/7 and burned compute toward the monthly cap. Owner route and boot still refresh immediately.
  setInterval(() => refreshSiteChoices(), 60 * 60 * 1000);
  const runAv = async () => {
    await refreshSiteChoices();
    const mode = effectiveAutoVerifyMode();
    if (mode === 'off') return;
    try {
      const r = await autoVerify.processQueue((t, p) => pool.query(t, p), { mode, dioceseName });
      if (r && !r.paused && r.processed) console.log('auto-verify pass processed', r.processed, JSON.stringify(r.results));
    } catch (e) { console.error('auto-verify pass failed', e.message); }
  };
  setTimeout(runAv, 3 * 60 * 1000);
  setInterval(runAv, 6 * 60 * 60 * 1000);
  console.log(`auto-verification mode at boot: ${effectiveAutoVerifyMode()}`);
  // Re-verification cadence scheduler (Dec 6, 2026): the tick
  // itself is unconditional and cheap — maybeSeasonalRun returns
  // at once unless the owner enabled the seasonal cadence, today
  // is inside the post-appointment-season window, no seasonal
  // batch has run today, and the cycle is not complete. It never
  // runs when the owner paused the cadence. Research mode is the
  // default, so a seasonal run logs checks only unless the owner
  // switched the cadence to apply mode.
  const runRv = () => reverify.maybeSeasonalRun((t, p) => pool.query(t, p), { dioceseName })
    .then((r) => { if (r && r.ran && r.processed) console.log('reverify seasonal pass processed', r.processed, JSON.stringify(r.results)); })
    .catch((e) => console.error('reverify seasonal pass failed', e.message));
  setTimeout(runRv, 3 * 60 * 1000);
  setInterval(runRv, 6 * 60 * 60 * 1000);
}
boot().catch((e) => { console.error(e); process.exit(1); });
