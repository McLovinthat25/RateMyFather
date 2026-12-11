# Traffic spike / site down incident

Dec 11, 2026. Contact order: owner, then Render, then Neon,
then Cloudflare if DNS or edge is the problem.

1. Check /healthz, then Render deploys and logs, then Neon compute.
   A sleeping or capped database looks like a slow site, not a hack.
2. Rate limits already exist (120/min HTML and API, verified
   crawlers exempt, 5 submissions/hour). Do not remove them during a
   spike; a 429 with Retry-After is the system working.
3. If a crawler is the load, verify it by reverse DNS before any
   exemption. Never exempt by user-agent string alone.
4. If the spike is real readers (a shared link), the cheap wins are
   already on: fingerprinted assets, cached counts and place lists,
   hourly sitemaps. Scale Render/Neon only on the owner's call.
5. If reviews spike on one priest, the 24-hour spike hold already
   force-holds them. Read the queue; do not bulk-approve.
6. After: note peak, cause, and what actually saturated first.
