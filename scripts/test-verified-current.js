'use strict';
// Verified-current correction (Dec 11, 2026): current listing observed
// within 12 months qualifies regardless of tenure; old/future/unknown
// do not. Offline, no DB.
const fs = require('fs'); const path = require('path');
const V = require('../lib/verification-facts');
const oa = require('../lib/owner-actions');
let fail = 0; const check = (n, c) => { console.log((c ? 'ok   ' : 'FAIL ') + n); if (!c) fail++; };
const T = '2026-12-11';
const q = (o) => V.qualifyingCurrentEvidence({ today: T, observedDate: T, ...o });
check('5yr tenure undated staff page checked today', q({ sourceName: 'Parish staff page, pastor since 2021' }).currentAsOf === T);
check('undated directory, old printed date', q({ sourceName: 'Clergy directory', sourceDate: '2019-06-01' }).basis === 'current_listing');
check('old appointment read today is dated only', !V.isFreshDate(q({ sourceName: 'Clergy appointments announcement', sourceDate: '2022-06-01', evidenceClass: 'diocesan_announcement' }).currentAsOf, T));
check('2017 never', q({ sourceName: 'Directory', evidenceClass: 'directory_2017' }) === null);
check('future never', q({ sourceName: 'Clergy directory', sourceDate: '2032-06-30' }) === null && !V.isFreshDate('2026-12-12', T));
check('undated unknown never', q({ sourceName: 'DIR27' }) === null);
check('old directory edition read today', q({ sourceName: '2022 Diocesan Directory', sourceDate: '2022-01-01' }).basis === 'dated');
check('Milwaukee intranet excluded', q({ sourceName: 'Priest directory', sourceUrl: 'https://intranet.archmil.org/Priest-directory' }) === null);
check('dated 11m yes / 13m no / boundary', V.isFreshDate('2026-01-11', T) && !V.isFreshDate('2025-11-11', T) && V.isFreshDate('2025-12-11', T));
check('audited classifier live vs old snapshot',
  V.classifyAudited2026({ source_name: 'Clergy directory', source_url: '', source_date: null }, {}, null).isLive
  && !V.classifyAudited2026({ source_name: '2022 directory', source_url: '', source_date: null }, {}, null).isLive);
check('staging undated current listing qualifies', oa.stagingQualifiesCurrent({ source_title: 'Priest directory', source_url: 'https://x.org/priests', source_date: null, accessed_date: new Date().toISOString().slice(0,10), match_basis: '' }));
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const stats = fs.readFileSync(path.join(__dirname, 'stats-consistency.js'), 'utf8');
check('no inline vf_source_date freshness copies', !/vf_source_date[^`\n]*CURRENT_DATE/.test(server) && !/vf_source_date/.test(stats));
check('shared predicate used', (server.match(/verifiedCurrentSql/g) || []).length >= 5 && stats.includes('verifiedCurrentSqlFor'));
check('About is bare shared predicate', server.includes("const vcSql = verifiedCurrentSqlFor('');"));
check('chat no LIMIT 1000 pre-filter', !server.includes('ORDER BY p.name LIMIT 1000'));
check('SQL no future grace', !V.verifiedCurrentSqlFor('p').includes("INTERVAL '1 day'"));
check('About wording not source-dated-only', !server.includes('by a source dated within the last 12 months'));
console.log(fail ? `${fail} FAILURES` : 'verified-current: all ok'); process.exit(fail ? 1 : 0);
