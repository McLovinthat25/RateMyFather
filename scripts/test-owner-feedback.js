'use strict';
// Dec 15, 2026 owner-page bug: Approve on gated staging cards was
// refused by the server and the page said nothing, and editing an
// ambiguous card to a publishable decision could be refused because
// the old life-status select no longer matched. No DB, no network.
const fs = require('fs');
const path = require('path');
const { ownerResultUrl, ownerResultText, ownerReasonCode } = require('../lib/owner-feedback');
const oa = require('../lib/owner-actions');
let failures = 0;
const check = (name, ok) => { console.log(`${ok ? 'ok' : 'FAIL'} - ${name}`); if (!ok) failures++; };

// Click path result -> redirect -> visible banner.
check('success is visible', ownerResultUrl('/owner', { ok: true }) === '/owner?owner_result=done'
  && /saved/.test(ownerResultText({ owner_result: 'done' }).text));
check('ambiguous refusal names the fix', ownerResultUrl('/owner', { ok: false, reason: 'needs-decision' }) === '/owner?owner_result=refused&reason=needs-decision'
  && /Edit fields/.test(ownerResultText({ owner_result: 'refused', reason: 'needs-decision' }).text));
check('missing death date explained', /explicit death date/.test(ownerResultText({ owner_result: 'refused', reason: 'missing-death-date' }).text));
check('server error never claims done', ownerResultUrl('/owner', null, true) === '/owner?owner_result=failed'
  && /did not complete/.test(ownerResultText({ owner_result: 'failed' }).text));
check('hash and query preserved', ownerResultUrl('/owner#owner-corrections', { ok: true }) === '/owner?owner_result=done#owner-corrections'
  && ownerResultUrl('/owner/data-quality?min=50', { ok: true }) === '/owner/data-quality?min=50&owner_result=done');
check('raw input never reaches banner', ownerReasonCode('<script>alert(1)</script>') === 'refused'
  && !ownerResultText({ owner_result: 'refused', reason: '<script>' }).text.includes('<script>'));
check('no result, no banner', ownerResultText({}) === null);

// Edited decision derives life status; old select cannot veto it.
const staging = { decision: 'ambiguous', new_parish: 'St. New', new_city: 'Erie', new_state: 'PA', new_role: 'Pastor', new_location_type: null, death_date: null };
const priest = { id: 1, name: 'Sample, Priest', status: 'approved', life_status: 'moved_out', parish: 'St. Old', city: 'Erie', state: 'PA' };
let r = oa.resolveStagingFields(staging, priest, { decision: 'verified_as_of', parish: 'St. New', city: 'Erie', state: 'PA', role: 'Pastor', location_type: '', life_status: 'moved_out', death_date: '' });
check('edited publishable decision derives active', r.ok && r.fields.life_status === 'active');
r = oa.resolveStagingFields(staging, priest, { decision: 'deceased', parish: '', city: '', state: '', role: '', location_type: '', life_status: 'moved_out', death_date: '2026-01-15' });
check('edited deceased derives deceased', r.ok && r.fields.life_status === 'deceased');
r = oa.resolveStagingFields(staging, priest, { decision: 'not_listed', parish: '', city: '', state: '', role: '', location_type: '', life_status: 'active', death_date: '' });
check('not_listed infers no life status', r.ok && r.fields.life_status === 'moved_out');

// Wiring invariant: after login, no owner POST may redirect bare.
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const afterLogin = server.slice(server.indexOf("app.post('/owner/logout'"));
check('no silent owner redirect after login', !/res\.redirect\('\/owner'\)/.test(afterLogin));
check('owner and data-quality render banner', (server.match(/\$\{ownerBanner\(req\)\}/g) || []).length >= 2);
check('shared route reports refusal and failure', /ownerResultUrl\(back \|\| '\/owner', r, failed\)/.test(server));

check('homepage verified count is plain', /priests verified<\/p>/.test(server) && !/verified current at a US parish here/.test(server));
check('legal hold/action-taken closes card and count', (server.match(/\['parked','hold','action-taken','closed'\]/g) || []).length >= 2);
check('non-closing buttons say item stays', /Check now \(item stays\)/.test(server) && /Save edits \(item stays\)/.test(server));

console.log(failures ? `\n${failures} FAILURES` : '\nOWNER FEEDBACK PASS');
process.exit(failures ? 1 : 0);
