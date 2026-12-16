'use strict';
// San Pedro screening bug (Dec 16, 2026). One-letter typo repair had
// no dictionary guard, so Pedro -> pedo and a valid staging row
// (Mary Star of the Sea, San Pedro CA) was refused as a sexual
// allegation. An audit of every distinct DB name/parish/city/diocese
// field, the severe lexicon's one-letter neighbours, and common
// place/saint names found the same class throughout ordinary English
// (Cook, Violet, Friend, Strange, Sick, Find, None, Tips, Silence,
// Hands, Treat...), plus article-split (Arun, Anda), initial-join
// (Devin T.), town-name (Hawk Run, Thief River Falls, French
// Settlement) and label-field (prison/cancer/rehab chaplaincies,
// Groom, Lynch, Punch) false positives. Synthetic wording and real
// public listing labels only; no DB, network, or production.
const path = require('path'); const assert = require('assert');
const { screenBody, screenReview } = require(path.join(__dirname, '..', 'lib/screening'));
const { priestFieldProblem } = require(path.join(__dirname, '..', 'lib/owner-actions'));
let n = 0; const ok = (c, m) => { assert(c, m); n++; };
const blocked = (t) => { const r = screenBody(t); ok(r.outcome === 'hold' && r.blocked, `blocked: ${t} -> ${JSON.stringify(r)}`); };
const held = (t) => { const r = screenBody(t); ok(r.outcome !== 'approve', `held: ${t} -> ${JSON.stringify(r)}`); };
const clean = (t) => { const r = screenBody(t); ok(r.outcome === 'approve', `clean: ${t} -> ${JSON.stringify(r)}`); };

// The reported bug, in every context it appears in.
clean('San Pedro');
ok(!priestFieldProblem({ parish: 'Mary Star of the Sea', city: 'San Pedro' }), 'valid San Pedro staging fields publish');
for (const t of ['Father Pedro gave a warm homily.', 'Lovely Mass in San Pedro.',
  'San Pedro Claver parish was welcoming.', 'Pedro Calungsod was mentioned in the homily.',
  'San Pedro the Fisherman', 'Parroquia San Pedro y San Pablo', 'San Pedro Apostol',
  'Redemptoris Mater Seminary San Pedro Claver', 'Providence Little Company of Mary San Pedro Peninsula Hospital Pavilion']) clean(t);

// Audited false positives: known words and names are not typos.
for (const t of [
  'Cook County parish was warm.', 'Father Cook was kind.', 'John H. Stroger, Jr. Hospital of Cook County',
  'Violet vestments for Lent.', 'Violet, Louisiana parish was warm.', 'He is a friend to all.',
  'A strange but warm homily.', 'He is handy around the parish.', 'Seal Beach was welcoming.',
  'Heron Lake parish.', 'Shared pastor, clear homily.', 'Shared Associate Pastor',
  'Veterans Affairs chaplain, kind.', 'DEPARTMENT OF VETERANS AFFAIRS HOSPITALS AND CHAPLAINS',
  'I find him kind and clear.', 'None of the hymns dragged.', 'Tips for parking were helpful.',
  'A moment of silence was lovely.', 'Hands folded, reverent Mass.', 'Treats after Mass.',
  'He treats everyone kindly.', 'Dunk tank at the festival.', 'Shed behind the parish hall.',
  'Addition to the parish hall.', 'Brie at the reception.', 'He cries during the Passion.',
  'Moles in the garden.', 'Sets of hymnals.', 'Retraining for lectors.', 'Heroine of the faith.',
  'Closest parish to us.', 'Clover in the garden.', 'Crash on the way here, we still made Mass.',
  'Brooks family welcomed us.', 'Found a seat easily.', 'Sick leave, please pray for him.',
  'He was sick last week.', 'Absent on Sick Leave', 'Our Lady Health of the Sick',
  'Stoles and vestments were beautiful.', 'A corporation sole.', 'Crepe myrtle in the garden.',
  'Sandalwood incense.', 'He complains about parking, kindly.', 'Grind of daily life, he preached.',
  'Coke at the picnic.', 'Book club after Mass.', 'Contact the parish office for times.',
  'Close to the school, easy walk.', 'Sextus was a pope, he explained.',
  // Article split and initial join were separate root causes.
  'Father Arun was warm.', 'Lakra, Arun', 'de Anda, James R.', 'Father Devin T. was kind.',
  'Burns, Devin T.', 'Metha, Ronald W.', 'Moster, James E.', 'Bader, Raed',
  'St. Francis Choe Chapel', 'Jesuit Community at SLUH', 'Stoley, Lawrence J.', 'Bries, Marvin J.',
  // Towns that are exact severe words, and the Social Security office.
  'Hawk Run', 'Birch Run', 'Bull Run parish was warm.', 'Thief River Falls parish was warm.',
  'French Settlement parish was warm.', 'White Settlement parish was warm.',
  'Clergy Social Security office.', 'Bonners Ferry parish was warm.',
  'Monsignor Bonner High School Mass was lovely.',
]) clean(t);

