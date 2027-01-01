'use strict';
// Jan 1, 2027: ratemyfather.org HTTPS fix. The .org domain points at
// this Render service (so Render issues its certificate); the app
// must permanently redirect the exact .org hosts to the same path on
// .com, and leave every other host alone. Local only, dead database.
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
const http = require('http');
function req(method, urlPath, host) {
  // Raw http.request: fetch() silently drops a custom Host header.
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: '127.0.0.1', port: PORT, path: urlPath, method, headers: host ? { Host: host } : {} },
      (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || null })); },
    );
    r.on('error', reject);
    r.end();
  });
}

async function main() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db', OWNER_SECRET: 'test-owner-secret-for-local-checks-only' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(BASE + '/healthz'); up = r.ok; } catch { /* not up */ }
      if (!up) await sleep(200);
    }
    check('local server up', up);

    const root = await req('GET', '/', 'ratemyfather.org');
    check('.org root 301 to .com root', root.status === 301 && root.location === 'https://ratemyfather.com/', `${root.status} ${root.location}`);

    const deep = await req('GET', '/priest/17466?x=1', 'www.ratemyfather.org');
    check('www.org deep path 301 preserves path+query', deep.status === 301 && deep.location === 'https://ratemyfather.com/priest/17466?x=1', `${deep.status} ${deep.location}`);

    const post = await req('POST', '/priest/17466/review', 'ratemyfather.org');
    check('.org POST 308 preserves method', post.status === 308 && post.location === 'https://ratemyfather.com/priest/17466/review', `${post.status} ${post.location}`);

    const upper = await req('GET', '/about', 'RateMyFather.ORG:443');
    check('.org host match is case/port tolerant', upper.status === 301 && upper.location === 'https://ratemyfather.com/about', `${upper.status} ${upper.location}`);

    const com = await req('GET', '/healthz', 'ratemyfather.com');
    check('.com host is not redirected', com.status === 200 && !com.location, `${com.status} ${com.location}`);

    const onrender = await req('GET', '/healthz', 'ratemyfather.onrender.com');
    check('onrender host is not redirected', onrender.status === 200 && !onrender.location, `${onrender.status} ${onrender.location}`);

    const lookalike = await req('GET', '/healthz', 'ratemyfather.org.evil.example');
    check('lookalike host is not redirected', lookalike.status === 200 && !lookalike.location, `${lookalike.status} ${lookalike.location}`);
  } finally {
    child.kill('SIGKILL');
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
