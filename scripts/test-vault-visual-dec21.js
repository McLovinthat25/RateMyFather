'use strict';
// Vault visual Dec 21: framed dimensional door, arrival + light sweep,
// interior rays on unlock, hinges outside the swinging door.
const fs = require('fs');
const path = require('path');
const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
let failed = 0;
const check = (name, cond) => { console.log(`${cond ? 'ok' : 'FAIL'} - ${name}`); if (!cond) failed++; };
check('frame, shadow, sweep present', ['vault-frame', 'vault-shadow', 'vault-sweep'].every((c) => s.includes(c)));
check('arrival and sweep keyframes', s.includes('@keyframes vault-arrive') && s.includes('@keyframes vault-sweep'));
check('interior rays on unlock', s.includes('@keyframes vault-rays') && s.includes('.vault--unlocked .vault-interior::before'));
check('hinges outside door element', s.indexOf('vault-hinge h1') < s.indexOf('<div class="vault-door">'));
check('reduced motion kills arrival and sweep', s.includes('.vault-scene,.vault-sweep{animation:none!important}'));
check('no visible The Vault label', !s.includes('>The Vault<'));
process.exit(failed ? 1 : 0);
