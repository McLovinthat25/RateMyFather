'use strict';
// Dec 15, 2026 autonomous code regressions. No DB, network, or secrets.
const fs = require('fs'); const path = require('path'); const assert = require('assert');
const R = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(R, 'server.js'), 'utf8');
const arcade = fs.readFileSync(path.join(R, 'public/arcade.js'), 'utf8');
const { chatNameTerms, nameTermSql, scoreRateDecision } = require(path.join(R, 'lib/site-rules'));
let n = 0; const ok = (c, m) => { assert(c, m); n++; };
const stop = new Set(['who','what','where','about','priest','father','rated','tell','show','find','search','for','the','and','bishop']);
// Chatbot Li: old length>=3 filter dropped the surname entirely.
ok(JSON.stringify(chatNameTerms('father li', stop)) === '["li"]', 'Li kept');
ok(JSON.stringify(chatNameTerms('who is wu', stop)) === '["wu"]', 'Wu kept, is dropped');
ok(JSON.stringify(chatNameTerms('priests in erie', stop)) === '["priests","erie"]', 'in dropped');
ok(JSON.stringify(chatNameTerms('weiping li', stop)) === '["weiping","li"]', 'full short name');
ok(nameTermSql('li', '$2').includes("|| ',%'"), 'exact surname, not substring');
ok(!nameTermSql('li', '$2').includes('name ILIKE $2)'), 'no bare %li%');
ok(nameTermSql('smith', '$1') === 'name ILIKE $1', 'long terms unchanged');
ok(server.includes('const terms = chatNameTerms(lower, stop);'), 'chat uses helper');
ok(server.includes('const bcond = cond;'), 'bishop lookup same rule');
// Rate decision
ok(scoreRateDecision(NaN, 1, 2, 0).ok, 'no previous');
ok(scoreRateDecision(0, 5, 6, 10000).retryAfterMs === 20000, '30s window');
ok(scoreRateDecision(0, 5, 5, 10000).retryAfterMs === 50000, 'identical 60s');
ok(scoreRateDecision(0, 5, 5, 60000).ok, 'window opens');
// Order guards in score handler
const h = server.slice(server.indexOf("app.post('/api/leaderboard/score'"));
const seg = h.slice(0, h.indexOf('// ---- Daily trivia'));
ok(seg.indexOf('scoreRateCheck') < seg.indexOf('consumeNonce(session.nonce'), 'rate before consume');
ok(seg.indexOf('consumeNonce(session.nonce') < seg.indexOf('INSERT INTO parish_daily_contrib'), 'consume before write');
ok(seg.includes('retryAfterMs: rate.retryAfterMs'), '429 says wait');
ok(seg.includes('$6::bigint,1,$7::integer') && seg.includes('added, score]'), 'best is actual score');
ok(!seg.includes('if (added > 0) {'), 'capped play still recorded');
ok(server.includes('rungun: 5000') && server.includes('steeple: 2500'), 'honest caps');
// Steeple math: 20 perfect stones must clear old cap and fit new
let sc = 0; for (let i = 1; i <= 20; i++) { sc += 1 + (10 + 5 * (Math.min(i, 8) - 1)) + (i % 5 === 0 ? 25 : 0) + (i % 10 === 0 ? 100 : 0); }
ok(sc > 1000 && sc <= 2500, '20 perfect ' + sc);
ok(arcade.includes('buttressMilestone'), 'buttress milestones');
ok(arcade.includes('attempt(true)') && arcade.includes("data.error === 'too fast'"), 'client retry once');
ok(arcade.includes('Easy, Medium and Hard share one board'), 'difficulty disclosed');
// Perf
ok(server.includes('let styleCssCache = null;'), 'css once');
ok((server.match(/readFileSync\(path\.join\(__dirname, 'public', 'style\.css'\)/g) || []).length === 1, 'one css read site');
ok(server.includes('WITH flags AS MATERIALIZED'), 'about predicates once');
ok(server.includes('deliberately NOT cached'), 'about counts live');
ok(server.includes('directoryLinksCache') && server.includes('print NO counts'), 'hub cache no counts');
ok(server.includes("const hubKey = String(bishopBrowseInclude);"), 'toggle in key');
console.log(`autonomous-dec15: ${n} checks passed`);