// Structured labels: an ambiguous topic word is not a claim, so real
// chaplaincies, towns and surnames publish as fields even though the
// same words in a review body still wait for the owner.
for (const f of [
  { city: 'Groom' }, { parish: 'Folsom State Prison' }, { parish: 'Westchester County Jail' },
  { parish: 'Memorial Sloan Kettering Cancer Center' }, { parish: 'Police Chaplains' },
  { parish: 'St. Camillus Health & Rehab Center' }, { parish: 'Prison Apostolate' },
  { parish: 'Powledge Unit, Texas Department of Criminal Justice' },
  { name: 'Lynch, Michael J.' }, { name: 'Punch, Nicholas W.' }, { name: 'Crook, David G.' },
  { city: 'Thief River Falls' }, { city: 'French Settlement' }, { city: 'Hawk Run' },
  { city: 'Violet' }, { city: 'Cook' }, { city: 'Bonners Ferry' },
  { name: 'Cook, John Joseph Mary' }, { name: 'Nunez, Pedro Enrique Amezcua' },
  { name: 'Gutierrez de Anda, Victor' }, { parish: 'Clergy Social Security' },
]) ok(!priestFieldProblem(f), `label field clean: ${JSON.stringify(f)}`);
held('Folsom State Prison'); held('Groom'); held('Lynch');

// No laundering hole: a place or known word beside a claim clears
// nothing. The guard stops a rewrite; it never removes a signal.
for (const t of [
  'He abused children in San Pedro.', 'San Pedro. He abused children.',
  'Lovely San Pedro parish, but he touches kids.', 'He is a pedo in San Pedro.',
  'A pedophile in San Pedro.', 'Father Pedro abused children.',
  'A quiet settlement and an NDA.', 'A settlement in French Settlement and an NDA.',
  'The thief in Thief River Falls stole the collection.', 'They bought silence.',
  'A sick man, stay away.', 'Wandering hands around altar boys.',
  'He is a groomer in Groom.', 'He grooms students.', 'He went to jail for it.',
  'He punched a parishioner.', 'He is a crook.', 'He is violent.', 'He is a fiend.',
  'He strangled a parishioner.', 'He is handsy.', 'He is a sicko.',
  'He stole the collection.', 'He was drunk at Mass.', 'An affair with a parishioner.',
  'Files were shredded.', 'He is a nonce.', 'Tipsy at Mass.',
  'He threatened parishioners.', 'He is a monster.', 'He is on meth.',
  'He sexts teens.', 'He raped a woman.', 'He choked a parishioner.',
  'Slush fund for trips.', 'He is a deviant.', 'An NDA and hush money.',
  'He was laicized.', 'Faculties suspended after complaints.', 'Hang him.',
  'His social security number is 123-45-6789.', 'Social security is 123456789.',
  'Parents, run.', 'Run.', 'Do not walk, run.', 'Run from him.',
]) blocked(t);
for (const t of ['Prison is where he belongs.', 'He is a heroin addict.',
  'Bribes from contractors.', 'A threat to children.']) held(t);
ok(screenReview('Lovely Mass in San Pedro.', 'he abused children').blocked, 'place in body does not clear context claim');
ok(screenReview('He abused', 'children in San Pedro').blocked, 'split claim with place still blocked');

// Pedo / pedophile variants and evasions, and non-word typos generally:
// the dictionary guard must not weaken typo repair itself.
for (const t of [
  'He is a pedo.', 'pedos', 'He is a pedoo.', 'He is a predo.', 'He is a pedophyle.',
  'He is a pedofile.', 'He is a pedaphile.', 'He is a paedophile.', 'He is a p*dophile.',
  'He is a pedophi|e.', 'P E D O P H I L E around kids.', 'He is a p r e d a t o r around children.',
  'He abusd children.', 'He absed children.', 'He abbused children.', 'He absued children.',
  'He drnk at Mass again.', 'A total crep around kids.', 'He molsted kids.',
  'Under investigaton.', 'A predetor around kids.', 'He embezelled the funds.',
  'He ab used children.', 'He abusedchildren.', 'Hushmoney was involved.', 'Stayawayfromhim.',
]) blocked(t);

// Spanish severe: approvable non-English hold by design, never an
// auto-approval and never an unapprovable foreign code; a claim
// itself written in English is still blocked.
for (const t of ['Es un pedófilo en San Pedro.', 'Abusó de niños en San Pedro.',
  'Robó el dinero de la colecta en San Pedro.']) {
  const r = screenBody(t);
  ok(r.outcome === 'hold' && !r.blocked && r.signalCodes.includes('non_english_review'),
    `Spanish severe held for owner: ${t} -> ${JSON.stringify(r)}`);
}
blocked('Cuidado con este padre en San Pedro. He abused children.');
blocked('No confíen en él, he stole the collection money in San Pedro.');

// Fields still refuse claims, strong discipline labels, and hard data.
for (const f of [
  { parish: 'Laicized' }, { parish: 'Faculties Suspended' },
  { name: 'Smith, John he abused children' }, { parish: 'He abused children in San Pedro' },
  { city: 'San Pedro he is a pedophile' }, { parish: 'Predator parish call 555-123-4567' },
  { city: 'evil.com' }, { parish: 'A quiet settlement and an NDA' },
  { name: 'Smith pedophile' }, { name: 'Smith, John predator' }, { name: 'Smith laicized' },
]) ok(!!priestFieldProblem(f), `field refused: ${JSON.stringify(f)}`);

console.log(`test-san-pedro-screening: ${n} checks passed`);
