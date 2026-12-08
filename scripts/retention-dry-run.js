'use strict';
// T-10 retention dry-run (Batch 5, Dec 8, 2026). Reports candidate
// records ONLY. This script contains no database code and no
// delete path of any kind; actual purging is staged until the
// owner/lawyer set retention periods per data class (see the
// owner/legal packet). A class with no --days period is reported
// as blocked and yields no candidates. Legal-hold records are
// always excluded. Input: --demo, or --input records.json with
// [{id, dataClass, createdAt, legalHold?}] plus --days class=n,...
const fs = require('fs');
const { retentionCandidates } = require('../lib/trust-operations');

const args = process.argv.slice(2);
function argValue(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}
let records;
if (args.includes('--demo')) {
  records = [
    { id: 1, dataClass: 'rejected_review', createdAt: '2025-01-01T00:00:00Z' },
    { id: 2, dataClass: 'legal_notice', createdAt: '2025-01-01T00:00:00Z', legalHold: true },
    { id: 3, dataClass: 'search_miss', createdAt: '2025-01-01T00:00:00Z' },
  ];
} else if (argValue('--input')) {
  records = JSON.parse(fs.readFileSync(argValue('--input'), 'utf8'));
} else {
  console.error('usage: node scripts/retention-dry-run.js --demo [--days class=n,...] | --input records.json --days class=n,...');
  process.exit(2);
}
const policy = {};
for (const pair of String(argValue('--days') || '').split(',').filter(Boolean)) {
  const [k, v] = pair.split('=');
  policy[k.trim()] = Number(v);
}
const out = retentionCandidates(records, policy);
console.log(JSON.stringify(out, null, 2));
console.log('dry-run only: nothing was deleted');
