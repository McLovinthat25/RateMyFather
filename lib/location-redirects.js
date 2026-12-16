'use strict';
// R6 persistent location redirects (Dec 16, 2026).
//
// Parish/location pages are derived from current priest rows, so a
// rename, retype or merge that removes every row behind an old URL
// would 404 it. Type moves where the group still exists already 301
// through the canonical check in locationPage; this table is for the
// URLs whose group is gone. Rows are written only by a future
// approved repair batch in the same action as the data change, with
// its batch id, so undo can delete exactly that batch's rows. No
// route or form writes redirects.
//
// Safety rules enforced here and in migration 029: both paths are
// parish/location paths on this site, a redirect never points at
// itself, 410 rows carry no destination, and lookup follows at most
// three hops and refuses a cycle rather than looping a visitor.

const LOCATION_PATH_RE = /^\/(parish|location)\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

function validateLocationRedirect(row) {
  const from = String((row && row.from_path) || '');
  const to = row && row.to_path != null ? String(row.to_path) : null;
  const status = Number((row && row.status_code) || 301);
  if (!LOCATION_PATH_RE.test(from)) return { ok: false, reason: 'bad-from-path' };
  if (status !== 301 && status !== 410) return { ok: false, reason: 'bad-status' };
  if (status === 410) return to ? { ok: false, reason: 'gone-has-destination' } : { ok: true, from, to: null, status };
  if (!to || !LOCATION_PATH_RE.test(to)) return { ok: false, reason: 'bad-to-path' };
  if (to === from) return { ok: false, reason: 'self-redirect' };
  return { ok: true, from, to, status };
}

// Look one path up, following a short chain if a later batch moved
// the destination again. Returns { status: 301, to } / { status: 410 }
// / null. A cycle, an over-long chain, an invalid row, or a missing
// table (migration still running in the background) all return null,
// so the caller serves its ordinary 404 and never a loop.
async function lookupLocationRedirect(query, path) {
  let current = String(path || '').toLowerCase();
  if (!LOCATION_PATH_RE.test(current)) return null;
  const seen = new Set([current]);
  for (let hop = 0; hop < 3; hop++) {
    let row;
    try {
      row = (await query('SELECT from_path, to_path, status_code FROM location_redirects WHERE from_path=$1', [current])).rows[0];
    } catch (e) { return null; }
    if (!row) return hop ? { status: 301, to: current } : null;
    const v = validateLocationRedirect(row);
    if (!v.ok) return null;
    if (v.status === 410) return { status: 410 };
    if (seen.has(v.to)) return null;
    seen.add(v.to);
    current = v.to;
    if (hop === 2) return { status: 301, to: current };
  }
  return null;
}

module.exports = { LOCATION_PATH_RE, validateLocationRedirect, lookupLocationRedirect };
