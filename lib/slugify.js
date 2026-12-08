'use strict';
// Slugify v2 (Batch 4, P1-6, Dec 8, 2026) -- STAGED, not live.
//
// Live canonical URLs still use slugifyPlace() in server.js (v1:
// lowercase, [^a-z0-9]+ -> '-'). Switching generation is a URL
// migration and is deliberately NOT done during the E1 Erie test
// (through Dec 17, 2026): it would change parish/city URLs and
// confound measurement, and old URLs need a 301 map first. This
// module provides the tested v2 function plus pure diff/collision
// tooling (scripts/slugify-v2-dry-run.js) so the post-E1 migration
// can be planned from evidence.
//
// v2 decisions (documented for the owner):
//   - Unicode NFD-normalize and strip diacritics: Basílica ->
//     basilica, Señora -> senora, Curé -> cure. Letters NFD cannot
//     decompose get an explicit map (æ->ae, œ->oe, ß->ss, ø->o,
//     đ->d, ł->l, þ->th, ð->d).
//   - Apostrophes (', ’, ʼ) are DROPPED, not separators:
//     O'Boyle -> oboyle, St. John's -> st-johns. This matches name
//     normalization in lib/auto-verify.js (norm drops apostrophes).
//   - Ampersand becomes the word "and": Ss. Cosmas & Damian ->
//     ss-cosmas-and-damian. (Decision: readable and stable; the
//     alternative, dropping &, merges "A & B" with "A B" silently.)
//   - Everything else keeps the v1 rule: lowercase, runs of
//     non-[a-z0-9] become one '-', no leading/trailing '-'.
//   - Empty / punctuation-only input slugifies to '' (callers must
//     treat '' as unusable, exactly as with v1).

const SPECIAL = {
  'æ': 'ae', 'œ': 'oe', 'ß': 'ss', 'ø': 'o', 'đ': 'd',
  'ł': 'l', 'þ': 'th', 'ð': 'd', 'ħ': 'h', 'ŋ': 'n', 'ŧ': 't',
};

function slugifyV1(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function slugifyV2(s) {
  let t = String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  t = t.replace(/[æœßøđłþðħŋŧÆŒØĐŁÞÐĦŊŦ]/g, (c) => SPECIAL[c.toLowerCase()] || c);
  t = t.replace(/['\u2019\u02bc`]/g, '');
  t = t.replace(/&/g, ' and ');
  return t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Pure dry-run diff over parish-entity-shaped rows
// { id, state, city, name, isErie? }. Returns counts, the changed
// rows (old parish slug -> new), and collision groups under each
// version. A collision = two entities sharing the full canonical
// key state/city-slug/parish-slug, so one is unreachable by URL.
// No I/O, no database: the caller supplies rows.
function diffSlugs(rows) {
  const changed = [];
  const erieChanged = [];
  const keysV1 = new Map();
  const keysV2 = new Map();
  const push = (map, key, row) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row.id);
  };
  for (const r of rows || []) {
    const state = String(r.state || '').toLowerCase();
    const oldCity = slugifyV1(r.city); const newCity = slugifyV2(r.city);
    const oldParish = slugifyV1(r.name); const newParish = slugifyV2(r.name);
    push(keysV1, `${state}/${oldCity}/${oldParish}`, r);
    push(keysV2, `${state}/${newCity}/${newParish}`, r);
    if (oldCity !== newCity || oldParish !== newParish) {
      const entry = {
        id: r.id, state: r.state, city: r.city, name: r.name,
        oldPath: `/parish/${state}/${oldCity}/${oldParish}`,
        newPath: `/parish/${state}/${newCity}/${newParish}`,
      };
      changed.push(entry);
      if (r.isErie) erieChanged.push(entry);
    }
  }
  const collisions = (map) => [...map.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([key, ids]) => ({ key, ids }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const collisionsV1 = collisions(keysV1);
  const collisionsV2 = collisions(keysV2);
  return {
    total: (rows || []).length,
    changedCount: changed.length,
    changed,
    erieChangedCount: erieChanged.length,
    erieChanged,
    collisionsV1, collisionsV2,
    collisionDelta: collisionsV2.length - collisionsV1.length,
    // Redirect map the post-E1 migration would need: every changed
    // old path 301s once to its new path. Colliding new paths are
    // listed above and must be disambiguated before this map ships.
    redirects: changed.map((c) => ({ from: c.oldPath, to: c.newPath, status: 301 })),
  };
}

module.exports = { slugifyV1, slugifyV2, diffSlugs };
