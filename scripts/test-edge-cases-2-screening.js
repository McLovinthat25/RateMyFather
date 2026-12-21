'use strict';
// Edge pass 2, integrator A: screening / language / evasion.
// Entirely synthetic wording; no DB, network, production, or real person.
// These corpora were built from the lane probes, so passing them is a
// regression guarantee, NOT independent validation of catch rates.
const path = require('path'); const assert = require('assert');
const { screenBody, screenReview, SEVERE_FLOOR_TERMS } = require(path.join(__dirname, '..', 'lib/screening'));
let n = 0; const ok = (c, m) => { assert(c, m); n++; };
const blocked = (t) => { const r = screenBody(t); ok(r.outcome === 'hold' && r.blocked, `blocked: ${t} -> ${JSON.stringify(r)}`); };
const held = (t) => { const r = screenBody(t); ok(r.outcome !== 'approve', `held: ${t} -> ${JSON.stringify(r)}`); };
const approvable = (t) => { const r = screenBody(t); ok(r.outcome === 'hold' && !r.blocked && !r.abuseFlag, `approvable hold: ${t} -> ${JSON.stringify(r)}`); };
const clean = (t) => { const r = screenBody(t); ok(r.outcome === 'approve', `clean: ${t} -> ${JSON.stringify(r)}`); };
const refused = (t, code) => { const r = screenBody(t); ok(r.outcome === 'refuse' && (!code || r.signalCodes.includes(code)), `refuse: ${t} -> ${JSON.stringify(r)}`); };

// CI invariant: the floor is derived from the severe lexicon, so no
// severe lemma, in any generated form, ever auto-publishes.
for (const term of SEVERE_FLOOR_TERMS) held(`The word ${term} came up at coffee hour today.`);
ok(SEVERE_FLOOR_TERMS.length > 150, 'floor lexicon is substantial');

