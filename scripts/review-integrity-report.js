'use strict';
// T-5 review integrity report (Batch 5, Dec 8, 2026). READ-ONLY:
// this script has no database code at all. It reads an exported
// JSON array of review rows (--input file.json) or a built-in demo
// fixture (--demo) and prints signal counts/ids for owner review.
// It never deletes, holds, approves, or publishes anything; held
// reviews (including any identical cluster) stay held until the
// owner rules in the existing moderation queue. Bodies, contact
// details, and source tokens are never printed.
const fs = require('fs');
const { detectReviewIntegrity } = require('../lib/trust-operations');

function demoRows() {
  const base = { homily: 5, likability: 5, pace: 3, churchBeauty: null, body: '' };
  return [
    { id: 1, priestId: 10, status: 'pending', createdAt: '2026-12-01T10:00:00Z', sourceKey: 'a', ...base },
    { id: 2, priestId: 10, status: 'pending', createdAt: '2026-12-01T11:00:00Z', sourceKey: 'b', ...base },
    { id: 3, priestId: 10, status: 'pending', createdAt: '2026-12-01T12:00:00Z', sourceKey: 'c', ...base },
    { id: 4, priestId: 11, status: 'approved', createdAt: '2026-12-01T12:00:00Z', sourceKey: 'd', ...base, body: 'Warm homily.' },
    { id: 5, priestId: 11, status: 'pending', abuseFlag: true, createdAt: '2026-12-01T13:00:00Z', sourceKey: 'e', ...base, body: 'held text never printed' },
  ];
}
const args = process.argv.slice(2);
let rows;
if (args.includes('--demo')) rows = demoRows();
else if (args[0] === '--input' && args[1]) rows = JSON.parse(fs.readFileSync(args[1], 'utf8'));
else {
  console.error('usage: node scripts/review-integrity-report.js --demo | --input rows.json');
  process.exit(2);
}
const report = detectReviewIntegrity(rows);
console.log(JSON.stringify(report, null, 2));
console.log('read-only report: no review state was changed');
