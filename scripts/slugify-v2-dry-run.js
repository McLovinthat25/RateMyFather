'use strict';
// Slugify v2 dry-run diff (Batch 4, P1-6). READ-ONLY, offline: it
// never touches a database or the network. Feed it a JSON export
// of parish entities [{id, state, city, name, isErie?}] (file path
// argument, or stdin) and it prints how many canonical parish URLs
// would change under slugify v2, the Erie subset, collision groups
// before/after, and the 301 map the post-E1 migration would need.
//
// Live URLs are NOT switched by this script or by lib/slugify.js.
// The switch is a URL migration staged for after the E1 Erie test
// (Dec 17, 2026), with redirects generated from a frozen diff and
// collisions disambiguated first (see the Batch 4 report).
//
// Usage:
//   node scripts/slugify-v2-dry-run.js entities.json
//   node scripts/slugify-v2-dry-run.js --demo
const fs = require('fs');
const { diffSlugs } = require('../lib/slugify');

const DEMO = [
  { id: 1, state: 'PR', city: 'San Juan', name: 'Basílica Nuestra Señora de la Monserrate' },
  { id: 2, state: 'KS', city: 'Leawood', name: 'Curé of Ars' },
  { id: 3, state: 'PA', city: 'Erie', name: 'St. Peter Cathedral', isErie: true },
  { id: 4, state: 'PA', city: 'St. Marys', name: 'Ss. Cosmas & Damian', isErie: true },
  { id: 5, state: 'CA', city: 'San Pedro', name: 'Mary Star of the Sea' },
  { id: 6, state: 'CA', city: 'San Pedro', name: 'Mary, Star of the Sea' },
];

function main() {
  const arg = process.argv[2];
  let rows;
  if (arg === '--demo' || !arg) rows = DEMO;
  else rows = JSON.parse(fs.readFileSync(arg, 'utf8'));
  if (!Array.isArray(rows)) throw new Error('input must be a JSON array of {id,state,city,name,isErie?}');
  const d = diffSlugs(rows);
  console.log(`entities: ${d.total}`);
  console.log(`canonical URLs changed under v2: ${d.changedCount}`);
  console.log(`Erie entities changed: ${d.erieChangedCount}`);
  console.log(`collision groups: v1 ${d.collisionsV1.length} -> v2 ${d.collisionsV2.length} (delta ${d.collisionDelta})`);
  for (const c of d.changed) console.log(`  ${c.oldPath} -> ${c.newPath}${c.id ? `  (#${c.id} ${c.name}, ${c.city}, ${c.state})` : ''}`);
  for (const g of d.collisionsV2) console.log(`  COLLISION v2 ${g.key}: ids ${g.ids.join(', ')}`);
  console.log('No URLs were changed. This is a dry run; the migration is staged post-E1 with 301s from this diff.');
}

if (require.main === module) main();
module.exports = { DEMO };
