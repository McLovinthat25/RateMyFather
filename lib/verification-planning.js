'use strict';
// Burn-down / cadence arithmetic (Batch 4, D-3 + D-6, Dec 8, 2026).
// Pure functions over counts: no database, no fetching, no writes.
// scripts/verification-burndown.js feeds them the baseline counts
// (or owner-supplied updated counts) and prints the plan.
//
// Recommended D-3 definition (owner decision, not yet ratified):
// "95% verified" = 95% of the BROWSE population CHECKED with a
// recorded outcome (current assignment, retired, moved,
// deceased-with-explicit-date, or unknown after an official-source
// check). "95% verified-current" is not an honest target: many
// unchecked priests will resolve retired/moved/deceased/unknown,
// and absence from a directory is never a downgrade or a death.

function burndown({ browseTotal, browseUnchecked, targetPct = 95, months = 12 }) {
  const checked = browseTotal - browseUnchecked;
  const targetChecked = Math.ceil((browseTotal * targetPct) / 100);
  const toCheck = Math.max(0, targetChecked - checked);
  const allowedUnchecked = browseTotal - targetChecked;
  return {
    browseTotal, browseUnchecked, checked,
    checkedPct: browseTotal ? Math.round((checked / browseTotal) * 1000) / 10 : 0,
    targetPct, targetChecked, allowedUnchecked, toCheck,
    months,
    perMonth: months ? Math.ceil(toCheck / months) : null,
    perWeek: months ? Math.ceil(toCheck / (months * 4.345)) : null,
    perDay: months ? Math.ceil(toCheck / (months * 30.44)) : null,
  };
}

// Can a re-verification cadence cover `total` verified-current
// assignments at `perDay` checks over `windowDays`? The current
// mechanism caps batches at 20 and (seasonal mode) runs inside a
// ~78-day window: 20 x 78 = 1,560 against 10,559 assignments, so a
// full cycle inside one season is arithmetically impossible at the
// current cap -- the cap, the window, or the cycle target must move
// (owner policy, D-6). Diocese-directory-first checking is the
// multiplier: one directory pass can resolve many priests per fetch
// within D-2 politeness limits.
function cadence({ total, perDay, windowDays, cycleMonths = 12 }) {
  const windowCapacity = perDay * windowDays;
  const cycleCapacity = perDay * Math.round(cycleMonths * 30.44);
  return {
    total, perDay, windowDays, cycleMonths,
    windowCapacity,
    windowCoversPct: total ? Math.round((windowCapacity / total) * 1000) / 10 : 0,
    perDayForWindow: windowDays ? Math.ceil(total / windowDays) : null,
    perDayForCycle: Math.ceil(total / (cycleMonths * 30.44)),
    cycleCapacity,
    feasibleInWindow: windowCapacity >= total,
    feasibleInCycle: cycleCapacity >= total,
  };
}

// Merge dry-run planner (Batch 4, D-7): given two priest-shaped
// rows and their dependent counts, produce the exact plan an
// owner-approved merge WOULD execute. Planning only: this module
// never merges, deletes, or writes. Survivor rule: the row with a
// current assignment_current fact wins; else the checked row; else
// the lower id. Facts/reviews/corrections are repointed, never
// deleted; the loser's historical listing is preserved as an
// assignment_historical fact; the loser URL 301s to the survivor
// (needs the redirect mechanism staged in P1-6/D-7).
function planMerge(a, b, deps = {}) {
  const score = (p) => (p.vf_assignment_current ? 4 : 0)
    + (p.verification_status ? 2 : 0) + (p.life_status ? 1 : 0);
  const survivor = score(a) === score(b) ? (a.id < b.id ? a : b) : (score(a) > score(b) ? a : b);
  const loser = survivor === a ? b : a;
  const d = (id) => deps[id] || {};
  return {
    survivorId: survivor.id,
    loserId: loser.id,
    redirect: { from: `/priest/${loser.id}`, to: `/priest/${survivor.id}`, status: 301 },
    repoint: {
      facts: d(loser.id).facts || 0,
      reviews: d(loser.id).reviews || 0,
      corrections: d(loser.id).corrections || 0,
    },
    preserveHistoricalListing: loser.parish
      ? `${loser.parish}, ${[loser.city, loser.state].filter(Boolean).join(', ')} (2017 listing of merged record ${loser.id})`
      : null,
    priestCountDelta: -1,
    factCountDelta: loser.parish ? 1 : 0, // the preserved historical fact; repointed facts are moved, not created/deleted
    reviewCountDelta: 0,
    requires: [
      'recorded owner ruling with cited official source',
      'full before-state backup of both rows and dependents',
      'redirect mechanism live before the merge',
      'post-merge reconciliation: priests -1, facts/reviews totals as planned, vf cache recomputed',
    ],
  };
}

module.exports = { burndown, cadence, planMerge };
