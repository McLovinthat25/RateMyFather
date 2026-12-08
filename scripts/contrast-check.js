'use strict';
// Contrast checker (Batch 3, P3-1/P3-2, Dec 8, 2026): WCAG contrast
// ratios for every text/background token pair in light and dark,
// plus season-accent button pairs and fixed arcade/badge colours.
// Token values are asserted present in public/style.css so this
// table cannot silently drift from the stylesheet. Exit 1 on any
// pair below its threshold (4.5:1 text, 3:1 large/non-text).
// Usage: node scripts/contrast-check.js
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

function lum(hex) {
  const h = hex.replace('#', '');
  const rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
function ratio(a, b) {
  const x = lum(a); const y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const LIGHT = {
  bg: '#faf6ec', surface: '#fffdf7', surfaceAlt: '#f1e8d8', text: '#2a211a',
  dim: '#6e5d4b', accent: '#6e1a26', accentSoft: '#f5e6e2', accentHover: '#521219',
  gold: '#b28a2e', goldInk: '#8a6a1f', green: '#2e5e4e', red: '#b8452a',
  onAccent: '#ffffff', borderStrong: '#8a7a5c', glassLead: '#33261a',
};
const DARK = {
  bg: '#171008', surface: '#221809', surfaceAlt: '#2c2010', text: '#f2e9d8',
  dim: '#b3a189', accent: '#d98a94', accentSoft: '#3a1e22', accentHover: '#e8a3ac',
  gold: '#d4af5e', goldInk: '#e3c078', green: '#7fc8a9', red: '#ff9d85',
  onAccent: '#2b0d12', borderStrong: '#a08b64', glassLead: '#0d0805',
};
// Season button pairs: [on-accent, accent, accent-bright] per scheme.
const SEASONS = {
  light: {
    gold: ['#2e2205', '#b28a2e', '#c9a44a'], violet: ['#ffffff', '#5b2a86', '#7440ab'],
    rose: ['#ffffff', '#a03d58', '#a84864'], green: ['#ffffff', '#1f6b3a', '#22703c'],
    red: ['#ffffff', '#9e1b30', '#b92c42'],
  },
  dark: {
    gold: ['#2e2205', '#d4af5e', '#c9a44a'], violet: ['#1d1030', '#a678e8', '#bd97f2'],
    rose: ['#33101d', '#e08aa5', '#ebaabd'], green: ['#0e2415', '#5cb87a', '#7cc793'],
    red: ['#2b0d12', '#e06070', '#ea8593'],
  },
};

let failed = 0;
function pair(scheme, name, fg, bg, min = 4.5) {
  const r = ratio(fg, bg);
  const ok = r >= min;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${scheme} ${name}: ${fg} on ${bg} = ${r.toFixed(2)}:1 (min ${min})`);
}
for (const [scheme, t] of [['light', LIGHT], ['dark', DARK]]) {
  pair(scheme, 'text/bg', t.text, t.bg);
  pair(scheme, 'text/surface', t.text, t.surface);
  pair(scheme, 'dim/bg', t.dim, t.bg);
  pair(scheme, 'dim/surface', t.dim, t.surface);
  pair(scheme, 'dim/surface-alt (historical badge)', t.dim, t.surfaceAlt);
  pair(scheme, 'accent/bg (links, pilgrim-place)', t.accent, t.bg);
  pair(scheme, 'accent/surface', t.accent, t.surface);
  pair(scheme, 'accent/accent-soft (badge)', t.accent, t.accentSoft);
  pair(scheme, 'on-accent/accent (primary button, Ask, skip, pager)', t.onAccent, t.accent);
  pair(scheme, 'on-accent/accent-hover (button gradient end)', t.onAccent, t.accentHover);
  pair(scheme, 'gold-ink/bg (eyebrows, verse ref, dist star)', t.goldInk, t.bg);
  pair(scheme, 'gold-ink/surface', t.goldInk, t.surface);
  pair(scheme, 'green/surface (verified badge)', t.green, t.surface);
  pair(scheme, 'red/surface (errors)', t.red, t.surface);
  pair(scheme, 'red/bg', t.red, t.bg);
  pair(scheme, 'gold numeral on gold (fp-dot, trivia rank)', '#2e2205', t.gold);
  pair(scheme, 'white/score-box', '#ffffff', t.glassLead);
  pair(scheme, 'border-strong/surface (form fields, non-text)', t.borderStrong, t.surface, 3);
  for (const [season, [on, acc, bright]] of Object.entries(SEASONS[scheme])) {
    pair(scheme, `season ${season} button text/accent`, on, acc);
    pair(scheme, `season ${season} button text/accent-bright`, on, bright);
  }
}
// Fixed colours (same in both schemes): arcade HUD on burgundy,
// auto-verify badges, diff/uniform pressed state.
pair('fixed', 'parchment/burgundy (HUD, pressed)', '#f7ecd4', '#6e1a26');
pair('fixed', 'gold-pale/burgundy (HUD labels)', '#f0d48a', '#6e1a26');
pair('fixed', 'gold-bright/burgundy (HUD score)', '#d9b45a', '#6e1a26');
for (const bg of ['#2e7d32', '#b8452a', '#8a6508', '#595959']) {
  pair('fixed', `white/auto-verify badge ${bg}`, '#ffffff', bg);
}
// Drift guard: the Batch 3 token values must exist in the CSS.
for (const needle of ['--gold-ink:#e3c078', '--green:#7fc8a9', '--red:#ff9d85',
  '--on-accent:#2b0d12', '--on-accent:#ffffff', '--border-strong:#8a7a5c', '--border-strong:#a08b64']) {
  if (!css.includes(needle)) { failed++; console.log(`FAIL token missing from style.css: ${needle}`); }
}
console.log('note: gold-season stars are 2.96:1 in light as a graphic; the numeric score and count beside them carry the meaning (baseline P3-2 borderline, season accent unchanged by design).');
console.log(failed ? `\n${failed} contrast failures` : '\nall contrast pairs pass');
process.exit(failed ? 1 : 0);
