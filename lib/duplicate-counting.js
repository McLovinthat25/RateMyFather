'use strict';
// Duplicate-score counting (Round 8 L-4, applying R7-4 to
// reviews already stored): where two approved reviews of one
// priest match on all three scores within 7 days, one counts
// toward the score and both stay on file.
//
// Chain rule: reviews are walked in time order per priest and
// score triple. A review counts unless an earlier COUNTED
// review with the same triple sits within the previous 7 days.
// So day 0 counts, day 6 does not, day 12 counts again (it is
// more than 7 days after the counted day-0 review), and a
// same-day burst of six identical reviews counts once.
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function selectCountedIds(rows) {
  const sorted = [...rows].sort((a, b) => {
    const t = new Date(a.created_at) - new Date(b.created_at);
    return t !== 0 ? t : a.id - b.id;
  });
  const lastCountedAt = new Map(); // priest|pace|homily|likability -> ms
  const counted = new Set();
  for (const r of sorted) {
    const key = `${r.priest_id}|${r.pace}|${r.homily}|${r.likability}`;
    const at = new Date(r.created_at).getTime();
    const last = lastCountedAt.get(key);
    if (last == null || at - last > WINDOW_MS) {
      counted.add(r.id);
      lastCountedAt.set(key, at);
    }
  }
  return counted;
}

module.exports = { selectCountedIds, WINDOW_MS };
