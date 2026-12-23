'use strict';
// Vault swing Dec 22: the unlocked door is a thick 3D assembly
// (front face, rim slab, back face) that cracks, swings past
// edge-on with an overshoot, and settles open; reduced motion
// shows the still open door and redirects at once.
const fs = require('fs');
const path = require('path');
const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
let failed = 0;
const check = (name, cond) => { console.log(`${cond ? 'ok' : 'FAIL'} - ${name}`); if (!cond) failed++; };
check('3D door assembly: face, rim, back', ['vault-door-face', 'vault-door-rim', 'vault-door-back'].every((c) => s.includes(c)));
check('preserve-3d door on hinge origin', s.includes('transform-origin:1% 50%;transform-style:preserve-3d'));
check('back face hidden until past edge-on', s.includes('translateZ(-14px) rotateY(180deg);backface-visibility:hidden'));
check('swing keyframes crack, overshoot, settle', s.includes('@keyframes vault-swing')
  && s.includes('9%{transform:rotateY(-7deg)') && s.includes('81%{transform:rotateY(-127deg)')
  && s.includes('100%{transform:rotateY(-118deg)}') && s.includes('vault-door-shadow'));
check('scene makes room and shadow swings', s.includes('@keyframes vault-make-room') && s.includes('@keyframes vault-shadow-swing'));
check('redirect waits for swing, instant reduced', s.includes('reduced?200:2650'));
check('reduced motion: no swing, still open', s.includes('.vault--unlocked .vault-door,.vault--unlocked .vault-scene,.vault--unlocked .vault-shadow,.vault--unlocked .vault-door-shadow{animation:none!important}')
  && s.includes('.vault--unlocked .vault-door{transform:rotateY(-118deg);'));
check('no visible The Vault label', !s.includes('>The Vault<'));
process.exit(failed ? 1 : 0);
