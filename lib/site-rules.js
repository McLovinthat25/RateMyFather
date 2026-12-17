'use strict';
// Shared boundary rules (Dec 15, 2026 overnight audit).
// Root causes these encode:
//  - HTTP input is untyped until validated. Query values are strings
//    or nothing; repeated/object query values never reach a route as
//    arrays/objects, and non-scalar body values never reach a .trim().
//  - Async Express 4 handlers need an error owner: a rejected handler
//    must reach error middleware, not hang as an unhandled rejection.
//  - One site timezone renders every visitor-facing timestamp.
//  - Stored URLs are not trusted hrefs: only http/https render.

const SITE_TIME_ZONE = 'America/New_York';

// Storage/input hygiene (edge pass 2): remove format and control
// characters (Cf/Cc: NUL, bidi overrides/isolates, zero-width and
// soft hyphen), keeping tab/newline. This is NOT screening
// canonicalize(): accents, case, punctuation and wording of stored
// text are untouched, only invisible display-spoofing controls go.
function stripUnsafeControls(v) {
  return String(v == null ? '' : v).replace(/[^\t\n\p{L}\p{N}\p{P}\p{S}\p{Z}\p{M}]/gu, '');
}
function strField(v, max) {
  if (typeof v !== 'string') return '';
  const s = stripUnsafeControls(v).trim();
  return max ? s.slice(0, max) : s;
}

function normalizeRequestInput(req, res, next) {
  if (req.query && typeof req.query === 'object') {
    for (const k of Object.keys(req.query)) {
      req.query[k] = typeof req.query[k] === 'string' ? stripUnsafeControls(req.query[k]) : '';
    }
  }
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    for (const k of Object.keys(req.body)) {
      const v = req.body[k];
      if (v !== null && !['string', 'number', 'boolean'].includes(typeof v)) {
        // A honeypot sent as an array/object is still a filled honeypot.
        req.body[k] = k === 'rmf_hp_field' ? 'filled' : '';
      } else if (typeof v === 'string') req.body[k] = stripUnsafeControls(v);
    }
  } else if (req.body != null && typeof req.body !== 'object') {
    req.body = {};
  } else if (Array.isArray(req.body)) {
    req.body = {};
  }
  if (typeof next === 'function') next();
}

// Wrap route handlers registered after this call so sync throws and
// async rejections both reach Express error middleware. Middleware
// registered with app.use and the app.get(name) settings getter are
// deliberately untouched.
function wrapAsyncRoutes(app) {
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    const original = app[method].bind(app);
    app[method] = function (...args) {
      if (args.length < 2) return original(...args);
      const wrapped = args.map((a) => {
        if (typeof a !== 'function' || a.length > 3) return a;
        return function (req, res, next) {
          Promise.resolve().then(() => a(req, res, next)).catch(next);
        };
      });
      return original(...wrapped);
    };
  }
  return app;
}

function siteDate(v, opts) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', {
    timeZone: SITE_TIME_ZONE, month: 'short', day: 'numeric', year: 'numeric', ...(opts || {}),
  });
}

function safeHttpUrl(v) {
  try {
    const u = new URL(String(v || ''));
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.toString() : null;
  } catch (e) { return null; }
}

// Priest official websites (Dec 17, 2026): https only, no credentials
// in the URL, no javascript:/data: or other schemes ever render.
function safeHttpsUrl(v) {
  try {
    const u = new URL(String(v || ''));
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return u.toString();
  } catch (e) { return null; }
}

// Exact-surname SQL derived from a browse word parameter that is
// already bound as '%word%'. The surname boost and the two-letter
// surname match must never push their own parameters: relevance-only
// parameters made the count and name/top-sort queries (which omit
// relevance) fail Postgres parameter binding, and a two-letter
// surname left its '%word%' parameter unreferenced altogether.
// Deriving both patterns from the one WHERE parameter keeps every
// query shape referencing exactly the parameters it is passed.
// The inner text keeps its LIKE escaping, because only the outer
// percent signs this code added are stripped.
function browseSurnameSql(ph) {
  if (!/^\$\d+$/.test(String(ph || ''))) throw new Error('browseSurnameSql needs a $n placeholder');
  const word = `substring(${ph} FROM 2 FOR length(${ph}) - 2)`;
  return `(name ILIKE (${word} || ',%') OR name ILIKE ('% ' || ${word}))`;
}

// Chatbot name terms (Dec 15, 2026): the old filter kept only words
// of 3+ letters, so a real two-letter surname (Li, Wu, Ng, Ho)
// vanished and "Father Li" found nobody, while browse and suggest
// found him. Two-letter words now survive unless they are plain
// English scaffolding; nameTermSql matches them as an exact surname
// (browseSurnameSql), never as a substring, so "li" cannot match
// William. "he" is deliberately not scaffolding: it is a surname.
const CHAT_SHORT_STOP = new Set(['is', 'in', 'of', 'to', 'me', 'do', 'an', 'at', 'by', 'on', 'or', 'so', 'up', 'we', 'us', 'if', 'it', 'as', 'be', 'am', 'go', 'no', 'oh', 'hi', 'fr', 'my']);
function chatNameTerms(lower, stop) {
  const words = String(lower || '').replace(/[^a-z\s'-]/g, ' ').split(/\s+/)
    .filter((w) => w.length >= 3 || (w.length === 2 && !CHAT_SHORT_STOP.has(w)));
  return [...new Set(words.filter((w) => !(stop && stop.has(w))))].slice(0, 5);
}
function nameTermSql(term, ph) {
  return String(term || '').length === 2 ? browseSurnameSql(ph) : `name ILIKE ${ph}`;
}

// Score rate-limit decision, pure (Dec 15, 2026): one submission per
// game per visitor per 30 s, an identical repeat dropped within
// 60 s. Returns how long to wait instead of a bare no, so a
// rate-limited honest score can be retried with its still-unconsumed
// session instead of being lost.
function scoreRateDecision(prevMs, prevScore, score, now) {
  if (!Number.isFinite(prevMs)) return { ok: true, retryAfterMs: 0 };
  const age = now - prevMs;
  let wait = 0;
  if (age < 30000) wait = Math.max(wait, 30000 - age);
  if (prevScore === score && age < 60000) wait = Math.max(wait, 60000 - age);
  return { ok: wait <= 0, retryAfterMs: wait };
}

module.exports = { SITE_TIME_ZONE, stripUnsafeControls, strField, normalizeRequestInput, wrapAsyncRoutes, siteDate, safeHttpUrl, safeHttpsUrl, browseSurnameSql, chatNameTerms, nameTermSql, scoreRateDecision };
