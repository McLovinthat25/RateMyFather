'use strict';
// Auto-verification pipeline for visitor change requests
// (owner commission, Dec 6, 2026).
//
// When a correction, removal request, or add-a-priest submission
// lands in the owner queue, this pipeline researches it against
// authoritative sources and classifies it:
//
//   VERIFIED            an official source clearly confirms the
//                       requested change for the exact priest
//   VERIFIED_NO_CHANGE  verified, and the directory already says it
//   CONTRADICTED        an official source clearly shows the
//                       request is wrong
//   VERIFIED_BLOCKED    verified, but applying is not allowed
//                       (e.g. a confirmed death where other records
//                       reference the priest)
//   UNRESOLVED          no clear official confirmation either way
//   OUT_OF_SCOPE        not a directory-fact question at all (review
//                       content, right of reply, Mass schedules,
//                       sensitive status claims) — always the owner
//
// Source hierarchy (the order the Dec 5, 2026 hand-worked correction
// queue used): the diocese's official site and its appointment
// announcements / pastoral bulletins first, then the parish's own
// site and its bulletins, then reputable Catholic directories and
// news. Web search is used for DISCOVERY only; a search result is
// never evidence. A page counts as evidence only when it is fetched
// and its own text names the priest in the claimed role. MassTimes
// data is never used (it is not an authority for assignments and is
// never copied).
//
// Auto-apply happens ONLY on VERIFIED, ONLY in mode 'apply'
// (AUTO_VERIFY=on in the environment and the owner pause toggle
// off), and ONLY for: assignment changes with a named or discovered
// destination, add-a-priest submissions whose identity and current
// assignment are both confirmed, status corrections an official
// source states outright (retirement), and removals for a confirmed
// death with an explicit death date and no dependent records. Every
// application follows the established fact discipline: the
// before-state is snapshotted into auto_verification_log, old facts
// are superseded with explanatory notes (never edited away), new
// verification_facts are minted with source URL, source
// organization, evidence date, verification date, and this process
// name, and moderation_audit rows are written for every action. The
// owner can undo any auto-action from /owner; the undo restores the
// snapshot and withdraws the minted facts.
//
// Crash recovery: an apply opens its log row in status 'applying'
// and only marks it 'applied' at the end, so a process that dies
// mid-apply leaves a stuck row. recoverStuckApplies (run at the
// start of every pass, and from the owner's Recover button) finds
// rows still 'applying' past STUCK_AFTER_MS since their last touch
// (updated_at; applies are seconds of database writes, and all
// evidence fetching happens before the row opens, so a genuinely
// in-flight apply is never mistaken for stuck) and disposes of
// each from the stored before-state and the current database state:
// 'recovered' when the change fully landed, 'rolled_back' when it
// never or only partly landed (restored exactly from the
// before-state), 'needs_owner' when the stored state cannot decide
// safely. Recovery never re-fetches evidence and never re-drives
// an apply: when in doubt it rolls back (or flags the owner)
// rather than completing a change whose evidence or before-state
// is in question. A 'recovered' row is undoable exactly like an
// 'applied' one.
//
// "Names the priest" means the full name: a role-bearing mention is
// evidence only when the priest's first name appears with his
// surname (in the compact PDF form, the two must sit together as
// one string). A surname with only a title ("Fr. Smith, pastor") is
// a lead, never evidence: a parish can have had several priests of
// one surname, and a same-surname near-miss must classify
// UNRESOLVED, not VERIFIED.
//
// The module is dependency-injected (query, fetch, dioceseName) so
// the same code runs inside server.js (pg Pool) and in the offline
// test harness (Neon serverless adapter).

const zlib = require('zlib');
const { defaultFetcher } = require('./polite-fetch');
const { resolveLocationType, roleTitleAssignment, qualifyingCurrentEvidence } = require('./verification-facts');
const { SUPPRESSED_REASON, isSuppressedLifeStatus, findSuppressedMatch } = require('./suppression');
// This pipeline's evidence, entity resolution and wording are parish-only.
// Typed non-parish assignments go through staging, never through here.
function isParishDestination(dest) { return !!dest && !roleTitleAssignment(dest.name) && resolveLocationType(dest.name, null) === 'parish'; } // R6-1: a role is never a destination

const PROCESS = 'auto-verification-2026-12';
// Provenance for an owner-initiated apply (Dec 7, 2026): the same
// before-state backup, log row, and undo path as the automatic
// apply, but recorded as the owner's act, not the checker's.
const OWNER_PROCESS = 'owner-apply-2026-12';
const MAX_PER_RUN = 8;
const MAX_FETCHES_PER_ITEM = 18;
const FETCH_TIMEOUT_MS = 12000;
const MAX_PAGE_BYTES = 3 * 1024 * 1024;
// An apply is seconds of database writes (the log row opens only
// after all evidence fetching is done), so a row still 'applying'
// ten minutes after its last touch is stuck, not slow.
const STUCK_AFTER_MS = 10 * 60 * 1000;

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/pdf;q=0.8,*/*;q=0.5',
  'Accept-Language': 'en-US,en;q=0.9',
};

// Hosts that aggregate, mirror, or social-post parish information.
// A page on one of these is never official evidence, however
// accurate it happens to be.
const AGGREGATOR_HOSTS = [
  'wikipedia.org', 'facebook.com', 'instagram.com', 'twitter.com', 'x.com',
  'linkedin.com', 'youtube.com', 'masstimes.org', 'catholicconnect.io',
  'zoominfo.com', 'yelp.com', 'findglocal.com', 'google.com', 'bing.com',
  'duckduckgo.com', 'saintapedia.org', 'mapquest.com', 'tripadvisor.com',
  'catholicdirectory.com', 'uscatholicdirectory.com', 'parishfinder.com',
  'churchfinder.com', 'chamberofcommerce.com', 'manta.com', 'dnb.com',
  'ratemyfather.com', 'ratemyfather.org',
];
// Funeral / obituary hosts are evidence for a death (with an explicit
// date), never for an assignment.
const OBITUARY_HOSTS = [
  'dignitymemorial.com', 'legacy.com', 'tributearchive.com',
  'obituaries.com', 'everloved.com', 'gatheringus.com',
];

const ROLE_WORDS = [
  'pastor', 'parochial vicar', 'parochial administrator', 'administrator',
  'rector', 'in residence', 'associate pastor', 'chaplain', 'assigned',
  'parochial', 'vicar',
];
const GENERIC_PARISH_WORDS = new Set([
  'saint', 'st', 'church', 'parish', 'catholic', 'the', 'of', 'our', 'lady',
  'holy', 'sacred', 'heart', 'christ', 'king', 'queen', 'school', 'center',
  'centre', 'mission', 'chapel', 'cathedral', 'basilica',
]);

// ---------- text utilities ----------

function norm(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    // Apostrophes are dropped rather than treated as word breaks,
    // so "O'Brien" normalizes to the single token "obrien" on both
    // sides of every match (stored names and page text alike).
    .replace(/['\u2019\u02bc]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function tokens(s) { return norm(s).split(' ').filter(Boolean); }
function distinctiveTokens(name) {
  return tokens(name).filter((w) => w.length >= 4 && !GENERIC_PARISH_WORDS.has(w));
}

// Stored directory names are "Surname(s), First M."; visitor
// submissions are usually "First Surname". Returns the name pieces
// used for matching page text.
const NAME_SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv']);
function nameParts(name) {
  const raw = String(name || '').trim();
  let first = '', surnames = [];
  if (raw.includes(',')) {
    const [sur, rest] = raw.split(',', 2);
    surnames = tokens(sur);
    first = tokens(rest)[0] || '';
  } else {
    const t = tokens(raw);
    first = t[0] || '';
    surnames = t.slice(1);
  }
  // "Smith Jr, John" and "John Smith Jr" both leave a suffix token
  // in the surname list; it is never part of the surname itself.
  surnames = surnames.filter((w) => !NAME_SUFFIXES.has(w));
  return { first, surnames, primarySurname: surnames[0] || '', display: raw };
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch (e) { return ''; }
}
function hostMatches(host, list) {
  return list.some((h) => host === h || host.endsWith('.' + h));
}
function isAggregator(url) { return hostMatches(hostOf(url), AGGREGATOR_HOSTS); }
function isObituaryHost(url) { return hostMatches(hostOf(url), OBITUARY_HOSTS); }

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (m, n) => { try { return String.fromCharCode(Number(n)); } catch (e) { return ' '; } });
}
function htmlToText(html) {
  return decodeEntities(String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}
function extractLinks(html, baseUrl) {
  const out = [];
  const re = /href\s*=\s*"([^"]+)"|href\s*=\s*'([^']+)'/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const href = m[1] || m[2];
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) continue;
    try { out.push(new URL(href, baseUrl).toString()); } catch (e) { /* skip */ }
  }
  return out;
}

// ---------- fetching ----------

// Best-effort PDF text: inflate FlateDecode streams and pull the
// literal strings. Returns { spaced, compact }: the spaced form
// joins fragments with blanks (readable when the producer stored
// whole words), the compact form joins without blanks and strips
// all spacing/punctuation (bulletin and announcement PDFs routinely
// split words across string fragments — "P" + "erez" — so names are
// only recoverable in the compact form). Many PDFs also use subset
// fonts with custom encodings, in which case even the compact form
// is gibberish; the readability check rejects it and the PDF counts
// as "found but not machine-readable", never as evidence.
function extractPdfText(buf) {
  const parts = [];
  let i = 0;
  while (true) {
    const s = buf.indexOf('stream', i);
    if (s < 0) break;
    let start = s + 6;
    if (buf[start] === 13) start++;
    if (buf[start] === 10) start++;
    const e = buf.indexOf('endstream', start);
    if (e < 0) break;
    try {
      const dec = zlib.inflateSync(buf.slice(start, e)).toString('latin1');
      const re = /\((?:[^()\\]|\\.)*\)/g;
      let m;
      while ((m = re.exec(dec))) parts.push(m[0].slice(1, -1));
    } catch (err) { /* not a flate stream */ }
    i = e + 9;
  }
  const clean = (s) => s.replace(/\\[0-9]{3}/g, ' ').replace(/\\(.)/g, '$1');
  const spaced = clean(parts.join(' ')).replace(/\s+/g, ' ').trim();
  const compact = norm(parts.join('')).replace(/ /g, '');
  return { spaced, compact };
}
function compactOf(text) { return norm(text || '').replace(/ /g, ''); }
function textReadable(text) {
  if (!text || text.length < 200) return false;
  const words = text.toLowerCase().match(/[a-z]{3,}/g) || [];
  if (words.length < 40) return false;
  const common = words.filter((w) => /^(the|and|for|with|from|our|you|are|will|this|that|have|has|was|were|his|her|they|them|then|than|into|over|after|before|about|parish|church|mass|father|priest)/.test(w)).length;
  return common / words.length > 0.04;
}
// Readability for the spaceless compact form: real English, however
// fragmented, is dense in short function words; custom-encoded
// gibberish is not.
function compactReadable(compact) {
  if (!compact || compact.length < 800) return false;
  let hits = 0;
  for (const w of ['the', 'and', 'for', 'with', 'from', 'our', 'you', 'are', 'will', 'this', 'that', 'have', 'was', 'his', 'her']) {
    let i = 0;
    while ((i = compact.indexOf(w, i)) >= 0) { hits++; i += w.length; }
  }
  return hits / compact.length > 0.004;
}

// Fetch one page and reduce it to text. Never throws. Evidence
// fetches go through the polite layer (Batch 4, D-2): honest
// User-Agent, robots.txt honored, per-host delay/concurrency 1,
// 429 + Retry-After as a hard stop for the host. A robots refusal
// or a rate-limit cooldown returns ok:false with no page fetched,
// which callers already treat as "no evidence from this source".
async function fetchPage(url, fetchImpl, polite) {
  const f = fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!f) return { ok: false, url, error: 'no fetch implementation' };
  try {
    const gate = await (polite || defaultFetcher).politeFetch(url, f, {
      headers: { Accept: BROWSER_HEADERS.Accept, 'Accept-Language': BROWSER_HEADERS['Accept-Language'] },
      redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (gate.blocked) {
      return { ok: false, url, status: gate.status || null, error: gate.blocked === 'robots' ? 'robots.txt disallows this path' : `polite-fetch blocked (${gate.blocked})` };
    }
    const res = gate.response;
    if (res.status === 429) return { ok: false, url: res.url || url, status: 429, error: 'rate limited (429); host in cooldown' };
    const finalUrl = res.url || url;
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    let buf;
    if (res.body && res.body.getReader) { const rd=res.body.getReader(); const chunks=[]; let total=0;
      for (;;) { const {done,value}=await rd.read(); if(done)break; total+=value.length; if(total>MAX_PAGE_BYTES){try{await rd.cancel()}catch(e){} return {ok:false,url:finalUrl,status:res.status,error:'page too large'};} chunks.push(Buffer.from(value)); }
      buf=Buffer.concat(chunks);
    } else buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_PAGE_BYTES) return { ok: false, url: finalUrl, status: res.status, error: 'page too large' };
    if (ct.includes('pdf') || buf.slice(0, 5).toString('latin1') === '%PDF-') {
      const { spaced, compact } = extractPdfText(buf);
      return { ok: res.status < 400, url: finalUrl, host: hostOf(finalUrl), kind: 'pdf', status: res.status, text: spaced, compact, readable: textReadable(spaced) || compactReadable(compact) };
    }
    const html = buf.toString('utf8');
    const text = htmlToText(html);
    return { ok: res.status < 400, url: finalUrl, host: hostOf(finalUrl), kind: 'html', status: res.status, text, compact: compactOf(text), html, readable: true };
  } catch (e) {
    return { ok: false, url, error: String(e && e.message || e) };
  }
}

// ---------- web search (discovery only, never evidence) ----------

