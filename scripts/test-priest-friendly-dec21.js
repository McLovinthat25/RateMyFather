const fs=require('fs'),assert=require('assert');const s=fs.readFileSync(__dirname+'/../server.js','utf8');
assert(s.includes("app.get('/for-priests'"));assert(s.includes('Father, thank you for your ministry.'));
assert(s.includes('without giving a reason'));assert(s.includes('confirmed through an official parish or diocesan contact'));
assert(s.includes('What visitors shared'));assert(s.includes('in your prayers'));
assert(s.includes('See For priests'));console.log('test-priest-friendly-dec21 ok');
