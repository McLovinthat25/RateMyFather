const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/style.css'), 'utf8');
const arcade = fs.readFileSync(path.join(root, 'public/arcade.js'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
let failures = 0;
function check(name, ok) {
  if (!ok) { failures++; console.error('FAIL', name); }
  else console.log('ok', name);
}
check('global text wraps instead of clipping', css.includes('button,.btn,.chip,.filter-chip,.save-btn{white-space:normal'));
check('priest names and assignments are not clamped', css.includes('.priest-name,.assign,.priest-card .priest-name,.priest-card .assign'));
check('badges wrap with padding', css.includes('.badge,.priest-card .badge{display:inline-block;max-width:100%'));
check('Parish Bowl segmented buttons have side padding', css.includes('.ax-seg-btn{flex:1 1 0;min-width:0;padding:11px 14px'));
check('Parish Bowl overlay card has comfortable padding', css.includes('.ov-card{width:min(440px,100%);max-width:100%;box-sizing:border-box;padding:26px 26px 22px'));
check('Parish Bowl HUD wraps long parish names', css.includes('.ax-hud>span{min-width:0;overflow-wrap:anywhere}'));
check('kickoff button may wrap', arcade.includes("kick.style.whiteSpace = 'normal'"));
check('canvas parish text is fitted inside field', arcade.includes('fitCanvasText(parishName.toUpperCase(), GAME_W / 2, screenY(52), GAME_W - 48, 15)'));
check('community-added profile provenance is explicit', server.includes('Added by a visitor who knew this priest and approved through moderation. The assignment is not verified unless a verified badge below says so.'));
check('community-added badge wording', server.includes('Community-added profile') && !server.includes('>User-added profile<'));
check('user-added source row distinguishes 2017 directory', server.includes('This profile was not taken from the 2017 Official Catholic Directory.'));
check('all game banners wrap inside field', css.includes('.game-banner{max-width:calc(100% - 32px)'));
check('all game choice buttons have comfortable padding', css.includes('.trivia-answer,.pilgrim-action,.pastor-choices button{padding:14px 18px'));
check('star cells show checked and focus state', css.includes('.rate-form .star-opt:has(input:checked)') && css.includes('.rate-form .star-opt:has(input:focus-visible)'));
check('star scale ends are visible', server.includes('class=\"star-scale-ends\"'));
check('selected star meaning includes score and label', server.includes('of 5 · ${esc(anchor.label)}'));
check('church beauty meanings included', server.includes("Church beauty (optional, building only)"));
if (failures) process.exit(1);
console.log('text overflow Dec 17 checks passed');
