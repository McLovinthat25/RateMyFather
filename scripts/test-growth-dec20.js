'use strict';
const fs=require('fs'),assert=require('assert');
const s=fs.readFileSync(__dirname+'/../server.js','utf8');
assert(s.includes('Support the site'),'about tip');
assert((s.match(/ko-fi\.com\/ratemyfather/g)||[]).length>=1,'ko-fi about');
assert(!s.includes('Erie and Birmingham'),'homepage growth block retired');
assert(s.includes("Sitemap: ${SITE_URL}/sitemap.xml"),'robots sitemap');
console.log('test-growth-dec20 ok');
