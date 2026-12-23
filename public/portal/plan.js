'use strict';
async function renderPricing() {
  app.innerHTML = '<main class="plan-page"><h1>伍陆 Token Plan</h1><p>套餐和可用模型由伍陆在线提供。使用自定义模型时，请向相应服务商申请密钥。</p><section aria-live="polite">正在获取方案…</section></main>';
  const box = app.querySelector('section');
  const token = localStorage.getItem('portal_token');
  async function get(url, authenticated = false) {
    const headers = authenticated ? {Authorization: 'Bearer ' + token} : {};
    const resp = await fetch(url, { headers, cache:'no-store', signal:AbortSignal.timeout(10000) });
    if (resp.status === 401 && authenticated) {
      localStorage.removeItem('portal_token');
      throw new Error('登录已过期，请重新登录。');
    }
    if (!resp.ok) throw new Error('暂时无法读取在线权益。');
    return resp.json();
  }
  const el = (tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    box.append(node);
    return node;
  };
  try {
    const {data} = await get('/api/plans/policy');
    if (!data || data.unavailable) throw new Error('当前方案暂不可用，请联系管理员。');
    const [me,models] = token ? await Promise.all([get('/api/auth/me',true),get('/api/models/available',true)]) : [];
    box.replaceChildren();
    el('strong',data.mode === 'personal' ? '个人套餐' : '全员开放 · 无需付款');
    el('h2',me?.planName || data.plan?.name || '登录查看当前方案');
    if (me) {
      el('p','可用额度 '+formatNum(me.quotaRemaining)+' / '+formatNum(me.quotaTotal));
      el('p','上下文上限 '+formatNum(me.maxContextTokens)+' tokens');
      el('strong','可用模型');
      const list=el('ul','');
      for(const m of models.data){
        const item=document.createElement('li');
        item.textContent=m.modelName+' · '+m.modelId;
        list.append(item);
      }
      if (!list.childElementCount) el('p','当前账号尚无可用模型。');
    } else if(data.plan) {
      el('p','每人每月 '+formatNum(data.plan.quotaMonthly)+' 额度。登录后查看可用模型。');
    }
    const link=el('a',me?'查看个人中心':'登录伍陆');
    link.className='btn btn-primary';
    link.href=me?'#/profile':'#/login';
    const details=el('details','');
    const summary=document.createElement('summary');
    summary.textContent='查看全部方案';
    details.style.marginTop='22px';
    details.append(summary);
    details.addEventListener('toggle',async()=>{
      if(!details.open)return;
      const output=document.createElement('ul');
      details.replaceChildren(summary,output);
      try{
        const plans=await get('/api/plans');
        for(const p of plans.data){
          const li=document.createElement('li');
          li.textContent=p.name+' · 每月 '+formatNum(p.quota_monthly)+' 额度 · '+formatNum(p.max_context_tokens)+' tokens 上下文';
          output.append(li);
        }
      }catch{output.textContent='暂时无法读取方案列表';}
    });
  } catch (err) {
    box.textContent='在线获取失败，请检查网络或重新登录。';
    const retry=el('button','重新获取');
    retry.className='btn btn-outline';
    retry.onclick=renderPricing;
    el('a','登录').href='#/login';
  }
}
window.addEventListener('focus',()=>{if(getHash()==='/pricing')renderPricing();});
