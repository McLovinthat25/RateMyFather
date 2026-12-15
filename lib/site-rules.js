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

function strField(v, max) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  return max ? s.slice(0, max) : s;
}

function normalizeRequestInput(req, res, next) {
  if (req.query && typeof req.query === 'object') {
    for (const k of Object.keys(req.query)) {
      if (typeof req.query[k] !== 'string') req.query[k] = '';
    }
  }
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    for (const k of Object.keys(req.body)) {
      const v = req.body[k];
      if (v !== null && !['string', 'number', 'boolean'].includes(typeof v)) {
        // A honeypot sent as an array/object is still a filled honeypot.
        req.body[k] = k === 'rmf_hp_field' ? 'filled' : '';
      }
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

module.exports = { SITE_TIME_ZONE, strField, normalizeRequestInput, wrapAsyncRoutes, siteDate, safeHttpUrl, browseSurnameSql };
