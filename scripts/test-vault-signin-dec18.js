'use strict';
// Vault sign-in (Dec 18, 2026): the door is the label. No visible
// "The Vault" text, a correct secret opens the door on screen before
// redirecting to /owner (accessible status, reduced-motion still),
// an unauthenticated /owner is the sign-in itself, and searching the
// exact word "owner" lands on sign-in first. Local only: the app is
// spawned on a scratch port with an unreachable DATABASE_URL, so the
// unlocked page (which needs a session row) is asserted from source
// while every route that answers before the database is hit for real.
// Usage: node scripts/test-vault-signin-dec18.js
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3227;
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0; let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.log(`FAIL - ${name}${extra ? ' :: ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const suggestSrc = fs.readFileSync(path.join(ROOT, 'public', 'suggest.js'), 'utf8');

// ---- static: visual door, no label, unlock animation, a11y ----
check('no visible The Vault label anywhere in server.js', !serverSrc.includes('>The Vault<') && !serverSrc.includes('Open the vault'));
check('heading is assistive-tech only', serverSrc.includes('<h1 id="vault-title" class="sr-only">'));
check('visual door: hinges, bolts, spoked wheel, marker', ['vault-hinge', 'vault-bolt', 'vault-wheel', 'vault-spoke', 'vault-marker', 'vault-interior'].every((c) => serverSrc.includes(c)));
check('button says Unlock', serverSrc.includes('>Unlock</button>'));
check('correct secret renders unlocked door, not a bare redirect', serverSrc.includes('vaultLoginPage({ unlocked: true })'));
check('unlock animation: wheel spin, bolts retract, door swings, sparks',
  serverSrc.includes('@keyframes vault-spin') && serverSrc.includes('@keyframes vault-bolt')
  && serverSrc.includes('.vault--unlocked .vault-door{transform:rotateY(-68deg) translateX(-4px);')
  && serverSrc.includes('@keyframes vault-spark'));
check('unlocked status announced, continue link present',
  serverSrc.includes('role="status">Unlocked. Opening your owner page')
  && serverSrc.includes('>Continue to your owner page</a>'));
check('redirect after animation, instant under reduced motion',
  serverSrc.includes("matchMedia('(prefers-reduced-motion: reduce)')")
  && serverSrc.includes('reduced?200:1250')
  && serverSrc.includes("window.location.replace('/owner')"));
check('no-JavaScript still redirects (meta refresh)', serverSrc.includes('<meta http-equiv="refresh" content="2;url=/owner">'));
const reducedCss = serverSrc.slice(serverSrc.indexOf('@media (prefers-reduced-motion:reduce){.vault-door'));
check('reduced motion kills spin, shake and sparks in CSS',
  reducedCss.startsWith('@media (prefers-reduced-motion:reduce)')
  && reducedCss.slice(0, 420).includes('animation:none!important')
  && reducedCss.slice(0, 420).includes('.vault-spark{display:none}'));
check('wrong secret is an alert tied to the input',
  serverSrc.includes('role="alert"') && serverSrc.includes('aria-invalid="true" aria-describedby="vault-error"'));
check('suggest dropdown leads with owner sign-in', suggestSrc.includes('data.owner') && suggestSrc.includes('suggest-owner'));
check('bare owner search only: filtered search stays in directory',
  serverSrc.includes("String(q).trim().toLowerCase() === 'owner'") && serverSrc.includes('!req.query.state'));

async function req(method, urlPath, form) {
  const init = { method, redirect: 'manual', headers: {} };
  if (form) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(form).toString();
  }
  const res = await fetch(BASE + urlPath, init);
  return { status: res.status, headers: res.headers, text: await res.text() };
}
const isVaultLogin = (html) => html.includes('vault-scene') && html.includes('name="secret"')
  && html.includes('>Unlock</button>') && !html.includes('>The Vault<');

async function main() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: 'postgres://u:p@127.0.0.1:9/db', OWNER_SECRET: 'test-owner-secret', SESSION_SECRET: 'test-session-secret' },
    stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(`${BASE}/how`); up = r.status === 200; } catch { await sleep(200); }
    }
    check('local server came up', up);
    if (!up) return;

    const ownerHome = await req('GET', '/owner');
    check('unauthenticated /owner first page is the sign-in door (401, no queue data)',
      ownerHome.status === 401 && isVaultLogin(ownerHome.text) && !ownerHome.text.includes('owner-result'),
      `status ${ownerHome.status}`);
    check('/owner sign-in is no-store and noindex',
      (ownerHome.headers.get('cache-control') || '').includes('no-store')
      && ownerHome.text.includes('name="robots" content="noindex'));

    const login = await req('GET', '/owner/login');
    check('/owner/login shows the same door', login.status === 200 && isVaultLogin(login.text), `status ${login.status}`);

    const audit = await req('GET', '/owner/audit');
    check('unauthenticated owner sub-route still refuses, no sign-in form',
      audit.status === 403 && !audit.text.includes('name="secret"'), `status ${audit.status}`);

    for (const q of ['owner', 'Owner', '%20owner%20']) {
      const r = await req('GET', `/browse?q=${q}`);
      check(`search "${decodeURIComponent(q)}" redirects to sign-in first`,
        r.status === 302 && r.headers.get('location') === '/owner/login',
        `status ${r.status} location ${r.headers.get('location')}`);
    }
    const followed = await fetch(`${BASE}/browse?q=owner`);
    check('following the owner search lands on the door',
      followed.status === 200 && isVaultLogin(await followed.text()), `status ${followed.status}`);

    const alias = await req('GET', '/search?q=owner');
    check('/search?q=owner reaches the same search',
      alias.status === 302 && alias.headers.get('location') === '/browse?q=owner',
      `status ${alias.status} location ${alias.headers.get('location')}`);

    const suggest = await req('GET', '/api/search/suggest?q=owner');
    let suggestJson = {};
    try { suggestJson = JSON.parse(suggest.text); } catch { /* asserted below */ }
    check('typing "owner" suggests sign-in first',
      suggest.status === 200 && suggestJson.owner && suggestJson.owner.href === '/owner/login'
      && !(suggestJson.priests || []).length,
      suggest.text.slice(0, 160));
    const suggestOther = await req('GET', '/api/search/suggest?q=Downer');
    check('a real name search gets no owner suggestion', !suggestOther.text.includes('/owner/login'));

    const wrong = await req('POST', '/owner/login', { secret: 'not-the-secret' });
    check('wrong secret re-renders the door with an alert, no session cookie',
      wrong.status === 403 && isVaultLogin(wrong.text) && wrong.text.includes('role="alert"')
      && !(wrong.headers.get('set-cookie') || '').includes('rmf_owner'),
      `status ${wrong.status}`);

    // Correct secret needs a session row; with the database down the
    // login must fail closed on the door, never show the unlocked
    // page or set a cookie it cannot revoke.
    const correctNoDb = await req('POST', '/owner/login', { secret: 'test-owner-secret' });
    check('correct secret with database down fails closed on the door',
      correctNoDb.status === 500 && isVaultLogin(correctNoDb.text)
      && !correctNoDb.text.includes('class="vault vault--unlocked"')
      && !(correctNoDb.headers.get('set-cookie') || '').includes('rmf_owner'),
      `status ${correctNoDb.status}`);
  } finally {
    child.kill();
  }
}

main().then(() => {
  console.log(`\nVault sign-in: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}).catch((e) => { console.error(e); process.exit(1); });
