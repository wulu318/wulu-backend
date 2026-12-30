'use strict';

async function renderPricing() {
  app.innerHTML = `<main class="plan-page">
    <header class="plan-head">
      <p class="plan-kicker">WULU / TOKEN PLAN</p>
      <h1>你的伍陆权益，<br><em>实时在线。</em></h1>
      <p>套餐、额度与可用模型从伍陆后台实时获取。自定义模型使用你自己的服务商密钥，用量由对应平台管理。</p>
      <div class="plan-assurances" aria-label="权益说明">
        <span><b>实时同步</b>管理员调整后，下次请求生效</span>
        <span><b>来源透明</b>模型明确标出上游归属</span>
        <span><b>无需付款</b>当前开放方案不会生成订单</span>
      </div>
    </header>
    <section class="plan-status" aria-live="polite" aria-busy="true"><span class="plan-wait">正在同步在线权益…</span></section>
  </main>`;
  const box = app.querySelector('.plan-status');
  const token = localStorage.getItem('portal_token');

  async function get(url, authenticated = false) {
    const headers = authenticated ? { Authorization: 'Bearer ' + token } : {};
    const resp = await fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (resp.status === 401 && authenticated) {
      localStorage.removeItem('portal_token');
      throw new Error('登录已过期，请重新登录。');
    }
    if (!resp.ok) throw new Error('暂时无法读取在线权益。');
    return resp.json();
  }

  const node = (tag, className, text) => {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  };

  try {
    const { data } = await get('/api/plans/policy');
    if (!data || data.unavailable) throw new Error('当前方案暂不可用，请联系管理员。');
    const [me, models] = token
      ? await Promise.all([get('/api/auth/me', true), get('/api/models/available', true)])
      : [];
    box.replaceChildren();
    box.removeAttribute('aria-busy');
    box.classList.add('is-ready');

    const primary = node('div', 'plan-primary');
    primary.append(
      node('span', 'plan-label', data.mode === 'personal' ? '个人套餐' : '全员开放 · 无需付款'),
      node('h2', '', me?.planName || data.plan?.name || '登录查看当前方案'),
    );
    if (me) {
      const quota = node('div', 'plan-metrics');
      const q = node('div');
      q.append(node('b', '', formatNum(me.quotaRemaining) + ' / ' + formatNum(me.quotaTotal)), node('span', '', '本月可用 / 总额度'));
      const ctx = node('div');
      ctx.append(node('b', '', formatNum(me.maxContextTokens)), node('span', '', '上下文 tokens'));
      quota.append(q, ctx);
      primary.append(quota);
    } else if (data.plan) {
      primary.append(node('p', 'plan-note', '每人每月 ' + formatNum(data.plan.quotaMonthly) + ' 额度。登录后查看可用模型与实时额度。'));
    }

    const action = node('a', 'btn btn-primary plan-cta', me ? '进入个人中心 →' : '登录伍陆 →');
    action.href = me ? '#/profile' : '#/login';
    primary.append(action);
    box.append(primary);

    if (me) {
      const modelSection = node('div', 'plan-models');
      modelSection.append(node('span', 'plan-label', '可用模型 / SOURCES'));
      const list = node('ul');
      for (const model of models.data) {
        const item = node('li');
        const title = node('strong', '', model.modelName || model.modelId);
        const meta = node('span', '', model.modelId + ' · 上游来源 ' + (model.providerLabel || '未标注来源'));
        item.append(title, meta);
        list.append(item);
      }
      if (!list.childElementCount) list.append(node('li', 'plan-empty', '当前账号尚无可用模型。'));
      modelSection.append(list);
      box.append(modelSection);
    }

    const details = node('details', 'plan-plans');
    const summary = node('summary', '', '查看全部在线方案');
    details.append(summary);
    details.addEventListener('toggle', async () => {
      if (!details.open) return;
      const output = node('div', 'plan-list');
      details.replaceChildren(summary, output);
      try {
        const plans = await get('/api/plans');
        for (const p of plans.data) {
          const row = node('div', 'plan-row');
          row.append(
            node('strong', '', p.name),
            node('span', '', '每月 ' + formatNum(p.quota_monthly) + ' 额度'),
            node('span', '', formatNum(p.max_context_tokens) + ' tokens 上下文'),
          );
          output.append(row);
        }
      } catch {
        output.textContent = '暂时无法读取方案列表';
      }
    });
    box.append(details);
  } catch {
    box.replaceChildren();
    box.removeAttribute('aria-busy');
    box.classList.add('is-error');
    box.append(
      node('span', 'plan-label', 'ONLINE ACCESS'),
      node('h2', '', '在线权益暂时不可用'),
      node('p', 'plan-note', '请检查网络或重新登录。已有本机聊天记录和设置不会受影响。'),
    );
    const retry = node('button', 'btn btn-outline plan-retry', '重新获取');
    retry.onclick = renderPricing;
    const login = node('a', 'plan-secondary', '重新登录');
    login.href = '#/login';
    box.append(retry, login);
  }
}

window.addEventListener('focus', () => {
  if (getHash() === '/pricing') renderPricing();
});
