'use strict';
// L-1 step 4: fill published_contact_emails from the official
// parish/diocese pages already cited in the source registry,
// so a confirmation email from a published free-mail address
// (many small parishes) matches on the full address.
// Read-only public pages, polite pace, dry run by default.
//
//   node scripts/collect-published-emails.js           dry run
//   node scripts/collect-published-emails.js --apply   write
//   node scripts/collect-published-emails.js --limit 50
const fs = require('fs');
const path = require('path');
const { extractPublishedEmails } = require('../lib/inbound-email');

const ROOT = path.join(__dirname, '..');
for (const line of fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^"|"$/g, '');
}
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL, max: 2 });
const APPLY = process.argv.includes('--apply');
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg >= 0 ? Number(process.argv[limitArg + 1]) || 100 : 100;

async function main() {
  const { rows } = await pool.query(
    `SELECT source_url, diocese_codes FROM diocesan_sources
     WHERE source_url LIKE 'http%' ORDER BY priest_count DESC LIMIT $1`, [LIMIT]);
  let found = 0; let written = 0; let failed = 0;
  for (const row of rows) {
    try {
      const res = await fetch(row.source_url, {
        headers: { 'User-Agent': 'RateMyFather source check (ratemyfather.com)' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) { failed++; continue; }
      const html = (await res.text()).slice(0, 2000000);
      const emails = extractPublishedEmails(html);
      found += emails.length;
      if (APPLY) {
        for (const email of emails) {
          const code = (row.diocese_codes || [])[0] || null;
          const r = await pool.query(
            `INSERT INTO published_contact_emails (diocese_code, email, source_url)
             VALUES ($1,$2,$3) ON CONFLICT (email, source_url) DO UPDATE SET checked_at=NOW()`,
            [code, email, row.source_url]);
          written += r.rowCount;
        }
      }
    } catch (e) { failed++; }
    await new Promise((r) => setTimeout(r, 500)); // polite pace
  }
  console.log(JSON.stringify({ sources: rows.length, emailsFound: found, written: APPLY ? written : 0, failed, apply: APPLY }));
  await pool.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
