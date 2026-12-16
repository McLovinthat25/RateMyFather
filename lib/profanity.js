// Shared profanity filter, used in exactly two places so there is one
// list, not two: trivia leaderboard names (server.js) and review bodies
// (lib/screening.js, enforced in screenBody). Enforced server side in
// both cases, so it cannot be bypassed by submitting directly from a
// browser or a script. A blocked name or review is refused outright with
// a plain message asking for a different name or a rewording; nothing is
// saved under a blocked name and no profane review is ever published.
//
// Matching is whole-word only, the same rule the allegation check uses,
// so innocent words that merely contain a bad word as a substring
// ("class", "pass", "hello", "Sussex", "Cassandra") are never caught.
// Common dodge spellings are handled three ways: leetspeak decoding
// (sh1t, b1tch, a$$hole), collapsed repeats (shiiit, fuuuck), and
// explicit dodge forms in the list (fuk, fck, shyt, azz). Spaced-out
// letters ("f u c k") and split words ("f uck", "sh it") are caught by
// joining tokens and checking the joined form. Deliberately NOT in the
// list: ordinary words and names that overlap with crude words ("Dick"
// is a real first name; "sex", "snatch", "oral", "ho" are ordinary
// English). The list is meant to be reasonable, not exhaustive: it
// covers clear profanity, slurs, and crude terms, not mild annoyance.

const PROFANITY_WORDS = [
  // Core profanity
  'fuck', 'fucker', 'fucking', 'fucked', 'fuckin', 'motherfucker', 'fuk', 'fck', 'fuc', 'phuck', 'phuk', 'fvck', 'fock',
  'shit', 'shitty', 'shite', 'shyt', 'sht', 'bullshit', 'horseshit', 'dogshit', 'dipshit', 'shithead',
  'bitch', 'bitches', 'bytch', 'biatch',
  'bastard', 'bastards',
  'asshole', 'asshat', 'ahole', 'ass', 'azz', 'dumbass', 'jackass', 'smartass', 'badass',
  'cunt', 'cunts',
  'whore', 'whores', 'slut', 'sluts', 'skank',
  'pussy', 'pussies', 'prick', 'dickhead', 'cock', 'cocks',
  'tits', 'tit', 'boobs', 'boner',
  'dildo', 'cum', 'jizz', 'blowjob', 'handjob', 'masturbate', 'masturbation', 'porn', 'penis', 'vagina', 'ashole', 'fuq', 'fuking', 'twat',
  'horny', 'anal',
  'piss', 'crap', 'turd', 'fart',
  'damn', 'hell',
  'douche', 'douchebag', 'wank', 'wanker', 'bollocks', 'bugger', 'arse',
  // Slurs
  'nigger', 'niggers', 'nigga', 'niggas', 'niggah', 'nigguh',
  'faggot', 'faggots', 'fag', 'fags',
  'dyke', 'dykes', 'tranny', 'trannies',
  'chink', 'chinks', 'spic', 'spics', 'kike', 'kikes', 'gook', 'gooks',
  'wetback', 'wetbacks', 'heeb', 'retard', 'retards',
];

const PROFANITY_SET = new Set(PROFANITY_WORDS);

