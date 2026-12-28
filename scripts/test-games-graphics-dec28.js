'use strict';
// Games graphics Dec 28, 2026: lightweight atmosphere, games page only.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const root = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const js = fs.readFileSync(path.join(root, 'public/games-atmosphere.js'), 'utf8');
let fails = 0;
function check(name, ok) { console.log((ok ? 'ok' : 'FAIL') + ' - ' + name); if (!ok) fails++; }

check('atmosphere script loaded deferred', /<script defer src="\$\{assetUrl\('games-atmosphere\.js'\)\}">/.test(server));
check('loaded exactly once (games route only)', server.split('games-atmosphere.js').length === 2);
check('no three.js / WebGL', !/three|webgl|getContext\(['"]webgl/i.test(js));
check('reduced motion static frame', js.includes('prefers-reduced-motion') && js.includes('if (still) { draw(0); return; }'));
check('save-data respected', js.includes('saveData'));
check('pauses when tab hidden', js.includes('visibilitychange'));
check('freezes while a game is on stage', js.includes('.game-stage,.pastor-wrap,.pilgrim-wrap'));
check('pointer-events none, aria-hidden', js.includes('pointer-events:none') && js.includes("setAttribute('aria-hidden', 'true')"));
check('half-resolution canvas', js.includes('window.innerWidth / 2'));
check('~30fps throttle', js.includes('t - last < 33'));
check('no network, no score logic', !/fetch\(|XMLHttpRequest|score|leaderboard/i.test(js.replace(/no score or leaderboard logic lives here/, '')));
const gz = zlib.gzipSync(Buffer.from(js)).length;
check('gzip under 4KB (' + gz + ' bytes)', gz < 4096);
if (fails) { console.error(fails + ' failures'); process.exit(1); }
console.log('games graphics checks passed');