function decodeBingTarget(href) {
  try {
    const u = new URL(href);
    const enc = u.searchParams.get('u');
    if (enc && enc.startsWith('a1')) {
      const decoded = Buffer.from(enc.slice(2), 'base64').toString('utf8');
      if (/^https?:\/\//.test(decoded)) return decoded;
    }
    return href;
  } catch (e) { return href; }
}

// Bing's server-rendered results page. Returns up to `limit`
// { title, url } pairs; an empty array when the search is blocked or
// unparseable (callers treat that as "search unavailable", which can
// only ever cost a verification, never create one).
async function searchWeb(query, fetchImpl, limit = 8) {
  const f = fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!f) return [];
  try {
    const url = 'https://www.bing.com/search?q=' + encodeURIComponent(query) + '&count=10';
    const res = await f(url, { headers: BROWSER_HEADERS, redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const html = await res.text();
    const out = [];
    const blockRe = /<li class="b_algo"[\s\S]*?<\/li>/g;
    let b;
    while ((b = blockRe.exec(html)) && out.length < limit) {
      const a = /<h2><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b[0]);
      if (!a) continue;
      const target = decodeBingTarget(decodeEntities(a[1]));
      if (!/^https?:\/\//.test(target) || isAggregator(target)) continue;
      out.push({ title: htmlToText(a[2]), url: target });
    }
    return out;
  } catch (e) {
    return [];
  }
}

// ---------- page analysis ----------

// Does this page text name the priest, with a role word nearby?
// Returns { found, role, snippet } — snippet is the window around
// the strongest mention, kept as the human-readable evidence quote.
function priestMention(text, parts) {
  if (!text || !parts.primarySurname) return { found: false };
  const t = ' ' + norm(text) + ' ';
  const surname = parts.primarySurname;
  let idx = -1;
  let from = 0;
  let best = null;
  let anchored = false;
  while (true) {
    idx = t.indexOf(' ' + surname + ' ', from);
    if (idx < 0) break;
    const win = t.slice(Math.max(0, idx - 260), idx + surname.length + 260);
    const hasFirst = parts.first && win.includes(' ' + parts.first + ' ');
    if (hasFirst) anchored = true;
    const hasTitle = /( fr | father | rev | reverend | pastor | monsignor | msgr )/.test(win);
    const role = ROLE_WORDS.find((r) => win.includes(' ' + r + ' ') || win.includes(' ' + r + ','));
    if ((hasFirst || hasTitle) && role) {
      best = { found: true, role, snippet: win.trim().slice(0, 400), strong: !!(hasFirst && role) };
      if (best.strong) break;
    } else if (!best && (hasFirst || hasTitle)) {
      best = { found: true, role: null, snippet: win.trim().slice(0, 400), weak: true };
    }
    from = idx + 1;
  }
  if (best) best.anchored = anchored;
  return best || { found: false };
}

// Is the parish itself named on the page? Distinctive tokens only,
// so "St. Anthony" matches on "anthony" and the city token backs it.
function parishMention(text, parish) {
  const t = ' ' + norm(text) + ' ';
  const dt = distinctiveTokens(parish.name);
  if (!dt.length) return false;
  const nameHit = dt.some((w) => t.includes(' ' + w + ' ') || t.includes(' ' + w + 's '));
  if (!nameHit) return false;
  if (parish.city && !t.includes(' ' + norm(parish.city) + ' ')) return false;
  return true;
}

const COMPACT_ROLES = ['parochialadministrator', 'parochialvicar', 'associatepastor', 'administrator', 'inresidence', 'chaplain', 'pastor', 'rector'];
// Compact-form mention: for pages whose text layer fragments words
// (bulletin / announcement PDFs). Windows are character-based.
function priestMentionCompact(compact, parts) {
  if (!compact || !parts.primarySurname) return { found: false };
  const surname = parts.primarySurname;
  // The compact form has no word boundaries, so a bare surname
  // substring proves nothing ("long" sits inside "belonging"). A
  // compact mention is evidence-grade only when the name is
  // anchored: first name and surname fused ("rolandocabrera",
  // "cabrerarolando"), or a title fused to a surname of five or
  // more letters ("fathercabrera"). Anything looser is a weak lead.
  const anchoredIn = (win) => {
    if (parts.first && (win.includes(parts.first + surname) || win.includes(surname + parts.first))) return true;
    if (surname.length >= 5 && ['father', 'reverend', 'rev', 'fr', 'pastor', 'monsignor'].some((t) => win.includes(t + surname))) return true;
    return false;
  };
  let from = 0;
  let best = null;
  while (true) {
    const idx = compact.indexOf(surname, from);
    if (idx < 0) break;
    const win = compact.slice(Math.max(0, idx - 340), idx + surname.length + 340);
    const hasFirst = parts.first && win.includes(parts.first);
    const hasTitle = /(father|reverend|rev|pastor|monsignor)/.test(win);
    const role = COMPACT_ROLES.find((r) => win.includes(r));
    if (role && anchoredIn(win)) return { found: true, role: role === 'pastor' ? 'pastor' : role, snippet: win.slice(0, 400), via: 'compact', strong: true };
    if (!best && (hasFirst || hasTitle)) best = { found: true, role: null, snippet: win.slice(0, 400), via: 'compact', weak: true };
    from = idx + 1;
  }
  return best || { found: false };
}
function parishMentionCompact(compact, parish) {
  if (!compact) return false;
  const dt = distinctiveTokens(parish.name);
  if (!dt.length) return false;
  // Substring matching needs more than one short token: a single
  // distinctive token counts only at five letters or more ("rose"
  // alone sits inside "prose"); otherwise two tokens must appear.
  const present = dt.filter((w) => compact.includes(w));
  if (!present.length) return false;
  if (present.length === 1 && present[0].length < 5) return false;
  if (parish.city && !compact.includes(norm(parish.city).replace(/ /g, ''))) return false;
  return true;
}
// One analysis entry point for a fetched page: spaced matching
// first, compact matching as the fallback. A mention is returned
// WITH its role (the form callers treat as evidence) only when it
// is name-anchored — the first name present with the surname — or
// when the directory itself holds no first name to anchor to. An
// unanchored mention comes back with its role withheld and
// weak: true, so callers can still note that a page names a man of
// this surname without treating it as confirmation of this priest.
function analyzeMention(page, parts) {
  const m = priestMention(page.text || '', parts);
  const c = priestMentionCompact(page.compact || '', parts);
  const evidenceGrade = (x) => x.found && x.role && (x.strong || !parts.first);
  if (evidenceGrade(m)) return m;
  if (evidenceGrade(c)) return c;
  const weak = m.found ? m : c;
  return weak.found ? { ...weak, role: null, weak: true } : weak;
}
function parishOnPage(page, parish) {
  return parishMention(page.text || '', parish) || parishMentionCompact(page.compact || '', parish);
}

// Extract a "Pastor: <Name>" style attribution, when a staff page
// states one plainly. Used only for the contradiction test.
function listedPastor(text) {
  const t = String(text || '');
  // The boundary before "Pastor" must include a sentence end or a
  // plain space: htmlToText flattens every tag boundary to a space,
  // so a line-start-only boundary almost never matches real staff
  // pages, and the contradiction check silently never fired.
  const m = /(?:^|[\s|•·\n.])\s*(?:Pastor|Rector)\b\s*[:\-]?\s*(?:Rev\.?|Fr\.?|Father|Reverend|Very Rev\.?)?\s*([A-Z][a-z]+(?:\s+[A-Z]\.)?\s+[A-Z][a-z]+)/.exec(t)
    || /([A-Z][a-z]+(?:\s+[A-Z]\.)?\s+[A-Z][a-z]+)\s*,\s*(?:Pastor|Rector)\b/.exec(t);
  return m ? m[1].trim() : null;
}
function samePersonName(extracted, parts) {
  const et = tokens(extracted);
  if (!et.length || !parts.primarySurname) return false;
  return et.includes(parts.primarySurname) && (!parts.first || et.includes(parts.first));
}

// Pull a plausible publication / effective date out of page text.
function extractSourceDate(text) {
  const t = String(text || '');
  const months = 'January|February|March|April|May|June|July|August|September|October|November|December';
  let m = new RegExp('(?:effective|dated|appointed)[^.]{0,60}?(' + months + ')\\s+(\\d{1,2}),?\\s+((?:19|20)\\d{2})', 'i').exec(t)
    || new RegExp('(' + months + ')\\s+(\\d{1,2}),\\s+((?:19|20)\\d{2})').exec(t);
  if (!m) return null;
  const d = new Date(`${m[1]} ${m[2]}, ${m[3]} UTC`);
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}

// ---------- source discovery ----------

// A per-item fetch budget so one bad request cannot fan out.
function makeCtx(fetchImpl) {
  return { fetchImpl: fetchImpl || null, fetches: 0, checked: [], cache: new Map() };
}
async function ctxFetch(ctx, url, why) {
  if (ctx.cache.has(url)) return ctx.cache.get(url);
  if (ctx.fetches >= MAX_FETCHES_PER_ITEM) return { ok: false, url, error: 'fetch budget exhausted' };
  ctx.fetches++;
  const page = await fetchPage(url, ctx.fetchImpl);
  ctx.checked.push({ url: page.url || url, why, ok: page.ok, kind: page.kind || null, status: page.status || null, readable: page.readable !== false });
  ctx.cache.set(url, page);
  return page;
}

// WordPress REST search: a large share of parish and diocesan sites
// run WordPress, whose /wp-json search endpoint is a clean,
// server-friendly way to find the pages that name a person — no
// search engine involved. Returns same-host result URLs, or [] when
// the site is not WordPress / has REST disabled.
async function wpSearchUrls(ctx, baseUrl, term) {
  const f = ctx.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!f) return [];
  const base = String(baseUrl || '').replace(/\/$/, '');
  if (!base) return [];
  try {
    const gate = await defaultFetcher.politeFetch(`${base}/wp-json/wp/v2/search?search=${encodeURIComponent(term)}&per_page=10`, f,
      { headers: { Accept: 'application/json' }, redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (gate.blocked || !gate.response || gate.response.status !== 200) return [];
    const res = gate.response;
    const arr = await res.json();
    if (!Array.isArray(arr)) return [];
    const host = hostOf(base);
    return arr.map((x) => x && x.url).filter((u) => u && hostOf(u) === host);
  } catch (e) { return []; }
}

// The diocese's official website via Wikidata (property P856,
// "official website"): a stable API that answers from datacenter
// addresses, unlike general web search. Cached per process.
const wikidataCache = new Map();
async function wikidataOfficialSite(ctx, dioceseName) {
  if (wikidataCache.has(dioceseName)) return wikidataCache.get(dioceseName);
  const f = ctx.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  let host = '';
  if (f) {
    try {
      const H = { 'User-Agent': 'RateMyFather auto-verification (contact: ratemyfather@gmail.com)', 'Accept': 'application/json' };
      const s = await f('https://www.wikidata.org/w/api.php?action=wbsearchentities&search=' + encodeURIComponent(dioceseName) + '&language=en&format=json&limit=3',
        { headers: H, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      const sj = await s.json();
      const hit = (sj.search || []).find((x) => norm(x.label) === norm(dioceseName)) || (sj.search || [])[0];
      if (hit) {
        const c = await f('https://www.wikidata.org/w/api.php?action=wbgetclaims&entity=' + hit.id + '&property=P856&format=json',
          { headers: H, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        const cj = await c.json();
        const claim = (((cj.claims || {}).P856) || [])[0];
        const val = claim && claim.mainsnak && claim.mainsnak.datavalue && claim.mainsnak.datavalue.value;
        if (val) host = hostOf(val);
      }
    } catch (e) { host = ''; }
  }
  wikidataCache.set(dioceseName, host);
  return host;
}

// Find the parish's official site and the pages on it most likely to
// name its clergy. Sources, in order: the stored parish entity
// website; a web search for the parish. Returns { host, pages[] }.
async function discoverParishSite(ctx, parish, parts) {
  const pages = [];
  let host = '';
  const pushPage = (u) => { if (u && !pages.includes(u)) pages.push(u); };
  if (parish.website_url) {
    host = hostOf(parish.website_url);
    pushPage(parish.website_url);
  } else {
    const results = await searchWeb(`"${parish.name}" ${parish.city || ''} ${parish.state || ''} catholic parish`, ctx.fetchImpl, 6);
    for (const r of results) {
      const page = await ctxFetch(ctx, r.url, 'parish site candidate');
      if (page.ok && page.kind === 'html' && parishMention(page.text, parish)) {
        host = page.host;
        pushPage(page.url);
        // Follow the site's own clergy/staff/about links.
        for (const link of extractLinks(page.html || '', page.url)) {
          if (hostOf(link) === host && /(staff|clergy|pastor|about|meet-our|our-team|priests)/i.test(link)) pushPage(link);
        }
        break;
      }
    }
  }
  if (host) {
    const base = 'https://' + host;
    // WordPress sites: ask the site's own search for the priest and
    // for its staff/team pages — the highest-yield pages on the site.
    if (parts && parts.primarySurname) {
      for (const u of await wpSearchUrls(ctx, base, parts.primarySurname)) pushPage(u);
    }
    for (const u of await wpSearchUrls(ctx, base, 'pastor')) pushPage(u);
    for (const p of ['/staff', '/clergy', '/about-us', '/about', '/our-team', '/our-staff', '/pastor']) {
      pushPage(base + p);
    }
  }
  return { host, pages: pages.slice(0, 9) };
}

// Find the diocese's official host: the parish entity's diocesan
// finder URL when one is stored; else the official website recorded
// on Wikidata; else a search whose result page identifies itself as
// the diocese's own site.
async function discoverDioceseHost(ctx, dioceseName, finderUrl) {
  if (finderUrl) return hostOf(finderUrl);
  if (!dioceseName) return '';
  const wd = await wikidataOfficialSite(ctx, dioceseName);
  if (wd) {
    const page = await ctxFetch(ctx, 'https://' + wd, 'diocese site (Wikidata)');
    if (page.ok) return page.host || wd;
    return wd;
  }
  const results = await searchWeb(`${dioceseName} official website`, ctx.fetchImpl, 5);
  for (const r of results) {
    const page = await ctxFetch(ctx, r.url, 'diocese site candidate');
    if (!page.ok || page.kind !== 'html') continue;
    const t = norm(page.text);
    if ((t.includes('diocese') || t.includes('archdiocese')) && distinctiveTokens(dioceseName).some((w) => t.includes(' ' + w + ' '))) {
      return page.host;
    }
  }
  return '';
}

// ---------- verification cores ----------

// Verify "priest serves at dest" against official sources.
// Returns { verdict, confirming, contradicting, parishHost, dioceseHost }
// where confirming/contradicting are evidence objects
// { url, org, tier, role, snippet, sourceDate }.
async function verifyAssignment(ctx, query, priest, dest, dioceseName) {
  const parts = nameParts(priest.name);
  const evidence = { confirming: null, contradicting: null };
  const site = await discoverParishSite(ctx, dest, parts);
  let staffPageRead = false;
  let parishSiteOrigin = '';
  let parishSitePage = '';

  // 1) The parish's own site.
  for (const url of site.pages) {
    const page = await ctxFetch(ctx, url, 'parish site');
    if (!page.ok || !page.readable) continue;
    if (!parishOnPage(page, dest) && page.host !== site.host) continue;
    if (page.host === site.host) staffPageRead = true;
    if (page.host === site.host && parishOnPage(page, dest)) {
      try { parishSiteOrigin = new URL(page.url).origin; parishSitePage = page.url; } catch (e) { /* keep '' */ }
    }
    const mention = analyzeMention(page, parts);
    if (mention.found && mention.role) {
      evidence.confirming = {
        url: page.url, org: `${dest.name} parish website`, tier: 'parish',
        role: mention.role, snippet: mention.snippet, sourceDate: extractSourceDate(page.text),
        evidenceClass: 'parish_staff_page',
      };
      break;
    }
    // Contradiction candidate: the parish's own clergy/staff page
    // names a different pastor and never names this priest.
    if (page.host === site.host && /(clergy|staff|pastor|team)/i.test(url)) {
      const lp = listedPastor(page.text);
      if (lp && !samePersonName(lp, parts) && !analyzeMention(page, parts).found) {
        evidence.contradicting = {
          url: page.url, org: `${dest.name} parish website`, tier: 'parish',
          snippet: `The parish clergy page lists ${lp} as pastor and does not name ${priest.name}.`,
          sourceDate: extractSourceDate(page.text),
        };
      }
    }
  }

  // 2) The diocese: its own site search (WordPress REST where
  // available), then appointment announcements and clergy pages
  // found by web search.
  const finderUrl = dest.diocese_finder_url || null;
  const dioceseHost = await discoverDioceseHost(ctx, dioceseName, finderUrl);
  if (dioceseHost && !evidence.confirming) {
    for (const u of await wpSearchUrls(ctx, 'https://' + dioceseHost, parts.primarySurname)) {
      const page = await ctxFetch(ctx, u, 'diocese site search result');
      if (!page.ok || !page.readable || page.host !== dioceseHost) continue;
      const mention = analyzeMention(page, parts);
      if (!mention.found || !mention.role) continue;
      if (!parishOnPage(page, dest)) continue;
      evidence.confirming = {
        url: page.url, org: `${dioceseName} (official site)`, tier: 'diocese',
        role: mention.role, snippet: mention.snippet, sourceDate: extractSourceDate(page.text),
        evidenceClass: /(appoint|effective|named|announce|pastoral bulletin)/i.test(page.text) ? 'diocesan_announcement' : 'diocesan_directory',
      };
      break;
    }
  }
  const queries = [
    `"${parts.first} ${parts.primarySurname}" "${dest.name}"`,
    `"${parts.first} ${parts.primarySurname}" appointed OR pastor ${dioceseName || ''}`,
  ];
  for (const q of queries) {
    if (evidence.confirming && evidence.confirming.tier === 'diocese') break;
    const results = await searchWeb(q, ctx.fetchImpl, 6);
    for (const r of results.slice(0, 4)) {
      const page = await ctxFetch(ctx, r.url, 'appointment search result');
      if (!page.ok || !page.readable) continue;
      if (isObituaryHost(page.url)) continue; // obituaries are death evidence, never assignment evidence
      const mention = analyzeMention(page, parts);
      if (!mention.found || !mention.role) continue;
      if (!parishOnPage(page, dest)) continue;
      const isDiocese = dioceseHost && page.host === dioceseHost;
      const appointmentLanguage = /(appoint|effective|named|announce|pastoral bulletin)/i.test(page.text) || /(appoint|effective|announce)/i.test(page.compact || '');
      if (isDiocese) {
        evidence.confirming = {
          url: page.url, org: `${dioceseName} (official site)`, tier: 'diocese',
          role: mention.role, snippet: mention.snippet, sourceDate: extractSourceDate(page.text),
          evidenceClass: appointmentLanguage ? 'diocesan_announcement' : 'diocesan_directory',
        };
        break;
      }
      // Secondary source (diocesan newspaper, Catholic news): it can
      // corroborate, and combined with the parish's own site naming
      // him there in any capacity it verifies; alone it does not.
      if (appointmentLanguage && !evidence.secondary) {
        evidence.secondary = {
          url: page.url, org: page.host, tier: 'secondary',
          role: mention.role, snippet: mention.snippet, sourceDate: extractSourceDate(page.text),
          evidenceClass: 'diocesan_newspaper_list',
        };
      }
    }
  }
  if (!evidence.confirming && evidence.secondary) {
    // One more chance for the combination: the parish site named him
    // (any mention, role or not) + a secondary appointment report.
    for (const url of site.pages.slice(0, 3)) {
      const page = await ctxFetch(ctx, url, 'parish site corroboration');
      if (page.ok && page.readable && page.host === site.host && analyzeMention(page, parts).found) {
        evidence.confirming = evidence.secondary;
        evidence.corroboration = { url: page.url, org: `${dest.name} parish website` };
        break;
      }
    }
  }

  // Discovery dividend: this run read the parish's own site and a
  // page on it confirmed it really is this parish's site. If the
  // entity has no website stored, record the one just used (with
  // provenance, the parishes table's identity fields), so future
  // requests for its priests start from the stored site instead of
  // a search. Best-effort: a failed recording never fails the
  // verification itself.
  let websiteRecorded = null;
  if (dest.id && parishSiteOrigin && !dest.website_url) {
    try {
      const upd = await query(`UPDATE parishes SET website_url=$2, identity_source=$3, identity_source_url=$4, identity_checked_at=CURRENT_DATE, updated_at=NOW()
        WHERE id=$1 AND (website_url IS NULL OR website_url='') RETURNING id`,
        [dest.id, parishSiteOrigin,
         'Parish official website, fetched and confirmed as this parish\u2019s site by auto-verification',
         parishSitePage || parishSiteOrigin]);
      if (upd.rows.length) { websiteRecorded = parishSiteOrigin; dest.website_url = parishSiteOrigin; }
    } catch (e) { /* best-effort */ }
  }

  let verdict = 'unresolved';
  if (evidence.confirming) verdict = 'verified';
  else if (evidence.contradicting && staffPageRead) verdict = 'contradicted';
  return { verdict, ...evidence, parishHost: site.host, dioceseHost, staffPageRead, websiteRecorded };
}

// No destination in the request text: try to discover where the
// priest serves now, from appointment reporting and parish sites.
// Returns a parish entity-shaped object or null.
async function findCurrentAssignment(ctx, query, priest, dioceseName) {
  const parts = nameParts(priest.name);
  let parishRows = null;
  const loadParishes = async () => {
    if (!parishRows) {
      parishRows = priest.state
        ? (await query(`SELECT * FROM parishes WHERE status='active' AND state = $1`, [priest.state])).rows
        : (await query(`SELECT * FROM parishes WHERE status='active'`)).rows;
    }
    return parishRows;
  };
  const queries = [
    `"${parts.first} ${parts.primarySurname}" pastor ${dioceseName || ''}`,
    `"${parts.first} ${parts.primarySurname}" catholic priest pastor`,
  ];
  for (const q of queries) {
    const results = await searchWeb(q, ctx.fetchImpl, 6);
    for (const r of results.slice(0, 4)) {
      // Parish names surface in result titles ("Clergy | Saint
      // Anthony Catholic Church"); resolve against the entity table.
      const titleParish = /([A-Z][\w.'-]+(?:\s+[A-Z][\w.'-]+){0,3})\s+(?:Catholic\s+)?(?:Church|Parish)/.exec(r.title || '');
      if (!titleParish) continue;
      let candidateName = titleParish[1].replace(/^Saint\s+/i, 'St. ').trim();
      const dt = distinctiveTokens(candidateName);
      if (!dt.length) continue;
      const all = await loadParishes();
      const matches = all.filter((p) => {
        const pt = distinctiveTokens(p.name);
        return pt.length && pt.every((w) => dt.includes(w));
      });
      const candidates = matches.filter((p) =>
        !(priest.parish_id && p.id === priest.parish_id)
        && !(norm(p.name) === norm(priest.parish || '') && norm(p.city) === norm(priest.city || '')));
      if (!candidates.length) continue;
      const page = await ctxFetch(ctx, r.url, 'discovered parish page');
      if (!page.ok || !page.readable || !analyzeMention(page, parts).found) continue;
      if (candidates.length === 1) return candidates[0];
      // Several same-name parishes in the state: the fetched page
      // itself (which names the priest) must identify which one, by
      // naming the parish and its city.
      const identified = candidates.filter((p) => parishMention(page.text, p));
      if (identified.length === 1) return identified[0];
    }
  }
  return null;
}

// Verify a death: an obituary or official notice that names the
// priest AND carries an explicit death date. Anything less (a
// "probable death", an age, a missing listing) is UNRESOLVED — the
// standing evidence rule for deceased findings.
async function verifyDeceased(ctx, priest, dioceseName) {
  const parts = nameParts(priest.name);
  const queries = [
    `"${parts.first} ${parts.primarySurname}" obituary priest ${priest.city || ''} ${priest.state || ''}`,
    `"${parts.first} ${parts.primarySurname}" obituary catholic priest`,
  ];
  const months = 'January|February|March|April|May|June|July|August|September|October|November|December';
  const dateRe = new RegExp('(?:died|passed away|entered (?:into )?eternal|death)[^0-9]{0,90}?(' + months + ')\\s+(\\d{1,2}),\\s+((?:19|20)\\d{2})', 'i');
  const dateRe2 = new RegExp('(' + months + ')\\s+(\\d{1,2}),\\s+((?:19|20)\\d{2})');
  for (const q of queries) {
    const results = await searchWeb(q, ctx.fetchImpl, 6);
    for (const r of results.slice(0, 5)) {
      const page = await ctxFetch(ctx, r.url, 'obituary candidate');
      if (!page.ok || !page.readable) continue;
      const t = page.text;
      // The notice must name this man: a surname alone (or a
      // same-surname stranger's obituary) is not a death record.
      const men = priestMention(t, parts);
      if (!men.found || (parts.first && !men.anchored)) continue;
      if (!/(obituar|funeral|passed away|died)/i.test(t)) continue;
      if (!/(father|rev\.?|reverend|priest|pastor)/i.test(t)) continue;
      const m = dateRe.exec(t) || (isObituaryHost(page.url) || /(obituar|funeral home)/i.test(t) ? dateRe2.exec(t) : null);
      if (!m) continue;
      const d = new Date(`${m[1]} ${m[2]}, ${m[3]} UTC`);
      if (isNaN(d)) continue;
      return {
        verdict: 'verified',
        deathDate: d.toISOString().slice(0, 10),
        confirming: {
          url: page.url, org: page.host, tier: isObituaryHost(page.url) ? 'obituary' : 'secondary',
          snippet: t.slice(Math.max(0, m.index - 160), m.index + 160).replace(/\s+/g, ' ').trim().slice(0, 400),
          sourceDate: d.toISOString().slice(0, 10), evidenceClass: 'obituary',
        },
      };
    }
  }
  return { verdict: 'unresolved', confirming: null };
}

// Verify a retirement an official source states outright (a
// diocesan announcement or the parish's own site). A bare "Retired"
// listing label is not enough — that is the directory's own 2017
// section heading, not evidence.
async function verifyRetirement(ctx, priest, dioceseName, dioceseHostHint) {
  const parts = nameParts(priest.name);
  const results = await searchWeb(`"${parts.first} ${parts.primarySurname}" retire priest ${dioceseName || ''}`, ctx.fetchImpl, 6);
  for (const r of results.slice(0, 4)) {
    const page = await ctxFetch(ctx, r.url, 'retirement search result');
    if (!page.ok || !page.readable) continue;
    if (!analyzeMention(page, parts).found) continue;
    if (!/(retir)/i.test(page.text)) continue;
    const official = (dioceseHostHint && page.host === dioceseHostHint) || /diocese|archdiocese/i.test(page.text.slice(0, 400));
    if (!official) continue;
    return {
      verdict: 'verified',
      confirming: {
        url: page.url, org: page.host, tier: 'diocese',
        snippet: analyzeMention(page, parts).snippet, sourceDate: extractSourceDate(page.text),
        evidenceClass: 'diocesan_announcement',
      },
    };
  }
  return { verdict: 'unresolved', confirming: null };
}

// ---------- claim parsing ----------

const REVIEW_CONTENT_RE = /\bpace\b|\bstars?\b|\brating\b|\bmy review\b|\breview (says|should|is wrong)\b|\bscore (of|should|is)\b|\bhomily (rating|score)\b/i;
const SENSITIVE_RE = /\blaiciz|\bdefrock|\bremoved from (ministry|priesthood|clerical)|\bdismissed from the clerical|\babuse\b|\bmisconduct\b|\bsuspended\b/i;
const DECEASED_RE = /\bdeceased\b|\bdied\b|\bpassed away\b|\bobituary\b|\bdeath of\b|\bis dead\b/i;
const RETIRED_RE = /\bretir(?:e|ed|es|ement|ing)\b/i;

// Resolve a destination parish named in free text against the
// entity table (distinctive-token match, same state preferred).
// Returns the unique entity, 'ambiguous', or null.
async function resolveParishFromText(query, text, priest) {
  const t = ' ' + norm(text) + ' ';
  const states = priest.state ? [priest.state] : [];
  const rows = (await query(
    `SELECT * FROM parishes WHERE status='active' ${states.length ? 'AND state = $1' : ''} ORDER BY id`,
    states)).rows;
  const hits = [];
  for (const p of rows) {
    const dt = distinctiveTokens(p.name);
    if (!dt.length) continue;
    if (dt.every((w) => t.includes(' ' + w + ' ') || t.includes(' ' + w + 's '))) hits.push(p);
  }
  let uniq = [...new Map(hits.map((p) => [p.id, p])).values()];
  if (uniq.length === 1) return uniq[0];
  if (uniq.length > 1) {
    // Same-name parishes are common (five St. Catherine of Sienas in
    // Florida alone). Prefer, in order: his own diocese, a parish
    // whose city the request itself names, then his stored city.
    const byDiocese = uniq.filter((p) => priest.diocese_code && p.diocese_code === priest.diocese_code);
    if (byDiocese.length === 1) return byDiocese[0];
    const pool = byDiocese.length > 1 ? byDiocese : uniq;
    const byTextCity = pool.filter((p) => p.city && t.includes(' ' + norm(p.city) + ' '));
    if (byTextCity.length === 1) return byTextCity[0];
    const pool2 = byTextCity.length > 1 ? byTextCity : pool;
    const sameCity = pool2.filter((p) => norm(p.city) === norm(priest.city || ''));
    if (sameCity.length === 1) return sameCity[0];
    return 'ambiguous';
  }
  return null;
}

function samePlace(ent, priest) {
  if (!ent || !priest) return false;
  if (priest.parish_id && ent.id) return priest.parish_id === ent.id;
  return norm(ent.name) === norm(priest.parish || '') && norm(ent.city) === norm(priest.city || '');
}

// ---------- fact discipline (mirrors the hand-worked protocol) ----------

async function auditRow(query, action, targetType, targetId, detail) {
  try {
    await query('INSERT INTO moderation_audit (action, target_type, target_id, detail) VALUES ($1,$2,$3,$4)',
      [action, targetType, targetId, detail || null]);
  } catch (e) { console.error('auto-verify audit failed', e.message); }
}

async function snapshotPriest(query, priestId) {
  const priest = (await query('SELECT * FROM priests WHERE id=$1', [priestId])).rows[0] || null;
  if (!priest) return null;
  const facts = (await query('SELECT * FROM verification_facts WHERE priest_id=$1 ORDER BY id', [priestId])).rows;
  return { priest, facts };
}

async function recomputeVf(query, priestId) {
  await query(`UPDATE priests p SET
    vf_life_verified = EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='life_status' AND f.status='current' AND f.evidence_class <> 'directory_2017'),
    vf_assignment_current = EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current'),
    assignment_location_type = CASE WHEN EXISTS (SELECT 1 FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current')
      THEN COALESCE((SELECT f.location_type FROM verification_facts f WHERE f.priest_id = p.id AND f.fact_type='assignment_current' AND f.status='current' AND f.location_type IS NOT NULL ORDER BY f.id DESC LIMIT 1), p.assignment_location_type)
      ELSE NULL END
    WHERE p.id = $1`, [priestId]);
}

// Supersede every current fact of one type; returns their ids.
async function supersedeFacts(query, priestId, factType, note) {
  const rows = (await query(
    `UPDATE verification_facts SET status='superseded', previous_value = claim, correction_note = $3
     WHERE priest_id=$1 AND fact_type=$2 AND status='current' RETURNING id`,
    [priestId, factType, note])).rows;
  return rows.map((r) => r.id);
}

async function mintFact(query, priestId, fact, proc) {
  const today = new Date().toISOString().slice(0, 10);
  // Fetched staff/directory page = current listing observed today,
  // whatever date is printed on it; announcements stay dated.
  const q = fact.factType === 'assignment_current' ? qualifyingCurrentEvidence({
    sourceName: fact.sourceName, sourceUrl: fact.sourceUrl, sourceDate: fact.sourceDate,
    observedDate: today, evidenceClass: fact.evidenceClass }) : null;
  const rows = (await query(
    `INSERT INTO verification_facts (priest_id, fact_type, claim, source_name, source_url, source_date, verified_at, evidence_class, what_it_proves, process, status, location_type, current_as_of, evidence_basis, current_as_of_label)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'current',$11,$12,$13,$14) RETURNING id`,
    [priestId, fact.factType, fact.claim, fact.sourceName, fact.sourceUrl || null,
     fact.sourceDate || null, today, fact.evidenceClass, fact.whatItProves, proc || PROCESS, fact.locationType || null,
     q && q.currentAsOf, q && q.basis, q && q.label])).rows;
  return rows[0].id;
}

function todayStr() { return new Date().toISOString().slice(0, 10); }
// `who` is the actor label for the status note: 'Auto-verification'
// for the pipeline, 'Owner' for an owner-initiated apply.
function datedNote(priest, text, who) {
  const base = (priest.status_note || '').trim();
  const note = `${who || 'Auto-verification'} (${todayStr()}): ${text}`;
  return base ? `${base} ${note}` : note;
}

// Every apply starts the same way: snapshot the priest (row +
// facts) and open the log row in status 'applying', holding the
// confirming evidence and the full before-state the owner's undo
// restores from. Returns { before, logId }.
async function openApplyLog(query, priest, kind, correctionId, ev, proc) {
  const before = await snapshotPriest(query, priest.id);
  const logId = (await query(
    `INSERT INTO auto_verification_log (kind, correction_id, priest_id, priest_name, classification, evidence, before_state, status, process)
     VALUES ($1,$2,$3,$4,'verified',$5,$6,'applying',$7) RETURNING id`,
    [kind, correctionId || null, priest.id, priest.name,
     JSON.stringify({ confirming: ev }), JSON.stringify(before), proc || PROCESS])).rows[0].id;
  return { before, logId };
}
async function failApplyLog(query, logId, e) {
  await query('UPDATE auto_verification_log SET status=$2, applied=$3, updated_at=NOW() WHERE id=$1',
    [logId, 'failed', JSON.stringify({ error: String(e.message || e) })]);
}

// Apply a verified assignment change. `dest` is a parishes entity
// (or entity-shaped object), `ev` the confirming evidence object.
// `opts.actor === 'owner'` records the apply as the owner's act
// (provenance wording and log process); without it the wording is
// the pipeline's, exactly as before.
async function applyAssignment(query, priest, dest, ev, correctionId, opts = {}) {
  // Lowest layer (edge pass 2): a removed/opted-out row is never
  // revived, retired into public view, or hard-deleted (the row is
  // the suppression list), whatever stale correction reached here.
  if (isSuppressedLifeStatus(priest.life_status)) throw new Error(SUPPRESSED_REASON);
  if (!isParishDestination(dest)) throw new Error('auto-verify is parish-only; typed non-parish assignments require staging');
  const isOwner = opts.actor === 'owner';
  const proc = isOwner ? OWNER_PROCESS : PROCESS;
  const who = isOwner ? 'Owner' : 'auto-verification';
  const { before, logId } = await openApplyLog(query, priest, correctionId ? 'correction' : 'add_priest', correctionId, ev, proc);
  try {
    const note = `Superseded by ${who} (${todayStr()}): ${ev.org}, ${ev.url}.`;
    const superseded = [];
    superseded.push(...await supersedeFacts(query, priest.id, 'assignment_current', note));
    const srcName = ev.org;
    const sourceText = `${srcName} (${ev.url}), consulted ${todayStr()}`;
    const roleLabel = ev.role ? ev.role[0].toUpperCase() + ev.role.slice(1) : 'Serving';
    const minted = [];
    minted.push(await mintFact(query, priest.id, {
      factType: 'life_status',
      claim: `Living and in active ministry, confirmed by ${srcName}.`,
      sourceName: srcName, sourceUrl: ev.url, sourceDate: ev.sourceDate,
      evidenceClass: ev.evidenceClass === 'diocesan_newspaper_list' ? 'diocesan_newspaper_list' : ev.evidenceClass,
      whatItProves: 'Establishes that the priest is living and serving; the assignment itself is established by the assignment_current fact from the same source.',
    }, proc));
    minted.push(await mintFact(query, priest.id, {
      factType: 'assignment_current', locationType: 'parish',
      claim: `${roleLabel} at ${dest.name}, ${dest.city}, ${dest.state}.`,
      sourceName: srcName, sourceUrl: ev.url, sourceDate: ev.sourceDate,
      evidenceClass: ev.evidenceClass,
      whatItProves: `The source names him in this role at this parish as of the date consulted. It does not by itself establish anything about earlier assignments.`,
    }, proc));
    await query(`UPDATE priests SET parish=$2, city=$3, state=$4, parish_id=$5, life_status='active', assignment_location_type='parish',
      verification_status='verified', verification_source=$6, status_note=$7, verified_at=CURRENT_DATE WHERE id=$1`,
      [priest.id, dest.name, dest.city, dest.state, dest.id || null, sourceText,
       datedNote(priest, `assignment confirmed as ${dest.name}, ${dest.city}, per ${srcName} (${ev.url})${correctionId ? `; correction ${correctionId} ${isOwner ? 'applied by owner' : 'auto-applied'}` : ''}.`, who)]);
    await recomputeVf(query, priest.id);
    const applied = { minted_fact_ids: minted, superseded_fact_ids: superseded, to: { parish: dest.name, city: dest.city, state: dest.state, parish_id: dest.id || null } };
    await query('UPDATE auto_verification_log SET status=$2, applied=$3, updated_at=NOW() WHERE id=$1', [logId, 'applied', JSON.stringify(applied)]);
    await auditRow(query, 'priest_corrected', 'priest', priest.id, `${isOwner ? 'owner applied' : 'auto-verification'}: assignment now ${dest.name}, ${dest.city} (was ${before.priest.parish || 'none'}, ${before.priest.city || ''})`);
    return { logId, applied };
  } catch (e) {
    await failApplyLog(query, logId, e);
    throw e;
  }
}

// Apply a verified retirement.
async function applyRetirement(query, priest, ev, correctionId, opts = {}) {
  // Lowest layer (edge pass 2): a removed/opted-out row is never
  // revived, retired into public view, or hard-deleted (the row is
  // the suppression list), whatever stale correction reached here.
  if (isSuppressedLifeStatus(priest.life_status)) throw new Error(SUPPRESSED_REASON);
  const isOwner = opts.actor === 'owner';
  const proc = isOwner ? OWNER_PROCESS : PROCESS;
  const who = isOwner ? 'Owner' : 'auto-verification';
  const { logId } = await openApplyLog(query, priest, 'correction', correctionId, ev, proc);
  try {
    const note = `Superseded by ${who} (${todayStr()}): retirement confirmed by ${ev.org}, ${ev.url}; a retired priest holds no current assignment.`;
    const superseded = [];
    superseded.push(...await supersedeFacts(query, priest.id, 'assignment_current', note));
    superseded.push(...await supersedeFacts(query, priest.id, 'life_status', note));
    const minted = [];
    minted.push(await mintFact(query, priest.id, {
      factType: 'life_status',
      claim: `Retired, per ${ev.org}.`,
      sourceName: ev.org, sourceUrl: ev.url, sourceDate: ev.sourceDate,
      evidenceClass: 'diocesan_announcement',
      whatItProves: 'Establishes retirement as stated by the source. The stored parish remains his last known assignment, shown as historical.',
    }, proc));
    await query(`UPDATE priests SET life_status='retired', verification_status='verified', verification_source=$2, status_note=$3, verified_at=CURRENT_DATE WHERE id=$1`,
      [priest.id, `${ev.org} (${ev.url}), consulted ${todayStr()}`,
       datedNote(priest, `retirement confirmed per ${ev.org} (${ev.url}); correction ${correctionId} ${isOwner ? 'applied by owner' : 'auto-applied'}.`, who)]);
    await recomputeVf(query, priest.id);
    const applied = { minted_fact_ids: minted, superseded_fact_ids: superseded, to: { life_status: 'retired' } };
    await query('UPDATE auto_verification_log SET status=$2, applied=$3, updated_at=NOW() WHERE id=$1', [logId, 'applied', JSON.stringify(applied)]);
    await auditRow(query, 'priest_corrected', 'priest', priest.id, `${isOwner ? 'owner applied' : 'auto-verification'}: life status now retired`);
    return { logId, applied };
  } catch (e) {
    await failApplyLog(query, logId, e);
    throw e;
  }
}

// Apply a confirmed-death removal: the standing owner rule (Dec 2,
// 2026) — a confirmed deceased priest is backed up and deleted, not
// marked, UNLESS dependent records reference the row. Dependents
// were checked by the caller; the full before-state (priest row,
// facts, his corrections) is in the log for undo.
async function applyDeceasedRemoval(query, priest, ev, correctionId, opts = {}) {
  // Lowest layer (edge pass 2): a removed/opted-out row is never
  // revived, retired into public view, or hard-deleted (the row is
  // the suppression list), whatever stale correction reached here.
  if (isSuppressedLifeStatus(priest.life_status)) throw new Error(SUPPRESSED_REASON);
  const isOwner = opts.actor === 'owner';
  const proc = isOwner ? OWNER_PROCESS : PROCESS;
  const { before, logId } = await openApplyLog(query, priest, 'removal', correctionId, ev, proc);
  // A removal's undo must also restore the priest's own correction
  // rows (the delete cascades them), so they join the snapshot and
  // the stored before-state is refreshed to include them.
  before.corrections = (await query('SELECT * FROM corrections WHERE priest_id=$1 ORDER BY id', [priest.id])).rows;
  await query('UPDATE auto_verification_log SET before_state=$2 WHERE id=$1', [logId, JSON.stringify(before)]);
  try {
    await query('DELETE FROM verification_facts WHERE priest_id=$1', [priest.id]);
    await query('DELETE FROM priests WHERE id=$1', [priest.id]); // corrections cascade; all are in the backup
    await query('UPDATE auto_verification_log SET status=$2, applied=$3, updated_at=NOW() WHERE id=$1',
      [logId, 'applied', JSON.stringify({ deleted_priest_id: priest.id, death_date: ev.sourceDate })]);
    await auditRow(query, 'priest_deleted', 'priest', priest.id, `${isOwner ? 'owner applied' : 'auto-verification'}: confirmed deceased, died ${ev.sourceDate}, per ${ev.org} (${ev.url}); row backed up in auto_verification_log ${logId} and deleted`);
    await auditRow(query, 'auto_verify_applied', 'correction', correctionId, `removal ${isOwner ? 'applied by owner' : 'auto-applied'}: ${priest.name} confirmed deceased`);
    return { logId };
  } catch (e) {
    await failApplyLog(query, logId, e);
    throw e;
  }
}

// Apply a verified add-a-priest: approve the pending submission and
// record the verification. The profile stays labelled user-added
// (the existing public gating for user-added profiles is unchanged).
async function applyAdd(query, priest, dest, ev, opts = {}) {
  if (!isParishDestination(dest)) throw new Error('auto-verify is parish-only; typed non-parish assignments require staging');
  // Last defence (Dec 16, 2026): never publish a removed or
  // opted-out row, or a pending row recreating that man. Callers
  // check first for a graceful refusal; this catches any new caller.
  if (isSuppressedLifeStatus(priest.life_status)
    || await findSuppressedMatch(query, { ...priest, parish: dest.name, city: dest.city, state: dest.state }, priest.id)) {
    throw new Error(SUPPRESSED_REASON);
  }
  const isOwner = opts.actor === 'owner';
  const proc = isOwner ? OWNER_PROCESS : PROCESS;
  const who = isOwner ? 'Owner' : 'auto-verification';
  const { logId } = await openApplyLog(query, priest, 'add_priest', null, ev, proc);
  try {
    const minted = [];
    minted.push(await mintFact(query, priest.id, {
      factType: 'identity',
      claim: `${priest.name}, a Catholic priest, confirmed by ${ev.org}.`,
      sourceName: ev.org, sourceUrl: ev.url, sourceDate: ev.sourceDate,
      evidenceClass: ev.evidenceClass,
      whatItProves: 'Establishes the priest exists and is the man named on the source.',
    }, proc));
    minted.push(await mintFact(query, priest.id, {
      factType: 'life_status',
      claim: `Living and in active ministry, confirmed by ${ev.org}.`,
      sourceName: ev.org, sourceUrl: ev.url, sourceDate: ev.sourceDate,
      evidenceClass: ev.evidenceClass,
      whatItProves: 'Establishes he is living and serving.',
    }, proc));
    minted.push(await mintFact(query, priest.id, {
      factType: 'assignment_current', locationType: 'parish',
      claim: `Serving at ${dest.name}, ${dest.city}, ${dest.state}.`,
      sourceName: ev.org, sourceUrl: ev.url, sourceDate: ev.sourceDate,
      evidenceClass: ev.evidenceClass,
      whatItProves: 'The source names him at this parish as of the date consulted.',
    }, proc));
    await query(`UPDATE priests SET status='approved', parish=$2, city=$3, state=$4, parish_id=$5, life_status='active', assignment_location_type='parish',
      verification_status='verified', verification_source=$6, status_note=$7, verified_at=CURRENT_DATE WHERE id=$1`,
      [priest.id, dest.name, dest.city, dest.state, dest.id || null,
       `${ev.org} (${ev.url}), consulted ${todayStr()}`,
       datedNote(priest, `submission ${isOwner ? 'approved by owner' : 'auto-approved'}: identity and assignment confirmed per ${ev.org} (${ev.url}).`, who)]);
    await recomputeVf(query, priest.id);
    const applied = { minted_fact_ids: minted, superseded_fact_ids: [], to: { status: 'approved', parish: dest.name, city: dest.city, state: dest.state } };
    await query('UPDATE auto_verification_log SET status=$2, applied=$3, updated_at=NOW() WHERE id=$1', [logId, 'applied', JSON.stringify(applied)]);
    await auditRow(query, 'priest_approved', 'priest', priest.id, `${isOwner ? 'owner applied' : 'auto-verification'}: user-added priest verified and approved`);
    return { logId, applied };
  } catch (e) {
    await failApplyLog(query, logId, e);
    throw e;
  }
}

// ---------- owner apply (Dec 7, 2026) ----------

// The owner page's "Apply this change" button. The owner has
// explicitly approved a correction (or an add); this applies the
// change the checker verified, with the same before-state backup,
// log row, fact discipline, and undo path as the automatic apply —
// only the provenance says owner. It never runs on a schedule and
// never consults AUTO_VERIFY: the owner's click is the authority.
// It never applies a change with no determined destination, never
// guesses between parishes, and never touches a correction that is
// no longer pending — a second job may have resolved it already
// (Marrano, Dec 7), so an already-resolved item is a graceful
// no-op, never a double-apply.
// Returns { ok: true, logId, kind, what } or { ok: false, reason }.
// Reasons: 'not-found' | 'already-resolved' | 'out-of-scope' |
// 'not-verified' | 'no-destination' | 'dependents'.
async function applyOwnerCorrection(query, correctionId) {
  const corr = (await query('SELECT * FROM corrections WHERE id=$1', [correctionId])).rows[0];
  if (!corr) return { ok: false, reason: 'not-found' };
  if (corr.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  if (corr.parish_id || corr.type === 'schedule' || corr.type === 'reply') return { ok: false, reason: 'out-of-scope' };
  const priest = (await query('SELECT * FROM priests WHERE id=$1', [corr.priest_id])).rows[0];
  if (!priest) return { ok: false, reason: 'not-found' };
  if (isSuppressedLifeStatus(priest.life_status)) return { ok: false, reason: SUPPRESSED_REASON };
  const findings = parseJson(corr.av_findings) || {};
  if (corr.av_status !== 'verified') return { ok: false, reason: 'not-verified' };
  const ev = findings.confirming || null;
  if (!ev || !ev.org || !ev.url) return { ok: false, reason: 'not-verified' };
  const details = String(corr.details || '');
  const opts = { actor: 'owner' };
  let r;
  let what;
  const kind = findings.changeKind
    || (DECEASED_RE.test(details) ? 'death' : RETIRED_RE.test(details) ? 'retirement' : 'assignment');
  if (kind === 'death') {
    if (!findings.deathDate) return { ok: false, reason: 'not-verified' };
    // Re-check dependents at apply time: a review or response may
    // have arrived since the check. With dependents the row is
    // never auto-deleted; the owner decides by hand.
    const deps = (await query(`SELECT
      (SELECT COUNT(*) FROM reviews WHERE priest_id=$1)::int AS reviews,
      (SELECT COUNT(*) FROM priest_responses WHERE priest_id=$1)::int AS responses`, [priest.id])).rows[0];
    if (deps.reviews > 0 || deps.responses > 0) return { ok: false, reason: 'dependents' };
    r = await applyDeceasedRemoval(query, priest, { ...ev, sourceDate: findings.deathDate }, corr.id, opts);
    what = `profile removed (confirmed deceased, died ${findings.deathDate}; backed up, undoable)`;
  } else if (kind === 'retirement') {
    r = await applyRetirement(query, priest, ev, corr.id, opts);
    what = 'life status now retired';
  } else {
    // Assignment change. The verified destination is in the
    // findings when the correction was checked after this landed;
    // older findings re-derive it from the request text (a pure
    // database lookup, no web fetch). Ambiguous or missing means
    // no apply — the pipeline never guesses between parishes.
    let dest = findings.dest || null;
    if (!dest) {
      const named = await resolveParishFromText(query, details, priest);
      if (!named || named === 'ambiguous') return { ok: false, reason: 'no-destination' };
      dest = named;
    }
    if (!isParishDestination(dest)) return { ok: false, reason: 'no-destination' };
    r = await applyAssignment(query, priest, dest, ev, corr.id, opts);
    what = `assignment now ${dest.name}, ${dest.city}, ${dest.state}`;
  }
  await query(`UPDATE corrections SET status='resolved', av_status='verified_applied',
    av_findings = COALESCE(av_findings, '{}'::jsonb) || $2::jsonb, av_checked_at=NOW()
    WHERE id=$1 AND status='pending'`,
    [corr.id, JSON.stringify({ applied_by_owner: todayStr(), applied_log_id: r.logId })]);
  await auditRow(query, 'correction_applied', 'correction', corr.id, `owner applied: ${priest.name} — ${what}`);
  return { ok: true, logId: r.logId, kind, what };
}

// Owner apply for an add-a-priest submission the checker verified:
// publish the profile and record the verification, with the same
// backup and undo as the automatic apply. The existing Approve
// button still publishes without recording verification; Apply is
// the verified path. A submission that is no longer pending, or
// was never verified, is a graceful no-op.
async function applyOwnerAdd(query, priestId) {
  const priest = (await query('SELECT * FROM priests WHERE id=$1', [priestId])).rows[0];
  if (!priest) return { ok: false, reason: 'not-found' };
  if (priest.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  const log = (await query(
    `SELECT * FROM auto_verification_log WHERE kind='add_priest' AND priest_id=$1 AND status='researched' ORDER BY created_at DESC LIMIT 1`,
    [priestId])).rows[0];
  const findings = log ? parseJson(log.evidence) || {} : {};
  if (!log || log.classification !== 'verified' || !findings.confirming || !findings.confirming.url) return { ok: false, reason: 'not-verified' };
  const dest = findings.dest || { id: priest.parish_id || null, name: priest.parish, city: priest.city, state: priest.state };
  if (!isParishDestination(dest)) return { ok: false, reason: 'no-destination' };
  if (isSuppressedLifeStatus(priest.life_status)
    || await findSuppressedMatch(query, { ...priest, parish: dest.name, city: dest.city, state: dest.state }, priest.id)) {
    return { ok: false, reason: SUPPRESSED_REASON };
  }
  const r = await applyAdd(query, priest, dest, findings.confirming, { actor: 'owner' });
  return { ok: true, logId: r.logId, kind: 'add', what: `published ${priest.name} at ${dest.name}, ${dest.city}, ${dest.state}` };
}

// ---------- undo ----------

// The priest-row columns the before-state snapshot restores
// field-for-field (the same list undo has always used).
const UNDO_PRIEST_COLS = ['name', 'parish', 'city', 'state', 'diocese_code', 'ordination_year', 'source', 'user_added', 'zip', 'status',
  'life_status', 'verification_status', 'verification_source', 'status_note', 'death_date', 'verified_at', 'parish_id',
  'vf_life_verified', 'vf_assignment_current', 'vf_source_date', 'vf_current_as_of', 'vf_evidence_basis', 'vf_current_label', 'assignment_location_type'];

// Restore the database state a before-state snapshot describes.
// Shared by owner undo (applied / recovered rows) and by crash
// recovery rollback (interrupted applies). For a removal the priest
// row is gone, so it is re-inserted with its facts and corrections;
// when the row is still present (a removal that crashed before the
// delete, or a priest edited since) only the missing pieces are
// restored and the row itself is put back field-for-field. Minted
// facts are withdrawn, superseded facts return to current — the
// same fact discipline as undo, so a rollback is exact, never a
// fresh edit.
async function restoreFromBefore(query, before, applied, withdrawNote) {
  const bp = before.priest;
  if (bp && bp.id && !isSuppressedLifeStatus(bp.life_status)) {
    const current = (await query('SELECT * FROM priests WHERE id=$1', [bp.id])).rows[0];
    if (current && isSuppressedLifeStatus(current.life_status)) throw new Error(SUPPRESSED_REASON);
  }
  if (before.kind === 'reverification') {
    // Undo a re-verification fact refresh: restore the snapshotted
    // fact row (verification date and provenance) exactly. The
    // refresh minted no fact and superseded nothing, so there is
    // no priest row to restore and no minted/superseded ids to
    // walk. before.fact is the full fact row as it stood before
    // the refresh (see lib/reverify.js checkOne).
    const fact = before.fact;
    if (!fact || !fact.id) throw new Error('reverification log has no fact snapshot');
    const cols = ['priest_id', 'fact_type', 'claim', 'source_name', 'source_url', 'source_date',
      'verified_at', 'evidence_class', 'what_it_proves', 'process', 'status',
      'previous_value', 'correction_note', 'location_type', 'current_as_of', 'evidence_basis', 'current_as_of_label'];
    await query(`UPDATE verification_facts SET ${cols.map((c, i) => `${c}=$${i + 2}`).join(',')} WHERE id=$1`,
      [fact.id, ...cols.map((c) => fact[c] == null ? null : fact[c])]);
    return;
  }
  if (before.kind === 'removal') {
    const exists = (await query('SELECT 1 FROM priests WHERE id=$1', [bp.id])).rows[0];
    if (!exists) {
      const cols = Object.keys(bp);
      await query(`INSERT INTO priests (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')})`,
        cols.map((c) => bp[c]));
      for (const f of before.facts || []) {
        const fc = Object.keys(f);
        await query(`INSERT INTO verification_facts (${fc.join(',')}) VALUES (${fc.map((_, i) => '$' + (i + 1)).join(',')})`,
          fc.map((c) => f[c]));
      }
      for (const c of before.corrections || []) {
        const cc = Object.keys(c).filter((k) => ['id', 'priest_id', 'parish_id', 'schedule_version_id', 'type', 'details', 'contact', 'status', 'created_at'].includes(k));
        await query(`INSERT INTO corrections (${cc.join(',')}) VALUES (${cc.map((_, i) => '$' + (i + 1)).join(',')})`,
          cc.map((k) => c[k]));
      }
      await query(`SELECT setval('priests_id_seq', GREATEST((SELECT MAX(id) FROM priests), (SELECT last_value FROM priests_id_seq)))`);
      return;
    }
    // Row survived: put its fields back and restore any facts /
    // corrections the interrupted delete already removed.
    await query(`UPDATE priests SET ${UNDO_PRIEST_COLS.map((c, i) => `${c}=$${i + 2}`).join(',')} WHERE id=$1`,
      [bp.id, ...UNDO_PRIEST_COLS.map((c) => bp[c] == null ? null : bp[c])]);
    for (const f of before.facts || []) {
      const fc = Object.keys(f);
      await query(`INSERT INTO verification_facts (${fc.join(',')}) VALUES (${fc.map((_, i) => '$' + (i + 1)).join(',')}) ON CONFLICT (id) DO NOTHING`,
        fc.map((c) => f[c]));
    }
    for (const c of before.corrections || []) {
      const cc = Object.keys(c).filter((k) => ['id', 'priest_id', 'parish_id', 'schedule_version_id', 'type', 'details', 'contact', 'status', 'created_at'].includes(k));
      await query(`INSERT INTO corrections (${cc.join(',')}) VALUES (${cc.map((_, i) => '$' + (i + 1)).join(',')}) ON CONFLICT (id) DO NOTHING`,
        cc.map((k) => c[k]));
    }
    return;
  }
  await query(`UPDATE priests SET ${UNDO_PRIEST_COLS.map((c, i) => `${c}=$${i + 2}`).join(',')} WHERE id=$1`,
    [bp.id, ...UNDO_PRIEST_COLS.map((c) => bp[c] == null ? null : bp[c])]);
  for (const fid of applied.minted_fact_ids || []) {
    await query(`UPDATE verification_facts SET status='withdrawn', correction_note=$2 WHERE id=$1`,
      [fid, withdrawNote || `Withdrawn ${todayStr()}: the owner undid the auto-verification that minted this fact.`]);
  }
  for (const fid of applied.superseded_fact_ids || []) {
    await query(`UPDATE verification_facts SET status='current' WHERE id=$1`, [fid]);
  }
  await recomputeVf(query, bp.id);
}

// Restore one applied auto-action from its snapshot. Minted facts
// are withdrawn (never deleted silently), superseded facts return
// to current, the priest row is restored field-for-field, and a
// resolved correction returns to the queue as unresolved. Rows
// recovered from an interrupted apply ('recovered') undo exactly
// like 'applied' ones: the recovery proved the change landed, so
// the same before-state restores it.
async function undoAutoAction(query, logId) {
  const log = (await query('SELECT * FROM auto_verification_log WHERE id=$1', [logId])).rows[0];
  if (!log) throw new Error('log entry not found');
  if (log.status !== 'applied' && log.status !== 'recovered') throw new Error('only an applied action can be undone');
  const before = typeof log.before_state === 'string' ? JSON.parse(log.before_state) : log.before_state;
  const applied = typeof log.applied === 'string' ? JSON.parse(log.applied) : (log.applied || {});
  // Stale auto-undo cannot revive a row suppressed since the apply.
  if (log.priest_id && before && before.priest && !isSuppressedLifeStatus(before.priest.life_status)) {
    const current = (await query('SELECT * FROM priests WHERE id=$1', [log.priest_id])).rows[0];
    if (current && isSuppressedLifeStatus(current.life_status)) throw new Error(SUPPRESSED_REASON);
  }
  await restoreFromBefore(query, { ...before, kind: log.kind }, applied);
  if (log.correction_id) {
    await query(`UPDATE corrections SET status='pending', av_status='unresolved',
      av_findings = COALESCE(av_findings, '{}'::jsonb) || $2::jsonb, av_checked_at = NOW() WHERE id=$1`,
      [log.correction_id, JSON.stringify({ undone_by_owner: todayStr() })]);
  }
  await query('UPDATE auto_verification_log SET status=$2, undone_at=NOW(), updated_at=NOW() WHERE id=$1', [logId, 'undone']);
  const undoTarget = (log.kind === 'removal' || log.kind === 'owner_verify') ? ['priest', log.priest_id]
    : log.kind === 'reverification' ? ['verification_fact', (applied && applied.refreshed_fact_id) || null]
    : ['correction', log.correction_id];
  await auditRow(query, 'auto_verify_undone', undoTarget[0], undoTarget[1], `owner undid auto-verification log ${logId} (${log.priest_name})`);
  return { undone: logId };
}

// ---------- crash recovery ----------

// A row still 'applying' past STUCK_AFTER_MS is stuck: the process
// died between openApplyLog and the final status update. Recovery
// never re-fetches evidence and never re-drives the apply — it
// disposes of the row from the stored before-state and the current
// database state, and when in doubt it rolls back (or flags the
// owner) rather than completing a change whose evidence or
// before-state is in question.
function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return null; } }
  return v;
}
function sameVal(a, b) {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (typeof a === 'string' && typeof b === 'string' && /^\d{4}-\d{2}-\d{2}/.test(a) && /^\d{4}-\d{2}-\d{2}/.test(b)) {
    const da = Date.parse(a), db = Date.parse(b);
    if (!isNaN(da) && !isNaN(db)) return da === db;
  }
  return String(a) === String(b);
}
function priestRowMatches(row, snap) {
  if (!row || !snap) return false;
  return UNDO_PRIEST_COLS.every((c) => sameVal(row[c], snap[c]));
}
async function factMap(query, ids) {
  const uniq = [...new Set((ids || []).filter((id) => id != null))];
  if (!uniq.length) return new Map();
  const rows = (await query(`SELECT id, priest_id, status FROM verification_facts WHERE id = ANY($1)`, [uniq])).rows;
  return new Map(rows.map((r) => [r.id, r]));
}
async function setRecoveryStatus(query, logId, status, note) {
  await query(`UPDATE auto_verification_log SET status=$2, applied = COALESCE(applied, '{}'::jsonb) || $3::jsonb, updated_at=NOW() WHERE id=$1`,
    [logId, status, JSON.stringify({ recovery: { disposition: status, note, at: todayStr() } })]);
}
// Keep the correction queue consistent with the recovery outcome:
// a recovered apply resolves its correction as applied; a rolled
// back or owner-flagged one goes back to the owner as unresolved,
// still pending so it stays visible in the queue.
async function noteCorrectionOnRecovery(query, log, disposition, note) {
  if (!log.correction_id) return;
  const payload = JSON.stringify({ recovery: note, recovery_disposition: disposition, recovery_at: todayStr() });
  if (disposition === 'recovered') {
    await query(`UPDATE corrections SET status='resolved', av_status='verified_applied', av_findings = COALESCE(av_findings, '{}'::jsonb) || $2::jsonb, av_checked_at=NOW() WHERE id=$1 AND status='pending'`,
      [log.correction_id, payload]);
  } else {
    await query(`UPDATE corrections SET av_status='unresolved', av_findings = COALESCE(av_findings, '{}'::jsonb) || $2::jsonb, av_checked_at=NOW() WHERE id=$1 AND status='pending'`,
      [log.correction_id, payload]);
  }
}

// Dispose of one stuck 'applying' row. Returns { logId,
// disposition, note } with disposition 'recovered' | 'rolled_back'
// | 'needs_owner'.
async function recoverOneApply(query, log) {
  const before = parseJson(log.before_state);
  const applied = parseJson(log.applied) || {};
  const bp = before && before.priest;
  const finish = async (disposition, note) => {
    await setRecoveryStatus(query, log.id, disposition, note);
    await noteCorrectionOnRecovery(query, log, disposition, note);
    const action = disposition === 'recovered' ? 'auto_verify_recovered' : disposition === 'rolled_back' ? 'auto_verify_rolled_back' : 'auto_verify_needs_owner';
    await auditRow(query, action, log.kind === 'removal' ? 'priest' : 'correction',
      log.kind === 'removal' ? log.priest_id : log.correction_id,
      `auto-verification log ${log.id} (${log.priest_name}): ${note}`);
    return { logId: log.id, disposition, note };
  };
  if (!bp) {
    // Includes kinds whose before-state is not a priest snapshot
    // (e.g. a re-verification fact refresh): recovery cannot judge
    // those, so they go to the owner rather than being guessed at.
    return finish('needs_owner', before
      ? 'The interrupted apply left a before-state snapshot recovery cannot judge (it holds no priest row), so nothing was changed by recovery; the owner needs to check by hand.'
      : 'The interrupted apply left no before-state snapshot, so recovery cannot tell what it changed. Nothing was changed by recovery; the owner needs to check this priest by hand.');
  }
  const current = (await query('SELECT * FROM priests WHERE id=$1', [bp.id])).rows[0] || null;

  if (log.kind === 'removal') {
    if (!current) {
      // The delete landed; the crash came after it. Any facts the
      // delete was meant to remove that are still here are orphans
      // of a deleted priest — remove them to finish the apply.
      const orphans = (await query('DELETE FROM verification_facts WHERE priest_id=$1 RETURNING id', [bp.id])).rows;
      return finish('recovered', orphans.length
        ? `The confirmed-death deletion had already landed when the apply was interrupted; recovery finished it by removing ${orphans.length} leftover fact(s) for the deleted priest. The owner can still undo this from the log.`
        : 'The confirmed-death deletion had already landed when the apply was interrupted. The owner can still undo this from the log.');
    }
    // A removal never edits the priest row, so any difference from
    // the snapshot means someone changed it after the crash —
    // recovery must not overwrite that change.
    if (!priestRowMatches(current, bp)) {
      return finish('needs_owner', 'The priest row no longer matches the before-state snapshot, and a removal never edits the priest row, so someone changed it after the crash. Recovery will not overwrite that change; the owner needs to rule.');
    }
    const beforeFactIds = (before.facts || []).map((f) => f.id);
    const present = await factMap(query, beforeFactIds);
    const missing = (before.facts || []).filter((f) => !present.has(f.id));
    if (!missing.length) {
      return finish('rolled_back', 'The interrupted apply never landed: the priest and all his facts are exactly as the before-state snapshot shows. Nothing was changed by recovery.');
    }
    // Partly landed: the delete removed some facts but not the
    // priest row. Restore exactly the missing facts and
    // corrections from the snapshot.
    await restoreFromBefore(query, { ...before, kind: 'removal' }, applied);
    return finish('rolled_back', `The interrupted apply had only partly landed (it deleted ${missing.length} fact(s) but not the priest row). Recovery restored the missing fact(s) from the before-state snapshot; the priest is exactly as he was.`);
  }

  // Assignment / retirement / add-a-priest.
  if (!current) {
    return finish('needs_owner', 'The priest row no longer exists, and the before-state snapshot cannot say whether the interrupted apply deleted it or something else did. Nothing was changed by recovery; the owner needs to check by hand.');
  }
  const appliedTo = applied.to || {};
  const minted = applied.minted_fact_ids || [];
  const superseded = applied.superseded_fact_ids || [];
  const facts = await factMap(query, [...minted, ...superseded]);
  for (const [id, f] of facts) {
    if (f.priest_id !== bp.id) {
      return finish('needs_owner', `A fact this apply touched (fact ${id}) belongs to a different priest, so the stored state is inconsistent. Nothing was changed by recovery; the owner needs to check by hand.`);
    }
  }
  const fieldsMatch = Object.keys(appliedTo).every((k) => sameVal(current[k], appliedTo[k]));
  // Every non-removal apply sets a life status: 'active' for an
  // assignment or an add, the stated one for a retirement.
  const expectedLife = appliedTo.life_status || 'active';
  const lifeMatch = sameVal(current.life_status, expectedLife);
  const mintedOk = minted.every((id) => { const f = facts.get(id); return f && f.status === 'current'; });
  const supersededOk = superseded.every((id) => { const f = facts.get(id); return f && f.status === 'superseded'; });
  const fullyLanded = Object.keys(appliedTo).length > 0 && fieldsMatch && lifeMatch && mintedOk && supersededOk;
  if (fullyLanded) {
    return finish('recovered', 'The change had fully landed when the apply was interrupted (priest row, minted facts, and superseded facts all match the apply); only the final log update was lost. Recovery marked it applied. The owner can still undo this from the log.');
  }
  const nothingLanded = priestRowMatches(current, bp)
    && minted.every((id) => !facts.has(id))
    && superseded.every((id) => { const f = facts.get(id); return f && f.status === 'current'; });
  if (nothingLanded) {
    return finish('rolled_back', 'The interrupted apply never landed: the priest row and his facts are exactly as the before-state snapshot shows. Nothing was changed by recovery.');
  }
  // Partly landed: the priest row and/or the facts moved, but not
  // all of them. Roll back exactly from the before-state rather
  // than re-driving a change whose evidence is now stale.
  const mintedPresent = minted.filter((id) => facts.has(id)).length;
  const supersededDone = superseded.filter((id) => { const f = facts.get(id); return f && f.status === 'superseded'; }).length;
  await restoreFromBefore(query, { ...before, kind: log.kind }, applied,
    `Withdrawn ${todayStr()}: the auto-verification apply was interrupted and rolled back during crash recovery.`);
  return finish('rolled_back', `The interrupted apply had only partly landed (priest row ${priestRowMatches(current, bp) ? 'unchanged' : 'changed'}, ${mintedPresent} minted fact(s) present, ${supersededDone} fact(s) superseded). Recovery restored the priest exactly from the before-state snapshot and withdrew the minted facts.`);
}

// Rows still 'applying' past the stale age (default
// STUCK_AFTER_MS). A genuinely in-flight apply is seconds of
// database writes, so the default is far beyond one.
async function findStuckApplies(query, staleMs = STUCK_AFTER_MS) {
  const secs = Math.max(0, Number(staleMs) || 0) / 1000;
  return (await query(`SELECT * FROM auto_verification_log WHERE status='applying' AND updated_at < NOW() - ($1 || ' seconds')::interval ORDER BY created_at ASC`,
    [String(secs)])).rows;
}

// Recovery never overlaps itself: the pass-start call and the
// owner's Recover button can coincide.
let recoveryInFlight = false;
async function recoverStuckApplies(query, opts = {}) {
  if (recoveryInFlight) return { busy: true, checked: 0, results: [] };
  recoveryInFlight = true;
  try {
    const rows = await findStuckApplies(query, opts.staleMs !== undefined ? opts.staleMs : STUCK_AFTER_MS);
    const results = [];
    for (const row of rows) {
      try {
        results.push(await recoverOneApply(query, row));
      } catch (e) {
        console.error('auto-verify recovery failed', row.id, e.message);
        // Best effort: flag it for the owner even when the
        // disposition itself errored, so it never stays 'applying'.
        try {
          await setRecoveryStatus(query, row.id, 'needs_owner', `Recovery itself failed (${e.message}); the interrupted apply needs your ruling. Nothing was changed by recovery.`);
          results.push({ logId: row.id, disposition: 'needs_owner', note: `Recovery failed: ${e.message}` });
        } catch (e2) {
          results.push({ logId: row.id, disposition: 'error', note: e.message });
        }
      }
    }
    const counts = { recovered: 0, rolled_back: 0, needs_owner: 0, error: 0 };
    for (const r of results) if (counts[r.disposition] !== undefined) counts[r.disposition]++;
    return { busy: false, checked: rows.length, ...counts, results };
  } finally { recoveryInFlight = false; }
}

// The priest's stored parish as an entity-shaped object.
async function storedEntityOf(query, priest) {
  if (priest.parish_id) {
    const ent = (await query('SELECT * FROM parishes WHERE id=$1', [priest.parish_id])).rows[0];
    if (ent) return ent;
  }
  if (!priest.parish) return null;
  return { id: null, name: priest.parish, city: priest.city, state: priest.state, website_url: null, diocese_finder_url: null };
}

// Is the priest still listed on this parish's own site as current
// clergy, and who does the site name as pastor? Only staff / team /
// clergy pages (and the homepage) count as "listed": a history or
// news page naming a former pastor is not a current listing.
async function parishStaffCheck(ctx, priest, parishEnt) {
  const parts = nameParts(priest.name);
  const site = await discoverParishSite(ctx, parishEnt, parts);
  let listed = false;
  let pastorName = null;
  for (const url of site.pages) {
    const page = await ctxFetch(ctx, url, 'origin parish check');
    if (!page.ok || !page.readable || page.host !== site.host) continue;
    const path = (() => { try { return new URL(page.url).pathname; } catch (e) { return ''; } })();
    const isStaffPage = path === '/' || (/(staff|clergy|team|pastor|priests|about|meet)/i.test(path) && !/(history|news|blog|bulletin|archive)/i.test(path));
    if (isStaffPage && analyzeMention(page, parts).found) listed = true;
    if (!pastorName) pastorName = listedPastor(page.text);
    if (listed && pastorName) break;
  }
  return { listed, pastorName, host: site.host };
}

// ---------- evaluators ----------

function baseFindings(ctx) {
  return { checked: ctx ? ctx.checked : [], confirming: null, contradicting: null, secondary: null, notes: [] };
}

// Evaluate one corrections-queue item. In mode 'apply' a VERIFIED
// result is applied before returning; in mode 'research' nothing is
// written except the classification and findings on the correction
// itself and a 'researched' log row (written by the caller).
async function evaluateCorrection(query, corr, opts) {
  const mode = opts.mode || 'research';
  const dioceseName = opts.dioceseName || (() => '');
  const ctx = makeCtx(opts.fetchImpl);
  const findings = baseFindings(ctx);
  const done = (classification, avStatus) => ({ classification, avStatus, findings, ctx });

  if (corr.parish_id || corr.type === 'schedule') {
    findings.notes.push('Mass schedule report: schedules are corrected by the owner superseding the stored version; never auto-applied.');
    return done('out_of_scope', 'out_of_scope');
  }
  const priest = (await query('SELECT * FROM priests WHERE id=$1', [corr.priest_id])).rows[0];
  if (!priest) { findings.notes.push('The named priest row no longer exists.'); return done('unresolved', 'unresolved'); }
  findings.priest = { id: priest.id, name: priest.name, parish: priest.parish, city: priest.city, state: priest.state };
  if (corr.type === 'reply') {
    findings.notes.push('Right of reply: publishing a priest response is an owner decision; never auto-applied.');
    return done('out_of_scope', 'out_of_scope');
  }
  if (priest.user_added) {
    findings.notes.push('Concerns a user-added profile; the verification-fact discipline covers directory profiles. Owner handles.');
    return done('out_of_scope', 'out_of_scope');
  }
  if (isSuppressedLifeStatus(priest.life_status)) {
    findings.notes.push('The listing was removed or the priest opted out; no correction is researched or applied for a suppressed row.');
    return done('out_of_scope', 'out_of_scope');
  }
  if (priest.life_status === 'bishop') {
    findings.notes.push('Bishop assignments are owner-ruled (the December 2026 bishop completion pass); never auto-applied.');
    return done('out_of_scope', 'out_of_scope');
  }
  const details = String(corr.details || '');
  if (REVIEW_CONTENT_RE.test(details)) {
    findings.notes.push('Concerns review content (a rating value), not a directory fact. Ratings are the reviewer\u2019s own record; only the owner can rule on them.');
    return done('out_of_scope', 'out_of_scope');
  }
  if (SENSITIVE_RE.test(details)) {
    findings.notes.push('Sensitive status claim (laicization, removal from ministry, suspension, misconduct). Never auto-applied; owner only.');
    return done('unresolved', 'unresolved');
  }

  const dioName = dioceseName(priest.diocese_code) || '';

  // --- deceased (a removal, or a correction reporting a death) ---
  if (DECEASED_RE.test(details)) {
    const res = await verifyDeceased(ctx, priest, dioName);
    findings.confirming = res.confirming;
    if (res.verdict !== 'verified') {
      findings.notes.push('No obituary or official notice with an explicit death date was found. The directory rule is that a death is never recorded without one.');
      return done('unresolved', 'unresolved');
    }
    // Record what was verified, so a later owner apply can apply
    // exactly this without re-deriving it.
    findings.changeKind = 'death';
    findings.deathDate = res.deathDate;
    const deps = (await query(`SELECT
      (SELECT COUNT(*) FROM reviews WHERE priest_id=$1)::int AS reviews,
      (SELECT COUNT(*) FROM priest_responses WHERE priest_id=$1)::int AS responses`, [priest.id])).rows[0];
    if (deps.reviews > 0 || deps.responses > 0) {
      findings.notes.push(`Death confirmed (died ${res.deathDate}), but ${deps.reviews} review(s) and ${deps.responses} response(s) reference this priest, so the row is NOT auto-deleted. Owner decision.`);
      findings.deathDate = res.deathDate;
      return done('verified_blocked', 'verified_blocked');
    }
    if (mode !== 'apply') {
      findings.notes.push(`Death confirmed (died ${res.deathDate}) with no dependent records; would be backed up and deleted in apply mode.`);
      findings.deathDate = res.deathDate;
      return done('verified', 'verified');
    }
    const r = await applyDeceasedRemoval(query, priest, { ...res.confirming, sourceDate: res.deathDate }, corr.id);
    findings.appliedLogId = r.logId;
    return done('verified', 'verified_applied');
  }
  if (corr.type === 'removal') {
    findings.notes.push('Removal requested for a reason other than a confirmed death. Removals are never auto-applied; owner only.');
    return done('unresolved', 'unresolved');
  }

  // --- retirement ---
  if (RETIRED_RE.test(details)) {
    const ent = priest.parish_id ? (await query('SELECT * FROM parishes WHERE id=$1', [priest.parish_id])).rows[0] : null;
    const hint = ent && ent.diocese_finder_url ? hostOf(ent.diocese_finder_url) : await discoverDioceseHost(ctx, dioName, null);
    const res = await verifyRetirement(ctx, priest, dioName, hint);
    findings.confirming = res.confirming;
    if (res.verdict !== 'verified') {
      findings.notes.push('Not verified: no official source states the retirement outright (a bare \u201cretired\u201d label on a listing is not enough), so nothing was changed. It stays with you.');
      return done('unresolved', 'unresolved');
    }
    findings.changeKind = 'retirement';
    if (mode !== 'apply') { findings.notes.push('Retirement confirmed by an official source; would be applied in apply mode.'); return done('verified', 'verified'); }
    const r = await applyRetirement(query, priest, res.confirming, corr.id);
    findings.appliedLogId = r.logId;
    return done('verified', 'verified_applied');
  }

  // --- assignment change ---
  const namedDest = await resolveParishFromText(query, details, priest);
  if (namedDest === 'ambiguous') {
    findings.notes.push('The request names more than one possible destination parish; the pipeline never guesses between entities.');
    return done('unresolved', 'unresolved');
  }
  let dest = namedDest;
  let discovered = false;
  const departure = /(no longer|not at|not serving|has left|left the|formerly)/i.test(details);
  if (departure) {
    // A departure claim names where he LEFT, but the resolver cannot
    // tell origin from destination on its own. Decide from the
    // named parish's own site: if its staff pages still list him,
    // the claim is uncorroborated; if they no longer list him, the
    // departure is corroborated and the named parish is the origin.
    const named = namedDest && namedDest !== 'ambiguous' ? namedDest : null;
    const origin = named || await storedEntityOf(query, priest);
    if (origin) {
      const chk = await parishStaffCheck(ctx, priest, origin);
      findings.originCheck = chk;
      if (chk.listed) {
        findings.notes.push(`His parish\u2019s own site still lists him as current clergy; the departure claim could not be corroborated. Nothing was changed.`);
        return done('unresolved', 'unresolved');
      }
      findings.notes.push(`The parish's own site no longer lists him${chk.pastorName ? `; it names ${chk.pastorName} as pastor` : ''}. The departure is corroborated.`);
      if (!samePlace(origin, priest)) {
        // The directory already moved him on. Verify what it
        // shows now; if that confirms, the request is satisfied.
        const storedEnt = await storedEntityOf(query, priest);
        if (storedEnt && !samePlace(storedEnt, origin)) {
          const vr = await verifyAssignment(ctx, query, priest, storedEnt, dioName);
          findings.confirming = vr.confirming;
          if (vr.verdict === 'verified') {
            findings.notes.push('His directory assignment was independently confirmed. No change was needed.');
            return done('verified_no_change', 'verified_no_change');
          }
        }
        findings.notes.push('His new assignment could not be independently confirmed in this run, so nothing was changed.');
        return done('unresolved', 'unresolved');
      }
      // The directory still points at the origin. Only a discovered
      // and verified destination may move him; never invent one.
      const found = await findCurrentAssignment(ctx, query, priest, dioName);
      if (found) {
        dest = found; discovered = true;
        findings.notes.push(`No destination was named in the request; ${found.name}, ${found.city} was discovered from official sources.`);
      } else {
        findings.notes.push('His new assignment could not be confirmed from an official source, and the pipeline never invents a destination. Nothing was changed.');
        return done('unresolved', 'unresolved');
      }
    }
  }
  if (!dest && !departure) {
    dest = await findCurrentAssignment(ctx, query, priest, dioName);
    if (dest) { discovered = true; findings.notes.push(`No destination was named in the request; ${dest.name}, ${dest.city} was discovered from official sources.`); }
  }
  if (!dest) {
    findings.notes.push('No destination parish could be named in the request or discovered from an official source.');
    return done('unresolved', 'unresolved');
  }
  if (!isParishDestination(dest)) {
    findings.notes.push('The destination is not a parish; typed non-parish assignments are handled through directory staging, not this parish checker. Nothing was changed.');
    return done('unresolved', 'unresolved');
  }
  const res = await verifyAssignment(ctx, query, priest, dest, dioName);
  findings.confirming = res.confirming;
  findings.contradicting = res.contradicting;
  findings.secondary = res.secondary || null;
  if (res.verdict === 'contradicted') {
    findings.notes.push('An official source shows this request is wrong; see the contradicting evidence. Nothing was changed.');
    return done('contradicted', 'contradicted');
  }
  if (res.websiteRecorded) findings.notes.push(`Recorded the parish website (${res.websiteRecorded}) on the ${dest.name} parish record, so future requests for its priests start from the stored site.`);
  if (res.verdict !== 'verified') {
    const parishBit = res.parishHost
      ? (res.staffPageRead ? `the ${dest.name} parish site was read` : `the ${dest.name} parish site could not be read`)
      : `no website for ${dest.name} is on record`;
    const dioceseBit = res.dioceseHost ? 'the diocese site was checked' : 'no usable diocese site was found';
    findings.notes.push(`Not verified: ${parishBit} and ${dioceseBit}; neither names him in this role, so nothing was changed. It stays with you, with the pages checked in the findings.`);
    return done('unresolved', 'unresolved');
  }
  if (samePlace(dest, priest)) {
    findings.notes.push(discovered
      ? 'The discovered current assignment matches the directory. No change was needed.'
      : 'Verified, and the directory already shows this assignment. No change was needed.');
    return done('verified_no_change', 'verified_no_change');
  }
  // Record the verified destination and the kind of change in the
  // findings, so a later owner apply can apply exactly what was
  // verified without re-deriving it or re-fetching the web.
  findings.changeKind = 'assignment';
  findings.dest = { id: dest.id || null, name: dest.name, city: dest.city, state: dest.state };
  if (mode !== 'apply') {
    findings.notes.push(`Change confirmed by an official source (${res.confirming.org}); would be applied in apply mode.`);
    return done('verified', 'verified');
  }
  const r = await applyAssignment(query, priest, dest, res.confirming, corr.id);
  findings.appliedLogId = r.logId;
  return done('verified', 'verified_applied');
}

// Evaluate one pending user-added priest.
async function evaluateAdd(query, priest, opts) {
  const mode = opts.mode || 'research';
  const dioceseName = opts.dioceseName || (() => '');
  const ctx = makeCtx(opts.fetchImpl);
  const findings = baseFindings(ctx);
  const done = (classification, avStatus) => ({ classification, avStatus, findings, ctx });
  findings.priest = { id: priest.id, name: priest.name, parish: priest.parish, city: priest.city, state: priest.state };

  // Suppression guard (Dec 16, 2026): a removed or opted-out man
  // is never researched back into the directory.
  if (isSuppressedLifeStatus(priest.life_status) || await findSuppressedMatch(query, priest, priest.id)) {
    findings.notes.push('This submission matches a removed or opted-out listing, so it was not researched or published.');
    return done('unresolved', 'unresolved');
  }

  // Duplicate guard: an approved directory row for the same man
  // means this is a merge question, and merges are owner-ruled.
  const parts = nameParts(priest.name);
  if (parts.primarySurname) {
    const candidates = (await query(
      `SELECT id, name, parish, city, state FROM priests WHERE status='approved' AND id <> $1 AND name ILIKE $2 LIMIT 25`,
      [priest.id, `%${parts.primarySurname}%`])).rows;
    const dup = candidates.find((c) => {
      const cp = nameParts(c.name);
      return cp.primarySurname === parts.primarySurname && cp.first === parts.first;
    });
    if (dup) {
      findings.duplicate = dup;
      findings.notes.push(`A directory profile already exists for this name (${dup.name}, ${dup.parish || 'no parish'}, ${dup.city || ''}). Possible duplicate; the owner decides, as with all merges.`);
      return done('unresolved', 'unresolved');
    }
  }
  if (!priest.parish) {
    findings.notes.push('The submission names no parish, so no current assignment can be verified.');
    return done('unresolved', 'unresolved');
  }
  // Resolve the submitted parish to an entity when one exists.
  let dest = null;
  const stateRows = priest.state
    ? (await query(`SELECT * FROM parishes WHERE status='active' AND state=$1`, [priest.state])).rows
    : (await query(`SELECT * FROM parishes WHERE status='active'`)).rows;
  const matches = stateRows.filter((p) => norm(p.name) === norm(priest.parish) && (!priest.city || norm(p.city) === norm(priest.city)));
  if (matches.length === 1) dest = matches[0];
  if (!dest) dest = { id: null, name: priest.parish, city: priest.city, state: priest.state, website_url: null, diocese_finder_url: null };
  if (!isParishDestination(dest)) {
    findings.notes.push('The submitted location is not a parish; typed non-parish assignments are handled through directory staging, not this parish checker.');
    return done('unresolved', 'unresolved');
  }
  const res = await verifyAssignment(ctx, query, priest, dest, dioceseName(priest.diocese_code) || '');
  findings.confirming = res.confirming;
  findings.contradicting = res.contradicting;
  findings.secondary = res.secondary || null;
  if (res.verdict === 'contradicted') {
    findings.notes.push('The parish\u2019s own site names a different pastor and does not name this priest. Nothing was changed.');
    return done('contradicted', 'contradicted');
  }
  if (res.websiteRecorded) findings.notes.push(`Recorded the parish website (${res.websiteRecorded}) on the ${dest.name} parish record, so future requests for its priests start from the stored site.`);
  if (res.verdict !== 'verified') {
    findings.notes.push('Identity and current assignment could not both be confirmed from an official source.');
    if (res.secondary) findings.notes.push('A secondary source names him there, but the parish\u2019s own site does not confirm him, and a secondary source alone never verifies. It stays with you.');
    else if (!res.parishHost) findings.notes.push('The parish has no website on record to check him against. It stays with you.');
    return done('unresolved', 'unresolved');
  }
  // Record the verified destination, so a later owner apply can
  // apply exactly what was verified.
  findings.changeKind = 'add';
  findings.dest = { id: dest.id || null, name: dest.name, city: dest.city, state: dest.state };
  if (mode !== 'apply') {
    findings.notes.push('Identity and assignment confirmed; would be approved in apply mode.');
    return done('verified', 'verified');
  }
  const r = await applyAdd(query, priest, dest, res.confirming);
  findings.appliedLogId = r.logId;
  return done('verified', 'verified_applied');
}

// ---------- queue runner ----------

async function isPaused(query) {
  try {
    const r = (await query(`SELECT value FROM app_settings WHERE key='auto_verify_paused'`)).rows[0];
    return r && r.value === '1';
  } catch (e) { return false; }
}

// Passes never overlap: the boot scheduler, the owner's Run button,
// and a slow pass can coincide, and two passes working the same
// queue item could apply it twice. A caller that arrives while a
// pass is in flight is told the pipeline is busy and changes
// nothing.
let passInFlight = false;
async function processQueue(query, opts = {}) {
  if (passInFlight) return { busy: true, paused: false, processed: 0, results: [] };
  passInFlight = true;
  try { return await processQueueInner(query, opts); }
  finally { passInFlight = false; }
}

// Process up to `limit` pending items (corrections first, then
// add-a-priest submissions). mode: 'apply' | 'research'.
async function processQueueInner(query, opts = {}) {
  const mode = opts.mode === 'apply' ? 'apply' : 'research';
  const limit = Math.min(opts.limit || MAX_PER_RUN, MAX_PER_RUN);
  // Crash recovery first: a stuck 'applying' row is disposed of
  // before any new work, even when the pipeline is paused — the
  // pause stops new auto-applies, not the repair of an interrupted
  // one.
  let recovery = { checked: 0, results: [] };
  try { recovery = await recoverStuckApplies(query); }
  catch (e) { console.error('auto-verify recovery failed', e.message); }
  if (await isPaused(query)) return { paused: true, processed: 0, results: [], recovery };
  const results = [];
  const corrections = (await query(
    `SELECT * FROM corrections WHERE status='pending' AND av_status IS NULL ORDER BY created_at ASC LIMIT $1`, [limit])).rows;
  for (const corr of corrections) {
    try {
      const r = await evaluateCorrection(query, corr, { mode, fetchImpl: opts.fetchImpl, dioceseName: opts.dioceseName });
      const resolved = r.avStatus === 'verified_applied' || r.avStatus === 'verified_no_change';
      await query(`UPDATE corrections SET av_status=$2, av_findings=$3, av_checked_at=NOW()${resolved ? ", status='resolved'" : ''} WHERE id=$1`,
        [corr.id, r.avStatus, JSON.stringify(r.findings)]);
      if (resolved) await auditRow(query, 'correction_resolved', 'correction', corr.id, 'auto-verification');
      if (!r.findings.appliedLogId) {
        await query(`INSERT INTO auto_verification_log (kind, correction_id, priest_id, priest_name, classification, evidence, status, process)
          VALUES ($1,$2,$3,$4,$5,$6,'researched',$7)`,
          [corr.type === 'removal' ? 'removal' : 'correction', corr.id, corr.priest_id, r.findings.priest ? r.findings.priest.name : null,
           r.classification, JSON.stringify(r.findings), PROCESS]);
      }
      results.push({ kind: 'correction', id: corr.id, classification: r.classification, avStatus: r.avStatus });
    } catch (e) {
      console.error('auto-verify correction failed', corr.id, e.message);
      try {
        await query(`UPDATE corrections SET av_status='unresolved', av_findings=$2, av_checked_at=NOW() WHERE id=$1`,
          [corr.id, JSON.stringify({ notes: [`Pipeline error: ${e.message}`], checked: [] })]);
      } catch (e2) { /* leave for next run */ }
      results.push({ kind: 'correction', id: corr.id, classification: 'error', error: e.message });
    }
  }
  const remaining = limit - results.length;
  if (remaining > 0) {
    const adds = (await query(
      `SELECT p.* FROM priests p WHERE p.status='pending' AND p.user_added
       AND NOT EXISTS (SELECT 1 FROM auto_verification_log l WHERE l.kind='add_priest' AND l.priest_id = p.id AND l.status IN ('researched','applied'))
       ORDER BY p.created_at ASC LIMIT $1`, [remaining])).rows;
    for (const priest of adds) {
      try {
        const r = await evaluateAdd(query, priest, { mode, fetchImpl: opts.fetchImpl, dioceseName: opts.dioceseName });
        if (!r.findings.appliedLogId) {
          await query(`INSERT INTO auto_verification_log (kind, correction_id, priest_id, priest_name, classification, evidence, status, process)
            VALUES ('add_priest',NULL,$1,$2,$3,$4,'researched',$5)`,
            [priest.id, priest.name, r.classification, JSON.stringify(r.findings), PROCESS]);
        }
        results.push({ kind: 'add_priest', id: priest.id, classification: r.classification, avStatus: r.avStatus });
      } catch (e) {
        console.error('auto-verify add failed', priest.id, e.message);
        results.push({ kind: 'add_priest', id: priest.id, classification: 'error', error: e.message });
      }
    }
  }
  return { paused: false, processed: results.length, results, recovery };
}

// Per-card Check now (Dec 18, 2026): re-check exactly the item the
// owner pressed, even if it was checked before. The queue pass only
// picks up never-checked items, so routing a card button to it was
// a silent no-op on every already-checked card. Same write-back as
// the queue pass; the result says whether the card settled or stays.
async function processOne(query, opts = {}) {
  if (passInFlight) return { ok: false, reason: 'checker-busy' };
  passInFlight = true;
  try {
    if (await isPaused(query)) return { ok: false, reason: 'checker-paused' };
    const mode = opts.mode === 'apply' ? 'apply' : 'research';
    const id = Number(opts.id);
    if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, reason: 'not-found' };
    if (opts.kind === 'correction') {
      const corr = (await query('SELECT * FROM corrections WHERE id=$1', [id])).rows[0];
      if (!corr) return { ok: false, reason: 'not-found' };
      if (corr.status !== 'pending') return { ok: false, reason: 'already-resolved' };
      let r;
      try {
        r = await evaluateCorrection(query, corr, { mode, fetchImpl: opts.fetchImpl, dioceseName: opts.dioceseName });
      } catch (e) {
        console.error('auto-verify check-now correction failed', corr.id, e.message);
        try {
          await query(`UPDATE corrections SET av_status='unresolved', av_findings=$2, av_checked_at=NOW() WHERE id=$1 AND status='pending'`,
            [corr.id, JSON.stringify({ notes: [`Pipeline error: ${e.message}`], checked: [] })]);
        } catch (e2) { /* card keeps its prior finding */ }
        return { ok: false, reason: 'checker-error' };
      }
      const resolved = r.avStatus === 'verified_applied' || r.avStatus === 'verified_no_change';
      await query(`UPDATE corrections SET av_status=$2, av_findings=$3, av_checked_at=NOW()${resolved ? ", status='resolved'" : ''} WHERE id=$1 AND status='pending'`,
        [corr.id, r.avStatus, JSON.stringify(r.findings)]);
      if (resolved) await auditRow(query, 'correction_resolved', 'correction', corr.id, 'auto-verification check now');
      if (!r.findings.appliedLogId) {
        await query(`INSERT INTO auto_verification_log (kind, correction_id, priest_id, priest_name, classification, evidence, status, process)
          VALUES ($1,$2,$3,$4,$5,$6,'researched',$7)`,
          [corr.type === 'removal' ? 'removal' : 'correction', corr.id, corr.priest_id, r.findings.priest ? r.findings.priest.name : null,
           r.classification, JSON.stringify(r.findings), PROCESS]);
      }
      return { ok: true, note: resolved ? 'checked-resolved' : 'checked-stays', classification: r.classification, avStatus: r.avStatus };
    }
    if (opts.kind === 'add') {
      const priest = (await query('SELECT * FROM priests WHERE id=$1', [id])).rows[0];
      if (!priest) return { ok: false, reason: 'not-found' };
      if (priest.status !== 'pending') return { ok: false, reason: 'already-resolved' };
      let r;
      try {
        r = await evaluateAdd(query, priest, { mode, fetchImpl: opts.fetchImpl, dioceseName: opts.dioceseName });
      } catch (e) {
        console.error('auto-verify check-now add failed', priest.id, e.message);
        return { ok: false, reason: 'checker-error' };
      }
      if (!r.findings.appliedLogId) {
        await query(`INSERT INTO auto_verification_log (kind, correction_id, priest_id, priest_name, classification, evidence, status, process)
          VALUES ('add_priest',NULL,$1,$2,$3,$4,'researched',$5)`,
          [priest.id, priest.name, r.classification, JSON.stringify(r.findings), PROCESS]);
      }
      const after = (await query('SELECT status FROM priests WHERE id=$1', [priest.id])).rows[0];
      const resolved = !after || after.status !== 'pending';
      return { ok: true, note: resolved ? 'checked-resolved' : 'checked-stays', classification: r.classification, avStatus: r.avStatus };
    }
    return { ok: false, reason: 'bad-mode' };
  } finally { passInFlight = false; }
}

module.exports = {
  PROCESS, OWNER_PROCESS, MAX_PER_RUN, STUCK_AFTER_MS,
  processQueue, processOne, evaluateCorrection, evaluateAdd, undoAutoAction, isPaused,
  recoverStuckApplies, findStuckApplies,
  applyOwnerCorrection, applyOwnerAdd,
  // exported for the test harness
  _internal: { norm, tokens, nameParts, priestMention, priestMentionCompact, parishMentionCompact, analyzeMention, parishMention, listedPastor, samePersonName, extractSourceDate, verifyAssignment, verifyDeceased, verifyRetirement, findCurrentAssignment, resolveParishFromText, searchWeb, fetchPage, textReadable, makeCtx, recoverOneApply, restoreFromBefore, sameVal, priestRowMatches },
};
