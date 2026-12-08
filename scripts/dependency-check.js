'use strict';
// O-2 dependency hygiene, offline part (Batch 5, Dec 8, 2026).
// Verifies package-lock.json exists and every declared dependency
// is present in the lockfile, so `npm ci` in CI is reproducible.
// It does NOT run `npm audit` (that needs network/registry access
// and belongs in CI or a manual owner run; see docs/RUNBOOK.md).
// No dependency is added or changed by this script.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const lockPath = path.join(ROOT, 'package-lock.json');
if (!fs.existsSync(lockPath)) {
  console.error('package-lock.json missing: npm ci would not be reproducible');
  process.exit(1);
}
const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
const locked = new Set(Object.keys(lock.packages || {}).map((k) => k.replace(/^node_modules\//, '')));
let bad = 0;
for (const name of Object.keys(pkg.dependencies || {})) {
  const ok = locked.has(name);
  console.log(`${ok ? 'ok' : 'MISSING'} - dependency ${name} ${ok ? 'in lockfile' : 'NOT in lockfile'}`);
  if (!ok) bad += 1;
}
console.log(`dependency check: lockfile v${lock.lockfileVersion}, ${locked.size} locked packages, ${bad} problem(s)`);
if (bad) process.exit(1);