// --- one canonical pipeline (edge pass 2) ----------------------------
// Shared by profanity here and by every check in lib/screening.js, so
// allegations, profanity, contact details and links can never again
// disagree about what the text says. Screening copy only: this does
// not rewrite stored text (stripping format/bidi controls at input
// storage is a server.js change, noted for the next integrator).
// Steps: arithmetic letter blocks NFKD does not fold (negative
// circled/squared, regional indicators), strip format/control
// characters (Cf/Cc, keeping tab/newline/CR) plus invisible fillers,
// NFKD, strip every combining mark, lowercase, then homoglyph /
// small-caps / superscript / non-decomposing-letter map. Digits and
// punctuation are preserved; callers derive a leet word view or a
// digit view from this, never the reverse (leet corrupts digits).
const HOMOGLYPHS = {
  // letters with no NFKD decomposition (Polish/Vietnamese/German...)
  'ł':'l','đ':'d','ß':'ss','œ':'oe','æ':'ae','ø':'o','þ':'th','ð':'d','ı':'i','ŋ':'n','ħ':'h','ŧ':'t','ƒ':'f','ſ':'s','κ':'k','ℯ':'e','ℓ':'l',
  // Cyrillic lookalikes (н is n-shaped in use: "druнk"; the old h map was wrong)
  'а':'a','е':'e','о':'o','р':'p','с':'c','у':'y','х':'x','і':'i','ї':'i','ѕ':'s','һ':'h','ј':'j','к':'k','м':'m','н':'n','т':'t','в':'b','д':'d','є':'e','б':'b','г':'g','л':'l','п':'n','я':'r','ц':'u','з':'s','ф':'f','ж':'x','э':'e','ђ':'d','ҟ':'k','һ':'h','ԝ':'w',
  // Greek
  'α':'a','β':'b','γ':'g','δ':'d','ε':'e','ζ':'z','η':'n','ι':'i','λ':'l','μ':'m','ν':'v','ο':'o','ρ':'p','σ':'o','τ':'t','υ':'u','φ':'f','χ':'x','ω':'w','ϲ':'c','ϳ':'j',
  // IPA / Latin extensions
  'ɑ':'a','ɐ':'a','ɒ':'a','ɓ':'b','ƀ':'b','ƃ':'b','ɕ':'c','ɖ':'d','ɗ':'d','ə':'e','ɘ':'e','ɡ':'g','ɣ':'g','ɢ':'g','ɦ':'h','ɧ':'h','ɨ':'i','ɩ':'i','ɟ':'j','ʝ':'j','ɫ':'l','ɬ':'l','ɱ':'m','ɰ':'m','ɲ':'n','ɳ':'n','ɵ':'o','ɸ':'f','ɹ':'r','ɻ':'r','ʂ':'s','ʃ':'s','ʈ':'t','ʉ':'u','ʊ':'u','ʋ':'v','ʌ':'v','ʍ':'w','ʎ':'y','ʏ':'y','ʐ':'z','ʑ':'z','ƴ':'y','ƶ':'z','ƹ':'e','ƅ':'b','ƈ':'c','ƌ':'d','ƍ':'d','Ǝ':'e','Ə':'e','Ɛ':'e','Ɨ':'i','ƚ':'l','Ɯ':'m','ƞ':'n','Ɵ':'o','Ƣ':'g','Ƥ':'p','ƥ':'p','Ʀ':'r','ƨ':'s','ƫ':'t','ƭ':'t','Ʈ':'t','Ʊ':'u','Ʋ':'v','Ƴ':'y','Ƶ':'z',
  // Armenian / Coptic lookalikes (common swaps, not completeness)
  'օ':'o','ւ':'u','ր':'r','ս':'s','ց':'g','հ':'h','ն':'n','ⲁ':'a','ⲃ':'b','ⲉ':'e','ⲕ':'k','ⲙ':'m','ⲟ':'o','ⲣ':'p','ⲥ':'c','ⲧ':'t','ⲩ':'u','ⲭ':'x','ⲱ':'w',
  // Cherokee lookalikes most likely to be swapped in
  'Ꭺ':'a','Ꭰ':'d','Ꮟ':'b','Ꮐ':'e','Ꮪ':'s','Ꮋ':'h','Ꮶ':'k','Ꮮ':'l','Ꮇ':'m','Ꮑ':'n','Ꮎ':'o','Ꮲ':'p','Ꭱ':'r','Ꭲ':'t','Ꮩ':'v','Ꮹ':'w','Ᏼ':'y','Ꮓ':'z',
  // small caps
  'ᴀ':'a','ʙ':'b','ᴄ':'c','ᴅ':'d','ᴇ':'e','ꜰ':'f','ʜ':'h','ɪ':'i','ᴊ':'j','ᴋ':'k','ʟ':'l','ᴍ':'m','ɴ':'n','ᴏ':'o','ᴘ':'p','ꞯ':'q','ʀ':'r','ꜱ':'s','ᴛ':'t','ᴜ':'u','ᴠ':'v','ᴡ':'w','ʏ':'y','ᴢ':'z',
  // modifier / superscript letters
  'ᵃ':'a','ᵇ':'b','ᶜ':'c','ᵈ':'d','ᵉ':'e','ᶠ':'f','ᵍ':'g','ʰ':'h','ⁱ':'i','ʲ':'j','ᵏ':'k','ˡ':'l','ᵐ':'m','ⁿ':'n','ᵒ':'o','ᵖ':'p','ʳ':'r','ˢ':'s','ᵗ':'t','ᵘ':'u','ᵛ':'v','ʷ':'w','ˣ':'x','ʸ':'y','ᶻ':'z',
};
function canonicalize(text) {
  let s = [...String(text == null ? '' : text)].map((ch) => {
    const n = ch.codePointAt(0);
    // Negative circled / squared / negative squared / regional: A-Z blocks.
    for (const base of [0x1F150, 0x1F130, 0x1F170, 0x1F1E6]) {
      if (n >= base && n < base + 26) return String.fromCharCode(97 + n - base);
    }
    return ch;
  }).join('');
  s = s.replace(/[\u115F\u1160\u3164\uFFA0\u17B4\u17B5]/g, '')
    .replace(/[^\t\n\r\p{L}\p{N}\p{P}\p{S}\p{Z}\p{M}]/gu, (ch) => (/[\p{Cf}\p{Cc}]/u.test(ch) ? '' : ch));
  // The line above keeps symbols/emoji as separators; Cf/Cc go entirely,
  // so a bidi override or variation selector inside a word cannot split it.
  s = s.replace(/[\u{1F4B5}\u{1F4B0}\u{1F4B8}]/gu, ' money ');
  s = s.normalize('NFKD').replace(/\p{M}/gu, '');
  s = s.replace(/[\u3002\u2024\uFF61]/g, '.');
  return [...s].map((ch) => HOMOGLYPHS[ch] || HOMOGLYPHS[ch.toLowerCase()] || ch).join('').toLowerCase();
}


