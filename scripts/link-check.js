'use strict';
// RateMyFather link / meta / canonical / sitemap checker (S-7
// foundation, Batch 2). Crawls a LOCAL or STAGING base URL and fails
// on: broken internal links, redirect chains (more than one hop),
// sitemap URLs that are noindex or not 200, meta descriptions over
// 155 characters, and canonical/og:url mismatch.
//
// It is deliberately bounded and polite: sequential fetches, a page
// cap, and a refusal to crawl a non-localhost base unless
// --allow-remote is passed explicitly (staging). Do not point it at
// production aggressively; CI wiring is a later batch.
//
// Usage:
//   node scripts/link-check.js --base http://127.0.0.1:3000
//   node scripts/link-check.js --base https://staging.example --allow-remote --max-pages 200
//   node scripts/link-check.js --base http://127.0.0.1:3000 --meta-allow /diocese/e
// (--meta-allow exempts one path from the 155 cap, e.g. the Erie
// diocese page while E1 runs to Dec 17, 2026.)
//
// Sitemap <loc> origins are rewritten onto the base origin, so a
// sitemap that names the production host can be checked against a
// local or staging server path-for-path.

const META_MAX = 155;

function parseArgs(argv) {
  const opts = { base: '', maxPages: 200, allowRemote: false, metaAllow: [], sitemapPath: '/sitemap.xml' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i] || '';
    else if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--max-pages') opts.maxPages = Number(argv[++i]) || opts.maxPages;
    else if (a.startsWith('--max-pages=')) opts.maxPages = Number(a.slice(12)) || opts.maxPages;
    else if (a === '--allow-remote') opts.allowRemote = true;
    else if (a === '--meta-allow') opts.metaAllow.push(argv[++i] || '');
    else if (a.startsWith('--meta-allow=')) opts.metaAllow.push(a.slice(13));
    else if (a === '--sitemap') opts.sitemapPath = argv[++i] || opts.sitemapPath;
    else if (a.startsWith('--sitemap=')) opts.sitemapPath = a.slice(10);
  }
  return opts;
}

function isLocalBase(base) {
  try {
    const u = new URL(base);
    return ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  } catch { return false; }
}

function decodeEntities(t) {
  return String(t || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

// Extract the checked facts from one HTML page. Pure and exported
// for fixture tests.
function parsePage(html) {
  const text = String(html || '');
  const attr = (re) => {
    const m = text.match(re);
    return m ? decodeEntities(m[1]) : null;
  };
  const links = [];
  for (const m of text.matchAll(/<a\b[^>]*\bhref="([^"]*)"/gi)) links.push(decodeEntities(m[1]));
  return {
    description: attr(/<meta\b[^>]*\bname="description"[^>]*\bcontent="([^"]*)"/i)
      ?? attr(/<meta\b[^>]*\bcontent="([^"]*)"[^>]*\bname="description"/i),
    canonical: attr(/<link\b[^>]*\brel="canonical"[^>]*\bhref="([^"]*)"/i)
      ?? attr(/<link\b[^>]*\bhref="([^"]*)"[^>]*\brel="canonical"/i),
    ogUrl: attr(/<meta\b[^>]*\bproperty="og:url"[^>]*\bcontent="([^"]*)"/i)
      ?? attr(/<meta\b[^>]*\bcontent="([^"]*)"[^>]*\bproperty="og:url"/i),
    robots: attr(/<meta\b[^>]*\bname="robots"[^>]*\bcontent="([^"]*)"/i),
    links,
  };
}

function parseSitemap(xml) {
  const locs = [];
  for (const m of String(xml || '').matchAll(/<loc>([^<]+)<\/loc>/gi)) locs.push(decodeEntities(m[1].trim()));
  return { locs, isIndex: /<sitemapindex[\s>]/i.test(String(xml || '')) };
}

// Checks for one fetched page. Pure and exported for fixture tests.
// page: { url, status, redirects, html, inSitemap }
function checkPage(page, opts = {}) {
  const failures = [];
  const metaAllow = opts.metaAllow || [];
  let path = page.url;
  try { const u = new URL(page.url); path = u.pathname; } catch { /* keep raw */ }
  if (page.redirects > 1) failures.push(`${page.url}: redirect chain of ${page.redirects} hops`);
  if (page.inSitemap) {
    if (page.status !== 200) failures.push(`${page.url}: sitemap URL returned ${page.status}`);
    if (page.redirects > 0) failures.push(`${page.url}: sitemap URL redirects (${page.redirects} hop(s))`);
  }
  if (page.status === 200 && page.html != null) {
    const parsed = parsePage(page.html);
    if (page.inSitemap && parsed.robots && /noindex/i.test(parsed.robots)) {
      failures.push(`${page.url}: sitemap URL is noindex`);
    }
    if (parsed.description != null && parsed.description.length > META_MAX && !metaAllow.includes(path)) {
      failures.push(`${page.url}: meta description ${parsed.description.length} chars (max ${META_MAX})`);
    }
    if (parsed.canonical && parsed.ogUrl !== parsed.canonical) {
      failures.push(`${page.url}: canonical/og:url mismatch (canonical ${parsed.canonical}, og:url ${parsed.ogUrl || 'missing'})`);
    }
    if (!parsed.canonical && parsed.ogUrl) {
      failures.push(`${page.url}: og:url without canonical (${parsed.ogUrl})`);
    }
  }
  return failures;
}

