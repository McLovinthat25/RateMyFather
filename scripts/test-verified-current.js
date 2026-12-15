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
// Wave 3, Dec 15, 2026: a dated announcement whose title/URL carries
// a live-listing word is dated evidence, never a current listing on
// the day it was opened (Grand Rapids B202 Barnum / B203 Zemaitis).
const GR = { sourceName: 'Pray for our priests as they begin new assignments, Diocese of Grand Rapids (2026)',
  sourceUrl: 'https://grdiocese.org/pray-for-our-priests-as-they-begin-new-assignments-2/',
  sourceDate: '2026-07-01', evidenceClass: 'sweep_other' };
const gr = V.qualifyingCurrentEvidence({ ...GR, today: '2026-12-15', observedDate: '2026-12-15' });
check('Grand Rapids dated announcement is dated, not current_listing', gr.basis === 'dated' && gr.currentAsOf === '2026-07-01');
check('announcement URL alone is dated', V.qualifyingCurrentEvidence({ sourceName: 'Diocese of Grand Rapids', sourceUrl: GR.sourceUrl, sourceDate: '2026-07-01', today: '2026-12-15', observedDate: '2026-12-15', evidenceClass: 'sweep_other' }).basis === 'dated');
check('undated announcement proves no current_as_of', V.qualifyingCurrentEvidence({ ...GR, sourceDate: null, today: '2026-12-15', observedDate: '2026-12-15' }) === null);
check('dated clergy changes with clergy-page words is dated', q({ sourceName: 'Clergy changes, clergy page', sourceDate: '2026-06-01', evidenceClass: 'sweep_other' }).basis === 'dated');
check('dated appointments directory is dated', q({ sourceName: '2026 clergy appointments, priest directory', sourceDate: '2026-06-01', evidenceClass: 'sweep_other' }).basis === 'dated');
check('undated our-priests listing still current_listing', q({ sourceName: 'Our priests', sourceUrl: 'https://x.org/our-priests/' }).basis === 'current_listing');
check('live assignments directory still current_listing', q({ sourceName: 'Priest directory, current assignments', sourceUrl: 'https://x.org/directory' }).basis === 'current_listing');
check('match_basis appointment note does not downgrade a directory', q({ sourceName: 'Clergy directory', extraText: 'no appointment found; the directory lists him at St. Mary' }).basis === 'current_listing');
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
check('staging announcement 5 months old qualifies dated; 13 months old does not',
  oa.stagingQualifiesCurrent({ source_title: GR.sourceName, source_url: GR.sourceUrl, source_date: daysAgo(150), accessed_date: daysAgo(0), match_basis: '' })
  && !oa.stagingQualifiesCurrent({ source_title: GR.sourceName, source_url: GR.sourceUrl, source_date: daysAgo(400), accessed_date: daysAgo(0), match_basis: '' }));
// US parish coverage: intake class is provenance, not evidence.
const row = (o) => ({ parish: 'St. Mary Parish', state: 'PA', assignment_location_type: 'parish', user_added: false, status: 'approved', life_status: 'active', ...o });
const cov = V.usParishCoverage([
  row({}),                                            // 2017 directory priest
  row({ user_added: true }),                          // pending-intake, verified in a named US parish
  row({ user_added: true, state: 'PR' }),             // territory: US, not states/DC
  row({ assignment_location_type: 'office', parish: 'Diocese of Erie' }),
  row({ assignment_location_type: null, parish: 'Diocese of Nellore', state: 'IN' }), // bare diocese derives office
  row({ assignment_location_type: 'seminary', parish: 'St. Mary Seminary' }),
  row({ assignment_location_type: 'healthcare', parish: 'St. Mary Hospital' }),
  row({ state: 'ON' }), row({ state: null }),         // non-US / missing
  row({ life_status: 'retired' }), row({ status: 'pending', user_added: true }),
  row({ parish: '' }),
]);
check('coverage counts user-added verified parish priests', cov.usParish === 3 && cov.usParishUserAdded === 2);
check('coverage states/DC excludes territories', cov.statesDcParish === 2);
check('coverage denominator named', cov.denominator === 19471 && /19,471 priests in parish ministry \(2023, 175 dioceses\)/.test(cov.denominatorLabel));
check('coverage office/bare-diocese/retired/non-US excluded', !V.isParishCoverageRow(row({ assignment_location_type: 'office' }))
  && !V.isParishCoverageRow(row({ assignment_location_type: null, parish: 'Archdiocese of Philadelphia' }))
  && !V.isParishCoverageRow(row({ life_status: 'retired', user_added: true }))
  && !V.isParishCoverageRow(row({ state: 'XX', user_added: true })));
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const stats = fs.readFileSync(path.join(__dirname, 'stats-consistency.js'), 'utf8');
check('no inline vf_source_date freshness copies', !/vf_source_date[^`\n]*CURRENT_DATE/.test(server) && !/vf_source_date/.test(stats));
check('shared predicate used', (server.match(/verifiedCurrentSql/g) || []).length >= 5 && stats.includes('verifiedCurrentSqlFor'));
check('About is bare shared predicate', server.includes("const vcSql = verifiedCurrentSqlFor('');"));
check('chat no LIMIT 1000 pre-filter', !server.includes('ORDER BY p.name LIMIT 1000'));
check('SQL no future grace', !V.verifiedCurrentSqlFor('p').includes("INTERVAL '1 day'"));
check('About wording not source-dated-only', !server.includes('by a source dated within the last 12 months'));
console.log(fail ? `${fail} FAILURES` : 'verified-current: all ok'); process.exit(fail ? 1 : 0);
