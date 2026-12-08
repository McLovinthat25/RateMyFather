'use strict';
// T-9 transparency snapshot validator (Batch 5, Dec 8, 2026).
// Validates a counts-only snapshot (same six counts the public
// /moderation page computes live) and prints it as a dated entry.
// It publishes nothing and invents no numbers: counts must be
// supplied from the live moderation query by the owner. The
// archive itself stays staged (feature flag off) until the owner
// chooses cadence and placement. --demo uses obvious fixture
// numbers for format checking only, labelled as such.
const fs = require('fs');
const { transparencySnapshot } = require('../lib/trust-operations');

const args = process.argv.slice(2);
let counts; let date;
if (args.includes('--demo')) {
  counts = {
    reviewsPublished: 0, reviewsHeld: 0, reviewsRejected: 0,
    requestsReceived: 0, requestsResolved: 0, responsesPublished: 0,
  };
  date = '2026-12-08';
  console.log('DEMO fixture numbers only, not site statistics.');
} else if (args[0] === '--input' && args[1] && args[2]) {
  counts = JSON.parse(fs.readFileSync(args[1], 'utf8'));
  date = args[2];
} else {
  console.error('usage: node scripts/transparency-snapshot.js --demo | --input counts.json YYYY-MM-DD');
  process.exit(2);
}
console.log(JSON.stringify(transparencySnapshot(counts, date), null, 2));
console.log('validated only: nothing was published');
