# RateMyFather runbook

Batch 5 Phase 2 trust/operations (Dec 8, 2026). This file contains
no secret values, only names and steps. The Nov 24 Google Doc
runbook still exists; this repo copy is the one that survives
account issues. Review quarterly and after any incident. Date each
edit.

Standing guardrails restated: no fabricated reviews, no paid
placement, no unverified allegations published, moderation/legal/
abuse controls and owner auth are never weakened, burgundy/amber
identity stays, pace is out of overall, church beauty is separate,
held reviews are never live, historical listings are never current,
verification_facts is the fact authority. E1 Erie test runs through
Dec 17, 2026: do not change the Erie URL/title/meta/link prominence,
do not launch E2, do not expand Mass times. Migrations auto-run on
boot, so new schema is staged in `scripts/staged-*.sql`, never added
to `migrations/` without a deliberate deploy decision.

## Deploy and rollback

- Deploy: push to GitHub main, then Render dashboard, ratemyfather
  service, Manual Deploy, Deploy latest commit. Verify live: home,
  browse, about, owner login render; anonymous `/owner` is 403;
  `/healthz` returns `{"status":"ok"}`.
- Rollback: Render dashboard, Deploys, redeploy the previous known
  good commit. Code rollback does not undo data writes or applied
  migrations; migrations are idempotent and additive by convention,
  so a code rollback is normally safe. If a migration itself is the
  problem, stop and use the restore path below; do not hand-edit
  production tables to improvise.
- render.yaml hazard: the file declares `plan: free` and
  `AUTO_VERIFY: "off"` (off matches live since Batch 1). If the
  service is not blueprint-managed, the dashboard is truth. Never
  blueprint-sync without first reconciling plan and every env var
  against the dashboard. AUTO_VERIFY on/off is an owner decision.

## Environment variables (names only)

- `DATABASE_URL`: Neon Postgres connection string. Set in Render
  dashboard only. Rotate in Neon, then update Render, redeploy.
- `OWNER_SECRET`: owner login secret. Rotate in Render dashboard;
  rotation signs out nothing by itself once SESSION_SECRET is set,
  but treat it as a full credential rotation anyway.
- `SESSION_SECRET`: staged, owner-set. While unset, sessions sign
  with OWNER_SECRET exactly as before. Owner step: Render
  Environment, set a fresh random value of at least 32 characters,
  save, Manual Deploy, confirm still signed in. Rotating it signs
  the owner out everywhere.
- `AUTO_VERIFY`: `off` live (owner decision to change). `on` applies
  verified changes, `research` attaches findings only.
- `GOOGLE_SITE_VERIFICATION` / `GOOGLE_SITE_VERIFICATION_FILE`:
  Search Console verification, owner-set if used.
- Never put a value in this repo, in render.yaml, or in a report.
  `scripts/secret-scan.js` is an offline tripwire only.

## O-1 integrity CI

- `npm test` runs the offline Batch 1-5 suites: no secrets, no
  production database, no network to the live site. Suites spawn
  server.js against a deliberately unreachable DATABASE_URL or use
  pure/fake-DB logic.
- `.github/workflows/offline-tests.yml` exists locally (Node 20,
  npm ci, node --check, npm test, perf budget, secret scan,
  dependency check) but is NOT live: GitHub returned 404 for the
  workflow path on push, likely token workflow scope. Do not claim
  CI is running until a workflow run is visible in GitHub Actions.
  Owner step: push with a credential that has workflow scope, then
  confirm a green run.
- Live-DB harnesses (integrity-check, stats-consistency,
  chatbot-regression, test-auto-verify, smoke-test) stay manual,
  read-only where they touch production, never PR CI. Smoke test
  posts data: local seeded DB only, never production.

## O-2 dependency and secret scanning

- `package-lock.json` is present (lockfile v3); `npm ci` is the
  reproducible install. `scripts/dependency-check.js` verifies
  declared deps are locked, offline.
- `.github/dependabot.yml` is staged locally (weekly, grouped
  minor/patch, majors separate, never auto-merge). It takes effect
  only once pushed and enabled in GitHub settings.
- `npm audit --audit-level=high` needs registry access: run it in
  CI or manually, not in offline tests. Triage: patch/minor via
  Dependabot PR, major only as a deliberate upgrade with full
  offline suites plus a live check.
