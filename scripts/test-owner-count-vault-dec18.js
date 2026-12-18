const fs=require('fs');const s=fs.readFileSync('server.js','utf8');
const assert=(c,m)=>{if(!c)throw new Error(m)};
assert(!/decisionCount[\s\S]{0,200}stagingNotFoundTotal/.test(s.split('const decisionCount')[1].slice(0,200)),'not_found counted');
assert(s.includes('no action needed'),'bookkeeping label');
assert(s.includes('rotateY(-74deg)')&&s.includes('1080deg')&&s.includes('vault-glow'),'vault animation');
console.log('owner count vault ok');
