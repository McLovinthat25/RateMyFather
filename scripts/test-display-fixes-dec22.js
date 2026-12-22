const fs=require('fs'),assert=require('assert');const s=fs.readFileSync(__dirname+'/../server.js','utf8');
assert(s.includes('scoreVisible'));assert(s.includes('Scores appear at 3 reviews'));
assert(s.includes('return (Number(st.homily) + Number(st.likability)) / 2;'));
console.log('test-display-fixes-dec22 ok');
