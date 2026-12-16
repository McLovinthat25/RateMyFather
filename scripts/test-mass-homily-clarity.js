'use strict';
const fs = require('fs');
const assert = require('assert');
const { screenReview } = require('../lib/screening');
const copy = require('../lib/review-copy');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };
// Mocked submission: same status mapping as server (screen, then spike), no DB.
function submit(body, spike = false) {
  const screen = screenReview(body, '');
  if (screen.outcome === 'refuse') return { screen, status: 'refused', html: copy.refusedReviewMessage(screen.reason) };
  const status = spike || screen.outcome === 'hold' ? 'pending' : 'approved';
  return { screen, status, html: copy.reviewConfirmationHtml(status) };
}
const held = [
  submit('The diocese is covering for him and people should stay away from this priest.'),
  submit('The homily was thoughtful and the music helped us pray. '.repeat(12)),
  submit('He denied Communion to my cousin last Sunday.'),
  submit('Warm homily and a reverent Mass.', true),
];
ok(held[0].screen.reason === 'allegation', 'allegation held');
ok(held[1].screen.reason === 'length', 'length held');
ok(held[2].screen.reason === 'borderline', 'borderline held');
for (const h of held) {
  ok(h.status === 'pending', 'pending');
  ok(h.html === copy.HELD_REVIEW_HTML, 'identical held copy for every reason');
  ok(/being reviewed/.test(h.html) && /not live yet/.test(h.html), 'clear held');
  ok(/does not mean you did anything wrong/.test(h.html), 'no accusation');
  ok(/cannot promise/.test(h.html), 'no publication/timing promise');
  for (const leak of ['allegation_cover_up','severe_attack','borderline_factual','flag_reason','trigger','500 characters','spike']) ok(!h.html.includes(leak), 'no trigger leakage ' + leak);
}
const clean = submit('Warm homily and a reverent Mass.');
ok(clean.status === 'approved' && /your review is live/.test(clean.html) && /now public/.test(clean.html), 'clean published');
for (const [body, reason] of [['That was a damn boring homily.','profanity'],['Call me at 555-123-4567 about Mass.','contact_details'],['Great Mass, see https://example.com','spam_link']]) {
  const r = submit(body); ok(r.status === 'refused' && r.screen.reason === reason, reason);
  ok(/Nothing was published and nothing is held/.test(r.html) && !/being reviewed/.test(r.html), 'refused distinct');
}
for (const phrase of ['Mass and homily guide','pace of Mass','homily','likable','unverified allegations','personal grievances','investigation or cover-up claims','private details','record or character']) ok(copy.MASS_HOMILY_GUIDE_HTML.includes(phrase), phrase);
for (const phrase of ['Serious concern?','cannot investigate or forward complaints','immediate danger','emergency services','local law enforcement or child protection first','victim assistance coordinator','safe environment office','official channels of the parish or diocese','https://www.usccb.org/topics/catholic-safeguards/resources']) ok(copy.SERIOUS_CONCERN_HTML.includes(phrase), phrase);
ok(!/<form|<input|<textarea|mailto:|\?priest|\?name/.test(copy.SERIOUS_CONCERN_HTML), 'signposting only, no intake or prefill');
const server = fs.readFileSync(__dirname + '/../server.js', 'utf8');
ok(copy.MASS_HOMILY_GUIDE_HTML === copy.MASS_HOMILY_INTRO_HTML + '\n' + copy.MASS_HOMILY_LEAVE_OUT_HTML, 'combined guide unchanged by R6-7 split');
ok(server.includes('${MASS_HOMILY_INTRO_HTML}') && server.includes('${MASS_HOMILY_LEAVE_OUT_HTML}') && server.includes('${MASS_HOMILY_GUIDE_HTML}'), 'intro and leave-out in form, combined guide on How');
ok(server.indexOf('${MASS_HOMILY_LEAVE_OUT_HTML}') < server.indexOf('id="f-body"') && server.indexOf('${MASS_HOMILY_LEAVE_OUT_HTML}') > server.indexOf('add-more'), 'leave-out above written box');
ok(server.indexOf('abuseReportHtml(false)', server.indexOf('id="f-body"')) > server.indexOf('id="f-body"'), 'serious concern after add-more, before submit');
ok(server.includes("page('Your review is being reviewed'"), 'held title');
ok(!/grievance.*<form|action="\/grievance/.test(server), 'no grievance form');
console.log(`mass-homily clarity: ${n} checks passed`);
