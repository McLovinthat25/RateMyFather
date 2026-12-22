'use strict';
const fs=require('fs'),assert=require('assert');
const s=fs.readFileSync(__dirname+'/../server.js','utf8');
assert(s.includes('in your prayers'),'prayer line present');
assert(s.indexOf('${praySection}')<s.indexOf('${rateSection}'),'prayer before rating');
assert(!/pray[^<]{0,80}<button/i.test(s),'no fake prayer button');
console.log('test-pray-dec20 ok');