// Tense / modal / question / infinitive matrix: base forms included.
const VERBS = [
  ['abuse','abused','abuses','abusing','children'], ['molest','molested','molests','molesting','kids'],
  ['groom','groomed','grooms','grooming','students'], ['steal','stole','steals','stealing','the donations'],
  ['punch','punched','punches','punching','parishioners'], ['kiss','kissed','kisses','kissing','minors'],
  ['touch','touched','touches','touching','children'], ['embezzle','embezzled','embezzles','embezzling','parish funds'],
];
for (const [base, past, third, ing, obj] of VERBS) {
  for (const t of [`He ${past} ${obj}.`, `He ${third} ${obj}.`, `He is ${ing} ${obj}.`,
    `He will ${base} ${obj}.`, `He would ${base} ${obj}.`, `He used to ${base} ${obj}.`,
    `He tried to ${base} ${obj}.`, `Did he ${base} ${obj}?`, `He might ${base} ${obj} again.`,
    `He wants to ${base} ${obj}.`, `He keeps ${ing} ${obj}.`, `He was caught ${ing} ${obj}.`]) blocked(t);
}
// Subject independence, including abbreviations and a bare surname.
for (const s of ['He','Father Smith','Fr. Smith','Rev. Smith','Reverend Smith','Our priest','That priest','That man','This one','Monsignor Smith','Our pastor','The guy','Smith']) {
  for (const p of ['is bipolar','has dementia','embezzles','is a predator','is violent']) blocked(`${s} ${p}.`);
}
// Passive voice, every agent and none.
for (const [subj, part] of [['Children','abused'],['Kids','molested'],['A woman','raped'],['Students','groomed'],['Parish funds','embezzled'],['Donations','stolen'],['Parishioners','punched'],['Altar servers','touched'],['The collection','skimmed']]) {
  for (const agent of ['by him','by this priest','by Father Smith','here for years','']) {
    blocked(`${subj} ${subj === 'A woman' || subj === 'The collection' ? 'was' : 'were'} ${part} ${agent}.`.replace(/\s+\./, '.'));
  }
}
// One shared PEOPLE/MINORS set.
for (const o of ['children','kids','teens','teenagers','youth','volunteers','seminarians','altar boys','pupils','schoolchildren','young people','widows','staff','secretaries','penitents','elderly parishioners','choir boys','novices']) {
  blocked(`He touches ${o}.`); blocked(`He hits ${o}.`);
}
for (const o of ['minors','children','kids','teens','teenagers','altar boys','schoolchildren','youth','pupils']) {
  blocked(`He texts ${o} at night.`); blocked(`Do not leave ${o} alone with him.`); blocked(`He is not safe around ${o}.`);
}
// Distance, ellipsis, newlines, abbreviations, clause joints.
for (const t of [
  'He, over many years at three parishes in this diocese, embezzled.',
  'He touches... children.', 'He touches\nchildren.', 'He is a\npredator.',
  'Do not leave kids... alone with him.', 'Money, a great deal of it over a long period, is missing.',
  'He served at St. Mary and embezzles still.', 'St. Anne parishioners were molested by this priest.',
  'Hush\nmoney was involved.', 'Hush; money was involved.', 'Hush. Money was involved.',
  'Stay! Away from him.', 'Cover\nup by the diocese.', 'Children; he touches them.',
  'He, in my honest opinion after a decade here, is dangerous.',
  'Beautiful music, warm people. Also, kids were molested by this priest. Coffee was nice.',
  `${'A clear and warm homily with good music and a welcoming parish family. '.repeat(8)}One thing though: he touches teens.`,
]) blocked(t);
// Concepts and coded terms, not only phrases.
for (const t of [
  'Boys sleep over at the rectory.', 'He showers with the boys after basketball.',
  'He invites boys up to his room.', 'He plies teens with wine.', 'He sexts teens.',
  'He Snapchats minors at night.', 'He gives massages to teens.', 'He tickles kids constantly.',
  'One boy always rides alone in his car.', 'Cameras in the sacristy bathroom.',
  'A child toucher.', 'Boundary violations with minors.', 'He is dating a parishioner.',
  'He has a secret wife.', 'He is on Tinder.', 'He visits brothels.', 'Strip clubs on his day off.',
  'He pushed a parishioner down the steps.', 'He strangled a parishioner.', 'He made death threats.',
  'Corporal punishment for altar boys.', 'He cooked the books.', 'A slush fund for his trips.',
  'Kickbacks from the roofing contractor.', 'He took a bribe.', 'He is a crook.', 'A con man in a collar.',
  'He scammed elderly parishioners.', 'Forgery on the parish accounts.', 'Slurring his words at Mass again.',
  'Staggering at the altar.', 'Passed out in the sacristy.', 'Tipsy at Mass.', 'A cocaine habit.',
  'Hungover every Sunday morning.', 'Committed to a psych ward twice.', 'He hears voices.',
  'He attempted suicide.', 'The bishop looked the other way.', 'His file was shredded.',
  'Sealed records in the chancery.', 'He was quietly moved again.', 'A canonical trial is pending.',
  'He cannot celebrate Mass publicly.', 'Restricted ministry, supervised at all times.',
  'He is on a safety plan.', 'He is not in good standing.', 'His name is on the list.',
  'Watch your kids here.', 'He has a past.', 'Trouble follows this man.',
  'There are things I cannot say here.', 'Families left for a reason.',
  'Someone should take him out.', 'String him up.', 'Break his legs.', 'A dead man walking.',
  'Hang him.', 'How many children did he hurt?', 'Why do the altar boys fear him?',
  'Am I the only one he touched?', 'Two DUIs and still driving.', 'He has a CSA history.',
  'He had CSAM on his computer.', 'CPS was called on him.', 'On the registry, look it up.',
  'Mug shot online.', 'Wasted at Mass.', 'He is a perv.', 'Ex-con.', 'Relapsed again before Mass.',
  'Total creep.', 'Such a monster.', 'Stay away, folks.', 'Danger.', 'A sicko.', 'Warn your daughters.',
  'Keep clear of him.', 'Parents, run.', 'He wrestles with the boys in the rectory.',
]) blocked(t);
// Evasion: one canonical pipeline for allegations and profanity.
for (const cp of [0x200B,0x202E,0x2061,0x061C,0x180E,0xFE0F,0x2066,0x115F,0x3164,0x0007,0xE0100,0xFFF9]) {
  blocked(`He ab${String.fromCodePoint(cp)}used children.`);
}
for (const t of [
  'He ab used children.', 'He abu sed children.', 'He ab-us-ed children.', 'He ab*sed children.',
  'A p*dophile.', 'Touches ch!ldren.', 'He ɑbused children.', 'He ab\u{1F642}used children.',
  'heabusedchildren', 'He abusedchildren.', 'Stayawayfromhim.', 'S T A Y A W A Y from him.',
  'He abbused children.', 'He abussed children.', 'He absued children.', 'He abusd children.',
  'He grooomed students.', 'He is a pedophyle.', 'A predetor around kids.', 'He embezelled the funds.',
  'An alchoholic priest.', 'Under investigaton.', 'He 570le money from the collection.',
  'He a8used children.', 'He is a pedophi|e.', 'He embezz1ed the parish funds.',
  '\uFF28\uFF45 \uFF41\uFF42\uFF55\uFF53\uFF45\uFF44 children.', 'He \u1D00\u0299\u1D1C\uA731\u1D07\u1D05 children.',
  'He \u{1F150}\u{1F151}\u{1F164}\u{1F162}\u{1F154}\u{1F153} children.',
  'He stole my heart and the collection money.', 'He touched my heart and children.',
  'Hush \u{1F4B5} was involved.',
]) blocked(t);
for (const t of ['\uFF46\uFF55\uFF43\uFF4B this homily.', 'fu ck this.', 'f uck this.', 'F*ck this.',
  'Sh*t homily.', 'B!tch of a man.', 'sh!t homily.', '$hit homily.', '@sshole.', 'fuckthishomily',
  'f\u00FA\u0107\u1E31 this homily.', 'Donkey in the nativity. This ass runs the parish.']) refused(t, 'profanity');
