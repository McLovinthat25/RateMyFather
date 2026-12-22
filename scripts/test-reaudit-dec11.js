'use strict';
// Dec 11 re-audit regressions: classifier non-parishes, official
// diocese names, allegation approve refusal, type floor, OG font.
const fs = require('fs'); const path = require('path'); const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const s = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/style.css'), 'utf8');
const { assignmentKindOf } = require('../lib/verification-facts');
let n = 0; const ok = (name, cond) => { assert(cond, name); n++; console.log('ok -', name); };
ok('health care system', assignmentKindOf('Alexandria VA Health Care System') === 'healthcare');
ok('convent', assignmentKindOf('Blessed Sacrament Convent') === 'residence');
ok('CHI health', assignmentKindOf('CHI Health') === 'healthcare');
ok('franciscan health', assignmentKindOf('Franciscan Health') === 'healthcare');
ok('chaplain of pastoral care', assignmentKindOf('Chaplain of Pastoral Care') === 'chaplaincy');
ok('postulation office', assignmentKindOf('Postulation Office') === 'office');
ok('prison ministry', assignmentKindOf('Prison Ministry') === 'chaplaincy');
ok('maritime ministry', assignmentKindOf('Maritime Ministry') === 'chaplaincy');
ok('genuine parish stays', assignmentKindOf('St. James Catholic Church') === 'parish');
ok('good health parish name not healthcare', assignmentKindOf('Our Lady of Good Health Church') === 'parish');
for (const name of ['Archdiocese of Louisville','Archdiocese of Dubuque','Archdiocese of Oklahoma City','Archdiocese of Mobile','Archdiocese of Las Vegas','Eparchy of Passaic']) ok(name, s.includes(name));
ok('no approve anyway', !s.includes('Approve anyway'));
ok('server refuses allegation approve', fs.readFileSync(path.join(ROOT,'lib/owner-actions.js'),'utf8').includes('allegation-never-approved'));
ok('sec-fetch cross-site', s.includes("sec-fetch-site"));
ok('404 layout', s.includes('only the 500 stays self-contained'));
ok('review form simplified', s.includes('When did you attend?'));
ok('no invented screening time', !s.includes('screening usually takes'));
ok('manifest 301', s.includes("'/manifest.json'"));
// Type floor outside arcade HUD selectors
const bad = [];
for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  if (m[1].includes('.ax-')) continue;
  const f = m[2].match(/font-size:([0-9.]+)px/);
  if (f && Number(f[1]) < 14) bad.push(m[1].slice(-60) + ' ' + f[0]);
}
ok('no text under 14px outside arcade HUD', bad.length === 0);
const font = require('../lib/og-font');
ok('og glyphs real advances', font.glyphs.length === 95 && font.glyphs['m'.charCodeAt(0)-32][0] > font.glyphs['i'.charCodeAt(0)-32][0]);
console.log(`Re-audit Dec 11: ${n} passed, 0 failed`);