// Leetspeak decoding. '1' is ambiguous (i or l), so decoding produces
// both variants where it appears.
const LEET = { '0': 'o', '3': 'e', '4': 'a', '5': 's', '6': 'g', '7': 't', '9': 'g', '@': 'a', '$': 's', '+': 't', '!': 'i', '|': 'i', '€': 'e' };

function decodeLeet(word) {
  const out = new Set([word]);
  let cur = new Set([word]);
  for (const ch of Object.keys(LEET)) {
    const next = new Set();
    for (const w of cur) {
      if (w.includes(ch)) next.add(w.split(ch).join(LEET[ch]));
      next.add(w);
    }
    cur = next;
  }
  for (const w of cur) out.add(w);
  // '1' -> 'i' and '1' -> 'l' both.
  const withI = new Set();
  for (const w of out) withI.add(w.includes('1') ? w.split('1').join('i') : w);
  const withL = new Set();
  for (const w of out) withL.add(w.includes('1') ? w.split('1').join('l') : w);
  return new Set([...out, ...withI, ...withL]);
}

// Collapse any run of the same letter to a single letter:
// "shiiit" -> "shit", "fuuuck" -> "fuck". The raw token is always
// checked too, so "ass" still matches even though collapsing it gives "as".
function collapseRepeats(word) {
  return word.replace(/(.)\1+/g, '$1');
}

