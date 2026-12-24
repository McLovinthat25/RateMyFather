'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { assessReviewText, publicReviewBody } = require('../lib/review-text-policy');
const ownerActions = require('../lib/owner-actions');

const low = { pace: 1, homily: 1, likability: 1 };
assert.strictEqual(assessReviewText('Not welcoming.\nJudgemental', low).stripText, true);
assert.strictEqual(assessReviewText('Boring.', { pace: 2, homily: 1, likability: 2 }).stripText, true);
assert.strictEqual(assessReviewText('One star because he refused to baptize our child and I want payback.', low).reason, 'retaliatory');
assert.strictEqual(assessReviewText('He is condescending and cruel in the confessional and I felt manipulated.', { pace: 3, homily: 2, likability: 1 }).stripText, true);
assert.strictEqual(assessReviewText('The homily was hard to follow and Mass felt rushed, though he greeted visitors at the door after Mass.', { pace: 2, homily: 2, likability: 3 }).stripText, false);
assert.strictEqual(assessReviewText('The homily was boring in places, but the music and greeting after Mass were warm.', { pace: 3, homily: 2, likability: 4 }).stripText, false);
assert.strictEqual(assessReviewText('Beautiful Mass and a thoughtful homily.', { pace: 5, homily: 5, likability: 5 }).stripText, false);
assert.strictEqual(publicReviewBody({ body: 'Not welcoming. Judgemental', ...low }), '');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
for (const needle of [
  'Your stars count whether or not your words publish', 'POLICY_PROFILE', 'POLICY_SHORT',
  'Approve stars', 'text_withheld:', 'publicReviewBody(rv)',
  'harsh, thin, retaliatory, or character-focused comments are withheld whole',
]) assert.ok(server.includes(needle), `server missing ${needle}`);
assert.ok(!server.includes('does not suppress a review merely because it is negative'));

(async () => {
  const review = { id: 153, priest_id: 25605, pace: 1, homily: 1, likability: 1, mass_context: null, body: 'Not welcoming.\nJudgemental', status: 'pending', source_token_hash: 'x', abuse_flag: false, flag_reason: 'written_review_human_read', attendance_duration: null, church_beauty: null, browser_token_hash: 'y' };
  const priest = { id: 25605, name: 'Monteleone, David', status: 'approved', life_status: 'active' };
  let updated = null; let audit = null;
  const query = async (sql, params) => {
    if (sql.startsWith('SELECT * FROM reviews')) return { rows: [review] };
    if (sql.startsWith('SELECT * FROM priests')) return { rows: [priest] };
    if (sql.startsWith('UPDATE reviews SET')) { updated = { sql, params }; return { rows: [], rowCount: 1 }; }
    if (sql.includes('INSERT INTO owner_action_log')) return { rows: [{ id: 99 }] };
    if (sql.includes('INSERT INTO moderation_audit')) { audit = params; return { rows: [] }; }
    throw new Error(`unexpected SQL ${sql}`);
  };
  const result = await ownerActions.reviewDecision(query, 153, 'approve');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.note, 'stars-approved-text-withheld');
  assert.ok(updated.sql.includes('body=$3'), updated.sql);
  assert.strictEqual(updated.params[2], null);
  assert.ok(String(updated.params[3]).includes('text_withheld:'));
  assert.ok(audit && String(audit[3] || audit.join(' ')).includes('stars kept'));
  console.log('review text policy tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
