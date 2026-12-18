'use strict';
// Organic SEO pass Dec 18 2026: source assertions only, no network.
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
let failed = 0;
function check(name, cond) { console.log(`${cond ? 'ok' : 'FAIL'} - ${name}`); if (!cond) failed++; }
check('indexable pages allow large image preview and full snippet', src.includes('index, follow, max-image-preview:large, max-snippet:-1'));
check('noindex pages stay noindex', src.includes('noindex, follow'));
check('og site name and locale', src.includes('og:site_name') && src.includes('og:locale'));
check('homepage links Birmingham diocese and city', src.includes('href="/diocese/birmingham"') && src.includes('href="/place/al/birmingham"'));
check('homepage keeps Erie diocese and city links', src.includes('href="/diocese/erie"') && src.includes('href="/place/pa/erie"'));
check('homepage links Alabama state page', src.includes('href="/state/al"'));
check('robots blocks owner, api and search query crawl waste', src.includes('Disallow: /owner') && src.includes('Disallow: /api/') && src.includes('Disallow: /*?q='));
check('robots advertises sitemap', src.includes('Sitemap: ${SITE_URL}/sitemap.xml'));
check('sitemap index carries accurate child lastmod', src.includes('fileLastmod') && src.includes('<lastmod>${fileLastmod.get(name)}</lastmod>'));
check('no keyword stuffing block added', !/keywords/i.test(src.split('discoverHtml')[1].split('primaryCount')[0]));
if (failed) process.exit(1);
console.log('seo organic dec18: all checks passed');