- GitHub secret scanning + push protection: owner dashboard step
  (Settings, Code security). Availability depends on repo
  visibility/plan; verify there, do not assume. A history scan has
  not been done; if a real secret is ever found in history, rotate
  it first, then rewrite history. Rotate-on-find: OWNER_SECRET,
  SESSION_SECRET, DATABASE_URL per the env section above, then
  revoke owner sessions by rotating SESSION_SECRET.

## O-3 backups and restore (evidence limits stated plainly)

What exists today: row-level before-state snapshots and Undo for
auto-verify/owner-apply changes. That protects single records. It
is not a database backup.

What is NOT evidenced: no Neon PITR window has been verified from
this repo, no logical dump schedule exists in repo, and no restore
drill has been performed or timed. Do not claim a tested restore
until the drill below is actually run and recorded here with date,
branch, duration, and integrity result.

Owner steps to close O-3:
1. Neon console: record the project plan, PITR/restore window, and
   storage limits actually in force (the $5 add-on state and
   whether the restore window needs a higher plan are unverified
   from code).
2. Decide the logical backup: scheduled `pg_dump` to private
   storage the owner controls, or Neon branch snapshots on a
   schedule. Destination and credential are owner decisions; no new
   third party without approval. A dump contains review token
   hashes and correction contact details: private and encrypted.
3. Restore drill, quarterly: restore into a Neon branch (never
   over production), point a local server at the branch with
   DATABASE_URL, run `scripts/integrity-check.js` read-only
   against it, record date/duration/result here. RPO is the dump
   interval or PITR window, whichever is real; state it honestly
   (daily dump means up to 24h of reviews could be lost).
4. Rebuild inventory: env var names (above), DNS record export from
   the registrar, Cloudflare rules list (below), domain renewal
   date and payment method confirmed working.

## O-4 monitoring and health

- `GET /healthz` (Batch 5; changed Dec 24, 2026): returns
  `{"status":"ok","commit":"<12-char deploy sha>"}` for process
  health only. It deliberately never queries the database: the
  old 30s-cached ping meant any monitor polling every 30s kept
  Neon compute from scaling to zero and burned the monthly
  compute cap (98% of 250 CU-hours by Dec 24). A dead database
  therefore no longer flips healthz to 503; check a real page
  and Neon status for database health. `Cache-Control: no-store`,
  exempt from the global rate limiter so a monitor is not
  throttled. It exposes no counts or configuration.
- Uptime checking is staged, owner/account: Cloudflare Health
  Checks if the plan allows, or a GitHub Actions cron curl (best
  effort, delayed; document that limit). Alert to the site mailbox
  (forwarding to the owner inbox is already verified). No new
  third-party error tracker without owner approval; errors today go
  to Render logs via console.error, reviewed manually.
- Weekly manual log review until alerting exists: login failures
  (hashed IP only), migration failures, 500s.

## O-5 performance budgets

- `npm run perf:budget` (scripts/perf-budget.js): offline asset
  sizes and gzip, homepage transfer estimate with a documented
  12KB gzip HTML allowance, 100KB ceiling (Batch 3 measured
  82,351 bytes real). Budgets ratchet down only; raising one needs
  owner sign-off recorded here with the reason.

## O-6 field Core Web Vitals (staged design, no tracker added)

- Design: first-party only. A small fingerprinted script using
  PerformanceObserver (LCP, CLS, INP via event timing, TTFB from
  navigation timing), sendBeacon to a same-origin endpoint that
  validates template allow-list, metric name, and value ranges,
  storing daily aggregates only (staged `vitals_daily` table): no
  IP, no user agent, no per-visitor rows.
- Blocked on owner/privacy decision: consent basis (gate on the
  same analytics consent state, or document an essential-only
  basis) and the matching privacy-page wording. Until then
  `fieldCoreWebVitals` stays false and no beacon ships. GA4 remains
  the only measurement, with its known limits.

## O-7 edge caching and browse indexes (staged)

- Origin state: fingerprinted static assets are immutable-cached,
  bare assets 1 day, HTML is `private, no-cache` because it carries
  a per-request CSP nonce. Cloudflare edge HIT for static/`?v=`
  URLs needs a dashboard cache rule (owner step): cache static
  extensions and `?v=` URLs, respect origin headers, never cache
  HTML, `/owner`, or `/api`. HTML edge caching stays blocked until
  inline scripts are externalized and the nonce leaves the HTML.