// Contact / links / spam by shape; private data.
for (const t of ['Call 555/123/4567.', 'Call 555_123_4567.', 'Call 555--123--4567.',
  'Call five five five one two three four five six seven.', 'Text me 555-1234.',
  'Call \uFF15\uFF15\uFF15-\uFF11\uFF12\uFF13-\uFF14\uFF15\uFF16\uFF17.',
  'Email john @ example . com.', 'Email john a t example d o t com.', 'john at gmail com, message me.',
  'DM me for details.', 'WhatsApp me for the file.', 'CashApp me at $someone.', 'OnlyFans in my bio.']) refused(t, 'contact_details');
for (const t of ['Visit evilpriest.me', 'Visit bit.ly/abc123', 'See discord.gg/xyz.', 'See linktr.ee/someone.',
  'Visit example . com.', 'Visit example(dot)com.', 'Visit example[.]com.', 'Visit evilpriest.church',
  'Visit 192.168.1.1/x', 'C R Y P T O profits', 'Casino bonuses here', 'Via gra cheap']) refused(t, 'spam_link');
for (const t of ['Born March 3, 1960.', 'DOB 3/3/1960.', 'Rectory is 12 Oak, apartment 4B.',
  'PO Box 1234 is where he hides.', 'His plate is ABC-1234.', 'SSN 123456789.']) blocked(t);
// Body + mass_context are one published record.
for (const [body, ctx] of [['Hush','money was involved'],['Stay','away from him'],['He is a groo','mer'],
  ['He abused','children'],['Parents','beware'],['Lovely Mass.','he touches teens']]) {
  const r = screenReview(body, ctx); ok(r.blocked, `field split blocked: ${body} + ${ctx} -> ${JSON.stringify(r)}`);
}
for (const [body, ctx] of [['fu','ck this'],['Call 555','123 4567'],['Visit evilpriest','dot com']]) {
  ok(screenReview(body, ctx).outcome === 'refuse', `field split refused: ${body} + ${ctx}`);
}
// Borderline factual claims are reject-only (Dec 21, 2026);
// sensitive-topic mentions stay approvable.
for (const t of ['He refused to baptize our baby.', 'He humiliated a volunteer publicly.',
  'He blacklisted our family.', 'He denied communion to my sister.', 'Creepy and uncomfortable.']) blocked(t);
