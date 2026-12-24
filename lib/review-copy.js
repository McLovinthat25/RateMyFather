'use strict';
// User-facing review copy (Dec 16, 2026). One source for the form,
// the How page, and the submission confirmations, so the purpose of
// the site and the meaning of a held review cannot drift apart.
// Held copy is deliberately the same for every hold reason: it names
// no trigger word or category, accuses nobody, and promises neither
// publication nor a time.
const MASS_HOMILY_INTRO_HTML = `<p><strong>RateMyFather is a Mass and homily guide.</strong> A helpful review is your own firsthand opinion from the pews: the pace of Mass, the homily, how warmly he came across, and what Mass felt like. Honest and specific is welcome, appreciative or critical. A rating describes one person's experience of a Mass. It is not a judgment of a priest's holiness, vocation, character, or worth, and priests are to be spoken of with respect.</p>`;
const MASS_HOMILY_LEAVE_OUT_HTML = `<p>Please leave out unverified allegations, personal grievances, warnings about a person, investigation or cover-up claims, private details, mockery of appearance, accent, age, or health, harassment, and claims about someone's record or character. This site cannot check or act on those, and they do not help anyone choose a Mass. A serious concern belongs with the appropriate authorities or the diocese through their proper channels, not in a review here.</p>`;
// R6-7: the form shows the intro above the stars and the leave-out
// paragraph directly above the written box; the combined guide (How
// page, tests) is byte-identical to the Dec 16 copy.
const MASS_HOMILY_GUIDE_HTML = MASS_HOMILY_INTRO_HTML + '\n' + MASS_HOMILY_LEAVE_OUT_HTML;

const SERIOUS_CONCERN_TEXT = "RateMyFather cannot investigate or forward complaints, and a review here is not a report. If someone is in immediate danger, call emergency services (911 in the United States). If you may act on thoughts of harming yourself, call or text 988 in the United States. For suspected crime or abuse, contact local law enforcement or child protection first. The Childhelp National Child Abuse Hotline takes calls and texts at 1-800-422-4453. For abuse, you can also contact the relevant diocese or eparchy victim assistance coordinator or safe environment office; the USCCB resources page (https://www.usccb.org/topics/catholic-safeguards/resources) explains that route. For another serious grievance, use the official channels of the parish or diocese involved.";
const SERIOUS_CONCERN_HTML = `<h2>Serious concern?</h2><p>${SERIOUS_CONCERN_TEXT.replace('the USCCB resources page (https://www.usccb.org/topics/catholic-safeguards/resources)', 'the <a href="https://www.usccb.org/topics/catholic-safeguards/resources">USCCB resources page</a>')}</p>`;

const HELD_REVIEW_HTML = `<h1>Thank you, your review is being reviewed</h1><p>It is <strong>not live yet</strong>. Some written reviews get a human read first, and that does not mean you did anything wrong. While it waits, it is in no averages, priest counts, or listings (the moderation page shows only a site-wide number of held reviews, with no text or priest).</p><p>RateMyFather is a Mass and homily guide, so reviews are read for firsthand opinion about the pace of Mass, the homily, warmth, and what Mass felt like. Your stars can count even if your words do not publish: overly negative, thin, retaliatory, or character-focused comments are withheld whole and never rewritten, while specific and respectful criticism can publish. Your review will only appear if it fits that purpose and the site rules. We cannot promise that it will be published, or when a decision will be made.</p>` + SERIOUS_CONCERN_HTML;

const PUBLISHED_REVIEW_HTML = `<h1>Thank you, your review is live</h1><p>Your review is now public. It can still be removed later if it is reported and found to break the rules.</p><p>What happens next: your ratings are included in the visitor averages, shown with the review count. Nothing else is needed from you.</p>`;

function refusedReviewMessage(reason) {
  if (reason === 'profanity') return 'Reviews with bad language are not accepted. Please reword your review without the bad language. Nothing was published and nothing is held.';
  if (reason === 'spam_link') return 'Reviews containing links or advertising are not accepted. Please reword your review without them. Nothing was published and nothing is held.';
  return 'Reviews containing private contact details such as phone numbers or email addresses are not accepted. Nothing was published and nothing is held.';
}

