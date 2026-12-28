'use strict';
// Per-request guessing cap for the six-character removal code
// (security audit Dec 28, 2026, attack 9: guess the login code).
// The per-IP submit limiter (5/hour) does not stop distributed
// guessing against one known request number, and the old phone code
// was only 24 bits. This guard counts failed code attempts per
// removal request across all sources; at the cap the caller
// invalidates the stored code hash, so further guesses have nothing
// to match even from fresh IPs. The count is also persisted in
// removal_requests.code_attempts (migration 039) when that column
// exists, so a deploy does not reset the budget; this in-memory map
// is the floor that works before the migration lands (Neon quota
// ride-out to Jan 1, 2027) and between restarts.
const MAX_CODE_ATTEMPTS = 10;

function createAttemptGuard(max = MAX_CODE_ATTEMPTS) {
  const failures = new Map(); // request id -> failed attempts this process
  return {
    max,
    // Record one failed attempt. persisted is the DB count when known
    // (already including this attempt), else null. Returns the
    // effective attempt total and whether the budget is exhausted.
    recordFailure(id, persisted) {
      const key = String(id);
      const local = (failures.get(key) || 0) + 1;
      failures.set(key, local);
      const attempts = Math.max(local, Number.isInteger(persisted) ? persisted : 0);
      return { attempts, exhausted: attempts >= max };
    },
    attemptsFor(id, persisted) {
      const local = failures.get(String(id)) || 0;
      return Math.max(local, Number.isInteger(persisted) ? persisted : 0);
    },
    reset(id) { failures.delete(String(id)); },
  };
}

module.exports = { createAttemptGuard, MAX_CODE_ATTEMPTS };
