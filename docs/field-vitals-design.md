# Field vitals (O-6) design, staged Dec 11, 2026

Not collecting anything yet. Tonight's rule was no schema and no
undisclosed data, so this is the design, not an endpoint.

- Metrics: LCP, CLS, INP, TTFB, bucketed (never raw timings with a
  URL that could identify a visit). Page type only: home, browse,
  profile, parish, review, other. No IP, no user agent, no referrer,
  no priest id, no cookie, no session id.
- Consent: same gate as analytics. Nothing sends on GPC or
  essential-only; the privacy policy names it before it ships.
- Storage: one daily aggregate row per page type per metric bucket
  (needs a small table, which is why it is staged). 28-day p75 is
  computed from buckets; low traffic means noisy p75, say so.
- Transport: navigator.sendBeacon to a same-origin endpoint,
  rate-limited, body size capped, values clamped server-side.
- Ship order: privacy copy first, table second, script third,
  then start the 28-day clock and do not claim field data before it.