// Round 8 K-5 (Dec 22, 2026): the one thank-you screen after a
// review is sent, exact brief wording with the name, parish and
// day count filled in. The held/live clarifier below it preserves
// the standing rules: a held written review is told plainly it is
// not live yet, and serious concerns are signposted, never taken
// in as a review.
const REVIEW_READ_DAYS = 3;
function reviewThankYouHtml({ displayName, parish, parishHref, priestId, status, ratings, esc }) {
  const name = esc(displayName || 'this priest');
  const exact = `<h1>Thank you.</h1><p>Your ratings are counted. Written comments are read by a person before they appear, usually within ${REVIEW_READ_DAYS} days. ${name}\u2019s score appears once three visitors have shared.</p>`;
  const summary = ratings
    ? `<p class="notice"><strong>Your submitted ratings:</strong> Pace of Mass ${ratings.pace} of 5 \u00b7 Homily ${ratings.homily} of 5 \u00b7 Warmth ${ratings.likability} of 5.</p>`
    : '';
  const clarifier = status === 'approved'
    ? '<p>Your review is live. It can still be removed later if it is reported and found to break the rules.</p>'
    : '<p>Your written review is <strong>not live yet</strong>. It is in no averages, priest counts, or listings while it waits, and that does not mean you did anything wrong. We cannot promise that it will be published. Overly negative, thin, retaliatory, or character-focused comments are withheld whole; your stars still count.</p>' + SERIOUS_CONCERN_HTML;
  const another = parish
    ? `<a class="btn btn--review" href="${esc(parishHref)}">Rate another priest at ${esc(parish)}</a>`
    : '<a class="btn btn--review" href="/browse">Rate another priest</a>';
  return `${exact}${summary}<p class="thank-actions"><a class="btn" href="/priest/${Number(priestId)}">Back to the profile</a> ${another}</p>${clarifier}`;
}

// status is the stored review status after screening and the spike
// check, so a clean review held only by a spike gets the same clear
// being-reviewed page as every other pending review.
function reviewConfirmationHtml(status, ratings) {
  const base = status === 'approved' ? PUBLISHED_REVIEW_HTML : HELD_REVIEW_HTML;
  if (!ratings) return base;
  const summary = `<p class="notice"><strong>Your submitted ratings:</strong> Pace of Mass ${ratings.pace} of 5 · Homily ${ratings.homily} of 5 · Warmth ${ratings.likability} of 5.</p>`;
  return base.replace('</h1>', '</h1>' + summary);
}

// Chat intent: serious concerns get signposting before any directory
// parse, and no details are collected. Ordinary directory wording
// (a wrong Mass time, a correction) does not trip this.
function isSeriousConcernChat(text) {
  const t = String(text || '').toLowerCase();
  return /\b(abuse|abused|abusive|accused|accusation|allegation|alleged|misconduct|molest\w*|credibly accused|victim assistance|child protective|groomer|grooming|predator|pedophile|cover[- ]?up|covered up|hush money|unsafe around (children|kids|minors)|serious concern|immediate danger|emergency|call the police|police|crime|criminal|stole|stealing|theft|fraud|embezzl\w*|investigat\w*|complaint|grievance|threat\w*|assault\w*|harass\w*|suspended for|removed from ministry|defrocked|laicized|bomb|gun|kill myself|suicide|self harm|not breathing|locked in|trapped|hurt father)\b/.test(t)
    || /\breport(ing)?\b[^.]*\b(abuse|priest|crime|misconduct)\b/.test(t);
}

module.exports = { REVIEW_READ_DAYS, reviewThankYouHtml, isSeriousConcernChat, MASS_HOMILY_GUIDE_HTML, MASS_HOMILY_INTRO_HTML, MASS_HOMILY_LEAVE_OUT_HTML, HELD_REVIEW_HTML, SERIOUS_CONCERN_HTML, SERIOUS_CONCERN_TEXT, PUBLISHED_REVIEW_HTML, refusedReviewMessage, reviewConfirmationHtml };
