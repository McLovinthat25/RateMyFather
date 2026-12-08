'use strict';
// Batch 5 Phase 2 trust/operations foundations (Dec 8, 2026).
// Pure, offline logic only: no database, no network, no mail, no
// public surface. Everything that needs an owner/legal/account
// decision is feature-flagged OFF here and staged in docs/RUNBOOK.md
// plus the owner/legal packet. Nothing in this module publishes,
// deletes, holds, approves, or labels anything by itself; the
// existing screening/moderation code remains the only authority
// for review state, and verification_facts remains the authority
// for priest facts.

// All Phase 2 trust features start off. Turning any of these on is
// an owner decision (and, for verified replies, needs a recorded
// identity-check standard first). Code must check the flag AND the
// record-level evidence before making any public claim.
const FEATURE_FLAGS = Object.freeze({
  verifiedPriestReplies: false, // T-1: no "verified" label until standard set
  appealsIntake: false, // T-4: no appeal form/route until scope decided
  transparencyArchive: false, // T-9: snapshots staged, none published
  fieldCoreWebVitals: false, // O-6: no tracker/beacon until privacy decided
  secondModerator: false, // O-8/T-3: auth unchanged, single owner secret
});

// T-1: a reply may only ever be labelled verified when the feature
// is on AND the owner recorded a concrete identity check. The
// official-domain claim (reply sent from a parish/diocese-published
// address) is one allowed method, staged for owner approval; it is
// not asserted anywhere today. Contact details are never part of
// the public record this function inspects.
const REPLY_VERIFICATION_METHODS = Object.freeze([
  'official_domain_email', // staged: address published by parish/diocese
  'owner_callback', // staged: owner called a published number
  'in_person', // staged: owner met the priest
]);
function canLabelReplyVerified(record, flags = FEATURE_FLAGS) {
  if (!flags || flags.verifiedPriestReplies !== true) return false;
  if (!record || typeof record !== 'object') return false;
  if (!REPLY_VERIFICATION_METHODS.includes(record.verificationMethod)) return false;
  if (!record.verifiedAt || Number.isNaN(Date.parse(record.verifiedAt))) return false;
  if (!record.verifiedBy || typeof record.verifiedBy !== 'string') return false;
  return true;
}

// T-4 appeals design validator (not wired to any route). Appeals,
// if the owner ever enables them, are queue-only: intake never
// publishes, never un-holds, and never changes a rating. Anonymous
// reviewers cannot be notified, so reviewer appeals are not an
// operable class; the staged classes are priest/parish and
// legal-notice reconsideration with new information.
const APPEAL_CLASSES = Object.freeze(['priest_or_parish', 'legal_notice']);
function classifyAppealIntake(input, flags = FEATURE_FLAGS) {
  if (!flags || flags.appealsIntake !== true) {
    return { accepted: false, reason: 'appeals_not_enabled', visibility: 'none', action: 'none' };
  }
  const cls = input && input.appealClass;
  if (!APPEAL_CLASSES.includes(cls)) {
    return { accepted: false, reason: 'unknown_appeal_class', visibility: 'none', action: 'none' };
  }
  if (!input.newInformation || String(input.newInformation).trim().length < 10) {
    return { accepted: false, reason: 'new_information_required', visibility: 'none', action: 'none' };
  }
  return {
    accepted: true,
    reason: 'queue_for_owner',
    visibility: 'owner_queue_only', // never public, held stays held
    action: 'none', // intake itself changes no review state
  };
}

