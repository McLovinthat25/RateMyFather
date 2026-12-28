'use strict';
// Database-outage handling (Dec 28, 2026, Mikey's spec steps 1-3).
// When Neon is unreachable (quota suspension, connection failure),
// database pages answer 503 with Retry-After and noindex, never 500,
// with an honest notice instead of empty results or "give it a
// minute". The January 1 wording is date-gated: it is only claimed
// while the known Neon monthly reset is still ahead, so the copy
// can never go stale and lie after the reset.

const NEON_RESET_AT = Date.parse('2027-01-01T05:00:00Z'); // midnight ET Jan 1, 2027

const DB_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND',
  'EAI_AGAIN', '57P03', // cannot_connect_now
  '53300', // too_many_connections
  '08000', '08001', '08003', '08004', '08006', '08007', '08P01',
]);

const DB_ERROR_MESSAGE_RE = /quota|compute (?:hours|limit|quota)|suspended|connection terminated|terminating connection|timeout expired|connection timeout|pool.*timeout|server closed the connection|the database system is (?:starting up|shutting down)|remaining connection slots|too many clients/i;

function isDbUnavailable(err) {
  if (!err) return false;
  if (err.code && DB_ERROR_CODES.has(String(err.code))) return true;
  // Neon quota suspension surfaces as an HTTP-flavoured error from
  // the pooler; the message is the reliable signal.
  return DB_ERROR_MESSAGE_RE.test(String(err.message || err));
}

function outageNotice(now = Date.now()) {
  return now < NEON_RESET_AT
    ? 'Profiles, reviews and requests return on January 1. The directory database is paused until then, so search and forms cannot load right now. Nothing you submitted earlier is lost.'
    : 'Profiles, reviews and requests are temporarily unavailable while the directory database is unreachable. Nothing you submitted earlier is lost. Please try again later.';
}

function retryAfterSeconds(now = Date.now()) {
  if (now < NEON_RESET_AT) return Math.max(60, Math.ceil((NEON_RESET_AT - now) / 1000));
  return 3600;
}

module.exports = { NEON_RESET_AT, isDbUnavailable, outageNotice, retryAfterSeconds };
