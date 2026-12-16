'use strict';
// User-facing review copy (Dec 16, 2026). One source for the form,
// the How page, and the submission confirmations, so the purpose of
// the site and the meaning of a held review cannot drift apart.
// Held copy is deliberately the same for every hold reason: it names
// no trigger word or category, accuses nobody, and promises neither
// publication nor a time.
const MASS_HOMILY_GUIDE_HTML = `<p><strong>RateMyFather is a Mass and homily guide.</strong> A helpful review is your own firsthand opinion from the pews: the pace of Mass, the homily, how likable he seemed, and what Mass felt like. Honest and specific is perfect, good or bad.</p>
<p>Please leave out unverified allegations, personal grievances, warnings about a person, investigation or cover-up claims, private details, and claims about someone's record or character. This site cannot check or act on those, and they do not help anyone choose a Mass. A serious concern belongs with the appropriate authorities or the diocese through their proper channels, not in a review here.</p>`;

const SERIOUS_CONCERN_HTML = `<h2>Serious concern?</h2><p>RateMyFather cannot investigate or forward complaints, and a review here is not a report. If someone is in immediate danger, call emergency services. For suspected crime or abuse, contact local law enforcement or child protection first. For abuse, you can also contact the relevant diocese or eparchy victim assistance coordinator or safe environment office; the <a href="https://www.usccb.org/topics/catholic-safeguards/resources">USCCB resources page</a> explains that route. For another serious grievance, use the official channels of the parish or diocese involved.</p>`;

const HELD_REVIEW_HTML = `<h1>Thank you, your review is being reviewed</h1><p>It is <strong>not live yet</strong>. Some written reviews get a human read first, and that does not mean you did anything wrong. While it waits, it counts toward nothing: no averages, no counts, no listings.</p><p>RateMyFather is a Mass and homily guide, so reviews are read for firsthand opinion about the pace of Mass, the homily, likability, and what Mass felt like. Your review will only appear if it fits that purpose and the site rules. We cannot promise that it will be published, or when a decision will be made.</p>` + SERIOUS_CONCERN_HTML;

const PUBLISHED_REVIEW_HTML = `<h1>Thank you, your review is live</h1><p>Your review passed screening and is now public. It can still be removed later if it is reported and found to break the rules.</p><p>What happens next: your ratings now count toward his averages, shown with the review count. Nothing else is needed from you.</p>`;

function refusedReviewMessage(reason) {
  if (reason === 'profanity') return 'Reviews with bad language are not accepted. Please reword your review without the bad language. Nothing was published and nothing is held.';
  if (reason === 'spam_link') return 'Reviews containing links or advertising are not accepted. Please reword your review without them. Nothing was published and nothing is held.';
  return 'Reviews containing private contact details such as phone numbers or email addresses are not accepted. Nothing was published and nothing is held.';
}

// status is the stored review status after screening and the spike
// check, so a clean review held only by a spike gets the same clear
// being-reviewed page as every other pending review.
function reviewConfirmationHtml(status) {
  return status === 'approved' ? PUBLISHED_REVIEW_HTML : HELD_REVIEW_HTML;
}

module.exports = { MASS_HOMILY_GUIDE_HTML, HELD_REVIEW_HTML, SERIOUS_CONCERN_HTML, PUBLISHED_REVIEW_HTML, refusedReviewMessage, reviewConfirmationHtml };
