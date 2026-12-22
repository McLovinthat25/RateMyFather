'use strict';
// Owner buttons must never be silent no-ops (Dec 15, 2026).
// Every owner POST redirects with an allowlisted result code; the
// owner pages render it as a plain-English banner. Only codes in
// this table ever reach the URL or the page, never raw input.

const OWNER_REFUSALS = {
  'needs-decision': 'Not published: this card is still marked ambiguous, human review, or not found. Open “Edit fields before publishing”, choose what the evidence actually shows, then approve again.',
  'missing-death-date': 'Not published: deceased needs an explicit death date. Add it under “Edit fields before publishing”, or choose another decision.',
  'missing-assignment': 'Not published: the listing, city, or state is missing. Fill all three under “Edit fields before publishing”, then approve again.',
  'not-a-workplace': 'Not published: that listing does not read as a real workplace. Correct the listing or its location type, or choose a decision that claims no assignment.',
  'missing-evidence': 'Not published: the staged item is missing its source link or evidence quote, so there is nothing honest to publish from.',
  'stale-evidence': 'Not published as current: the evidence is too old for a verified-current claim. Publish it as verified_as_of instead.',
  'record-not-approved': 'Not published: the priest record itself is pending or rejected, so staging cannot revive it.',
  'suppressed-removed-or-opted-out': 'Not published: this listing was removed or the priest opted out, or it would recreate a removed or opted-out listing. RateMyFather is voluntary, so it stays unpublished.',
  'life-status-mismatch': 'Not saved: the life status did not agree with the decision.',
  'location-type-mismatch': 'Not saved: the location type contradicts the listing name.',
  'bad-decision': 'Not saved: that decision is not one the queue accepts.',
  'bad-life-status': 'Not saved: that life status is not one the queue accepts.',
  'bad-location-type': 'Not saved: that location type is not one the queue accepts.',
  'bad-death-date': 'Not saved: the death date was not a valid date.',
  'bad-mode': 'Not saved: that action is not one this card accepts.',
  'no-change-entered': 'Not applied: the fields still show the current listing, so applying would close the request without changing anything. Edit the fields to the requested change, or use Reject, Close, or Keep current listing.',
  'bad-choice': 'Not saved: that site choice was not recognised.',
  'bad-schedule': 'Not saved: the schedule lines could not be read.',
  'already-resolved': 'Nothing changed: that item was already settled, so it was not applied twice.',
  'already-merged': 'Nothing changed: that pair was already merged.',
  'already-undone': 'Nothing changed: that action was already undone.',
  'not-found': 'Nothing changed: that item no longer exists.',
  'parish-not-found': 'Not saved: the chosen parish no longer exists.',
  'not-a-reply': 'Not saved: that item is not a right-of-reply.',
  'no-destination': 'Not saved: no destination listing was entered.',
  'no-worship-site': 'Not saved: no worship site is attached to that report.',
  'needs-confirmation': 'Not saved: that change still needs its confirmation step.',
  'not-verified': 'Not applied: the checker has not verified that change.',
  'out-of-scope': 'Not applied: the checker does not handle that kind of request.',
  'dependents': 'Not saved: other records still depend on that item.',
  'allegation-never-approved': 'Not published: an unverified allegation, severe attack, or threat can never be approved. Reject it instead.',
  'blocked-content-never-approved': 'Not published: private personal information can never be approved into public text. Reject it instead.',
  'refused-content': 'Not published: the review text fails the content screen.',
  'hard-delete-disabled-use-removal-or-reject': 'Not deleted: hard delete is disabled. Use removal or reject, which are backed up and undoable.',
  'both-have-current-assignment-needs-explicit-choice': 'Not merged: both profiles carry a current assignment, so which one stands needs an explicit choice first.',
  'same-or-bad-id': 'Not merged: the two profiles were the same or invalid.',
  'verify-refused': 'Not recorded: the verification needs a named source, and a current assignment also needs the source URL and an active priest.',
  'screened-field': 'Not saved: a public listing field contains a claim, contact details, or a link. Correct the field and try again.',
  'bad-state': 'Not saved: the state must be a two-letter code (or Canada, Ghana, or Italy).',
  'reply-text-required': 'Not published: enter the reply text to publish. The raw submission is never published as a fallback.',
  'priest-not-public': 'Not published: that profile is not public (removed, opted out, laicized, or unapproved).',
  'priest-not-ratable': 'Not published: new reviews are closed for a suspended or on-leave priest, so a held review cannot be approved now.',
  'role-title-assignment': 'Not saved: that listing is a job title, not a workplace. Enter the parish or workplace name.',
  'gone': 'Not saved: that profile is removed or opted out.',
  'bad-url': 'Not saved: that website link is not a valid https address.',
  'checker-paused': 'Not checked: the automatic checker is paused. Resume it under Site tools, or decide this card yourself below.',
  'checker-busy': 'Not checked: a checker pass is already running. Wait for it to finish, then press Check now again.',
  'checker-error': 'Not checked: the checker hit an error on this item and recorded that on the card. The card stays below for your decision.',
  'reverify-paused': 'Not run: re-verification is paused. Resume it under Site tools first.',
  'reverify-busy': 'Not run: a re-verification pass is already running. Wait for it to finish, then try again.',
  'recovery-incomplete': 'Not completed: that interrupted change did not fully land, so it cannot be marked complete. The card stays below: roll it back to the before-state, park it, or close it as-is.',
  'refused': 'Not saved: the server refused that action. The card below shows the current state.',
};