// T-5 review integrity signals: read-only detector over exported
// rows. Output is counts and internal ids only. Review bodies,
// contact details, and source tokens are never copied into the
// report (source is used only as an opaque grouping key and is
// reported as a count of distinct sources, never the value).
// The detector recommends owner review; it never deletes, holds,
// or approves anything beyond existing moderation. Held reviews
// (including the Amthor cluster) stay held.
function detectReviewIntegrity(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const clusterMin = opts.clusterMin || 3;
  const burstLimit = opts.burstLimit || 5; // mirrors screening BURST_LIMIT
  const spikeThreshold = opts.spikeThreshold || 10; // mirrors SPIKE_THRESHOLD
  const byKey = (keyFn) => {
    const m = new Map();
    for (const r of list) {
      const k = keyFn(r);
      if (k == null) continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return m;
  };
  // Identical star-only clusters: same priest, same star tuple, no body.
  const starKey = (r) => {
    if (r.body && String(r.body).trim()) return null;
    return [r.priestId, r.homily, r.likability, r.pace, r.churchBeauty].join('|');
  };
  const identicalStarOnlyClusters = [...byKey(starKey).values()]
    .filter((g) => g.length >= clusterMin)
    .map((g) => ({
      priestId: g[0].priestId,
      count: g.length,
      reviewIds: g.map((r) => r.id),
      statuses: [...new Set(g.map((r) => r.status))],
    }));
  // Same source, more than one live (non-rejected) review of a priest.
  const stacked = [...byKey((r) => (r.sourceKey && r.status !== 'rejected'
    ? `${r.priestId}|${r.sourceKey}` : null)).values()]
    .filter((g) => g.length > 1)
    .map((g) => ({ priestId: g[0].priestId, count: g.length, reviewIds: g.map((r) => r.id) }));
  // Burst: one source over the hourly limit (rolling hour buckets
  // by submitted timestamp; exact windowing stays in screening).
  const bursts = [...byKey((r) => {
    if (!r.sourceKey || !r.createdAt) return null;
    const t = Date.parse(r.createdAt);
    if (Number.isNaN(t)) return null;
    return `${r.sourceKey}|${Math.floor(t / 3600000)}`;
  }).values()]
    .filter((g) => g.length > burstLimit)
    .map((g) => ({ count: g.length, reviewIds: g.map((r) => r.id) }));
  // Spike: one priest at/over the 24h force-hold threshold in a day bucket.
  const spikes = [...byKey((r) => {
    if (!r.createdAt) return null;
    const t = Date.parse(r.createdAt);
    if (Number.isNaN(t)) return null;
    return `${r.priestId}|${Math.floor(t / 86400000)}`;
  }).values()]
    .filter((g) => g.length >= spikeThreshold)
    .map((g) => ({ priestId: g[0].priestId, count: g.length, reviewIds: g.map((r) => r.id) }));
  const abuseFlaggedHeld = list.filter((r) => r.abuseFlag && r.status === 'pending');
  return {
    action: 'none', // report only; existing moderation decides
    totalRows: list.length,
    identicalStarOnlyClusters,
    stackedSameSource: stacked,
    bursts,
    spikes,
    abuseFlaggedHeldCount: abuseFlaggedHeld.length,
    abuseFlaggedHeldIds: abuseFlaggedHeld.map((r) => r.id),
  };
}

// T-10 retention: candidate reporting only. A data class with no
// owner-set period produces NO candidates (blocked, not guessed).
// Legal-hold records are always excluded. Approved (published)
// reviews are never generic retention candidates. This function
// deletes nothing; scripts/retention-dry-run.js prints its output.
const RETENTION_CLASSES = Object.freeze([
  'held_review', 'rejected_review', 'report', 'correction',
  'legal_notice', 'search_miss', 'audit_log', 'game_score',
]);
function retentionCandidates(records, policyDays, now = new Date()) {
  const list = Array.isArray(records) ? records : [];
  const policy = policyDays || {};
  const candidates = [];
  const blockedClasses = [];
  const seenBlocked = new Set();
  for (const r of list) {
    if (!RETENTION_CLASSES.includes(r.dataClass)) continue;
    if (r.legalHold) continue;
    const days = policy[r.dataClass];
    if (!Number.isFinite(days) || days <= 0) {
      if (!seenBlocked.has(r.dataClass)) { seenBlocked.add(r.dataClass); blockedClasses.push(r.dataClass); }
      continue;
    }
    const t = Date.parse(r.createdAt);
    if (Number.isNaN(t)) continue;
    const ageDays = Math.floor((now.getTime() - t) / 86400000);
    if (ageDays >= days) candidates.push({ id: r.id, dataClass: r.dataClass, ageDays });
  }
  return { action: 'report_only_no_deletes', candidates, blockedClasses };
}

// T-9 transparency snapshot: counts only, allow-listed keys, dated.
// Refuses text/free-form fields so held review content, allegation
// text, or contact details can never ride into an archive entry.
// Publishing snapshots stays staged (feature flag off); this only
// validates a snapshot the owner might one day publish. Numbers
// must come from the live moderation counts query, never invented.
const TRANSPARENCY_KEYS = Object.freeze([
  'reviewsPublished', 'reviewsHeld', 'reviewsRejected',
  'requestsReceived', 'requestsResolved', 'responsesPublished',
]);
function transparencySnapshot(counts, dateStr) {
  if (!counts || typeof counts !== 'object') throw new Error('counts required');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) throw new Error('date must be YYYY-MM-DD');
  const out = { date: dateStr };
  for (const k of TRANSPARENCY_KEYS) {
    const v = counts[k];
    if (!Number.isInteger(v) || v < 0) throw new Error(`count ${k} must be a non-negative integer`);
    out[k] = v;
  }
  for (const k of Object.keys(counts)) {
    if (!TRANSPARENCY_KEYS.includes(k)) throw new Error(`unexpected field ${k}: snapshots are counts only`);
  }
  return Object.freeze(out);
}

