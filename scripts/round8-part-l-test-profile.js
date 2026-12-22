'use strict';
// Round 8 L-5: hidden test profile end to end. Creates one
// hidden_test priest (never listed, never in search/sitemap,
// noindex), sends a review and a removal request against it
// through the real forms on a local server with the inbound
// flow live, then forged / non-matching / correct confirmation
// emails through the real handler, plus the L-2 TOTP enrolment
// flow with a test owner secret. Deletes the test profile and
// everything attached to it, and the test TOTP enrolment.
// Screenshots land in ../ratemyfather-screenshots-l/.
//
// Manual only, never in npm test:
//   node scripts/round8-part-l-test-profile.js --run
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const totp = require('../lib/totp');
const crypto = require('crypto');

if (!process.argv.includes('--run')) {
  console.log('Refusing: pass --run. This creates and deletes a hidden test profile in the production database.');
  process.exit(2);
}
const ROOT = path.join(__dirname, '..');
for (const line of fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^"|"$/g, '');
}
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL, max: 2 });
const PORT = 3217;
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = path.join(ROOT, '..', 'ratemyfather-screenshots-l');
const report = { steps: [] };
let failures = 0;
function step(name, ok, detail) {
  report.steps.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function formTs(html) { return (html.match(/name="rmf_form_ts" value="([^"]+)"/) || [])[1]; }
async function postForm(url, fields, cookie) {
  return fetch(BASE + url, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams(fields).toString(),
  });
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  await pool.query("DELETE FROM inbound_email_log WHERE message_id LIKE '<l5-%'").catch(() => {});
  try { if ((await fetch(BASE + '/healthz')).ok) throw new Error(`port ${PORT} already serving; refusing to test against a stale server`); } catch (e) { if (!/fetch failed|ECONNREFUSED/.test(String(e && e.cause || e))) throw e; }
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT),
      DATABASE_URL: process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL,
      OWNER_SECRET: 'test-owner-secret-l', OWNER_TOTP_SECRET: '',
      INBOUND_EMAIL_LIVE: '1', INBOUND_EMAIL_SECRET: 'test-inbound-secret-l',
      RMF_ALLOW_HIDDEN_TEST: '1', RESEND_API_KEY: '', MAIL_WEBHOOK_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  let priestId = null; let removalId = null;
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(BASE + '/healthz')).ok; } catch (e) { await sleep(500); }
    }
    if (!up) throw new Error('local server did not come up: ' + log.slice(-500));

    // Hidden test profile.
    const ins = await pool.query(
      `INSERT INTO priests (name, parish, city, state, diocese_code, source, user_added, status,
         life_status, verification_status, vf_assignment_current, vf_current_as_of,
         assignment_location_type, website_url)
       VALUES ('Testprofile, Round8L', 'St. Test', 'Testville', 'PA', 'ERI', 'round8_l_test', false,
         'hidden_test', 'active', 'verified', true, CURRENT_DATE, 'parish', 'https://stmary.example.org')
       RETURNING id`);
    priestId = ins.rows[0].id;
    await pool.query(
      `INSERT INTO published_contact_emails (priest_id, email, source_url)
       VALUES ($1, 'stmaryoffice@gmail.com', 'https://stmary.example.org/contact') ON CONFLICT (email, source_url) DO UPDATE SET priest_id=EXCLUDED.priest_id`, [priestId]);
    step('hidden test profile created', !!priestId, `id ${priestId}`);

    const profile = await fetch(`${BASE}/priest/${priestId}`);
    step('profile opens under test gate with noindex', profile.status === 200 && (profile.headers.get('x-robots-tag') || '').includes('noindex'));
    const search = await (await fetch(`${BASE}/browse?q=Testprofile`)).text();
    step('not in search/browse', !search.includes(`/priest/${priestId}`) && !search.includes('St. Test'));
    const sitemap = await (await fetch(`${BASE}/sitemap.xml`)).text();
    step('not in sitemap', !sitemap.includes(`/priest/${priestId}`));

    // Review through the real form (star-only, auto-approved).
    const reviewForm = await (await fetch(`${BASE}/priest/${priestId}/review`)).text();
    await sleep(2200);
    const reviewRes = await postForm(`/priest/${priestId}/review`, {
      pace: '4', homily: '5', likability: '5', body: '', mass_context: '',
      attendance_duration: '', visit_timing: 'This week', attest: 'on',
      rmf_hp_field: '', rmf_form_ts: formTs(reviewForm),
    });
    const reviewHtml = await reviewRes.text();
    step('review submitted, thank-you screen', reviewRes.status === 200 && reviewHtml.includes('Thank you.'), `status ${reviewRes.status}`);

    // Removal request through the real form, outcome chosen up front.
    const correctForm = await (await fetch(`${BASE}/priest/${priestId}/correct?type=removal`)).text();
    step('outcome choice on form', correctForm.includes('Remove the profile and its reviews') && correctForm.includes('Keep the listing with ratings off'));
    await sleep(2200);
    const removalRes = await postForm('/correction', {
      priest_id: String(priestId), type: 'removal', details: '', role: 'priest',
      outcome: 'remove', contact: 'test@example.org', agree: 'on',
      rmf_hp_field: '', rmf_form_ts: formTs(correctForm),
    });
    const statusPath = removalRes.headers.get('location') || '';
    step('removal request redirects to private status page', removalRes.status === 303 && statusPath.startsWith('/removal/status/'), statusPath);
    const statusHtml = await (await fetch(BASE + statusPath)).text();
    const code = (statusHtml.match(/rcode[^"]*"><strong>([A-Z2-9]{6})<\/strong>/) || [])[1];
    step('status page shows six-character code and instruction',
      !!code && statusHtml.includes('remove@ratemyfather.com') && statusHtml.includes('from an address at your parish or diocese'), code || statusHtml.slice(statusHtml.indexOf('<main'), statusHtml.indexOf('<main') + 400));
    removalId = (await pool.query('SELECT id FROM removal_requests WHERE priest_id=$1 ORDER BY id DESC LIMIT 1', [priestId])).rows[0].id;

    const sendMail = (payload) => fetch(BASE + '/api/inbound-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-inbound-secret-l' },
      body: JSON.stringify({ to: 'remove@ratemyfather.com', subject: 'Confirmation', text: `My code is ${code}`, ...payload }),
    }).then((r) => r.json());

    const forged = await sendMail({
      from: 'pastor@stmary.example.org', messageId: '<l5-forged@test>',
      authenticationResults: 'mx.cloudflare.net; spf=fail smtp.mailfrom=office@stmary.example.org; dkim=fail header.d=stmary.example.org',
    });
    let life = (await pool.query('SELECT life_status FROM priests WHERE id=$1', [priestId])).rows[0].life_status;
    step('forged sender refused, nothing changes', forged.result === 'forged' && life === 'active', JSON.stringify(forged));

    const nonmatch = await sendMail({
      from: 'someone@otherparish.example.org', messageId: '<l5-nonmatch@test>',
      authenticationResults: 'mx.cloudflare.net; spf=pass smtp.mailfrom=someone@otherparish.example.org',
    });
    life = (await pool.query('SELECT life_status FROM priests WHERE id=$1', [priestId])).rows[0].life_status;
    const statusAfter = await (await fetch(BASE + statusPath)).text();
    step('non-matching address refused, status page says so',
      nonmatch.result === 'nonmatch' && life === 'active' && statusAfter.includes('could not match to the parish or diocese'),
      JSON.stringify(nonmatch));

    // Screenshot the status page (code visible, test only).
    await screenshot(BASE + statusPath, path.join(SHOTS, 'l5-status-nonmatch-mobile.png'), 390, 844);

    const correct = await sendMail({
      from: 'stmaryoffice@gmail.com', messageId: '<l5-correct@test>',
      authenticationResults: 'mx.cloudflare.net; dkim=pass header.d=gmail.com; spf=pass smtp.mailfrom=stmaryoffice@gmail.com',
    });
    life = (await pool.query('SELECT life_status FROM priests WHERE id=$1', [priestId])).rows[0].life_status;
    const statusFinal = await (await fetch(BASE + statusPath)).text();
    step('correct published-address email applies outcome at once',
      correct.result === 'confirmed' && life === 'removed' && statusFinal.includes('Confirmed.'),
      JSON.stringify(correct));
    await screenshot(BASE + statusPath, path.join(SHOTS, 'l5-status-confirmed-mobile.png'), 390, 844);

    const dup = await sendMail({
      from: 'stmaryoffice@gmail.com', messageId: '<l5-correct@test>',
      authenticationResults: 'mx.cloudflare.net; dkim=pass header.d=gmail.com',
    });
    step('retried delivery does not re-apply', dup.duplicate === true, JSON.stringify(dup));

    // L-2 TOTP enrolment with the test owner secret.
    const login = (secret, codeField) => postForm('/owner/login', { secret, code: codeField || '' });
    let res = await login('test-owner-secret-l');
    let cookie = (res.headers.get('set-cookie') || '').split(';')[0].replace('__Host-rmf_owner=', '__Host-rmf_owner=');
    // Local http: cookie is Secure, so pass it back manually.
    step('secret-only sign-in before enrolment', res.status === 200 && !!cookie);
    res = await postForm('/owner/totp/start', {}, cookie);
    const enrollHtml = await res.text();
    const grouped = (enrollHtml.match(/<strong>([A-Z2-7 ]{20,})<\/strong>/) || [])[1] || '';
    const secret32 = grouped.replace(/\s+/g, '');
    step('enrolment page shows QR and key', enrollHtml.includes('<svg') && secret32.length === 32);
    fs.writeFileSync(path.join(SHOTS, 'l2-enroll.html'), enrollHtml);
    await screenshot(BASE + '/owner/login', path.join(SHOTS, 'owner-login-mobile.png'), 390, 844);
    const counter = Math.floor(Date.now() / 30000);
    res = await postForm('/owner/totp/confirm', { code: totp.totpCode(secret32, counter - 1) }, cookie);
    const confirmHtml = await res.text();
    const recovery = [...confirmHtml.matchAll(/<strong>([A-Z2-7]{8}-[A-Z2-7]{8})<\/strong>/g)].map((m) => m[1]);
    step('confirm enrols and issues 8 recovery codes', confirmHtml.includes('Second factor on.') && recovery.length === 8);
    await postForm('/owner/logout', {}, cookie);
    res = await login('test-owner-secret-l');
    step('secret alone refused after enrolment', res.status === 403);
    res = await login('test-owner-secret-l', totp.totpCode(secret32, Math.floor(Date.now() / 30000)));
    cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    step('secret + app code accepted', res.status === 200);
    await postForm('/owner/logout', {}, cookie);
    res = await login('test-owner-secret-l', recovery[0]);
    cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    step('recovery code accepted once', res.status === 200);
    await postForm('/owner/logout', {}, cookie);
    res = await login('test-owner-secret-l', recovery[0]);
    step('recovery code reuse refused', res.status === 403);
    res = await login('test-owner-secret-l', recovery[1]);
    cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    res = await postForm('/owner/totp/disable', { code: recovery[2] }, cookie);
    step('disable with recovery code', res.status === 302);
    res = await login('test-owner-secret-l');
    step('secret-only sign-in again after disable', res.status === 200);
  } finally {
    child.kill('SIGKILL');
    // Delete the test profile and everything attached to it.
    if (priestId) {
      await pool.query("DELETE FROM inbound_email_log WHERE removal_request_id=$1 OR message_id LIKE '<l5-%'", [removalId]).catch(() => {});
      await pool.query('DELETE FROM removal_requests WHERE priest_id=$1', [priestId]).catch(() => {});
      await pool.query('DELETE FROM reviews WHERE priest_id=$1', [priestId]).catch(() => {});
      await pool.query('DELETE FROM published_contact_emails WHERE priest_id=$1', [priestId]).catch(() => {});
      await pool.query("DELETE FROM moderation_audit WHERE detail IN ('inbound_email','forged','nonmatch','published-address') AND target_id=$1", [removalId]).catch(() => {});
      await pool.query('DELETE FROM priests WHERE id=$1', [priestId]).catch(() => {});
      const left = (await pool.query('SELECT COUNT(*)::int AS n FROM priests WHERE id=$1', [priestId])).rows[0].n;
      step('test profile and attachments deleted', left === 0);
    }
    await pool.query('DELETE FROM owner_totp WHERE id=1').catch(() => {});
    await pool.query('DELETE FROM owner_recovery_codes').catch(() => {});
    await pool.query("DELETE FROM moderation_audit WHERE action IN ('owner_totp_enrolled','owner_totp_disabled','owner_recovery_code_used') AND created_at > NOW() - INTERVAL '1 hour'").catch(() => {});
    await pool.end();
  }
  fs.writeFileSync(path.join(SHOTS, 'l5-report.json'), JSON.stringify(report, null, 2));
  console.log(failures ? `${failures} L-5 failures` : 'L-5: all steps passed, test profile deleted');
  process.exit(failures ? 1 : 0);
}

async function screenshot(url, file, width, height) {
  try {
    const { chromium } = require(path.join(ROOT, '..', '.rmf-mobile-test', 'node_modules', 'playwright'));
    const exe = path.join(process.env.HOME, '.cache/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell');
    const browser = await chromium.launch({ args: ['--no-sandbox'], executablePath: exe });
    const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await sleep(600);
    await page.screenshot({ path: file, fullPage: true });
    await browser.close();
    console.log('screenshot', file);
  } catch (e) { console.log('screenshot failed', file, e.message); }
}

main().catch((e) => { console.error(e); process.exit(1); });