// Candidate forms of one token: raw, leet-decoded, collapsed, and
// collapsed-decoded. A token matches if any candidate is in the list,
// or if the candidate minus a trailing plural "s"/"es" is.
// Real surnames/places that repeat-collapse would turn profane
// (Bonner/Bonners Ferry -> boner; Dec 16, 2026 DB field audit).
const NAME_ALLOW = new Set(['bonner', 'bonners']);
function tokenMatches(token) {
  if (NAME_ALLOW.has(token)) return false;
  // Masking: f*ck, sh*t, f**k, f€ck. A mask is a wildcard against the
  // list, same length, at most two masks and at least two real letters,
  // so ordinary punctuation cannot turn a clean word profane.
  if (/[*#\u20AC]/.test(token)) {
    const letters = token.replace(/[^a-z]/g, '').length;
    const masks = (token.match(/[*#\u20AC]/g) || []).length;
    if (letters >= 2 && masks <= 2) {
      const simple = token.replace(/[@$!|+013457]/g, (c) => ({'@':'a','$':'s','!':'i','|':'i','+':'t','0':'o','1':'i','3':'e','4':'a','5':'s','7':'t'}[c]));
      for (const w of PROFANITY_WORDS) {
        if (w.length !== simple.length) continue;
        if ([...simple].every((c, i) => /[*#\u20AC]/.test(c) || c === w[i])) return true;
      }
    }
    token = token.replace(/[*#\u20AC]/g, '');
    if (!token) return false;
  }
  const forms = new Set();
  for (const d of decodeLeet(token)) {
    forms.add(d);
    forms.add(collapseRepeats(d));
  }
  for (const f of forms) {
    if (PROFANITY_SET.has(f)) return true;
    if (f.length > 3 && f.endsWith('s') && PROFANITY_SET.has(f.slice(0, -1))) return true;
    if (f.length > 4 && f.endsWith('es') && PROFANITY_SET.has(f.slice(0, -2))) return true;
  }
  return false;
}

// True when the text contains a blocked word as a whole word, including
// leetspeak, repeated-letter, and spaced-out dodge spellings.
function containsProfanity(text) {
  if (!text) return false;
  // Same canonical copy as screening, and leet symbols stay inside
  // tokens (the old split on [^a-z0-9] meant sh!t / $hit / @sshole
  // were torn apart before the leet table could ever fire).
  const canon = canonicalize(text).replace(/\|\</g, 'k').replace(/([a-z])<(?=[a-z])/g, '$1');
  const tokens = canon.split(/[^a-z0-9@$!|+\u20AC*#]+/).filter(Boolean)
    .map((t) => t.replace(/^[*#]+|[*#]+$/g, '')).filter(Boolean);
  if (!tokens.length) return false;
  for (const t of tokens) {
    if (/[a-z]/.test(t) && tokenMatches(t)) return true;
  }
  // Spaced-out letters: "f u c k" -> "fuck", including inside a longer
  // run of single letters ("a f u c k").
  let run = [];
  const flushRun = () => {
    const r = run; run = [];
    for (let i = 0; i < r.length; i++) {
      for (let j = i + 3; j <= Math.min(r.length, i + 12); j++) {
        if (tokenMatches(r.slice(i, j).join(''))) return true;
      }
    }
    return false;
  };
  for (const t of tokens) {
    if (/^[a-z]$/.test(t)) run.push(t);
    else if (flushRun()) return true;
  }
  if (flushRun()) return true;
  // Adjacent split chunks anywhere in the text, not only when the split
  // word is the whole text: "fu ck this", "f uck this", "sh it homily".
  // Exact list membership of the join only, so "wash it" and Scunthorpe
  // names never match.
  const alpha = tokens.map((t) => t.replace(/[^a-z]/g, ''));
  for (let i = 0; i < alpha.length; i++) {
    for (const width of [2, 3]) {
      const parts = alpha.slice(i, i + width);
      if (parts.length < width || parts.some((x) => !x || x.length > 6)) continue;
      if (PROFANITY_SET.has(parts.join(''))) return true;
    }
  }
  // No-space runs, curated substrings only (never "shit": "wash it").
  const despaced = alpha.join('');
  if (/(fuck|motherfucker|bullshit|asshole|bitch)/.test(despaced)
    && tokens.some((t) => t.length >= 7)) return true;
  return false;
}

// Validate a trivia leaderboard display name. Short, no account, nothing
// personal beyond the name typed. Blank means "Anonymous". Returns
// { ok, name } or { ok: false, reason } where reason is 'too_long',
// 'no_letters', 'bad_chars', or 'profanity'.
function cleanTriviaName(raw) {
  const name = String(raw == null ? '' : raw).trim().replace(/\s+/g, ' ');
  if (!name) return { ok: true, name: 'Anonymous' };
  if (name.length > 20) return { ok: false, reason: 'too_long' };
  if (!/[a-z]/i.test(name)) return { ok: false, reason: 'no_letters' };
  if (/[^a-z0-9 '\-.]/i.test(name)) return { ok: false, reason: 'bad_chars' };
  if (containsProfanity(name)) return { ok: false, reason: 'profanity' };
  return { ok: true, name };
}

module.exports = { PROFANITY_WORDS, canonicalize, containsProfanity, cleanTriviaName };