- Browse indexes: staged trigram/composite SQL in
  `scripts/staged-trust-operations-schema.sql`, commented out.
  Requires EXPLAIN evidence on a branch copy; CREATE INDEX
  CONCURRENTLY cannot run in the boot migration pattern.
- Also staged from earlier batches: one-hop www/http redirect rule
  and HSTS includeSubDomains, both Cloudflare/DNS owner steps after
  a subdomain inventory. Never add HSTS preload without a separate
  owner decision.

## O-8 second moderator and 2FA (staged design, auth unchanged)

Current state, unchanged by Batch 5: single shared OWNER_SECRET,
login lockout (5 failures/IP/15min, growing back-off to 4h), 12h
server-side sessions with logout revocation, moderation_audit log
without individual actor identity. No 2FA, no second moderator.

Staged design if the owner approves: individual moderator accounts
(staged schema), TOTP as second step after the secret (RFC 6238
with node crypto, no new dependency; enrolment shown once behind
an existing owner session), hashed single-use recovery codes,
lockout counting TOTP failures too, actor stamped on every audit
row, least-privilege roles (moderator cannot change auth, toggles,
or legal handling unless granted), session list and revoke-all.
Lockout-of-sole-moderator plan is mandatory before enabling:
recovery codes stored offline by the owner plus a documented
env-var disable path. WebAuthn passkeys are the stronger later
option. Implementation needs explicit owner go-ahead because it
changes login.

## Trust features staged in Batch 5

- T-1 verified replies: publish path exists, identity is not
  verified, and no public copy claims otherwise. Foundation:
  `canLabelReplyVerified` requires the feature flag plus a recorded
  method/date/actor; staged columns in the schema file. The
  official-domain claim (reply from a parish/diocese-published
  address) is staged for owner approval. No mail infrastructure is
  assumed; the site sends no email today.
- T-4 appeals: design validator only (`classifyAppealIntake`),
  queue-only, held stays held, anonymous reviewers cannot be
  notified so reviewer appeals are not operable. Scope is an
  owner/legal decision in the packet.
- T-5 integrity signals: `scripts/review-integrity-report.js`
  read-only detector (identical star-only clusters, stacked
  same-source, bursts, spikes, abuse-flagged held). Report only;
  it changes no review state. The Amthor cluster remains held for
  the owner's ruling.
- T-9 transparency archive: counts-only snapshot validator
  (`scripts/transparency-snapshot.js`); publishing staged until
  owner chooses cadence/placement. Never backfill invented numbers.
- T-10 retention: `scripts/retention-dry-run.js` reports candidates
  only, no delete path exists. Periods per data class are
  owner/legal decisions; legal-hold records always excluded.

## A-3 axe CI foundation (staged exact setup)

No axe dependency is present and none was added: axe needs a real
browser to mean anything, and this environment has no browser
tooling, so a half-wired dependency would fake coverage. Exact
staged setup when the owner approves adding devDependencies:
`npm i -D @axe-core/playwright playwright`, `npx playwright install
--with-deps chromium`, then a CI job that boots server.js against
an ephemeral seeded Postgres, visits `/`, `/browse`, a priest
profile, `/games`, `/how`, `/legal`, runs AxeBuilder with
wcag2a/wcag2aa tags, and fails on serious/critical violations.
Until that job is green in GitHub Actions, axe coverage is not
claimed. A-1 screen-reader pass and A-8 usability testing are
human tasks, staged; contrast checking is already automated
(`scripts/contrast-check.js`).

## Incident checklist

- Site down: check `/healthz`, Render service status and recent
  deploys, Neon status. Roll back code first if a deploy correlates.
- Database down/degraded: healthz stays 200 (process-only since
  Dec 24, 2026), so check a real page and Neon status; do not point
  production at a branch or dump without the O-3 restore procedure.
- Suspected compromise: rotate OWNER_SECRET and SESSION_SECRET
  (signs out all sessions), rotate DATABASE_URL in Neon, review
  moderation_audit and Render logs, then re-issue.
- Bad content published: owner queue reject/delete per moderation
  policy; held/allegation material is never published to "show"
  anyone. Legal notices go through the existing legal queue.
- Domain/DNS: registrar is GoDaddy; confirm auto-renew and payment
  method before expiry (an expired payment method was flagged
  Nov 2, 2026). Copy email records before any nameserver change.
  security.txt Expires 2027-12-08: renew before then.
