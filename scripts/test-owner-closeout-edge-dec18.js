const fs=require('fs'); const s=fs.readFileSync('server.js','utf8');
let fail=0; const ok=(c,m)=>{console.log((c?'ok ':'FAIL ')+m); if(!c)fail++};
// every literal owner form has a route
const forms=[...new Set([...s.matchAll(/action="\/owner\/([a-z0-9\-\/]+?)(?:\/\$\{|")/g)].map(m=>m[1]))];
const routes=new Set([...s.matchAll(/(?:app\.post|ownerActionRoute)\('\/owner\/([a-z0-9\-\/]+?)(?:\/:id|')/g)].map(m=>m[1]));
ok(forms.every(f=>routes.has(f)),'every owner form posts to a real route: '+forms.join(','));
// accept + decline pairs on request cards
for(const [a,b,label] of [
 ['review-decision','review-decision','review approve/reject'],
 ['priest-publish-owner','priest-reject-owner','add publish/reject'],
 ['report-review-reject','report-keep','report reject/keep'],
 ['mass-schedule-apply','correction-close','schedule apply/close'],
 ['reply-publish','reply-close','reply publish/close'],
 ['removal-apply','correction-reject','removal apply/reject'],
 ['correction-apply-owner','correction-reject','correction apply/reject'],
 ['legal-decision','legal-decision','legal close/hold'],
 ['duplicate-decision','duplicate-decision','duplicate merge/not-merge'],
 ['cluster-decision','cluster-decision','cluster keep/reject'],
 ['staging-decision','staging-decision','staging approve/reject'],
 ['recovery-ruling','recovery-ruling','recovery complete/close'],
 ['reverify-ruling','reverify-ruling','reverify apply/keep'],
]) ok(s.includes(a)&&s.includes(b),label+' both present');
// parked items can always close or reopen; undo exists; staying labelled
ok(s.includes('parked-close')&&s.includes('unpark'),'parked close + reopen');
ok(s.includes('action-undo'),'undo route');
ok(/stays|staying/.test(s),'staying items labelled');
ok(s.includes('vault-scene')&&s.includes('>Unlock</button>')&&!s.includes('>The Vault<'),'visual vault sign-in present, no label text');
ok(s.includes('name="secret"'),'vault keeps secret field');
process.exit(fail?1:0);
