'use strict';

// A family of cubic curves forms the folded W. No external fonts or trackers.
const thread = document.querySelector('#thread');
for (let i = 0; i < 112; i++) {
  const t = i / 111;
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  line.setAttribute('d', [
    `M ${28+58*t} ${138+178*t}`,
    `C ${154-46*t} ${-115+150*t} ${106+142*t} ${650-91*t} ${222+17*t} ${417-76*t}`,
    `S ${336-20*t} ${-31+205*t} ${383-22*t} ${222+92*t}`,
    `S ${496-71*t} ${618-188*t} ${560-47*t} ${281-95*t}`,
    `Q ${601+20*t} ${33-29*t} ${670-5*t} ${124+18*t}`
  ].join(' '));
  line.setAttribute('opacity', String(.32+.54*Math.sin(t*Math.PI)));
  thread.append(line);
}
const examples = [
  ['把这周的会议记录整理成一份周报，列出负责人和截止日期。','阅读会议记录','核对负责人和日期','生成周报草稿'],
  ['比较这三份产品说明，把功能差异和出处整理成表格。','读取产品说明','比对功能和出处','整理对照表'],
  ['帮我找出上季度销售额变化最大的地区，做一张趋势图。','检查数据和空值','按地区汇总变化','绘制趋势图']
];
const buttons = document.querySelectorAll('.choice button');
buttons.forEach((button, index) => button.addEventListener('click', () => {
  buttons.forEach(b => b.setAttribute('aria-pressed', String(b===button)));
  const [prompt,...steps] = examples[index];
  document.querySelector('#brief').textContent=prompt;
  document.querySelectorAll('#steps li').forEach((li,i)=>{li.textContent=steps[i];});
}));

const statusBox=document.querySelector('#entitlement');
async function loadPolicy(){
  try {
    const response=await fetch('/api/plans/policy',{cache:'no-store',signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw new Error();
    const {data}=await response.json();
    if (data.unavailable) throw new Error();
    statusBox.textContent=data.mode==='personal'?'登录查看你的个人套餐':data.plan.name+' · 全员开放';
    if(data.plan){
      const note=document.createElement('p');
      note.textContent='每人每月 '+Number(data.plan.quotaMonthly).toLocaleString('zh-CN')+' 额度，无需付款。';
      statusBox.append(note);
    }
  } catch {
    statusBox.textContent='暂时无法获取套餐';
    const retry=document.createElement('button');
    retry.textContent='重新获取';
    retry.onclick=loadPolicy;
    statusBox.append(retry);
  }
}
loadPolicy();
window.addEventListener('pageshow',event=>{if(event.persisted)loadPolicy();});
window.addEventListener('focus', loadPolicy);
