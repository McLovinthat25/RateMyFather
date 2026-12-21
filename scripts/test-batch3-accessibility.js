'use strict';
// Batch 3 accessibility/UX/performance tests (Dec 8, 2026).
// Local only: pure template helpers extracted from server.js, plus
// the app spawned on a scratch port with an unreachable DATABASE_URL.
// Form POSTs tested here fail validation before any database write.
// The review POST looks the priest up first, so its error re-render
// is covered by unit extraction instead of HTTP against a dead DB.
// No production endpoint is contacted.
// Usage: node scripts/test-batch3-accessibility.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3219;
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0; let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.log(`FAIL - ${name}${extra ? ' :: ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const styleSrc = fs.readFileSync(path.join(ROOT, 'public/style.css'), 'utf8');

function grab(src, marker) {
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(`marker not found: ${marker}`);
  const semi = src.indexOf(';', start);
  let i = src.indexOf('{', start);
  if (semi > 0 && semi < i) return src.slice(start, semi + 1);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unbalanced: ${marker}`);
}
async function req(method, urlPath, form) {
  const init = { method, headers: {} };
  if (form) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(form).toString();
  }
  const res = await fetch(BASE + urlPath, init);
  return { status: res.status, headers: res.headers, text: await res.text() };
}
function guardToken(html) {
  const m = html.match(/name="rmf_form_ts" value="([^"]+)"/);
  return m && m[1];
}

