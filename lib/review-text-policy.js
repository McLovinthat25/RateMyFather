'use strict';
// Review text policy (Dec 24, 2026, owner direction).
//
// The stars and the words are decided separately. A visitor's
// ratings can count even when the written comment is not published.
// Comments that are mainly a harsh label, a thin negative verdict,
// a character attack, or retaliation are withheld whole. They are
// never edited into different words. Specific, respectful criticism
// of the Mass, homily, pace, or welcome can still publish.
//
// This module is deliberately conservative in the other direction
// too: a detailed firsthand account is not stripped merely for
// being critical, and positive thin comments are untouched. Serious
// allegations and other blocked content remain governed by
// lib/screening.js and have no approve path at all.

const POLICY_SHORT = 'Ratings count on their own. A written comment may be withheld, without changing the stars, if it is mainly a harsh or thin negative label, a character attack, or retaliation. Specific and respectful criticism of Mass, the homily, pace, or welcome can publish.';
const POLICY_FORM = 'Your stars count whether or not your words publish. Overly negative, thin, retaliatory, or character-focused comments are withheld whole and are never rewritten. Specific, respectful criticism of the Mass, homily, pace, or welcome can publish.';
const POLICY_PROFILE = 'Written comments are published only when they describe a specific experience of Mass respectfully. Harsh, thin, retaliatory, or character-focused comments are withheld; the visitor\u2019s stars still count.';

const HARSH_LABELS = [
  'not welcoming', 'unwelcoming', 'judgmental', 'judgemental', 'rude',
  'arrogant', 'condescending', 'cruel', 'hostile', 'dismissive',
  'unfriendly', 'mean spirited', 'mean-spirited', 'cold and distant',
  'terrible priest', 'awful priest', 'horrible priest', 'worst priest',
  'bad priest', 'terrible', 'awful', 'horrible', 'atrocious',
  'disgraceful', 'shameful', 'pathetic', 'useless', 'incompetent',
  'hypocrite', 'hypocritical', 'liar', 'lying', 'fraud', 'narcissist',
  'narcissistic', 'manipulative', 'manipulated', 'betrayed',
  'power hungry', 'power-hungry', 'self righteous', 'self-righteous',
  'holier than thou', 'does not care', "doesn't care", 'could not care less',
  "couldn't care less", 'stay away', 'avoid him', 'avoid this priest',
  'do not go', "don't go", 'never again', 'waste of time',
];
const NEGATIVE_WORDS = [
  'bad', 'poor', 'weak', 'boring', 'dull', 'rushed', 'cold', 'distant',
  'unwelcoming', 'judgmental', 'judgemental', 'rude', 'arrogant',
  'condescending', 'cruel', 'hostile', 'dismissive', 'unfriendly',
  'terrible', 'awful', 'horrible', 'disappointing', 'disappointed',
  'unhelpful', 'unprepared', 'confusing', 'hard to follow',
];
const RETALIATION_PATTERNS = [
  /\b(revenge|payback|get back at|teach (him|them) a lesson|make him pay|ruin (his|their) reputation)\b/i,
  /\b(this is for|that is for|that'?s for)\b[^.]{0,80}\b(refus\w*|deni\w*|would ?n'?t|did ?n'?t|kick\w*|fir\w*|report\w*)\b/i,
  /\b(after|since|because) he (refused|denied|would ?n'?t|did ?n'?t|kicked|fired|reported|blocked)\b/i,
  /\b(he|father) (refused|denied|would ?n'?t) to (baptize|marry|bury|anoint|hear|meet|help)\b/i,
  /\b(one star|1 star|lowest rating) (because|for|until)\b/i,
];
const SPECIFIC_MARKERS = [
  'homily', 'sermon', 'gospel', 'reading', 'readings', 'scripture',
  'mass started', 'mass ended', 'pace', 'rushed through', 'music',
  'choir', 'singing', 'greeted', 'greeting', 'welcomed us', 'at the door',
  'after mass', 'before mass', 'explained', 'preached', 'spoke about',
  'minutes', 'hour', 'children', 'families', 'visitors', 'parishioners',
  'confession', 'communion', 'prayers', 'intercessions', 'announcements',
];

function normalize(text) {
  return String(text || '').toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, ' ').trim();
}
function wordsOf(text) {
  return normalize(text).match(/[a-z0-9']+/g) || [];
}
function countHits(text, phrases) {
  return phrases.reduce((n, phrase) => n + (text.includes(phrase) ? 1 : 0), 0);
}
function ratingAverage(ratings) {
  if (!ratings) return null;
  const vals = [ratings.pace, ratings.homily, ratings.likability]
    .map(Number).filter((v) => Number.isFinite(v) && v >= 1 && v <= 5);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

function assessReviewText(body, ratings) {
  const raw = String(body || '').trim();
  if (!raw) return { publishText: false, stripText: false, reason: 'no-text', label: '' };
  const text = normalize(raw);
  const words = wordsOf(raw);
  const harshHits = countHits(text, HARSH_LABELS);
  const negativeHits = countHits(text, NEGATIVE_WORDS);
  const specificHits = countHits(text, SPECIFIC_MARKERS);
  const avg = ratingAverage(ratings);
  const retaliatory = RETALIATION_PATTERNS.some((re) => re.test(raw));

  let reason = '';
  if (retaliatory) reason = 'retaliatory';
  else if (harshHits >= 2 && specificHits <= 1) reason = 'overly-negative';
  else if (harshHits >= 1 && words.length <= 18) reason = 'thin-negative';
  else if (negativeHits >= 2 && words.length <= 25 && specificHits === 0) reason = 'thin-negative';
  else if (negativeHits >= 1 && words.length <= 10 && specificHits === 0 && (avg == null || avg <= 2.5)) reason = 'thin-negative';
  else if (harshHits >= 1 && words.length <= 45 && specificHits <= 1 && (avg == null || avg <= 2)) reason = 'overly-negative';
  else if (/\b(cruel|condescending|manipulative|hypocrite|liar|fraud|narcissist\w*)\b/i.test(raw)) reason = 'character-focused';

  if (!reason) return { publishText: true, stripText: false, reason: 'publishable', label: '' };
  const labels = {
    retaliatory: 'retaliatory comment',
    'thin-negative': 'thin negative comment',
    'overly-negative': 'overly negative comment',
    'character-focused': 'character-focused comment',
  };
  return { publishText: false, stripText: true, reason, label: labels[reason] };
}

function publicReviewBody(review) {
  if (!review || !review.body) return '';
  return assessReviewText(review.body, review).stripText ? '' : String(review.body);
}

module.exports = {
  POLICY_SHORT,
  POLICY_FORM,
  POLICY_PROFILE,
  assessReviewText,
  publicReviewBody,
};
