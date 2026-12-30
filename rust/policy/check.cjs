const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const test=require('node:test');
const express=require('express');
const {randomBytes}=require('node:crypto');

test('Rust public API tracks live SQLite policy and matches Express', {timeout:30000}, async t=>{
 const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'policy-'));
 const file=path.join(dir,'plans.db');
 const bin=process.argv[2];
 assert.equal(spawnSync(bin,[file,'0']).status,2);
 assert(!fs.existsSync(file));
 process.env.JWT_SECRET=randomBytes(32).toString('hex');
 process.env.ADMIN_PASSWORD=randomBytes(32).toString('hex');
 const db=await require('../../src/db/database').initDb(file);
 const policy=require('../../src/services/tokenPlan');
 const modelCatalog=require('../../src/services/modelCatalog');
 const app=express();
 app.use('/api/plans',require('../../src/routes/plan'));
 app.use('/api/models',require('../../src/routes/models'));
 const server=app.listen(0,'127.0.0.1');
 await once(server,'listening');
 const child=spawn(bin,[file,'0'],{stdio:['ignore','pipe','inherit']});
 t.after(async()=>{
   if(child.exitCode===null && !child.signalCode){const end=once(child,'exit');child.kill();await end}
   server.close();db.close();fs.rmSync(dir,{recursive:true,force:true});
 });
 const [origin]=await Promise.race([once(require('node:readline').createInterface({input:child.stdout}),'line'),once(child,'exit').then(()=>{throw Error('server exited')})]);
 const expressOrigin='http://127.0.0.1:'+server.address().port;
 const plansUrl=origin+'/api/plans';
 const url=origin+'/api/plans/policy';
 const catalogUrl=origin+'/api/models/pricing-catalog';
 const comparePlans=async()=>{
   const expectedResponse=await fetch(expressOrigin+'/api/plans');
   assert.equal(expectedResponse.status,200);
   const expected=await expectedResponse.json();
   const res=await fetch(plansUrl);
   assert.equal(res.status,200);
   assert.equal(res.headers.get('cache-control'),null);
   assert.deepEqual(await res.json(),expected);
 };
 const compare=async()=>{
   const expected=await (await fetch(expressOrigin+'/api/plans/policy')).json();
   const res=await fetch(url);
   assert.equal(res.status,200);
   assert.equal(res.headers.get('cache-control'),'no-store');
   assert.deepEqual(await res.json(),expected);
 };
 const compareCatalog=async()=>{
   const expected=await (await fetch(expressOrigin+'/api/models/pricing-catalog')).json();
   const res=await fetch(catalogUrl);
   assert.equal(res.status,200);
   assert.equal(res.headers.get('cache-control'),'no-store');
   assert.deepEqual(await res.json(),expected);
 };
 await comparePlans();
 await compare();
 await compareCatalog();
 const malformedPlan=db.prepare("SELECT id,features FROM plans WHERE is_active=1 ORDER BY sort_order LIMIT 1").get();
 db.prepare('UPDATE plans SET features=? WHERE id=?').run('{broken',malformedPlan.id);
 assert.equal((await fetch(plansUrl)).status,503);
 assert.equal((await fetch(expressOrigin+'/api/plans')).status,500);
 db.prepare('UPDATE plans SET features=? WHERE id=?').run(malformedPlan.features,malformedPlan.id);
 await comparePlans();
 assert(modelCatalog.saveCatalog(db,{
   textModels:[
     {modelId:'glm-5.1-YoudaoInner',modelName:'GLM 5.1',provider:'wulu-server',providerLabel:'WULU 官方',supportsImage:true,contextWindow:128000},
     {modelId:'custom/alpha',modelName:'Alpha',provider:'studio',providerLabel:'Studio',supportsThinking:true}
   ],
   imageModels:[{modelId:'img/one',name:'Image One',enabled:true,price:2}],
   videoModels:[]
 },'test'));
 await compareCatalog();
 db.prepare("UPDATE system_config SET value=? WHERE key='MODEL_CATALOG'")
   .run(JSON.stringify({textModels:[{modelId:'unsafe',apiKey:'sk-secret'}]}));
 await compareCatalog();
 db.prepare("UPDATE system_config SET value=? WHERE key='MODEL_CATALOG'").run('{broken');
 await compareCatalog();
 db.prepare("DELETE FROM system_config WHERE key='MODEL_CATALOG'").run();
 await compareCatalog();
 const id=db.prepare("SELECT id FROM plans WHERE name='Free'").get().id;
 assert(policy.updatePolicy(db,'test',{mode:'fixed',planId:id,revision:1}));
 await compare();
 db.prepare('UPDATE plans SET is_active=0 WHERE id=?').run(id);
 await comparePlans();
 await compare();
 assert(policy.updatePolicy(db,'test',{mode:'personal',revision:2}));
 await compare();
 assert(policy.updatePolicy(db,'test',{mode:'highest',revision:3}));
 db.exec('UPDATE plans SET is_active=0');
 await comparePlans();
 await compare();
 assert.equal((await fetch(url,{method:'PUT'})).status,405);
 assert.equal((await fetch(origin+'/api/admin/token-plan')).status,404);
 assert.equal((await fetch(catalogUrl,{method:'PUT'})).status,405);
 assert.equal((await fetch(plansUrl,{method:'PUT'})).status,405);
 const times=[];
 for(let i=0;i<101;i++){
   const start=performance.now();
   await compareRust();
   await compareRustCatalog();
   await compareRustPlans();
   if(i)times.push(performance.now()-start);
 }
 async function compareRust(){assert.equal((await (await fetch(url)).json()).data.revision,4)}
 async function compareRustCatalog(){assert.equal((await (await fetch(catalogUrl)).json()).catalogSource,'fallback')}
 async function compareRustPlans(){assert.deepEqual((await (await fetch(plansUrl)).json()).data,[])}
 times.sort((a,b)=>a-b);
 console.log('100 sequential loopback request triples, ms p50/p95',times[49],times[94]);
 db.exec('DELETE FROM token_plan_policy');
 assert.equal((await fetch(url)).status,503);
});
