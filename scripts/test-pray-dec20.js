'use strict';
const fs = require('fs');
const assert = require('assert');
const s = fs.readFileSync(__dirname + '/../server.js', 'utf8');
assert(s.includes('Keep this priest in your prayers'), 'prayer heading present');
assert(s.includes('the shepherds need our prayers too'), 'shepherds line present');
assert(s.includes('${praySection}\n  ${rateSection}'), 'prayer section renders before rating section');
assert(!/pray[^<]{0,80}<button/i.test(s), 'no fake prayer button');
console.log('test-pray-dec20 ok');
