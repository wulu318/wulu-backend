'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function fixture(){
  const pending=[], handlers={};
  const status={textContent:'',append(item){this.last=item;}};
  const doc={
    querySelector:sel=>sel==='#entitlement'?status:{addEventListener(){}},
    querySelectorAll:()=>[],createElement:()=>({}),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../public/home.js'),'utf8'),{
    AbortSignal, document:doc, window:{addEventListener:(k,v)=>{handlers[k]=v;}},
    fetch:(url,opts)=>new Promise(resolve=>{
      assert.equal(url,'/api/plans/policy');
      assert.equal(opts.cache,'no-store');
      pending.push(data=>resolve({ok:true,json:async()=>({data})}));
    }),
  });
  return {pending,status,handlers};
}

const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('latest online grant wins even when the previous response arrives later',async()=>{
  const {pending,status,handlers}=fixture();
  handlers.focus();
  pending[1]({mode:'fixed',plan:{name:'Pro',quotaMonthly:250}});
  await tick();
  pending[0]({mode:'highest',plan:{name:'Max',quotaMonthly:1000}});
  await tick();
  assert.match(status.textContent,/Pro/);
  assert.match(status.last.textContent,/250/);
});
test('invalid grants show retry without a fabricated plan',async()=>{
  const {pending,status}=fixture();
  pending[0]({mode:'highest',plan:{name:'Max'}});
  await tick();
  assert.doesNotMatch(status.textContent,/Max/);
  status.last.onclick();
  pending[1]({mode:'personal'});
  await tick();
  assert.match(status.textContent,/个人套餐/);
});

test('admin model source editor remains parseable and uses the protected catalog API',()=>{
  const html=fs.readFileSync(path.join(__dirname,'../public/admin.html'),'utf8');
  const match=html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(match);
  assert.doesNotThrow(()=>new vm.Script(match[1]));
  assert.match(match[1],/\/admin\/model-catalog/);
  assert.match(match[1],/未标注来源/);
  assert.match(match[1],/providerSource==='catalog'/);
});

test('home hero uses its responsive signal visual instead of the legacy fixture screenshot',()=>{
  const html=fs.readFileSync(path.join(__dirname,'../public/index.html'),'utf8');
  const css=fs.readFileSync(path.join(__dirname,'../public/wulu.css'),'utf8');
  assert.match(html,/class="signal-orbit"/);
  assert.doesNotMatch(css,/wulu-desktop\.png/);
  assert.match(css,/@media\(max-width:1100px\)\{[\s\S]*?\.hero-product\{display:none\}/);
});

test('mobile portal and admin controls override desktop grid placement',()=>{
  const css=fs.readFileSync(path.join(__dirname,'../public/console.css'),'utf8');
  const admin=fs.readFileSync(path.join(__dirname,'../public/admin.html'),'utf8');
  assert.match(css,/\.plan-page \.plan-status \.plan-cta\{grid-column:1;grid-row:auto/);
  assert.match(css,/#modelRows td:nth-child\(3\),\.model-table th:nth-child\(3\)\{display:none\}/);
  assert.match(admin,/class="model-table"/);
});
