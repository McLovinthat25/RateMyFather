'use strict';
// Liturgical season for the site's seasonal accent color (owner
// decision, Dec 3, 2026: the burgundy and amber identity stays; the
// AMBER accent role follows the liturgical season per GIRM 346).
// Pure date math, no data file: Easter from the standard computus
// (Meeus/Jones/Butcher), everything else derived from it and from
// the Advent and Christmas anchors. Dates are plain {y, m, d} civil
// dates; "today" is read in America/New_York, the same zone the
// verse of the day uses.
//
// Scope, deliberately: the seasons, plus Palm Sunday, Good Friday,
// and Pentecost as single red days (and Holy Thursday white/gold,
// Holy Saturday violet). No sanctoral calendar, no feast-by-feast
// overrides.
//
// Baptism of the Lord rule (documented simplification): Epiphany is
// celebrated on the Sunday falling Jan 2-8. When that Sunday is
// Jan 7 or Jan 8, the Baptism moves to the following Monday (the
// actual rule); otherwise it is the next Sunday after Epiphany
// Sunday, which always falls in the Jan 7-13 window. Christmas Time
// runs Dec 25 through the Baptism, inclusive.

function easterSunday(year) {
  // Meeus/Jones/Butcher computus (Gregorian).
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(year, month - 1, day);
}

const DAY = 86400000;
function parts(ms) {
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}
function msOf(y, m, d) { return Date.UTC(y, m - 1, d); }
function dow(ms) { return new Date(ms).getUTCDay(); } // 0 = Sunday

// First Sunday of Advent: the Sunday falling Nov 27 - Dec 3.
function adventStart(year) {
  for (let d = 27; d <= 30; d++) { const t = msOf(year, 11, d); if (dow(t) === 0) return t; }
  for (let d = 1; d <= 3; d++) { const t = msOf(year, 12, d); if (dow(t) === 0) return t; }
  return null; // unreachable: exactly one Sunday falls in that window
}

// Baptism of the Lord for the Christmas season ENDING in January of
// `year`, per the documented rule above.
function baptismOfTheLord(year) {
  // Epiphany Sunday: the Sunday in Jan 2..8.
  let epi = null;
  for (let d = 2; d <= 8; d++) { const t = msOf(year, 1, d); if (dow(t) === 0) { epi = t; break; } }
  const epiDay = parts(epi).d;
  if (epiDay === 7 || epiDay === 8) return epi + DAY; // following Monday
  return epi + 7 * DAY; // the next Sunday (falls Jan 7-13 unless epi was Jan 7/8)
}

// Returns { key, label } for a civil date {y, m, d}. key is the CSS
// season key: advent | lent | christmas | easter | ordinary | rose |
// red | gold (gold covers the Triduum's white day, Holy Thursday).
function liturgicalSeason(y, m, d) {
  const t = msOf(y, m, d);
  const easter = easterSunday(y);
  const ashWed = easter - 46 * DAY;
  const palmSunday = easter - 7 * DAY;
  const holyThursday = easter - 3 * DAY;
  const goodFriday = easter - 2 * DAY;
  const holySaturday = easter - 1 * DAY;
  const pentecost = easter + 49 * DAY;
  const advent = adventStart(y);
  const gaudete = advent + 14 * DAY;
  const laetare = ashWed + 25 * DAY; // 4th Sunday of Lent

  // Christmas Time, both ends of the year boundary.
  if (t >= msOf(y, 12, 25)) return { key: 'gold', label: 'Christmas Time' };
  if (t <= baptismOfTheLord(y)) return { key: 'gold', label: 'Christmas Time' };
  // Advent (through Dec 24).
  if (t >= advent && t <= msOf(y, 12, 24)) {
    if (t === gaudete) return { key: 'rose', label: 'Advent · Gaudete Sunday' };
    return { key: 'violet', label: 'Advent' };
  }
  // Single days that override their season.
  if (t === palmSunday) return { key: 'red', label: 'Palm Sunday' };
  if (t === holyThursday) return { key: 'gold', label: 'Holy Thursday' };
  if (t === goodFriday) return { key: 'red', label: 'Good Friday' };
  if (t === holySaturday) return { key: 'violet', label: 'Holy Saturday' };
  if (t === pentecost) return { key: 'red', label: 'Pentecost' };
  // Lent: Ash Wednesday through the Wednesday of Holy Week.
  if (t >= ashWed && t <= easter - 4 * DAY) {
    if (t === laetare) return { key: 'rose', label: 'Lent · Laetare Sunday' };
    return { key: 'violet', label: 'Lent' };
  }
  // Easter Time: Easter Sunday through the Saturday before Pentecost.
  if (t >= easter && t < pentecost) return { key: 'gold', label: 'Easter Time' };
  return { key: 'green', label: 'Ordinary Time' };
}

// The season for "now", read on the America/New_York civil date.
function currentSeason(now = new Date()) {
  const [m, d, y] = now.toLocaleDateString('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).split('/').map(Number);
  return liturgicalSeason(y, m, d);
}

module.exports = { easterSunday, adventStart, baptismOfTheLord, liturgicalSeason, currentSeason, parts };
