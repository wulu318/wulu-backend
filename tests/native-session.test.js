'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const express=require('express');
const random=()=>require('node:crypto').randomBytes(24).toString('hex');

test('native sessions are scoped, independently revocable and expire',async t=>{
  process.env.JWT_SECRET=random();
  const password=process.env.ADMIN_PASSWORD=random();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-'));
  const db=await require('../src/db/database').initDb(path.join(dir,'app.db'));
  const app=express();
  app.use(express.json());
  for(const [prefix,file] of Object.entries({auth:'auth',models:'models',v1:'model-proxy'}))
    app.use('/api/'+prefix,require('../src/routes/'+file));
  const server=app.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  t.after(()=>{server.close();db.close();fs.rmSync(dir,{recursive:true,force:true})});
  const base='http://127.0.0.1:'+server.address().port;
  const email=db.prepare("SELECT email FROM users WHERE role='superadmin'").get().email;
  const call=(route,token,body)=>fetch(base+'/api/'+route,{method:body?'POST':'GET',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)});
  const login=async()=>{
    const res=await call('auth/login','',{email,password,client:'wulu-native-v1'});
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'no-store');
    const data=await res.json();
    assert.equal(data.scope,'native-chat-v1');
    assert.ok(/^wn1_[0-9a-f]{64}$/.test(data.token));
    return data.token;
  };
  const one=await login(),two=await login();
  assert.ok(one!==two);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM native_sessions').all()).includes(one));
  assert.equal((await call('models/available',one)).status,200);
  assert.equal((await call('auth/me',one)).status,401);
  assert.equal((await call('v1/embeddings',one,{})).status,401);
  db.prepare("INSERT OR REPLACE INTO system_config(key,value) VALUES ('NEWAPI_BASE_URL',?)").run(base);
  app.post('/v1/chat/completions',(req,res)=>{
    assert.ok(!JSON.stringify([req.headers,req.body]).includes(one));
    res.json({choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}],usage:{total_tokens:3}});
  });
  const catalogResponse=await call('models/available',one);
  assert.match(catalogResponse.headers.get('cache-control'),/private,\s*no-store/);
  const catalog=await catalogResponse.json();
  assert.equal(catalog.catalogSource,'fallback');
  assert.equal(catalog.degraded,false);
  const model=catalog.data[0].modelId;
  assert.equal((await call('v1/chat/completions',one,{model,messages:[{role:'user',content:'hello'}]})).status,200);
  assert.equal((await (await call('auth/logout',one,{})).json()).revoked,true);
  assert.equal((await call('models/available',one)).status,401);
  assert.equal((await call('models/available',two)).status,200);
  db.exec('UPDATE native_sessions SET expires=0');
  assert.equal((await call('models/available',two)).status,401);
  const three=await login();
  db.exec('UPDATE users SET is_active=0; UPDATE users SET is_active=1');
  assert.equal((await call('models/available',three)).status,401);
  const four=await login();
  db.exec("UPDATE users SET password_hash='changed'");
  assert.equal((await call('models/available',four)).status,401);
});