// Successes that do not simply close a card say so in plain words,
// so a card that is still sitting there never reads as a no-op.
const OWNER_NOTES = {
  'totp-disabled': 'Done. The second factor is off. Sign-in asks for the secret alone until you add an authenticator app again.',
  'totp-already-on': 'Nothing changed: the second factor is already on.',
  'checked-stays': 'Done. That item was checked just now; the finding is on its card below, and the card stays until you decide it.',
  'checked-resolved': 'Done. That item was checked just now and the checker settled it, so its card is closed.',
  'checker-ran': 'Done. The checker ran over the waiting queue; findings are on the cards below.',
  'checker-nothing': 'Done. The checker ran, but nothing was waiting for a first check, so no card changed. Use Check now on a card to re-check that one item.',
  'reverify-ran': 'Done. Re-verification ran a batch; any stale-conflict cards are below and recent checks are under Site tools.',
  'reverify-nothing': 'Done. Re-verification ran, but no assignments were waiting in this cycle, so nothing changed.',
  'recovery-ran': 'Done. Interrupted applies were recovered or rolled back; see Activity and Site tools.',
  'recovery-nothing': 'Done. No interrupted applies were waiting, so nothing changed.',
  'recovery-needs-owner': 'Done. Recovery ran, and at least one interrupted change could not be settled safely. Its card is below for your ruling.',
  'recovery-completed': 'Done. That interrupted change had fully landed, so it is marked complete and its card is closed. It can still be undone from Activity.',
  'recovery-rolled-back': 'Done. That interrupted change was rolled back to its before-state and its card is closed.',
  'recovery-closed': 'Done. That interrupted-change card is closed as-is, accepting the current state. Undo in Activity reopens it.',
  'edited-row-may-stay': 'Done. The edit was saved. The data-quality row stays only if other risk flags keep its score at this threshold; Dismiss closes the row.',
  'not-merge-ruled': 'Done. That pair is ruled do not merge and will not be offered as a duplicate again. A data-quality row can still show for other flags; Dismiss closes that row.',
  'saved-stays': 'Done. Your edits were saved on that card, and the card stays below until you approve, reject, or park it.',
  'saved-not-found': 'Done. Your edits were saved as not found, so the card moved to the Not found in source list below, where it can be closed.',
  'not-found-closed': 'Done. Those not-found staging items are closed. Undo in Activity brings them back.',
  'already-settled-cleared': 'Done. That parked item was already settled, so its parked entry is cleared.',
  'parked-closed': 'Done. That parked item is closed.',
  'undone': 'Done. That change was undone and the item is back as it was.',
  'merged-row-may-stay': 'Done. Those profiles are merged. A data-quality row for the surviving profile can still show for other flags; Dismiss closes that row.',
  'legal-reopened': 'Done. That legal notice is back in Action required above.',
  'reverify-new-cycle': 'Done. A new re-verification cycle started. Open stale-conflict cards stay above until you rule on them.',
  'verification-recorded': 'Done. The verification was recorded. The card stays below until you decide the underlying item.',
  'ruling-applied': 'Done. That permanent ruling was applied and the item is closed. Undo in Activity reverses it.',
};

// Long plain-English reasons returned by the owner-verify path map
// to one safe code; raw reason text never rides in a URL.
function ownerReasonCode(reason) {
  const r = String(reason || '');
  if (Object.prototype.hasOwnProperty.call(OWNER_REFUSALS, r)) return r;
  if (r.startsWith('refused-content-')) return 'refused-content';
  if (/source|evidence|verified|obituary|active priest/i.test(r)) return 'verify-refused';
  return 'refused';
}

function ownerResultUrl(back, result, failed) {
  const target = String(back || '/owner');
  const hashAt = target.indexOf('#');
  const path = hashAt >= 0 ? target.slice(0, hashAt) : target;
  const hash = hashAt >= 0 ? target.slice(hashAt) : '';
  const sep = path.includes('?') ? '&' : '?';
  if (failed) return `${path}${sep}owner_result=failed${hash}`;
  if (result && result.ok === false) {
    return `${path}${sep}owner_result=refused&reason=${encodeURIComponent(ownerReasonCode(result.reason))}${hash}`;
  }
  const note = result && Object.prototype.hasOwnProperty.call(OWNER_NOTES, result.note) ? result.note : null;
  return `${path}${sep}owner_result=done${note ? `&note=${encodeURIComponent(note)}` : ''}${hash}`;
}

function ownerResultText(query) {
  const q = query || {};
  if (q.owner_result === 'done' && Object.prototype.hasOwnProperty.call(OWNER_NOTES, q.note)) {
    return { kind: 'done', text: OWNER_NOTES[q.note] };
  }
  if (q.owner_result === 'done') return { kind: 'done', text: 'Done. That change was saved, and it is in Activity below with Undo where applicable.' };
  if (q.owner_result === 'failed') return { kind: 'failed', text: 'That action hit a server error and did not complete cleanly. Check the card and Activity before trying again.' };
  if (q.owner_result === 'refused') {
    return { kind: 'refused', text: OWNER_REFUSALS[ownerReasonCode(q.reason)] };
  }
  return null;
}

module.exports = { OWNER_REFUSALS, OWNER_NOTES, ownerReasonCode, ownerResultUrl, ownerResultText };
