const fs=require('fs');const assert=require('assert');
const s=fs.readFileSync('server.js','utf8'),css=fs.readFileSync('public/style.css','utf8');
const has=(x,m)=>assert(s.includes(x),m||x),hasnt=(x,m)=>assert(!s.includes(x),m||x);
has('SCORE_MIN_REVIEWS=3');has('COUNT(DISTINCT r.source_token_hash)');has('scoreCountSentence');
has('written_review_human_read');has('visit_timing');has('This priest has asked not to be rated here');
has('Reviews open once this listing is confirmed');has("app.post('/api/chat',(req,res)=>res.status(410)");
has("app.get('/saved',(req,res)=>res.status(410)");has('Show similar names');has('translate(COALESCE');
has('removal_requests');has('FREE_MAIL');has('/removal/confirm/');has('/removal/code');has('/diocese-request');has('/owner/removals');
has('Operated by RateMyFather');has('No designated agent registration is claimed');
for(const x of ['[legal name]','[site mailbox]','[Mail provider]','Designated agent for copyright notices: [name]','[Lawyer to confirm','Registered with the U.S. Copyright Office'])hasnt(x);
for(const x of ['who asks to be removed is removed','Negative written reviews','run by a private operator','Star-only review (no written comment)'])hasnt(x);
has('More filters');has('Outside the United States');has('parish_beauty_ratings');hasnt('OWNER_TOTP_SECRET');
has('Daily trivia: best performances');hasnt('id="trivia-name"');assert(css.includes('.glass-strip{display:none'));
assert(fs.existsSync('migrations/035_round7.sql'));
// Round 7 QA fixes (Dec 22, 2026)
has("app.get('/api/chat',(req,res)=>res.status(410)",'GET /api/chat is 410 like POST');
// Reminder is marked sent only after a successful send, so failed or
// unconfigured mail leaves reminder_sent_at NULL and retryable.
const reminderSend=s.indexOf("const sent=await sendSiteMail(r.official_email,'Reminder: RateMyFather confirmation'");
const reminderMark=s.indexOf('if(sent)await pool.query(`UPDATE removal_requests SET reminder_sent_at=NOW()');
assert(reminderSend>-1&&reminderMark>reminderSend,'reminder marked sent only after successful send');
assert(css.includes('.card-score{white-space:normal'),'card score sentence wraps');
assert(css.includes('.priest-card .priest-link{max-height:none}'),'card link not height-clipped');
assert(css.includes('.profile-head:has(.score-box-lg.unrated){grid-template-columns:minmax(0,1fr)}'),'low-review profile head stacks');
assert(css.includes('.footer-nav a,.footer-nav .footer-btn{min-width:44px;min-height:44px'),'footer tap targets 44px');
assert(css.includes('.prose a[href^="mailto:"]{display:inline-flex;align-items:center;min-height:44px'),'mailto tap target 44px');
console.log('round7 ok');
