'use strict';
const fs = require('fs');
const assert = require('assert');
const s = fs.readFileSync(__dirname + '/../server.js', 'utf8');
// Tip visibility: footer + post-review, always with no-placement guardrail
assert(s.includes('Support the site'), 'footer support link');
assert((s.match(/ko-fi\.com\/ratemyfather/g) || []).length >= 4, 'ko-fi links footer/about/post-review');
assert(s.includes('It never buys placement or a better rating'), 'tip guardrail footer');
assert(s.includes('It never affects ratings or placement'), 'tip guardrail post-review');
// Review prompts + prayer promotion
assert(s.includes('Been to Mass recently?'), 'homepage review prompt');
assert(s.includes('every profile invites you to keep that priest in your prayers'), 'homepage prayer promote');
assert(s.includes('Been to Mass in ${esc(city)} recently?'), 'city review prompt');
assert(s.includes('Been to Mass here recently?'), 'diocese review prompt');
// Erie/Birmingham share readiness
assert(s.includes("label: 'Share Erie'") && s.includes("path: '/place/pa/erie'"), 'Erie share button');
assert(s.includes("label: 'Share Birmingham'") && s.includes("path: '/place/al/birmingham'"), 'Birmingham share button');
// Sitemap/robots wiring stays
assert(s.includes("Sitemap: ${SITE_URL}/sitemap.xml"), 'robots sitemap line');
assert(s.includes("app.get('/sitemap.xml'"), 'sitemap route');
console.log('test-growth-dec20 ok');
