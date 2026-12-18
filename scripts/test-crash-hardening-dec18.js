const fs = require('fs');
const s = fs.readFileSync('server.js', 'utf8');
let fail = 0;
const ok = (c, m) => { console.log((c ? 'ok ' : 'FAIL ') + m); if (!c) fail++; };
// Dec 18, 2026 Render "Exited with status 1" crashes between deploys.
// The pg pool must own its idle-client 'error' event: unhandled, it
// throws and kills the process when Neon drops an idle connection.
ok(/pool\.on\('error'/.test(s), 'pg pool idle-client error handler registered');
ok(s.includes('keepAlive: true'), 'pool keepAlive enabled');
ok(/process\.on\('unhandledRejection'/.test(s), 'unhandledRejection logged, process stays up');
ok(/process\.on\('uncaughtException'/.test(s), 'uncaughtException logged before exit');
// Handlers must be registered at pool creation, before boot/listen,
// not after routes where an early idle error could still kill boot.
ok(s.indexOf("pool.on('error'") < s.indexOf('async function boot()'), 'pool error handler registered before boot');
process.exit(fail ? 1 : 0);
