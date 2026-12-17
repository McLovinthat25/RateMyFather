'use strict';
// Operator audit Dec 17, 2026: browse latency only. The secondary
// name lookup, multi-word relevance-floor checks, and place/name
// counts are independent read queries and must overlap instead of
// serializing. This suite pins the wiring and the preserved
// failure semantics; population and ranking SQL are unchanged.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

assert(server.includes('const secondaryPromise = q && secondaryRawWords.length'),
  'secondary lookup starts before primary search construction');
assert(server.includes('const secondary = await secondaryPromise;'),
  'secondary lookup is collected after primary results');
assert(!server.includes('secondary = await secondaryNameLookup(secondaryRawWords, 10)'),
  'secondary lookup is not restarted serially');
assert(server.includes("console.error('secondary name lookup failed', e.message)"),
  'secondary failure fallback remains logged and empty');

assert(server.includes('const checks = await Promise.allSettled(words.map((w) => pool.query('),
  'relevance floor word checks run together');
assert(server.includes("searchDead = !failed && !checks.some((c) => c.status === 'fulfilled' && c.value.rows[0]?.yes);"),
  'relevance floor preserves any-hit or any-failure alive semantics');

assert(server.includes('const [tRow, nRow] = await Promise.all(['),
  'place and name counts run together');
assert(server.includes('const T = tRow.rows[0]?.n || 0;') &&
  server.includes('const N = nRow.rows[0]?.n || 0;'),
  'place dominance inputs are unchanged');

console.log('operator audit Dec 17 browse latency tests passed');
