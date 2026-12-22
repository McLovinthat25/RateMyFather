'use strict';
// Batch 1 security/trust tests (Dec 8, 2026): server-scored trivia,
// arcade sessions, cross-origin POST rejection, honeypot/min-time,
// chat addLink escaping, footer owner link, security.txt, headers.
//
// Runs entirely locally: spawns server.js on a scratch port with a
// deliberately unreachable DATABASE_URL (127.0.0.1:1, connection
// refused). Every check either needs no database or asserts refusal
// before any database write; the few flows that pass validation and
// reach the database assert only that they were NOT refused by the
// Batch 1 guards (they fail at the dead database instead). No
// production endpoint is contacted and nothing is written anywhere.
//
// Usage: node scripts/test-batch1-security.js
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { dailyTriviaQuestions, triviaPoints } = require('../lib/trivia');

const ROOT = path.join(__dirname, '..');
const PORT = 3217;
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.log(`FAIL - ${name}${extra ? ' :: ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(method, urlPath, { body, headers = {}, form } = {}) {
  const init = { method, headers: { ...headers } };
  if (form) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + urlPath, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, headers: res.headers, text, json };
}

async function main() {
  // ---- unit: scoring boundaries ----
  check('triviaPoints instant = 1000', triviaPoints(true, 0) === 1000);
  check('triviaPoints 5s = 750', triviaPoints(true, 5000) === 750);
  check('triviaPoints 10s = 500 floor', triviaPoints(true, 10000) === 500);
  check('triviaPoints slow stays 500', triviaPoints(true, 120000) === 500);
  check('triviaPoints wrong = 0', triviaPoints(false, 0) === 0);

  // ---- unit: chat safeAddLink extracted from public/chat.js ----
  const chatSrc = fs.readFileSync(path.join(ROOT, 'public/chat.js'), 'utf8');
  const fnMatch = chatSrc.match(/function safeAddLink\(v\) \{[\s\S]*?\n  \}/);
  check('chat.js defines safeAddLink', !!fnMatch);
  const safeAddLink = eval(`(${fnMatch[0].replace('function safeAddLink', 'function')})`);
  check('addLink /add-priest accepted', safeAddLink('/add-priest') === '/add-priest');
  check('addLink javascript: rejected', safeAddLink('javascript:alert(1)') === null);
  check('addLink //evil rejected', safeAddLink('//evil.example') === null);
  check('addLink quote breakout rejected', safeAddLink('"><svg onload=alert(1)>') === null);
  check('addLink backslash rejected', safeAddLink('/\\evil.example') === null);
  check('addLink absolute URL rejected', safeAddLink('https://evil.example') === null);
  check('addLink non-string rejected', safeAddLink(null) === null && safeAddLink(42) === null);
  check('chat.js escapes addLink', chatSrc.includes('escapeHtml(addLink)'));

  // ---- static source checks ----
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const footer = serverSrc.slice(serverSrc.indexOf('footer-nav'), serverSrc.indexOf('footer-nav') + 600);
  check('footer has no /owner link', !footer.includes('/owner'));
  check('owner login route still exists', serverSrc.includes("app.get('/owner/login'"));
  check('homepage ships no RMF_TRIVIA payload', !serverSrc.includes('RMF_TRIVIA'));
  const rulesAt = serverSrc.indexOf('Write about the Mass you attended.');
  const textareaAt = serverSrc.indexOf('<textarea id="f-body" name="body"');
  check('review rules render above textbox', rulesAt > 0 && textareaAt > rulesAt);
  check('review rules link moderation policy', serverSrc.slice(rulesAt, textareaAt).includes('href="/moderation"'));
  const renderYaml = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
  check('render.yaml AUTO_VERIFY off', /key: AUTO_VERIFY\s*\n\s*value: "off"/.test(renderYaml));

  // ---- spawn local server with dead database ----
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: 'postgres://batch1:batch1@127.0.0.1:1/batch1',
      OWNER_SECRET: 'batch1-local-test-secret',
      SESSION_SECRET: '',
      AUTO_VERIFY: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d; });
  child.stderr.on('data', (d) => { serverLog += d; });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(BASE + '/.well-known/security.txt'); up = r.status === 200; } catch { await sleep(200); }
    }
    check('local server up', up, serverLog.slice(-400));
    if (!up) return;

    // ---- security.txt + headers (R2-9, R2-10, P4-7) ----
    const sec = await req('GET', '/.well-known/security.txt');
    check('security.txt 200 text/plain', sec.status === 200 && /text\/plain/.test(sec.headers.get('content-type') || ''));
    check('security.txt contact is site mailbox', sec.text.includes('Contact: mailto:ratemyfather@gmail.com'));
    const expires = (sec.text.match(/Expires: (\S+)/) || [])[1];
    check('security.txt expiry in future', !!expires && new Date(expires) > new Date(), expires);
    check('security.txt canonical', sec.text.includes('Canonical: https://ratemyfather.com/.well-known/security.txt'));

    const addPage = await req('GET', '/add-priest');
    check('COOP same-origin', addPage.headers.get('cross-origin-opener-policy') === 'same-origin');
    check('CORP same-origin', addPage.headers.get('cross-origin-resource-policy') === 'same-origin');
    const csp = addPage.headers.get('content-security-policy') || '';
    const imgSrc = (csp.match(/img-src ([^;]+)/) || [])[1] || '';
    check('CSP img-src has no googletagmanager', !imgSrc.includes('googletagmanager'), imgSrc);
    check('HSTS present', (addPage.headers.get('strict-transport-security') || '').includes('max-age=31536000'));
    check('public page HTML has no /owner/login link', !addPage.text.includes('/owner/login'));
    check('add-priest form carries honeypot + timestamp', addPage.text.includes('name="rmf_hp_field"') && addPage.text.includes('name="rmf_form_ts"'));

    // ---- homepage carries no answers (P1-1) ----
    const home = await req('GET', '/');
    const round = dailyTriviaQuestions();
    check('homepage 200 without DB', home.status === 200, String(home.status));
    check('homepage has no correct/why payload', !home.text.includes('"correct"') && !home.text.includes('RMF_TRIVIA'));
    check('homepage does not contain today explanations', round.questions.every((q) => !home.text.includes(q.why)));

    // ---- cross-origin rejection on EVERY POST route (P1-2) ----
    const postRoutes = [...serverSrc.matchAll(/app\.post\('([^']+)'/g)].map((m) => m[1]);
    check('enumerated POST routes', postRoutes.length >= 30, String(postRoutes.length));
    for (const route of postRoutes) {
      const urlPath = route.replace(/:[A-Za-z]+/g, '1');
      const r = await req('POST', urlPath, { body: {}, headers: { Origin: 'https://evil.example' } });
      check(`cross-origin POST ${route} -> 403`, route==='/api/chat' ? r.status===410 : r.status === 403, String(r.status));
    }

    // ---- honeypot + min-time (P1-2) ----
    const tsMatch = addPage.text.match(/name="rmf_form_ts" value="([^"]+)"/);
    check('form timestamp extracted', !!tsMatch);
    const formTs = tsMatch[1];
    const honey = await req('POST', '/add-priest', { form: { name: 'Bot Priest', rmf_hp_field: 'http://spam.example', rmf_form_ts: formTs } });
    check('honeypot filled -> 400', honey.status === 400, String(honey.status));
    const tooFast = await req('POST', '/add-priest', { form: { name: 'Fast Priest', rmf_hp_field: '', rmf_form_ts: formTs } });
    check('too-fast submit -> 400', tooFast.status === 400, String(tooFast.status));
    const forgedTs = await req('POST', '/add-priest', { form: { name: 'Forged Priest', rmf_hp_field: '', rmf_form_ts: 'aaa.bbb.ccc' } });
    check('forged form timestamp -> 400', forgedTs.status === 400, String(forgedTs.status));
    const noTs = await req('POST', '/add-priest', { form: { name: 'No Token Priest' } });
    check('missing form timestamp -> 400', noTs.status === 400, String(noTs.status));
    await sleep(2200);
    // Empty name: passes the bot guard, then fails the handler's own
    // validation before any database write. (A fully valid submit
    // would reach the dead database; several form handlers have no
    // try/catch around their insert, so that would crash the local
    // test server — pre-existing behaviour, not Batch 1's to fix.)
    const legit = await req('POST', '/add-priest', { form: { name: '', rmf_hp_field: '', rmf_form_ts: formTs } });
    check('legit timed submit passes guard to handler validation', legit.status === 400 && legit.text.includes('A name is required'), `${legit.status} ${legit.text.slice(0, 120)}`);

    // ---- server-scored trivia (P1-1) ----
    const forgedScore = await req('POST', '/api/trivia/score', { body: { name: 'Forge', points: 3000, correct: 3, ms: 9000 } });
    check('forged trivia 3000 without token -> 400', forgedScore.status === 400, String(forgedScore.status));
    const start = await req('POST', '/api/trivia/start', { body: {} });
    check('trivia start 200', start.status === 200 && !!start.json.token, String(start.status));
    check('start question has no correct/why', start.json.question && !('correct' in start.json.question) && !('why' in start.json.question));
    check('start question is today Q1', start.json.question.q === round.questions[0].q);
    let token = start.json.token;
    let finalToken = null;
    let totalEarned = 0;
    for (let step = 0; step < 3; step++) {
      const q = round.questions[step];
      const correctText = q.answers[q.correct];
      const answers = start.json.question ? start.json.question.answers : null;
      if (!answers) throw new Error('missing question payload');
      const answerIndex = answers.indexOf(correctText);
      const ans = await req('POST', '/api/trivia/answer', { body: { token, answerIndex, points: 99999 } });
      check(`answer ${step + 1} accepted, right, server points`, ans.status === 200 && ans.json.right === true && ans.json.earned > 900 && ans.json.earned <= 1000, JSON.stringify(ans.json));
      check(`answer ${step + 1} reveals why only after submit`, ans.json.why === q.why);
      totalEarned += ans.json.earned;
      const replay = await req('POST', '/api/trivia/answer', { body: { token, answerIndex } });
      check(`answer ${step + 1} token replay -> 400`, replay.status === 400, String(replay.status));
      if (step < 2) {
        const nxt = await req('POST', '/api/trivia/next', { body: { token: ans.json.nextToken } });
        check(`next ${step + 1} issues Q${step + 2} without answers`, nxt.status === 200 && nxt.json.question.q === round.questions[step + 1].q && !('correct' in nxt.json.question));
        const nextReplay = await req('POST', '/api/trivia/next', { body: { token: ans.json.nextToken } });
        check(`next ${step + 1} token replay -> 400`, nextReplay.status === 400, String(nextReplay.status));
        token = nxt.json.token;
        start.json.question = nxt.json.question;
      } else {
        finalToken = ans.json.finalToken;
        check('final points are server sum <= 3000', ans.json.points === totalEarned && ans.json.points <= 3000, `${ans.json.points} vs ${totalEarned}`);
        check('final correct = 3', ans.json.correct === 3);
      }
    }
    const tampered = await req('POST', '/api/trivia/answer', { body: { token: token.slice(0, -2) + 'xx', answerIndex: 0 } });
    check('tampered token -> 400', tampered.status === 400, String(tampered.status));
    const badName = await req('POST', '/api/trivia/score', { body: { name: 'fuck', token: finalToken, points: 3000 } });
    check('bad name -> 400 bad name (token preserved)', badName.status === 400 && badName.json.error === 'bad name', JSON.stringify(badName.json));
    const scorePost = await req('POST', '/api/trivia/score', { body: { name: 'Batch One', token: finalToken, points: 99999, correct: 3, ms: 1 } });
    check('honest final token passes guards (fails only at dead DB)', scorePost.status !== 400, String(scorePost.status));
    const scoreReplay = await req('POST', '/api/trivia/score', { body: { name: 'Batch One', token: finalToken } });
    check('final token replay -> 400', scoreReplay.status === 400, String(scoreReplay.status));

    // ---- arcade sessions (R2-3) ----
    const noSession = await req('POST', '/api/leaderboard/score', { body: { game: 'dash', parish: 'St. Test', city: 'Erie', state: 'PA', score: 100 } });
    check('arcade score without session -> 400', noSession.status === 400, String(noSession.status));
    const sess = await req('POST', '/api/leaderboard/session', { body: { game: 'dash' } });
    check('arcade session minted', sess.status === 200 && !!sess.json.token, String(sess.status));
    const impossible = await req('POST', '/api/leaderboard/score', { body: { game: 'dash', parish: 'St. Test', city: 'Erie', state: 'PA', score: 999999, session: sess.json.token } });
    check('arcade impossible score -> 400', impossible.status === 400, String(impossible.status));
    const tooFastScore = await req('POST', '/api/leaderboard/score', { body: { game: 'dash', parish: 'St. Test', city: 'Erie', state: 'PA', score: 100, session: sess.json.token } });
    check('arcade too-fast session -> 400 invalid session', tooFastScore.status === 400 && tooFastScore.json.error === 'invalid session', JSON.stringify(tooFastScore.json));
    const sess2 = await req('POST', '/api/leaderboard/session', { body: { game: 'dash' } });
    const wrongGame = await req('POST', '/api/leaderboard/score', { body: { game: 'maze', parish: 'St. Test', city: 'Erie', state: 'PA', score: 100, session: sess2.json.token } });
    check('arcade session for wrong game -> 400', wrongGame.status === 400, String(wrongGame.status));
    await sleep(2200); // dash minimum is 2000 ms
    const aged = await req('POST', '/api/leaderboard/score', { body: { game: 'dash', parish: 'St. Test', city: 'Erie', state: 'PA', score: 100, session: sess2.json.token } });
    check('aged arcade session passes guards (fails only at dead DB)', aged.status !== 400, String(aged.status));
    const agedReplay = await req('POST', '/api/leaderboard/score', { body: { game: 'dash', parish: 'St. Test', city: 'Erie', state: 'PA', score: 100, session: sess2.json.token } });
    // Dec 15, 2026 (games audit bug 7): a submission that never
    // saved (here: dead DB at the parish check; live: a rate limit)
    // does not consume the session, so the honest score can be
    // retried. Consumption still happens once, after the parish and
    // rate checks and before any score write, which a dead-DB test
    // cannot reach; test-autonomous-dec15 guards that order.
    check('unsaved arcade session stays retryable (not a replay)', agedReplay.status === aged.status && agedReplay.json.error !== 'invalid session', JSON.stringify(agedReplay.json));
    const forgedSession = await req('POST', '/api/leaderboard/score', { body: { game: 'dash', parish: 'St. Test', city: 'Erie', state: 'PA', score: 100, session: 'aaa.bbb.ccc' } });
    check('forged arcade session -> 400', forgedSession.status === 400, String(forgedSession.status));
  } finally {
    child.kill('SIGTERM');
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
