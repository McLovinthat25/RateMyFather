'use strict';
// Batch 5 trust/operations offline tests (Dec 8, 2026). No
// production database, no network beyond a local dead-DB server
// spawn, no secrets. Verifies the foundations stay safe: flags
// off, detectors report-only, retention deletes nothing, health
// endpoint exposes bare status, staged schema stays out of
// migrations/, and no public claim is introduced.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawn, execFileSync } = require('child_process');
const lib = require('../lib/trust-operations');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let passed = 0; let failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.log(`FAIL - ${name}: ${e.message}`); }
}
async function checkAsync(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.log(`FAIL - ${name}: ${e.message}`); }
}

// T-1 verified replies: flag off means never labelled, even with a record.
check('T-1 all Phase 2 feature flags are off', () => {
  assert.deepStrictEqual(Object.values(lib.FEATURE_FLAGS), [false, false, false, false, false]);
});
check('T-1 reply cannot be labelled verified while flag off', () => {
  const rec = { verificationMethod: 'official_domain_email', verifiedAt: '2026-12-08T00:00:00Z', verifiedBy: 'owner' };
  assert.strictEqual(lib.canLabelReplyVerified(rec), false);
  assert.strictEqual(lib.canLabelReplyVerified(rec, { verifiedPriestReplies: true }), true);
  assert.strictEqual(lib.canLabelReplyVerified({ ...rec, verificationMethod: 'self_claimed' }, { verifiedPriestReplies: true }), false);
  assert.strictEqual(lib.canLabelReplyVerified(null, { verifiedPriestReplies: true }), false);
});

// T-4 appeals: disabled by default; even enabled it is queue-only.
check('T-4 appeals intake disabled and queue-only by design', () => {
  const input = { appealClass: 'priest_or_parish', newInformation: 'A dated parish bulletin naming the assignment.' };
  assert.strictEqual(lib.classifyAppealIntake(input).accepted, false);
  const on = lib.classifyAppealIntake(input, { appealsIntake: true });
  assert.strictEqual(on.accepted, true);
  assert.strictEqual(on.visibility, 'owner_queue_only');
  assert.strictEqual(on.action, 'none');
  assert.strictEqual(lib.classifyAppealIntake({ appealClass: 'reviewer', newInformation: input.newInformation }, { appealsIntake: true }).accepted, false);
});

// T-5 integrity detector: signals found, bodies/tokens never emitted, action none.
check('T-5 detector finds cluster/stacked/burst/spike/abuse-held, report only', () => {
  const base = { homily: 5, likability: 5, pace: 3, churchBeauty: null, body: '' };
  const rows = [];
  for (let i = 1; i <= 3; i++) rows.push({ id: i, priestId: 10, status: 'pending', createdAt: '2026-12-01T10:00:00Z', sourceKey: `s${i}`, ...base });
  rows.push({ id: 4, priestId: 11, status: 'approved', createdAt: '2026-12-01T10:00:00Z', sourceKey: 'dup', ...base, body: 'secret body text' });
  rows.push({ id: 5, priestId: 11, status: 'pending', createdAt: '2026-12-01T10:30:00Z', sourceKey: 'dup', ...base, body: 'secret body text' });
  for (let i = 0; i < 6; i++) rows.push({ id: 10 + i, priestId: 20 + i, status: 'approved', createdAt: '2026-12-02T09:00:00Z', sourceKey: 'burst', ...base, body: 'x' });
  for (let i = 0; i < 10; i++) rows.push({ id: 30 + i, priestId: 99, status: 'pending', createdAt: '2026-12-03T09:00:00Z', sourceKey: `sp${i}`, ...base, body: 'y' });
  rows.push({ id: 50, priestId: 12, status: 'pending', abuseFlag: true, createdAt: '2026-12-03T10:00:00Z', sourceKey: 'z', ...base, body: 'allegation text' });
  const r = lib.detectReviewIntegrity(rows);
  assert.strictEqual(r.action, 'none');
  assert.strictEqual(r.identicalStarOnlyClusters.length, 1);
  assert.strictEqual(r.identicalStarOnlyClusters[0].count, 3);
  assert.ok(r.stackedSameSource.some((g) => g.priestId === 11));
  assert.strictEqual(r.bursts.length, 1);
  assert.ok(r.spikes.some((g) => g.priestId === 99));
  assert.strictEqual(r.abuseFlaggedHeldCount, 1);
  const printed = JSON.stringify(r);
  assert.ok(!printed.includes('secret body') && !printed.includes('allegation text') && !printed.includes('burst"'), 'no body/token leakage');
});

