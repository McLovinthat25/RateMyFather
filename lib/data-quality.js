'use strict';
// Round 8 Part I (Dec 22, 2026): data-quality primitives shared by
// server.js display, scripts/round8-part-i.js (the audited repair
// batch) and the tests. Pure functions only: no DB, no network.
//
// I-5: two parish names in one city are look-alikes when they differ
// only by Saint/St. spelling or by a Parish / Church / Catholic
// Church ending. normalizeParishName is that comparison key; it is
// never a display name and never by itself a merge order (the repair
// script also compares diocese, source and street-address evidence).
// I-3/I-4: a stored source string is working notes. The public line
// is a clean title plus exact published/checked dates; the notes stay
// in the private source_name field. extractExactDates recovers an
// exact day the notes themselves record (a crawl/access date or a
// publication date) so a month-range label can be retired honestly,
// never by inventing a day.

function normalizeParishName(name) {
  return String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/\bsaint\b/g, 'st')
    .replace(/\bst\.?\b/g, 'st')
    .replace(/\bcatholic church\b/g, ' ')
    .replace(/\b(parish|church)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim().replace(/\s+/g, ' ');
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
function isoDate(y, m, d) {
  y = Number(y); m = Number(m); d = Number(d);
  if (!(y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
// Every exact calendar date written in a source string, with the
// wording around it so a crawl/access date (checked) is told apart
// from a publication/effective date (published). Ranges such as
// "Nov 11-12, 2026" resolve to the closing day the check finished.
function extractExactDates(text) {
  const s = String(text || '');
  const out = [];
  const push = (iso, index, raw) => {
    if (!iso) return;
    const before = s.slice(Math.max(0, index - 48), index).toLowerCase();
    const checked = /\b(crawled|fetched|accessed|read|checked|consulted|retrieved|visited)\b[^.;]*$/.test(before);
    out.push({ iso, checked, raw });
  };
  let m;
  const monthDay = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:\s*[-–]\s*(\d{1,2}))?,?\s+(\d{4})\b/gi;
  while ((m = monthDay.exec(s))) push(isoDate(m[4], MONTHS[m[1].toLowerCase()], m[3] || m[2]), m.index, m[0]);
  const iso = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
  while ((m = iso.exec(s))) push(isoDate(m[1], m[2], m[3]), m.index, m[0]);
  const slash = /\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/g;
  while ((m = slash.exec(s))) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : m[3];
    push(isoDate(y, m[1], m[2]), m.index, m[0]);
  }
  const compact = /\b(20\d{2})(\d{2})(\d{2})\b/g;
  while ((m = compact.exec(s))) push(isoDate(m[1], m[2], m[3]), m.index, m[0]);
  return out;
}
// The one exact date a labelled fact can honestly carry: a recorded
// checked date first (that is what a current listing proves), else a
// recorded publication date. Future dates and dates before 2024 are
// not evidence for a 2026 window label and are refused.
function exactDateForLabelledFact(sourceName, todayIso) {
  const today = todayIso || new Date().toISOString().slice(0, 10);
  // Only a date inside the 12-month evidence window can carry the
  // badge; an older exact date in the notes (an appointment
  // effective date, a directory revision) sends the fact to the
  // re-check queue instead of ageing it out on a misread date.
  const floor = addDays(today, -365);
  const dates = extractExactDates(sourceName)
    .filter((d) => d.iso >= floor && d.iso <= today);
  if (!dates.length) return null;
  const checked = dates.filter((d) => d.checked).sort((a, b) => b.iso.localeCompare(a.iso))[0];
  if (checked) return { iso: checked.iso, basis: 'current_listing', kind: 'checked' };
  const published = dates.sort((a, b) => b.iso.localeCompare(a.iso))[0];
  return { iso: published.iso, basis: 'dated', kind: 'published' };
}

// I-4: a clean public source title from working notes. Strips bare
// URLs, markdown links, bracketed addresses, crawl/fetch/access
// wording, page ranges and quoted directory rows. Returns null when
// nothing clean remains, so the caller falls back to the hostname or
// the evidence-class label rather than printing notes.
function cleanSourceTitle(sourceName) {
  let t = String(sourceName || '');
  if (!t.trim()) return null;
  t = t.replace(/\[([^\]]+)\]\((?:https?:[^)]+)\)/g, '$1'); // markdown link -> its text
  t = t.split(/;\s+(?=[A-Z0-9])/)[0]; // first source only
  t = t.replace(/https?:\/\/\S+/gi, ' ');
  t = t.replace(/\bwww\.\S+/gi, ' ');
  t = t.replace(/\b[a-z0-9-]+\.(?:org|com|net|edu|gov|io|us|info)(?:\/\S*)?/gi, ' ');
  t = t.replace(/\([^)]*\)/g, ' '); // parenthetical notes, incl. crawl dates
  t = t.replace(/\[[^\]]*\]/g, ' ');
  t = t.replace(/["“”][^"“”]*["“”]/g, ' '); // quoted directory rows
  t = t.replace(/'[^']{12,}'/g, ' ');
  t = t.replace(/\b(?:crawled|fetched|accessed|retrieved|consulted|read|checked)\b[^,.;]*/gi, ' ');
  t = t.replace(/\bpp?\.\s*[\d–-]+/gi, ' ');
  t = t.replace(/\bP\.?\s?O\.?\s+Box\s+\d+/gi, ' ');
  t = t.replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:\s*[-–]\s*\d{1,2})?,?\s+\d{4}\b/gi, ' ');
  t = t.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
  t = t.replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, ' ');
  t = t.replace(/,?\s+under the heading.*$/i, '').replace(/,?\s+homepage\b.*$/i, '');
  t = t.replace(/\s+/g, ' ').replace(/(,\s*)+/g, ', ')
    .replace(/^[\s:;,.\-–—]+|[\s:;,.\-–—]+$/g, '').trim();
  // A trailing comma clause is usually the note, not the title.
  if (t.length > 72 && t.includes(',')) t = t.slice(0, t.indexOf(',')).trim();
  if (!t || t.length < 3 || t.length > 90) return null;
  if (/[[\]<>|\\]/.test(t)) return null;
  if (/\b(crawled|fetched|accessed|retrieved|consulted|extraction|methodology|sweep|database|flag|csv|mirrored|ocr|caveats?|legacy directory-review|no source text)\b/i.test(t)) return null;
  if (/2017 Official Catholic Directory/i.test(t)) return null;
  // A headline is not a source title: require a source-shaped word.
  if (!/\b(directory|finder|roster|list|bulletin|parish|church|cathedral|basilica|diocese|archdiocese|clergy|priests?|staff|announcements?|appointments?|website|page|newsletter|register|yearbook|almanac|ministry|mission|school|university|hospital|chapel|shrine|abbey|monastery|seminary|order|province|community)\b/i.test(t)) return null;
  if (!/[a-z]/i.test(t)) return null;
  return t;
}