async function main() {
  // ---- static: inline styles gone, CSP, CSS floor/targets ----
  const publicJs = fs.readdirSync(path.join(ROOT, 'public')).filter((f) => f.endsWith('.js'));
  const styleAttrs = [serverSrc, ...publicJs.map((f) => fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'))]
    .reduce((n, src) => n + (src.match(/style="/g) || []).length, 0);
  check('no inline style attributes in server.js/public JS', styleAttrs === 0, String(styleAttrs));
  check('CSP style-src has no unsafe-inline', !serverSrc.includes(`"style-src 'self' 'unsafe-inline'"`));
  check('CSP style-src-attr none', serverSrc.includes(`"style-src-attr 'none'"`));
  const smallFonts = [...styleSrc.matchAll(/font-size:(\d+(?:\.\d+)?)px/g)].filter((m) => Number(m[1]) < 12);
  check('style.css content text floor 12px', smallFonts.length === 0, JSON.stringify(smallFonts.map((m) => m[0])));
  check('chat-hidden removes from tab order (visibility)', styleSrc.includes('#chat-widget.chat-hidden #chat-toggle{opacity:0;pointer-events:none;visibility:hidden}'));
  check('footer bottom clearance 104px', styleSrc.includes('footer.site-footer{padding-bottom:104px}'));
  check('dead main padding cascade removed', !styleSrc.includes('main{padding:56px') && styleSrc.includes('main.wrap{padding-top:40px'));
  check('breadcrumb target >=24px', styleSrc.includes('.breadcrumbs a{display:inline-block;padding:6px 2px;min-height:24px}'));
  check('landing/next-steps targets >=44px', styleSrc.includes('.landing-list a,.next-steps a{display:inline-flex;align-items:center;padding:4px 0;min-height:44px}'));
  check('footer button target 40px', styleSrc.includes('.footer-nav .footer-btn{display:inline-flex;align-items:center;min-height:40px'));
  check('summary target >=24px', styleSrc.includes('.verif-details summary{padding:6px 0;min-height:24px}'));
  check('forced-colors block present', styleSrc.includes('@media (forced-colors:active)'));
  check('dark contrast tokens present', styleSrc.includes('--gold-ink:#e3c078') && styleSrc.includes('--on-accent:#2b0d12'));
  check('mural image-set with fallback', (styleSrc.match(/image-set\(url\("\/mural\.avif"\)/g) || []).length === 3);
  check('width utilities present', styleSrc.includes('.w-70{width:70%}') && styleSrc.includes('.w-100{width:100%}'));
  check('arcade classes present', styleSrc.includes('.ax-hud{') && styleSrc.includes('.ax-seg-btn{'));

  // ---- assets ----
  for (const f of ['mural.avif', 'mural.webp']) {
    const size = fs.statSync(path.join(ROOT, 'public', f)).size;
    check(`${f} <= 45KB (${size} bytes)`, size <= 45000);
  }
  const pngSize = (f) => {
    const b = fs.readFileSync(path.join(ROOT, 'public', f));
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
  };
  check('apple-touch-icon 180px', JSON.stringify(pngSize('apple-touch-icon.png')) === '[180,180]');
  check('icon-192/512 sizes', JSON.stringify(pngSize('icon-192.png')) === '[192,192]' && JSON.stringify(pngSize('icon-512.png')) === '[512,512]');
  check('favicon.ico exists', fs.statSync(path.join(ROOT, 'public/favicon.ico')).size > 0);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/site.webmanifest'), 'utf8'));
  check('manifest theme burgundy', manifest.theme_color === '#6e1a26' && manifest.icons.length === 2);

  // ---- contrast script ----
  let contrastOk = true;
  try { execFileSync(process.execPath, [path.join(ROOT, 'scripts/contrast-check.js')], { stdio: 'pipe' }); }
  catch (e) { contrastOk = false; }
  check('contrast-check script passes', contrastOk);

  // ---- client JS source checks ----
  const chatSrc = fs.readFileSync(path.join(ROOT, 'public/chat.js'), 'utf8');
  check('chat wait node aria-hidden', chatSrc.includes('id="chat-wait" aria-hidden="true"'));
  const consentSrc = fs.readFileSync(path.join(ROOT, 'public/consent.js'), 'utf8');
  check('consent focus in/out + Escape', consentSrc.includes('first.focus()') && consentSrc.includes('open.focus()') && consentSrc.includes("e.key === 'Escape'"));
  check('consent no auto-popup (open only from footer)', !/banner\.hidden = false;\s*\n\s*\}/.test(consentSrc.replace(/addEventListener\('click'[\s\S]*?\}\);/, '')));
  const savedSrc = fs.readFileSync(path.join(ROOT, 'public/saved.js'), 'utf8');
  check('saved button name carries state', savedSrc.includes("'Saved ' + nm + ', tap to remove'"));
  check('saved stars role=img', savedSrc.includes('role="img"'));
  check('owner buttons carry context', serverSrc.includes('Approve and publish') && serverSrc.includes('Apply requested change as owner approved'));

  // ---- unit: review form + feed-in forms ----
  const ctx = vm.createContext({ console, require, formGuardFields: () => 'GUARD' });
  vm.runInContext([
    grab(serverSrc, 'function esc'),
    grab(serverSrc, 'const REVIEW_CTA_LABEL'),
    grab(serverSrc, 'const ATTENDANCE_OPTIONS'),
    grab(serverSrc, 'const ANCHORS'),
    grab(serverSrc, 'const STATE_NAMES'),
    "const MASS_TIMING_NOTE = 'timing note';",
    "const { MASS_HOMILY_GUIDE_HTML, MASS_HOMILY_INTRO_HTML, MASS_HOMILY_LEAVE_OUT_HTML } = require('../lib/review-copy');",
    "const abuseReportHtml = () => '<p>abuse guidance</p>';",
    "const statusLineHtml = () => '';",
    "const CONTACT_EMAIL = 'ratemyfather@gmail.com';",
    grab(serverSrc, 'function formErrorsHtml'),
    grab(serverSrc, 'function errFor'),
    grab(serverSrc, 'function fieldErrorHtml'),
    grab(serverSrc, 'function fieldAria'),
    serverSrc.slice(serverSrc.indexOf('function reviewFormHtml'), serverSrc.indexOf("\napp.get('/priest/:id'", serverSrc.indexOf('function reviewFormHtml'))),
    "const REPORT_REASONS = ['Contains a factual allegation', 'Abusive or harassing', 'Private information', 'Spam', 'Other'];",
    serverSrc.slice(serverSrc.indexOf('function addPriestFormHtml'), serverSrc.indexOf("app.get('/add-priest'")),
    'this.out = { reviewFormHtml, addPriestFormHtml, reportFormHtml, correctionFormHtml, scheduleReportFormHtml, legalFormHtml };',
  ].join('\n'), ctx);
  const F = ctx.out;
  const review = F.reviewFormHtml({ id: 7, name: 'Doe, John' },
    { pace: '4', homily: '5', likability: '3', church_beauty: '2', attendance_duration: '1 to 3 years', mass_context: 'Sunday <10am>', body: 'Warm & "welcoming" <script>', attest: 'on' },
    [{ field: 'body', message: 'Reviews with bad language are not accepted.' }]);
  check('review error summary links to field', review.includes('role="alert"') && review.includes('href="#f-body"'));
  check('review field aria-invalid/describedby', review.includes('id="f-body" name="body" rows="4" maxlength="2000" aria-invalid="true" aria-describedby="err-body"'));
  check('review preserved body escaped', review.includes('Warm &amp; &quot;welcoming&quot; &lt;script&gt;') && !review.includes('<script>'));
  check('review preserved selections checked', review.includes('name="pace" value="4" required checked') && review.includes('name="church_beauty" value="2" checked'));
  check('review preserved select + context + attest', review.includes('<option value="1 to 3 years" selected>') && review.includes('value="Sunday &lt;10am&gt;"') && review.includes('name="attest" required checked'));
  check('star radio names include meanings', review.includes('aria-label="4 star, 45 to 60 min. Brisk, about 45 to 60 minutes') && review.includes('aria-label="5 star, Shapes my week.') && review.includes('aria-label="2 star, Modest.') && review.includes('What each number means'));
  check('pace wording speed only', review.includes('Pace of Mass, speed only') || review.includes('(speed only, not a quality grade)'));
  check('anchor line live with chosen meaning', review.includes('data-anchor="pace" aria-live="polite">4 of 5 · 45 to 60 min: Brisk, about 45 to 60 minutes'));
  const add = F.addPriestFormHtml({ name: '', parish: 'St <Mary>' }, [{ field: 'name', message: 'A name is required.' }]);
  check('add-priest error + preserved escaped', add.includes('href="#f-name"') && add.includes('value="St &lt;Mary&gt;"') && add.includes('aria-invalid="true"'));
  check('add-priest state required select of valid codes', add.includes('<select id="f-state" name="state" required') && add.includes('<option value="PA">Pennsylvania</option>') && add.includes('<option value="PR">Puerto Rico</option>'));
  const corr = F.correctionFormHtml(9, { type: 'reply', details: 'My reply' }, [{ field: 'details', message: 'Details are required.' }]);
  check('correction preserved type/details', corr.includes('<option value="reply" selected>') && corr.includes('>My reply</textarea>'));
  const legal = F.legalFormHtml({ contact: 'a@b.example' }, [{ field: 'details', message: 'Notice text is required.' }]);
  check('legal preserved contact', legal.includes('value="a@b.example"') && legal.includes('href="#f-details"'));

  // ---- profile hierarchy (source order) ----
  const profileAt = serverSrc.indexOf('rating-summary band');
  const actionsAt = serverSrc.indexOf('profile-actions', profileAt);
  const factsAt = serverSrc.indexOf('profile-facts', profileAt);
  check('profile: summary before actions before facts', profileAt > 0 && actionsAt > profileAt && factsAt > actionsAt);
  check('profile: rating summary real h2', serverSrc.includes('<h2 id="rating-summary-heading">What visitors shared</h2>'));
  check('profile: honesty copy inside summary', serverSrc.slice(profileAt, actionsAt).includes('DISCLAIMER') && serverSrc.slice(profileAt, actionsAt).includes('Pace of Mass measures speed only'));

  // ---- HTTP against dead DB ----
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: 'postgres://u:p@127.0.0.1:9/db', OWNER_SECRET: 'test-owner-secret', SESSION_SECRET: 'test-session-secret' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(`${BASE}/how`); up = r.status === 200; } catch { await sleep(200); }
    }
    check('local server up', up);
    const how = await req('GET', '/how');
    check('/how 200', how.status === 200);
    const h1 = how.text.indexOf('<h1'); const cardH2 = how.text.indexOf('<h2>Pace of Mass</h2>');
    const starsH2 = how.text.indexOf('<h2>What each number means</h2>');
    check('/how heading order h1 then h2 cards', h1 > 0 && cardH2 > h1 && starsH2 > cardH2 && how.text.includes('how-cat-card card--ruled"><h2>Homily</h2>'));
    check('chat label + log live region', how.text.includes('<label class="sr-only" for="chat-input">') && how.text.includes('id="chat-log" role="log" aria-live="polite"'));
    check('nav landmark labels', how.text.includes('id="site-nav" aria-label="Main"') && how.text.includes('class="nav-menu-btn" aria-expanded="false" aria-controls="site-nav"') && !how.text.includes('quicknav') && how.text.includes('class="footer-nav" aria-label="Site"'));
    check('consent dialog semantics', how.text.includes('role="dialog" aria-labelledby="consent-title"') && how.text.includes('id="consent-title"'));
    check('GA absent before consent granted', !how.text.includes('googletagmanager.com/gtag'));
    check('icons + manifest linked fingerprinted', /rel="apple-touch-icon" href="\/apple-touch-icon\.png\?v=[0-9a-f]+"/.test(how.text) && /rel="manifest" href="\/site\.webmanifest\?v=[0-9a-f]+"/.test(how.text) && how.text.includes('/favicon.ico?v='));
    check('no hero preload off homepage', !how.text.includes('rel="preload"'));
    const csp = how.headers.get('content-security-policy') || '';
    check('CSP header style-src-attr none, no unsafe-inline', csp.includes("style-src-attr 'none'") && !csp.includes("'unsafe-inline'"), csp);
    check('HTML cache private no-cache', how.headers.get('cache-control') === 'private, no-cache', how.headers.get('cache-control'));
    const cssHref = (how.text.match(/href="(\/style\.css\?v=[0-9a-f]+)"/) || [])[1];
    check('style.css fingerprinted in HTML', !!cssHref);
    const cssRes = await req('GET', cssHref);
    check('fingerprinted asset immutable cache', (cssRes.headers.get('cache-control') || '').includes('immutable'), cssRes.headers.get('cache-control'));
    const bareCss = await req('GET', '/style.css');
    check('bare asset safe 1-day cache', bareCss.headers.get('cache-control') === 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800', bareCss.headers.get('cache-control'));
    const avif = await req('GET', '/mural.avif');
    check('mural.avif serves', avif.status === 200);
    const man = await req('GET', '/site.webmanifest');
    check('manifest serves as manifest+json', man.status === 200 && (man.headers.get('content-type') || '').includes('application/manifest+json'), man.headers.get('content-type'));
    const ico = await req('GET', '/favicon.ico');
    check('favicon.ico serves', ico.status === 200);

    for (const route of ['/legal', '/add-priest', '/report', '/owner/login']) {
      const r = await req('GET', route);
      check(`chat hidden on ${route}`, r.status === 200 && !r.text.includes('id="chat-widget"') && !r.text.includes('/chat.js'));
    }
    // Form error re-renders (validation before DB). One shared wait
    // for the Batch 1 minimum-time guard.
    const pages = {};
    for (const route of ['/add-priest', '/report', '/legal']) pages[route] = await req('GET', route);
    await sleep(2200);
    const addPost = await req('POST', '/add-priest', { rmf_form_ts: guardToken(pages['/add-priest'].text), name: '', parish: 'St <Mary>', city: 'Erie', state: 'PA', zip: '' });
    check('add-priest POST error re-renders preserved', addPost.status === 400 && addPost.text.includes('href="#f-name"') && addPost.text.includes('value="St &lt;Mary&gt;"') && addPost.text.includes('aria-invalid="true"'));
    const repPost = await req('POST', '/report', { rmf_form_ts: guardToken(pages['/report'].text), review_id: '3', priest_id: '4', reason: '', details: 'kept <b>text</b>' });
    check('report POST error re-renders preserved', repPost.status === 400 && repPost.text.includes('href="#f-reason"') && repPost.text.includes('kept &lt;b&gt;text&lt;/b&gt;'));
    const legalPost = await req('POST', '/legal', { rmf_form_ts: guardToken(pages['/legal'].text), details: '', contact: 'kept-contact' });
    check('legal POST error re-renders preserved', legalPost.status === 400 && legalPost.text.includes('href="#f-details"') && legalPost.text.includes('value="kept-contact"'));
    const corrGet = await req('GET', '/priest/9/correct');
    check('chat hidden on correct form', !corrGet.text.includes('id="chat-widget"'));
    // Dec 15, 2026: correction GET verifies the priest (dead DB here),
    // so take the form token from /legal; POST validation is pre-DB.
    const corrTokenPage = await req('GET', '/legal');
    await sleep(2200);
    const corrPost = await req('POST', '/correction', { rmf_form_ts: guardToken(corrTokenPage.text), priest_id: '9', type: 'reply', details: '', contact: 'kept' });
    check('correction POST error re-renders preserved', corrPost.status === 400 && corrPost.text.includes('<option value="reply" selected>') && corrPost.text.includes('value="kept"'));
    // schedule-report: token from legal page is form-scoped only by
    // signature, so reuse a fresh legal token after the wait.
    const legal2 = await req('GET', '/legal');
    await sleep(2200);
    const schedPost = await req('POST', '/schedule-report', { rmf_form_ts: guardToken(legal2.text), parish_id: '5', details: '', contact: 'kept-sched' });
    check('schedule-report POST error re-renders preserved', schedPost.status === 400 && schedPost.text.includes('href="#f-details"') && schedPost.text.includes('value="kept-sched"') && !schedPost.text.includes('id="chat-widget"'));

    // Homepage same-origin transfer estimate (gzip): HTML proxy from
    // /how + fingerprinted CSS/JS + optimized mural.
    const gz = (buf) => zlib.gzipSync(buf).length;
    const assetBytes = ['style.css', 'chat.js', 'places.js', 'saved.js', 'consent.js', 'suggest.js']
      .reduce((n, f) => n + gz(fs.readFileSync(path.join(ROOT, 'public', f))), 0);
    const total = gz(Buffer.from(how.text)) + assetBytes + fs.statSync(path.join(ROOT, 'public/mural.avif')).size;
    console.log(`info - estimated homepage same-origin transfer ${total} bytes (gzip html/css/js + mural.avif)`);
    check('estimated homepage transfer < 100KB', total < 100000, String(total));
  } finally {
    child.kill('SIGTERM');
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