async function fetchManual(url, fetchFn) {
  let current = url;
  let redirects = 0;
  for (;;) {
    const res = await fetchFn(current, { redirect: 'manual' });
    const status = res.status;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const loc = res.headers.get('location');
      // Drain the body so the connection can close cleanly.
      try { await res.text(); } catch { /* ignore */ }
      if (!loc) return { url, finalUrl: current, status, redirects, html: null };
      redirects++;
      if (redirects > 10) return { url, finalUrl: current, status, redirects, html: null };
      current = new URL(loc, current).toString();
      continue;
    }
    const type = res.headers.get('content-type') || '';
    const html = type.includes('text/html') || type.includes('xml') || type === ''
      ? await res.text() : null;
    return { url, finalUrl: current, status, redirects, html };
  }
}

async function runChecker(opts, fetchFn = fetch) {
  const base = String(opts.base || '').replace(/\/$/, '');
  if (!base) throw new Error('--base is required');
  if (!isLocalBase(base) && !opts.allowRemote) {
    throw new Error(`refusing to crawl non-local base ${base} without --allow-remote (staging only; do not crawl production aggressively)`);
  }
  const baseOrigin = new URL(base).origin;
  const maxPages = Math.max(1, opts.maxPages || 200);
  const failures = [];
  const visited = new Map(); // url -> result
  const queue = [];
  const queued = new Set();
  const sitemapUrls = new Set();
  const enqueue = (url, inSitemap) => {
    if (inSitemap) sitemapUrls.add(url);
    if (!queued.has(url) && !visited.has(url)) { queued.add(url); queue.push(url); }
  };
  const toLocal = (loc) => {
    try {
      const u = new URL(loc, base + '/');
      return baseOrigin + u.pathname + u.search;
    } catch { return null; }
  };

  // Sitemap first (index files recurse one level at a time).
  const sitemapQueue = [base + (opts.sitemapPath || '/sitemap.xml')];
  const seenSitemaps = new Set();
  while (sitemapQueue.length) {
    const smUrl = sitemapQueue.shift();
    if (seenSitemaps.has(smUrl)) continue;
    seenSitemaps.add(smUrl);
    let sm;
    try { sm = await fetchManual(smUrl, fetchFn); }
    catch (e) { failures.push(`${smUrl}: sitemap fetch failed (${e.message})`); continue; }
    if (sm.status !== 200 || sm.html == null) {
      failures.push(`${smUrl}: sitemap returned ${sm.status}`);
      continue;
    }
    const { locs, isIndex } = parseSitemap(sm.html);
    for (const loc of locs) {
      const local = toLocal(loc);
      if (!local) { failures.push(`${loc}: unparseable sitemap loc`); continue; }
      if (isIndex) sitemapQueue.push(local);
      else enqueue(local, true);
    }
  }
  enqueue(base + '/', false);

  while (queue.length && visited.size < maxPages) {
    const url = queue.shift();
    if (visited.has(url)) continue;
    let result;
    try { result = await fetchManual(url, fetchFn); }
    catch (e) {
      failures.push(`${url}: fetch failed (${e.message})`);
      visited.set(url, { url, status: 0, redirects: 0, html: null });
      continue;
    }
    visited.set(url, result);
    failures.push(...checkPage({ ...result, inSitemap: sitemapUrls.has(url) }, opts));
    if (result.status === 200 && result.html) {
      for (const href of parsePage(result.html).links) {
        if (!href || href.startsWith('#') || /^(mailto:|tel:|javascript:)/i.test(href)) continue;
        let abs;
        try { abs = new URL(href, result.finalUrl); } catch { continue; }
        if (abs.origin !== baseOrigin) continue; // external links are out of scope
        abs.hash = '';
        enqueue(abs.toString(), false);
      }
    }
  }
  // Broken internal links: any crawled URL that ended >= 400 was
  // linked from somewhere (or listed in the sitemap, already noted).
  for (const [url, r] of visited) {
    if (r.status >= 400 && !sitemapUrls.has(url)) failures.push(`${url}: broken internal link (HTTP ${r.status})`);
  }
  const truncated = queue.length > 0;
  return { failures, checked: visited.size, sitemapCount: sitemapUrls.size, truncated };
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  runChecker(opts).then(({ failures, checked, sitemapCount, truncated }) => {
    console.log(`link-check: ${checked} page(s) checked, ${sitemapCount} sitemap URL(s)${truncated ? ' (page cap reached; raise --max-pages)' : ''}`);
    if (failures.length) {
      console.error('LINK CHECK: FAIL');
      for (const f of failures) console.error(' -', f);
      process.exit(1);
    }
    console.log('LINK CHECK: PASS');
  }).catch((e) => { console.error('link-check error:', e.message); process.exit(2); });
}

module.exports = { parseArgs, parsePage, parseSitemap, checkPage, runChecker, META_MAX };