// O-5 performance budgets: pure evaluation over measured bytes.
function evaluatePerfBudgets(measurements, budgets) {
  const results = Object.keys(budgets).map((name) => {
    const actual = measurements[name];
    const limit = budgets[name];
    return { name, actual, limit, ok: Number.isFinite(actual) && actual <= limit };
  });
  return { ok: results.every((r) => r.ok), results };
}

// O-2 secret scanning: pattern detection that reports only the
// pattern type and line number, never the matched value. This is
// a tripwire for obvious leaks, not a substitute for GitHub secret
// scanning / push protection (owner dashboard, staged in runbook).
const SECRET_PATTERNS = Object.freeze([
  { type: 'private_key_block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { type: 'postgres_url_with_password', re: /postgres(?:ql)?:\/\/[^\s/:@]+:[^\s/@]+@/ },
  { type: 'aws_access_key_id', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { type: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { type: 'generic_assigned_secret', re: /\b(?:OWNER_SECRET|SESSION_SECRET|DATABASE_URL)\s*=\s*['"][^'"]{8,}['"]/ },
]);
function scanTextForSecrets(text) {
  const findings = [];
  String(text || '').split('\n').forEach((line, i) => {
    for (const p of SECRET_PATTERNS) {
      // Loopback database URLs are local test fixtures (the offline
      // suites spawn against 127.0.0.1:9), not leaked credentials.
      if (p.type === 'postgres_url_with_password' && /@(127\.0\.0\.1|localhost)[:/]/.test(line)) continue;
      if (p.re.test(line)) findings.push({ type: p.type, line: i + 1 });
    }
  });
  return findings; // values deliberately never included
}

// O-4 health payload: bare status only. No version, counts, host,
// or configuration detail is ever exposed.
function healthPayload(dbOk) {
  return { status: dbOk ? 'ok' : 'degraded' };
}

module.exports = {
  FEATURE_FLAGS,
  REPLY_VERIFICATION_METHODS,
  canLabelReplyVerified,
  APPEAL_CLASSES,
  classifyAppealIntake,
  detectReviewIntegrity,
  RETENTION_CLASSES,
  retentionCandidates,
  TRANSPARENCY_KEYS,
  transparencySnapshot,
  evaluatePerfBudgets,
  scanTextForSecrets,
  healthPayload,
};
