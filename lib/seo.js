'use strict';
// Round 8 Part J (Dec 22, 2026): search-engine wording in one place.
// Pure helpers so the title, description and structured-data rules
// are unit-testable without a database.

// J-7: every profile title is "Fr. [name], [parish], [city state]",
// followed by the site name only when the whole title stays within
// 60 characters. Shorter forms drop the parish, then the place,
// before they drop the name; the site name never pushes a title
// past 60.
function profileTitle(name, parish, city, state) {
  const place = [city, state].filter(Boolean).join(' ');
  const bases = [
    parish && place ? `${name}, ${parish}, ${place}` : null,
    place ? `${name}, ${place}` : null,
    name,
  ].filter(Boolean);
  const base = bases[0];
  const withSite = `${base} | RateMyFather`;
  return withSite.length <= 60 ? withSite : base;
}

// J-3: the description promises only what the profile holds.
// No reviews: where he serves (or is listed, when the assignment is
// not verified current) plus the invitation. One or two reviews:
// the count sentence. Three or more keeps the score wording, and
// the caller still gates that on a visible score (3 sources).
function profileDescription(o) {
  const name = o.name;
  const parish = o.parish || '';
  const place = [o.city, o.state].filter(Boolean).join(', ');
  const at = parish && place ? `at ${parish} in ${place}`
    : parish ? `at ${parish}`
    : place ? `in ${place}` : '';
  if (o.ratingsOff) return `${name} on RateMyFather. This priest has asked not to be rated here.`;
  if (o.scoreVisible) {
    return {
      required: `Visitors shared ${o.n} Mass experiences of ${name} on RateMyFather, averaging ${o.avg} out of 5.`,
      optional: [`Homily ${o.homily}, warmth ${o.likability}, pace of Mass ${o.pace}.`,
        o.canReview ? 'Read the reviews or add your own.' : 'New ratings are closed for this priest.'],
    };
  }
  if (o.n >= 3) {
    // Three reviews but no visible score (fewer than 3 sources):
    // the pre-J wording, which promises no number.
    return {
      required: `Visitors shared ${o.n} Mass experiences of ${name} on RateMyFather.`,
      optional: [o.canReview ? 'Read the reviews or add your own.' : 'New ratings are closed for this priest.'],
    };
  }
  if (o.n >= 1) {
    const where = parish && place ? ` at ${parish}, ${place}` : parish ? ` at ${parish}` : place ? ` in ${place}` : '';
    return `${o.n} visitor${o.n === 1 ? ' has' : 's have'} shared an experience of Mass with ${name}${where}.`;
  }
  const verb = o.verifiedCurrent ? 'serves' : 'is listed';
  const head = at ? `${name} ${verb} ${at}.` : `${name} on RateMyFather.`;
  const tail = o.canReview
    ? 'Share your experience of Mass, anonymously.'
    : 'New ratings are closed for this priest.';
  return `${head} ${tail}`;
}

// J-5: one pattern for city, state, diocese and parish pages. No
// internal counting language, no "kept separate", no "listings".
function locationDescription(count, place, preposition) {
  const n = Number(count) || 0;
  const prep = preposition || 'in';
  return `${n} Catholic priest${n === 1 ? '' : 's'} ${prep} ${place}. Find your parish priest and read what parishioners shared about Mass.`;
}

// J-6: homepage WebSite (with the site search described so a search
// engine can offer a search box) and Organization. The search
// target is the real browse search, /browse?q=.
function homeJsonLd(siteUrl) {
  const base = String(siteUrl || 'https://ratemyfather.com').replace(/\/$/, '');
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'RateMyFather',
      url: `${base}/`,
      description: 'Anonymous ratings of Catholic priests from the pews: pace of Mass, homily, and warmth.',
      potentialAction: {
        '@type': 'SearchAction',
        target: { '@type': 'EntryPoint', urlTemplate: `${base}/browse?q={search_term_string}` },
        'query-input': 'required name=search_term_string',
      },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'RateMyFather',
      url: `${base}/`,
      logo: `${base}/og-image.png`,
      description: 'RateMyFather is independent and is not affiliated with the Catholic Church or any diocese, parish or order. Reviews are visitors\u2019 opinions.',
    },
  ];
}

// J-1: a parish/location group named after a job is never a sitemap
// address (I-6 repaired the records; this keeps any residue out).
const JOB_NAME_RE = /^(pastor|parochial\s+(vicar|administrator)|vicar|administrator|rector|chaplain)\b/i;
function isJobNamedParish(name) {
  return JOB_NAME_RE.test(String(name || '').trim());
}

module.exports = { profileTitle, profileDescription, locationDescription, homeJsonLd, isJobNamedParish };
