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
 const app=express();
 app.use('/api/plans',require('../../src/routes/plan'));
 const server=app.listen(0,'127.0.0.1');
 await once(server,'listening');
 const child=spawn(bin,[file,'0'],{stdio:['ignore','pipe','inherit']});
 t.after(async()=>{
   if(child.exitCode===null && !child.signalCode){const end=once(child,'exit');child.kill();await end}
   server.close();db.close();fs.rmSync(dir,{recursive:true,force:true});
 });
 const [origin]=await Promise.race([once(require('node:readline').createInterface({input:child.stdout}),'line'),once(child,'exit').then(()=>{throw Error('server exited')})]);
 const url=origin+'/api/plans/policy';
 const compare=async()=>{
   const expected=await (await fetch('http://127.0.0.1:'+server.address().port+'/api/plans/policy')).json();
   const res=await fetch(url);
   assert.equal(res.status,200);
   assert.equal(res.headers.get('cache-control'),'no-store');
   assert.deepEqual(await res.json(),expected);
 };
 await compare();
 const id=db.prepare("SELECT id FROM plans WHERE name='Free'").get().id;
 assert(policy.updatePolicy(db,'test',{mode:'fixed',planId:id,revision:1}));
 await compare();
 db.prepare('UPDATE plans SET is_active=0 WHERE id=?').run(id);
 await compare();
 assert(policy.updatePolicy(db,'test',{mode:'personal',revision:2}));
 await compare();
 assert(policy.updatePolicy(db,'test',{mode:'highest',revision:3}));
 db.exec('UPDATE plans SET is_active=0');
 await compare();
 assert.equal((await fetch(url,{method:'PUT'})).status,405);
 assert.equal((await fetch(origin+'/api/admin/token-plan')).status,404);
 const times=[];
 for(let i=0;i<101;i++){
   const start=performance.now();
   await compareRust();
   if(i)times.push(performance.now()-start);
 }
 async function compareRust(){assert.equal((await (await fetch(url)).json()).data.revision,4)}
 times.sort((a,b)=>a-b);
 console.log('100 sequential loopback requests, ms p50/p95',times[49],times[94]);
 db.exec('DELETE FROM token_plan_policy');
 assert.equal((await fetch(url)).status,503);
});
