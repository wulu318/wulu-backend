'use strict';

const examples = [
  ['把这周的会议记录整理成一份周报，列出负责人和截止日期。','阅读会议记录','核对负责人和日期','生成周报草稿'],
  ['比较这三份产品说明，把功能差异和出处整理成表格。','读取产品说明','比对功能和出处','整理对照表'],
  ['帮我找出上季度销售额变化最大的地区，做一张趋势图。','检查数据和空值','按地区汇总变化','绘制趋势图'],
  ['检查这个项目的失败测试，修复原因并重新运行全部测试。','读取失败日志和源码','完成最小修复','重跑测试并汇报结果']
];
const buttons = document.querySelectorAll('.choice button');
buttons.forEach((button, index) => button.addEventListener('click', () => {
  document.querySelector('#notice').textContent='';
  buttons.forEach(b => b.setAttribute('aria-pressed', String(b===button)));
  const [prompt,...steps] = examples[index];
  document.querySelector('#brief').textContent=prompt;
  document.querySelectorAll('#steps li').forEach((li,i)=>{li.textContent=steps[i];});
}));

document.querySelector('#copy').addEventListener('click', async () => {
  const brief = document.querySelector('#brief');
  const text = brief.textContent;
  let message;
  try {
    await navigator.clipboard.writeText(text);
    message = '已复制';
  } catch {
    message = '请手动选中文字复制';
  }
  if (text === brief.textContent) document.querySelector('#notice').textContent = message;
});

let generation=0;
const statusBox=document.querySelector('#entitlement');
async function loadPolicy(){
  const request=++generation;
  try {
    const response=await fetch('/api/plans/policy',{cache:'no-store',signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw new Error();
    const {data}=await response.json();
    if(request!==generation)return;
    if(!data || data.unavailable || !['highest','fixed','personal'].includes(data.mode)
       || (data.mode!=='personal' && (!data.plan?.name || !Number.isSafeInteger(data.plan.quotaMonthly)
       || data.plan.quotaMonthly<0))) throw new Error();
    statusBox.textContent=data.mode==='personal'?'登录查看你的个人套餐':data.plan.name+' · 全员开放';
    if(data.mode!=='personal' && data.plan){
      const note=document.createElement('p');
      note.textContent='每人每月 '+Number(data.plan.quotaMonthly).toLocaleString('zh-CN')+' 额度，无需付款。';
      statusBox.append(note);
    }
  } catch {
    if(request!==generation)return;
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
