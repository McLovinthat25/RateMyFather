'use strict';
// Duplicate merge DRY-RUN planner (Batch 4, D-7). Planning only:
// reads a JSON file {a, b, deps?} describing two priest rows and
// their dependent counts, prints the exact merge plan an
// owner-approved merge would execute. It never connects to a
// database, never merges, never deletes. No merge happens without
// a recorded owner ruling citing an official source (Amthor,
// Polache/Poloche, and Lucas all remain owner-held).
//
// Usage: node scripts/merge-dry-run.js pair.json
//        node scripts/merge-dry-run.js --demo   (Lucas-shaped fixture)
const fs = require('fs');
const { planMerge } = require('../lib/verification-planning');

const DEMO = {
  a: { id: 21901, name: 'Lucas, Jeffery J.', parish: 'Our Lady Queen of the Americas', city: 'Conneaut Lake', state: 'PA', life_status: null, verification_status: null, vf_assignment_current: false },
  b: { id: 21902, name: 'Lucas, Jeffrey', parish: 'The Epiphany of the Lord', city: 'Meadville', state: 'PA', life_status: 'active', verification_status: 'verified', vf_assignment_current: true },
  deps: { 21901: { facts: 1, reviews: 0, corrections: 0 }, 21902: { facts: 4, reviews: 0, corrections: 0 } },
};

function main() {
  const arg = process.argv[2];
  const input = (!arg || arg === '--demo') ? DEMO : JSON.parse(fs.readFileSync(arg, 'utf8'));
  const plan = planMerge(input.a, input.b, input.deps || {});
  console.log(JSON.stringify(plan, null, 2));
  console.log('Dry run only. Nothing was merged, moved, or written.');
}

if (require.main === module) main();
module.exports = { DEMO };
