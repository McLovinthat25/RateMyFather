'use strict';
// Verification burn-down / cadence calculator (Batch 4, D-3 + D-6).
// Pure arithmetic over counts; no database, no fetching, no writes.
// Defaults are the Dec 8, 2026 baseline snapshot (SELECT-only
// counts in the Brief 2 data-quality baseline). Override any count
// with --key=value when fresher numbers exist.
//
// Recommended D-3 definition (owner decision): 95% of the browse
// population CHECKED with a recorded outcome, never "95%
// verified-current". See lib/verification-planning.js.
const { burndown, cadence } = require('../lib/verification-planning');

const DEFAULTS = {
  browseTotal: 26821, browseUnchecked: 14831, targetPct: 95, months: 12,
  verifiedCurrent: 10559, perDayCap: 20, windowDays: 78,
};

function parseArgs(argv) {
  const out = { ...DEFAULTS };
  for (const a of argv.slice(2)) {
    const m = a.match(/^--([A-Za-z]+)=([0-9.]+)$/);
    if (m && m[1] in out) out[m[1]] = Number(m[2]);
  }
  return out;
}

function main() {
  const c = parseArgs(process.argv);
  const b = burndown(c);
  console.log('D-3 burn-down (definition: checked with a recorded outcome)');
  console.log(`  browse ${b.browseTotal}, checked ${b.checked} (${b.checkedPct}%), unchecked ${b.browseUnchecked}`);
  console.log(`  target ${b.targetPct}% checked = ${b.targetChecked} (at most ${b.allowedUnchecked} unchecked)`);
  console.log(`  to check: ${b.toCheck} over ${b.months} months = ${b.perMonth}/month, ${b.perWeek}/week, ${b.perDay}/day`);
  const cad = cadence({ total: c.verifiedCurrent, perDay: c.perDayCap, windowDays: c.windowDays });
  console.log('D-6 re-verification cadence');
  console.log(`  verified-current assignments: ${cad.total}; current cap ${cad.perDay}/day`);
  console.log(`  seasonal window ${cad.windowDays} days covers ${cad.windowCapacity} (${cad.windowCoversPct}%) -- feasible in window: ${cad.feasibleInWindow}`);
  console.log(`  needed rate: ${cad.perDayForWindow}/day inside the window, or ${cad.perDayForCycle}/day across a 12-month cycle`);
  console.log('No verification was performed. Diocese-directory-first batches are the multiplier; absence is never a downgrade.');
}

if (require.main === module) main();
module.exports = { DEFAULTS, parseArgs };
