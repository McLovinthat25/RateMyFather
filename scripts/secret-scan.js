'use strict';
// O-2 offline secret tripwire (Batch 5, Dec 8, 2026). Walks the
// repo working tree (excluding node_modules, .git, env files, and
// binaries) and reports pattern type + file + line only. Matched
// values are NEVER printed. This does not replace GitHub secret
// scanning / push protection or a history scan; those are owner
// dashboard steps staged in docs/RUNBOOK.md. No network.
const fs = require('fs');
const path = require('path');
const { scanTextForSecrets } = require('../lib/trust-operations');

const ROOT = path.join(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git']);
const SKIP_FILE = /(^\.env|package-lock\.json$|\.(?:png|jpg|jpeg|webp|avif|ico|pdf|woff2?)$)/i;
let findings = 0;
let scanned = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
    } else if (entry.isFile() && !SKIP_FILE.test(entry.name)) {
      const file = path.join(dir, entry.name);
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      if (text.includes('\0')) continue; // binary
      scanned += 1;
      for (const f of scanTextForSecrets(text)) {
        findings += 1;
        console.log(`finding - ${path.relative(ROOT, file)}:${f.line} ${f.type} (value withheld)`);
      }
    }
  }
}
walk(ROOT);
console.log(`secret scan: ${scanned} files scanned, ${findings} finding(s)`);
if (findings) process.exit(1);
