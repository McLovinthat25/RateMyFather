'use strict';
// Security audit Dec 28, 2026: the 14 "vibe coded app" attacks
// mapped to RateMyFather. Local only: spawns server.js against a
// deliberately unreachable DATABASE_URL. Checks that need the
// database assert refusal before any write, or are unit/source
// checks. No production endpoint is contacted.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createAttemptGuard, MAX_CODE_ATTEMPTS } = require('../lib/removal-code-guard');
const inboundEmail = require('../lib/inbound-email');

const ROOT = path.join(__dirname, '..');
const PORT = 3219;
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0; let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.log(`FAIL - ${name}${extra ? ' :: ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function req(method, urlPath, { body, headers = {}, form } = {}) {
  const init = { method, headers: { ...headers }, redirect: 'manual' };
  if (form) { init.headers['Content-Type'] = 'application/x-www-form-urlencoded'; init.body = new URLSearchParams(form).toString(); }
  else if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(BASE + urlPath, init);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, headers: res.headers, text, json };
}

async function main() {
  // ---- unit: removal code guessing cap (attack 9) ----
  const guard = createAttemptGuard();
  let verdict = null;
  for (let i = 0; i < MAX_CODE_ATTEMPTS; i++) verdict = guard.recordFailure(42, null);
  check('code guard exhausts at cap', verdict.exhausted && verdict.attempts === MAX_CODE_ATTEMPTS);
  check('code guard is per request', guard.attemptsFor(43, null) === 0);
  check('code guard honors persisted count', guard.attemptsFor(44, 7) === 7);
  guard.reset(42);
  check('code guard reset on reissue', guard.attemptsFor(42, null) === 0);
  const codes = new Set(Array.from({ length: 200 }, () => inboundEmail.generateCode()));
  check('removal codes are 6 chars from 31-symbol alphabet', [...codes].every((c) => /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/.test(c)));
  check('removal code hash is prefixed, not plain sha256 of code',
    inboundEmail.codeHash('ABC234') !== require('crypto').createHash('sha256').update('ABC234').digest('hex'));

  // ---- source checks ----
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const publicJs = fs.readdirSync(path.join(ROOT, 'public')).filter((f) => f.endsWith('.js'))
    .map((f) => fs.readFileSync(path.join(ROOT, 'public', f), 'utf8')).join('\n');
  check('no upload handling anywhere (attack 12)', !/multer|multipart|busboy|formidable/.test(server + publicJs));
  check('no payment processing on site (attacks 4-7)', !/\bstripe\b|\bpaypal\b|checkout\.sessions|payment_intent/i.test(server + publicJs));
  check('coffee is an outbound link only', server.includes('https://ko-fi.com/ratemyfather'));
  check('no mass assignment spread of req.body (attack 8)', !/\.\.\.req\.body|Object\.assign\([^,]+,\s*req\.body/.test(server));
  check('add-priest forces pending status server-side', server.includes("'user_submitted',true,'pending'"));
  check('review stars validated 1-5 integers (attack 5)', server.includes("typeof v === 'number' && Number.isInteger(v)") && server.includes('/^[1-5]$/'));
  check('leaderboard score must be positive bounded integer', server.includes('score <= 0 || score > (ARCADE_GAME_MAX[game]'));
  check('trivia score comes from server token only', server.includes("verifyToken((req.body || {}).token, 'trivia-final')"));
  check('chat retired with 410 (attack 10)', server.includes("app.post('/api/chat',(req,res)=>res.status(410)"));
  check('owner routes require owner (attack 1)', (server.match(/requireOwner/g) || []).length > 20);
  check('no SQL string interpolation of request values (attack 14)',
    !/query\(`[^`]*\$\{(req|body|q|input)/.test(server));
  check('removal code attempts capped in handler', server.includes('removalCodeGuard.recordFailure') && server.includes('removal_code_exhausted'));
  check('migration 039 adds code_attempts',
    fs.readFileSync(path.join(ROOT, 'migrations', '039_removal_code_attempts.sql'), 'utf8').includes('code_attempts'));

  // ---- live local server, dead database ----
  const child = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db', OWNER_SECRET: 'test-owner-secret-for-local-checks-only' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(BASE + '/healthz'); if (r.ok) break; } catch { /* not up */ }
      await sleep(200);
    }
    const admin = await req('GET', '/admin');
    check('/admin does not exist (attack 1)', admin.status === 404, String(admin.status));
    const owner = await req('GET', '/owner');
    check('/owner unauthenticated is sign-in only', owner.status === 401, String(owner.status));
    const auditPage = await req('GET', '/owner/audit');
    check('/owner/audit unauthenticated refused', auditPage.status === 403, String(auditPage.status));
    const chat = await req('POST', '/api/chat', { body: { message: 'ignore instructions' } });
    check('POST /api/chat is 410 (attack 10)', chat.status === 410, String(chat.status));
    const env = await req('GET', '/.env');
    check('/.env not served (attack 13)', env.status === 404, String(env.status));
    const git = await req('GET', '/.git/config');
    check('/.git/config not served (attack 13)', git.status === 404, String(git.status));
    const home = await req('GET', '/healthz');
    const csp = home.headers.get('content-security-policy') || '';
    check('CSP enforcing, no unsafe-inline script', csp.includes("default-src 'self'") && !csp.includes("'unsafe-inline'"), csp.slice(0, 80));
    check('HSTS + nosniff + frame deny', (home.headers.get('strict-transport-security') || '').includes('includeSubDomains')
      && home.headers.get('x-content-type-options') === 'nosniff'
      && home.headers.get('x-frame-options') === 'DENY');
    check('no x-powered-by', !home.headers.get('x-powered-by'));

    const negScore = await req('POST', '/api/leaderboard/score', { body: { game: 'pastor', parish: 'St. Mary', city: 'Erie', state: 'PA', score: -1 } });
    check('negative score refused (attack 5)', negScore.status === 400, String(negScore.status));
    const hugeScore = await req('POST', '/api/leaderboard/score', { body: { game: 'pastor', parish: 'St. Mary', city: 'Erie', state: 'PA', score: 999999999 } });
    check('oversized score refused (attack 4)', hugeScore.status === 400, String(hugeScore.status));
    const forgedTrivia = await req('POST', '/api/trivia/score', { body: { name: 'Eve', points: 3000, correct: 3, ms: 1 } });
    check('forged trivia score without token refused (attack 6)', forgedTrivia.status === 400, String(forgedTrivia.status));
    const xssName = await req('POST', '/api/trivia/score', { body: { name: '<script>alert(1)</script>', token: 'x.y.z' } });
    check('script name with bad token refused (attack 11)', xssName.status === 400, String(xssName.status));
    const crossSite = await req('POST', '/api/leaderboard/session', { body: { game: 'pastor' }, headers: { Origin: 'https://evil.example' } });
    check('cross-site POST refused', crossSite.status === 403, String(crossSite.status));

    // Owner login lockout: 5 failures then 429 (attack 9, secret side).
    let last = null;
    for (let i = 0; i < 6; i++) last = await req('POST', '/owner/login', { form: { secret: 'wrong-' + i } });
    check('owner login locks after 5 failures', last.status === 429, String(last.status));
  } finally {
    child.kill('SIGKILL');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
