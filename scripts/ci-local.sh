#!/bin/sh
# D-8/S-7/O-1/A-3 local CI (Dec 11): everything that can run without
# secrets, a database, or the live site. GitHub workflow push still
# needs a workflow-scoped credential; this is the same gate locally.
set -e
node --check server.js
for f in lib/*.js scripts/*.js public/*.js; do node --check "$f"; done
npm test
npm run perf:budget
npm run scan:secrets
npm run check:deps
node scripts/contrast-check.js
echo "ci-local: green (axe/Playwright and sitemap crawl need a seeded DB; see docs/RUNBOOK.md)"
