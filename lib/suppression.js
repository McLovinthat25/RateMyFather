'use strict';
// Voluntary opt-out / removal suppression (Dec 16, 2026).
//
// RateMyFather is a voluntary service: a priest who asks to be
// removed stays removed. His row is kept (never hard-deleted) with
// life_status 'removed', the same unpublished status a removal from
// ministry and a merge loser carry, so every publish path must
// refuse to revive a removed row and refuse to recreate the same
// man as a new row. 'opted_out' is recognised here too so a future
// dedicated status is suppressed by these guards from day one; it
// is deliberately NOT an accepted life status yet, because the
// public filters exclude 'removed' and adding a new status without
// sweeping every filter could publish someone who opted out.
//
// No schema change: the removed rows themselves are the suppression
// list. A new candidate matches one only on the same normalised
// name (accents, punctuation, titles, suffixes, name order and a
// missing middle initial ignored; conflicting initials do not
// match) PLUS a corroborating identity key when one is available:
// same ordination year, diocese code, state, or parish. A
// conflicting ordination year means a different man and never
// matches. A candidate carrying no identity keys at all cannot be
// told apart from the removed man, so the name alone suppresses it.

const SUPPRESSED_LIFE_STATUSES = ['removed', 'opted_out'];
const SUPPRESSED_REASON = 'suppressed-removed-or-opted-out';
const NAME_NOISE = new Set(['rev', 'reverend', 'fr', 'father', 'msgr', 'monsignor', 'deacon', 'dr', 'jr', 'sr', 'ii', 'iii', 'iv']);

function isSuppressedLifeStatus(v) {
  return SUPPRESSED_LIFE_STATUSES.includes(String(v || '').trim().toLowerCase());
}

function nameTokens(name) {
  return String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/)
    .filter((t) => t && !NAME_NOISE.has(t));
}

// { core: sorted full tokens, initials: single letters } or null.
function normalizedPersonName(name) {
  const tokens = nameTokens(name);
  const core = tokens.filter((t) => t.length > 1).sort();
  if (core.length < 2) return null;
  return { core: core.join(' '), initials: tokens.filter((t) => t.length === 1) };
}

function namesMatch(a, b) {
  const x = normalizedPersonName(a);
  const y = normalizedPersonName(b);
  if (!x || !y || x.core !== y.core) return false;
  if (x.initials.length && y.initials.length
    && !x.initials.some((i) => y.initials.includes(i))) return false;
  return true;
}

function sameText(a, b) {
  const norm = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const x = norm(a);
  return !!x && x === norm(b);
}

// Would publishing/inserting candidate recreate suppressed?
function suppressionMatch(candidate, suppressed) {
  if (!candidate || !suppressed || !namesMatch(candidate.name, suppressed.name)) return false;
  const ordA = Number(candidate.ordination_year) || null;
  const ordB = Number(suppressed.ordination_year) || null;
  if (ordA && ordB && ordA !== ordB) return false; // a different man
  if (ordA && ordA === ordB) return true;
  if (candidate.diocese_code && candidate.diocese_code === suppressed.diocese_code) return true;
  if (sameText(candidate.state, suppressed.state)) return true;
  if (sameText(candidate.parish, suppressed.parish)) return true;
  // No identity keys to tell them apart: the name alone stands.
  return !ordA && !candidate.diocese_code && !candidate.state && !candidate.city && !candidate.parish;
}

// The removed/opted-out row this candidate would recreate, or null.
// Removed rows are few and publish paths are not hot, so one small
// read per publish/insert is the whole cost; no new table.
async function findSuppressedMatch(query, candidate, excludeId) {
  const rows = (await query(
    `SELECT id, name, parish, city, state, diocese_code, ordination_year, life_status
       FROM priests WHERE life_status IN ('removed','opted_out')`)).rows;
  return rows.find((r) => Number(r.id) !== Number(excludeId) && suppressionMatch(candidate, r)) || null;
}

module.exports = {
  SUPPRESSED_LIFE_STATUSES, SUPPRESSED_REASON, isSuppressedLifeStatus,
  normalizedPersonName, namesMatch, suppressionMatch, findSuppressedMatch,
};
