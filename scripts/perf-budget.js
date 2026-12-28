'use strict';
// O-5 performance budgets (Batch 5, Dec 8, 2026). Offline only:
// stats local public/ assets and gzips them in-process. No network,
// no production fetch. Budgets are set from Batch 3 measured sizes
// plus headroom; ratchet down only, raising one needs owner sign-off
// recorded in docs/RUNBOOK.md. Homepage transfer estimate = gzip
// (style.css + layout JS) + mural.avif + a documented
// 12KB gzip HTML allowance (Batch 3 measured the real homepage at
// 82,351 bytes total same-origin, implying roughly 4.4KB gzip HTML
// at current asset sizes; 12KB keeps near-triple headroom while
// holding the 100KB target).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { evaluatePerfBudgets } = require('../lib/trust-operations');

const PUB = path.join(__dirname, '..', 'public');
const raw = (name) => fs.statSync(path.join(PUB, name)).size;
const gz = (name) => zlib.gzipSync(fs.readFileSync(path.join(PUB, name))).length;
// style.css is served minified by the /style.css route (Dec 28, 2026);
// measure the served bytes with the same transform.
const gzServedCss = () => zlib.gzipSync(Buffer.from(
  fs.readFileSync(path.join(PUB, 'style.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,>])\s*/g, '$1').replace(/;}/g, '}').trim())).length;
const LAYOUT_JS = ['consent.js', 'suggest.js', 'transitions.js']; // layout() loads these on every page; places.js only when place-filters markup is present (Dec 28, 2026)
const HTML_ALLOWANCE_GZIP = 12 * 1024;

const measurements = {
  muralAvifBytes: raw('mural.avif'),
  muralWebpBytes: raw('mural.webp'),
  styleCssGzip: gzServedCss(),
  layoutJsGzip: LAYOUT_JS.reduce((n, f) => n + gz(f), 0),
  arcadeJsGzip: gz('arcade.js'),
  gamesAtmosphereJsGzip: gz('games-atmosphere.js'), // games page only, deferred
  homepageTransferEstimate:
    gzServedCss() + LAYOUT_JS.reduce((n, f) => n + gz(f), 0)
    + raw('mural.avif') + HTML_ALLOWANCE_GZIP,
};
const budgets = {
  muralAvifBytes: 45 * 1024,
  muralWebpBytes: 45 * 1024,
  styleCssGzip: 22 * 1024,
  layoutJsGzip: 9 * 1024,
  arcadeJsGzip: 160 * 1024,
  gamesAtmosphereJsGzip: 4 * 1024,
  homepageTransferEstimate: 92 * 1024,
};
const { ok, results } = evaluatePerfBudgets(measurements, budgets);
for (const r of results) {
  console.log(`${r.ok ? 'ok' : 'OVER'} - ${r.name}: ${r.actual} bytes (budget ${r.limit})`);
}
if (!ok) { console.error('performance budget exceeded'); process.exit(1); }
console.log('performance budgets: all within limits (offline estimate, no production fetch)');
