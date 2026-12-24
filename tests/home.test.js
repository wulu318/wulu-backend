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