// I-6: parse a role out of an assignment string. Handles the
// Nebraska shape "Pastor A Parish (City), B Parish (City) A Parish
// (City)" (the repeated tail is the primary listing; every named
// parish is an assignment) and the comma shape "Parochial Vicar,
// Holy Trinity, Ladera Ranch". Returns null when no role leads.
const ROLE_RE = /^(parochial administrator|associate pastor|parochial vicar|pastor|administrator|rector|chaplain|vicar(?:\s+(?:general|judicial|forane))?)\b[\s,]*/i;
function parseRoleAssignment(parish) {
  const raw = String(parish || '').trim();
  const m = raw.match(ROLE_RE);
  if (!m) return null;
  const role = m[1].replace(/\s+/g, ' ');
  let rest = raw.slice(m[0].length).trim();
  if (!rest) return { role, primary: null, assignments: [] };
  // Nebraska: assignments carry "(City)" tags; the string repeats the
  // primary at the end without a comma.
  const tagged = [...rest.matchAll(/([^,()]+?)\s*\(([^()]*)\)/g)]
    .map((x) => ({ name: x[1].trim().replace(/\s+/g, ' '), city: x[2].trim() }))
    .filter((x) => x.name && !/^(pastor|associate pastor)$/i.test(x.name));
  if (tagged.length && /\(/.test(rest)) {
    const seen = new Set();
    const assignments = [];
    for (const a of tagged) {
      const key = `${a.name.toLowerCase()}|${a.city.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key); assignments.push(a);
    }
    return { role, primary: assignments[0], assignments };
  }
  const parts = rest.split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length >= 2) {
    return { role, primary: { name: parts[0], city: parts[1] || null }, assignments: [{ name: parts[0], city: parts[1] || null }] };
  }
  return { role, primary: { name: rest, city: null }, assignments: [{ name: rest, city: null }] };
}

// I-8 cadence: every diocesan source is re-fetched at least every
// 90 days, and a full re-check falls due each August (after the
// June/July appointment season). nextDue is whichever comes first.
function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function nextSourceDue(lastFetchedIso) {
  const last = String(lastFetchedIso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(last)) return '1970-01-01';
  const ninety = addDays(last, 90);
  const year = Number(last.slice(0, 4));
  const august = last < `${year}-08-01` ? `${year}-08-01` : `${year + 1}-08-01`;
  return ninety < august ? ninety : august;
}
function sourceIsDue(nextDueIso, todayIso) {
  return String(nextDueIso || '1970-01-01') <= String(todayIso || new Date().toISOString().slice(0, 10));
}

module.exports = {
  normalizeParishName, extractExactDates, exactDateForLabelledFact,
  cleanSourceTitle, parseRoleAssignment, addDays, nextSourceDue, sourceIsDue,
};