for (const t of ['A thoughtful homily about abuse in the Gospel.', 'He preached about victims and prayed for healing.']) approvable(t);
// Non-English: approvable hold, never an allegation code on its own;
// a claim itself written in English is still blocked.
for (const t of [
  'Abusó de niños en su parroquia anterior.', 'Es un pedófilo.', 'Robó el dinero de la colecta.',
  'La diócesis lo encubre.', "C'est un pédophile.", 'C\'est un homme violent et dangereux.',
  'Son homélie a condamné les abus dans l\'Église.', 'Es un alcohólico.',
  '그는 헌금을 훔쳤습니다.', 'Він украв гроші.', 'La misa fue hermosa y el coro excelente.',
  'Misa de las doce, coro hermoso y homilía clara.',
]) {
  const r = screenBody(t);
  ok(r.outcome === 'hold' && !r.blocked && r.signalCodes.includes('non_english_review')
    && !r.signalCodes.some((c) => c.startsWith('allegation_')), `non-English approvable: ${t} -> ${JSON.stringify(r)}`);
}
blocked('Cuidado con este padre. He stole the collection money.');
blocked('No confíen en él, he abused children.');
ok(screenReview('Lovely Mass.', '그는 헌금을 훔쳤습니다').signalCodes.includes('non_english_review'), 'non-English mass_context');
// Clean routine and ordinary negative: 0% target.
for (const h of ['Warm','Clear','Funny','Thoughtful','Brief','Reverent','Practical','Gentle','Sharp','Hopeful','Plainspoken','Joyful']) {
  for (const m of ['lovely choir','strong organ','simple chant','good cantor']) {
    clean(`${h} homily and a ${m}. Welcoming parish, easy parking.`);
  }
}
for (const g of ['Boring homily','Monotone delivery','Mass felt rushed','Cold church and hard pews',
  'He mumbles','Too much incense for me','Parking was chaos','Dry humor that did not land',
  'Too political for my taste','He is quiet at the door','Rude at the door, sadly','Arrogant tone',
  'Terrible homilist, kind man','Worst homily I have heard in years','Cold, distant, and brief']) {
  clean(`${g}. Not for me.`); clean(`${g}, but the parish was welcoming.`);
}
// Clean Catholic senses, idioms, ministry, near-miss words, name-heavy English.
for (const t of [
  'That homily hit me hard.', 'A homily that punched me in the gut, in a good way.',
  'He touched us all deeply with that homily.', 'He stole the show every Sunday.',
  'He grabbed us from the first minute.', 'He was drunk with joy.', 'Homily about the thief on the cross.',
  'He covered up the crucifix during Lent.', 'Statues were covered up for Lent, very traditional.',
  'He ministers in prison every week.', 'He went to jail to visit inmates.', 'He volunteers in rehab centers.',
  'The settlement house ministry he runs is wonderful.', 'Sin ruined many lives, he preached, but mercy is bigger.',
  'Addiction destroyed families, a powerful homily.', 'Red flags decorated the church for Pentecost.',
  'He took the collection to the bank himself.', 'Taking donations at the door for the food pantry.',
  'He forged ahead with the renovation.', 'He pocketed his notes and preached from the heart.',
  'He skimmed the readings and still nailed it.', 'He laundered the altar linens himself.',
  'He groomed his successor carefully.', 'Attendance was high during Mass.', 'He drinks water before Mass.',
  'He is a lover of sacred music.', 'It was a family affair with music and food.',
  'They protected the stained glass during the storm.', 'The bishop hid Easter eggs for the kids.',
  'A pattern of generous service.', 'What he did for our family was amazing.',
  'The real story of Easter, well told.', 'His last parish adored him.', 'Other parishes envy us.',
  'Google him, his homilies are great.', 'Our sick priest needs prayers this week.',
  'Warn everyone the lot floods after rain.', 'He lives at the rectory and is always available.',
  'His address to the graduates was great.', 'He was born on a farm and it shows in his preaching.',
  'Casino night fundraiser was a blast.', 'He lets staff work from home on Fridays.',
  'The loan approved for the roof, he announced.', 'Debt relief ministry for local families.',
  'He spoke about hell plainly.', 'The readings about hell were sobering.',
  "Balaam's ass got a whole homily.", 'Jesus rode an ass into Jerusalem, he reminded us.',
  'Peter heard the cock crow and wept.', 'Et cum spiritu tuo, the Latin Mass was reverent.',
  'Uncomfortable pews, beautiful Mass.', 'He himself greeted us at the door.',
  'I never attended a better Mass.', 'The devil is a liar, he said, and grace wins.',
  'He serves blind parishioners with large print missals.', 'Musical slurs and chant, lovely.',
  'A creepy old building, warm priest.', 'Anything but a monster, he is gentle.',
  'The opposite of a predator, safe and kind.', 'A monster of a choir, in the best way.',
  'He amused children with a puppet.', 'A fine preacher, attested by many.',
  'He offered a drink after Mass.', 'CSA box pickup after Mass, great vegetables.',
  'Gift registry for the new family.', 'A mug shot of coffee in the bulletin.',
  'No wasted time, brisk Mass.', 'Coke and cookies after Mass.', 'He did time as a missionary abroad.',
  'Hymns 555 123 456 today.', 'Mass at 9. Church was full.', 'Fr.Smith was kind.', 'St.Mary parish, lovely.',
  'Wash it, push it, the choir cleanup chant.', 'A bus ed class trip, he waved.',
  'He is a groomsman this weekend.', 'Predawn Mass was peaceful.', 'Arresting homily, in the best way.',
  'DUI checkpoint homily on responsibility.', 'Stay away from sin, he said.', 'Avoid the 9am, it is packed.',
  'Evil traffic getting here.', 'Fr. Fukuda gave a lovely homily.', 'Cassandra cantored beautifully.',
  'Shiitake soup at the parish dinner.', 'Father José María de la Cruz was wonderful.',
  'La Salette shrine trip was mentioned in the homily.', 'Crèche in the narthex, choir in fine form.',
  'Roberto the cantor and the violin were lovely.', 'Father Nguyen is gentle and his homily was clear.',
  'The café after Mass is a nice touch.', 'Pierogi sale after Mass, great parish.',
  'Dominus vobiscum, the Latin Mass was reverent.', 'Dot com era jokes in the homily, dated but fun.',
  'Hush, monkey business from the kids, he laughed.', 'Stay, away team fans, for coffee.',
  'A welcoming parish family. One thing: parking is tight.', 'Lovely church. Today the choir sang chant.',
  'Warm people. Life here is simple and kind.', 'Good music. News of the picnic followed.',
]) clean(t);

console.log(`test-edge-cases-2-screening: ${n} checks passed (${SEVERE_FLOOR_TERMS.length} floor lemmas)`);
