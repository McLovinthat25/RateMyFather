'use strict';
// Priest official website (Dec 17, 2026), offline.
const fs=require('fs');const path=require('path');
const {safeHttpsUrl}=require('../lib/site-rules');
const oa=require('../lib/owner-actions');
let failures=0;function ok(c,l){if(!c){failures++;console.error('FAIL',l)}}
ok(safeHttpsUrl('https://homeboyindustries.org')==='https://homeboyindustries.org/','https accepted');
ok(safeHttpsUrl('http://example.org')===null,'http rejected');
ok(safeHttpsUrl('javascript:alert(1)')===null,'javascript rejected');
ok(safeHttpsUrl('data:text/html,x')===null,'data rejected');
ok(safeHttpsUrl('https://user:pass@example.org')===null,'credentials rejected');
ok(safeHttpsUrl('')===null&&safeHttpsUrl(null)===null,'empty rejected');
const server=fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');
ok(server.includes('Mass times'),'listing-only website line rendered');
ok(server.includes('rel="noopener noreferrer"'),'noopener noreferrer');
ok(server.includes("app.post('/owner/priest-website/:id', ownerCsrf, requireOwner"),'owner-only website route');
ok(!/app\.post\('\/priest\/:id\/website/.test(server),'no public website submission route');
const mig=fs.readFileSync(path.join(__dirname,'..','migrations','030_priest_website.sql'),'utf8');
ok(mig.includes('website_url')&&mig.includes('priests_website_https_check'),'migration 030 https check');
ok(typeof oa.priestWebsiteSet==='function','priestWebsiteSet exported');
// Gone priest refuses, bad url refuses, with a fake query.
(async()=>{
  const gone=await oa.priestWebsiteSet(async()=>({rows:[{id:1,name:'X',life_status:'opted_out'}]}),1,'https://example.org','x');
  ok(gone.ok===false&&gone.reason==='gone','opted-out refuses website');
  const bad=await oa.priestWebsiteSet(async()=>({rows:[{id:1,name:'X',life_status:'active'}]}),1,'javascript:alert(1)','x');
  ok(bad.ok===false&&bad.reason==='bad-url','bad url refuses');
  if(failures){console.error(failures+' failures');process.exit(1)}
  console.log('test-priest-website-dec17: all pass');
})();