// T-10 retention: no period = blocked, legal hold excluded, report only.
check('T-10 retention candidates require owner-set periods, legal hold excluded', () => {
  const now = new Date('2026-12-08T00:00:00Z');
  const records = [
    { id: 1, dataClass: 'rejected_review', createdAt: '2025-01-01T00:00:00Z' },
    { id: 2, dataClass: 'rejected_review', createdAt: '2025-01-01T00:00:00Z', legalHold: true },
    { id: 3, dataClass: 'search_miss', createdAt: '2025-01-01T00:00:00Z' },
    { id: 4, dataClass: 'rejected_review', createdAt: '2026-12-01T00:00:00Z' },
  ];
  const none = lib.retentionCandidates(records, {}, now);
  assert.strictEqual(none.candidates.length, 0);
  assert.deepStrictEqual(none.blockedClasses.sort(), ['rejected_review', 'search_miss']);
  const some = lib.retentionCandidates(records, { rejected_review: 365 }, now);
  assert.deepStrictEqual(some.candidates.map((c) => c.id), [1]);
  assert.strictEqual(some.action, 'report_only_no_deletes');
});
check('T-10/T-5 scripts contain no database or delete code', () => {
  for (const f of ['scripts/retention-dry-run.js', 'scripts/review-integrity-report.js', 'scripts/transparency-snapshot.js']) {
    const s = read(f);
    assert.ok(!/require\(['"]pg['"]\)|DATABASE_URL|DELETE FROM|pool\.query/.test(s), f);
  }
});

// T-9 transparency: counts only, refuses text fields and invented shapes.
check('T-9 transparency snapshot is counts-only and dated', () => {
  const counts = { reviewsPublished: 52, reviewsHeld: 3, reviewsRejected: 1, requestsReceived: 4, requestsResolved: 2, responsesPublished: 0 };
  const snap = lib.transparencySnapshot(counts, '2026-12-08');
  assert.strictEqual(snap.reviewsPublished, 52);
  assert.throws(() => lib.transparencySnapshot({ ...counts, note: 'text' }, '2026-12-08'));
  assert.throws(() => lib.transparencySnapshot({ ...counts, reviewsHeld: -1 }, '2026-12-08'));
  assert.throws(() => lib.transparencySnapshot(counts, 'Dec 8'));
});

// O-5 budgets + scripts run offline.
check('O-5 perf budget script passes on current assets', () => {
  const out = execFileSync(process.execPath, ['scripts/perf-budget.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.ok(out.includes('all within limits'));
  assert.strictEqual(lib.evaluatePerfBudgets({ a: 5 }, { a: 4 }).ok, false);
});

// O-2 secret scan: detects without leaking, repo scan clean, deps locked.
check('O-2 secret scanner reports type/line only, never the value', () => {
  const fake = 'x\n-----BEGIN ' + 'PRIVATE KEY-----\npostgres' + '://user:hunter2value@db.example.com/db\n';
  const findings = lib.scanTextForSecrets(fake);
  assert.strictEqual(findings.length, 2);
  assert.ok(!JSON.stringify(findings).includes('hunter2value'));
});
check('O-2 repo secret scan and dependency check pass offline', () => {
  const scan = execFileSync(process.execPath, ['scripts/secret-scan.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.ok(/0 finding/.test(scan), scan);
  const deps = execFileSync(process.execPath, ['scripts/dependency-check.js'], { cwd: ROOT, encoding: 'utf8' });
  assert.ok(deps.includes('0 problem'));
  assert.ok(fs.existsSync(path.join(ROOT, 'package-lock.json')));
  assert.ok(read('.github/dependabot.yml').includes('package-ecosystem: npm'));
});

// O-1 workflow exists locally, offline-only, honestly labelled not live.
check('O-1 workflow is offline-only and labelled not live', () => {
  const y = read('.github/workflows/offline-tests.yml');
  assert.ok(y.includes('NOT live yet'));
  assert.ok(y.includes('npm ci') && y.includes('npm test'));
  assert.ok(!/DATABASE_URL|secrets\./.test(y.replace(/#.*$/gm, '')), 'no secrets/prod DB in workflow steps');
});

// Staged schema stays out of migrations/ and fully commented.
check('staged trust schema is outside migrations and commented out', () => {
  const sql = read('scripts/staged-trust-operations-schema.sql');
  for (const line of sql.split('\n')) {
    if (line.trim()) assert.ok(line.trim().startsWith('--'), `uncommented SQL: ${line}`);
  }
  const migs = fs.readdirSync(path.join(ROOT, 'migrations'));
  assert.ok(!migs.some((f) => /trust|appeal|transparency|vitals|moderator/.test(f)), migs.join(','));
});

// Demo scripts execute and state their limits.
check('demo scripts run and state read-only/dry-run limits', () => {
  const a = execFileSync(process.execPath, ['scripts/review-integrity-report.js', '--demo'], { cwd: ROOT, encoding: 'utf8' });
  assert.ok(a.includes('no review state was changed') && !a.includes('held text never printed'));
  const b = execFileSync(process.execPath, ['scripts/retention-dry-run.js', '--demo', '--days', 'rejected_review=365'], { cwd: ROOT, encoding: 'utf8' });
  assert.ok(b.includes('nothing was deleted'));
  const c = execFileSync(process.execPath, ['scripts/transparency-snapshot.js', '--demo'], { cwd: ROOT, encoding: 'utf8' });
  assert.ok(c.includes('not site statistics') && c.includes('nothing was published'));
});

// Runbook covers O-3/O-4/O-6/O-7/O-8/A-3 with evidence limits.
check('runbook documents backups/monitoring/CWV/indexes/2FA/axe honestly', () => {
  const r = read('docs/RUNBOOK.md');
  for (const needle of ['no restore', 'drill', '/healthz', 'field Core Web Vitals',
    'concurrently cannot', 'second moderator', '@axe-core/playwright',
    'NOT live', 'AUTO_VERIFY', 'security.txt']) {
    assert.ok(r.toLowerCase().includes(needle.toLowerCase()), needle);
  }
  assert.ok(!/postgres:\/\/[^\s/:@]+:[^\s/@]+@/.test(r), 'no credential in runbook');
});

// Server: healthz present, limiter exemption narrow, auth untouched markers.
check('server healthz is bare-status and auth/moderation markers intact', () => {
  const s = read('server.js');
  assert.ok(s.includes("app.get('/healthz'"));
  assert.ok(s.includes("req.path === '/healthz'"));
  // Dec 24, 2026 Neon compute emergency: healthz is process-only
  // and must never query the database, or monitor polling keeps
  // Neon from scaling to zero and burns the monthly cap.
  assert.ok(s.includes("res.status(200).json({ status: 'ok', commit: deployCommit() })"));
  const healthzBody = s.slice(s.indexOf("app.get('/healthz'"), s.indexOf("app.get('/.well-known/security.txt'"));
  assert.ok(!healthzBody.includes('pool.query'), 'healthz must not query the database');
  assert.ok(s.includes('setInterval(() => refreshSiteChoices(), 24 * 60 * 60 * 1000)'), 'site-choices refresh is daily (Dec 28 spec step 5), not hourly');
  assert.ok(s.includes('RENDER_GIT_COMMIT') && s.includes('commit: deployCommit()'), 'healthz carries only the validated short deploy commit');
  assert.ok(s.includes('requireOwner'), 'owner auth still present');
});

async function httpChecks() {
  const PORT = 18937;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: 'postgres://u:p@127.0.0.1:9/db', OWNER_SECRET: 'test-owner-secret', SESSION_SECRET: 'test-session-secret' },
    stdio: 'ignore',
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/how`); up = r.status === 200; } catch { await sleep(200); }
    }
    assert.ok(up, 'local server came up');
    await checkAsync('O-4 healthz is process-only: 200 ok even with dead DB, bare body, no-store', async () => {
      const r = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.headers.get('cache-control'), 'no-store');
      assert.deepStrictEqual(await r.json(), { status: 'ok', commit: 'unknown' });
    });
    await checkAsync('O-4 healthz is not rate-limited like normal routes', async () => {
      let last = 0;
      for (let i = 0; i < 20; i++) last = (await fetch(`http://127.0.0.1:${PORT}/healthz`)).status;
      assert.strictEqual(last, 200); // ok, never 429
    });
    await checkAsync('anonymous /owner still refused after healthz change', async () => {
      const r = await fetch(`http://127.0.0.1:${PORT}/owner`);
      assert.ok([401, 403, 302].includes(r.status), `status ${r.status}`);
    });
  } finally {
    child.kill();
  }
}

httpChecks().then(() => {
  console.log(`\nBatch 5 trust/operations: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}).catch((e) => { console.error(e); process.exit(1); });
