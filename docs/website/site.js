'use strict';
// 只读页面：只请求同源展示快照；不保存 Key，不发送模型或管理请求。
(() => {
  const $ = id => document.getElementById(id);
  const names = { 'Klee-W': 'Klee-W', 'Klee-T': 'Klee-T', 'Klee-Q': 'Klee-Q', 'Klee-C': 'GPT' };
  const states = { available: '可用', degraded: '部分可用', unavailable: '暂不可用', unknown: '状态未知' };
  let snapshot = null, platform = 'all', page = 1, inFlight = false, toastTimer;
  const pageSize = 8;
  const node = (tag, cls, value) => { const el = document.createElement(tag); if (cls) el.className = cls; if (value != null) el.textContent = String(value); return el; };
  const rows = value => Array.isArray(value) ? value : [];
  const numeric = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const number = value => numeric(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '未知';
  const date = value => { const time = Date.parse(value); return Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : '未知'; };
  const fresh = value => {
    const time = Date.parse(value), age = Date.now() - time;
    return Number.isFinite(time) && age >= -60000 && age <= 300000;
  };
  const stateBadge = state => {
    const key = Object.hasOwn(states, state) ? state : 'unknown';
    const badge = node('span', 'state ' + key); badge.append(node('span', 'status-dot'), node('span', '', states[key])); return badge;
  };
  function platformCards() {
    const cards = ['Klee-W', 'Klee-T', 'Klee-Q'].map(id => {
      const data = rows(snapshot?.channels).find(item => item?.id === id);
      const current = fresh(data?.updatedAt);
      const card = node('article', 'platform-card ' + id.toLowerCase()), head = node('div', 'platform-head');
      head.append(node('h3', '', names[id]), stateBadge(current ? data.state : 'unknown')); card.append(head);
      const balances = rows(data?.balances).filter(item => item && typeof item === 'object').slice(0, 16);
      if (!balances.length) card.append(node('p', 'platform-empty', current ? '暂无可展示额度，请等待账号接入。' : '暂未获得有效额度快照。'));
      for (const balance of balances) {
        const block = node('div', 'balance');
        const region = ({ cn: '国内区域', global: '国际区域' })[balance.region] || '未确认区域';
        block.append(node('div', 'balance-label', region + ' · 已知剩余合计'));
        const value = node('div', 'balance-value', current ? number(balance.remaining) : '未知');
        value.append(node('small', '', typeof balance.unit === 'string' ? balance.unit.slice(0, 16) : '未知单位')); block.append(value);
        const detail = current ? `${number(balance.knownAccounts)} 个已知余额 · ${number(balance.unknownAccounts)} 个额度未知` + (balance.unlimitedAccounts > 0 ? ` · ${number(balance.unlimitedAccounts)} 个无限额度账号另计` : '') : '快照已过期，等待下一次有效同步。';
        block.append(node('p', 'balance-note', detail)); card.append(block);
      }
      return card;
    });
    $('platform-grid').replaceChildren(...cards);
  }
  function gptCards() {
    const data = snapshot?.gpt, current = fresh(data?.updatedAt);
    const cards = rows(data?.accounts).filter(item => item && typeof item === 'object').slice(0, 64).map((account, index) => {
      const card = node('article', 'gpt-card'), head = node('div', 'platform-head'), title = node('h3', '', 'GPT 通道 ' + (index + 1));
      const allowedPlans = ['free', 'plus', 'pro', 'team', 'business', 'enterprise', 'edu'];
      title.append(node('span', 'plan', allowedPlans.includes(account.plan) ? account.plan : '未确认'));
      head.append(title, stateBadge(current ? account.state : 'unknown')); card.append(head);
      for (const [key, label] of [['fiveHour', '5 小时额度'], ['weekly', '周额度']]) {
        const value = account[key], reset = value?.resetAt == null ? null : Date.parse(value.resetAt);
        const valid = current && value && numeric(value.remainingPercent) && value.remainingPercent <= 100 && (reset === null || (Number.isFinite(reset) && reset > Date.now()));
        const block = node('section', 'quota-row'), top = node('div', 'quota-top');
        top.append(node('span', '', label), node('strong', '', valid ? '剩余 ' + number(value.remainingPercent) + '%' : '额度未知')); block.append(top);
        if (valid) { const bar = node('progress'); bar.max = 100; bar.value = value.remainingPercent; bar.setAttribute('aria-label', label + '剩余百分比'); block.append(bar); }
        block.append(node('p', 'quota-time', valid ? reset !== null ? '重置：' + date(value.resetAt) : '重置时间未知' : current ? '官方暂未返回有效窗口' : '等待有效额度快照')); card.append(block);
      }
      return card;
    });
    $('gpt-grid').replaceChildren(...(cards.length ? cards : [node('p', 'empty', current ? 'GPT 未接入，暂无账号和额度。' : 'GPT 接入状态未知，等待本机同步。')]));
  }
  function modelRows() {
    const query = $('model-search').value.trim().toLowerCase();
    const all = rows(snapshot?.models).filter(row => typeof row?.id === 'string' && row.id.length <= 256 && Object.hasOwn(names, row.channel)).slice(0, 1000);
    const matches = all.filter(row => (platform === 'all' || row.channel === platform) && (!query || [row.name, row.id].some(value => typeof value === 'string' && value.toLowerCase().includes(query))));
    const pages = Math.max(1, Math.ceil(matches.length / pageSize)); page = Math.min(page, pages);
    const list = matches.slice((page - 1) * pageSize, page * pageSize).map(model => {
      const tr = node('tr');
      tr.append(node('td', '', typeof model.name === 'string' ? model.name.slice(0, 120) : model.id));
      const id = node('td'); id.append(node('code', '', model.id));
      const copy = node('button', 'copy-id'); copy.type = 'button'; copy.setAttribute('aria-label', '复制模型 ID：' + model.id);
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), use = document.createElementNS('http://www.w3.org/2000/svg', 'use'); use.setAttribute('href', '#copy'); icon.append(use); copy.append(icon);
      copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(model.id); toast('模型 ID 已复制'); } catch { toast('复制失败，请选中模型 ID 手动复制。'); } });
      id.append(copy); tr.append(id);
      const owner = node('td'); owner.append(node('span', 'platform-tag ' + model.channel.toLowerCase(), names[model.channel])); tr.append(owner);
      const status = node('td'); status.append(stateBadge(!fresh(snapshot?.modelsUpdatedAt) || model.available == null ? 'unknown' : model.available === true ? 'available' : 'unavailable')); tr.append(status); return tr;
    });
    $('model-rows').replaceChildren(...list);
    $('model-total').textContent = `共 ${all.length} 个模型 · 匹配 ${matches.length} 个`;
    $('model-empty').hidden = list.length > 0;
    $('model-empty').textContent = all.length ? '没有找到匹配的模型，试试其他关键词。' : '暂未获得模型目录，操作教程仍可正常阅读。';
    $('page-label').textContent = `${page} / ${pages}`; $('prev-page').disabled = page <= 1; $('next-page').disabled = page >= pages;
  }
  function render() {
    const banner = $('data-banner'); banner.className = 'data-banner';
    if (!snapshot || !fresh(snapshot.generatedAt)) { banner.classList.add('warning'); $('data-state').textContent = '展示数据暂不可用或已过期，请等待本机恢复同步。'; }
    else $('data-state').textContent = '只读展示快照 · 每分钟更新，访问页面不会调用模型。';
    $('updated-at').textContent = snapshot ? '快照时间：' + date(snapshot.generatedAt) : '尚无有效快照';
    if (snapshot?.generatedAt && Number.isFinite(Date.parse(snapshot.generatedAt))) $('updated-at').dateTime = snapshot.generatedAt;
    platformCards(); gptCards(); modelRows();
  }
  function toast(message) { clearTimeout(toastTimer); $('toast').textContent = message; $('toast').hidden = false; toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2400); }
  async function update() {
    if (inFlight) return; inFlight = true;
    try {
      const response = await fetch('./site-data.json', { credentials: 'omit', signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) throw Error('Snapshot unavailable');
      const reader = response.body.getReader(), chunks = []; let size = 0;
      try { while (true) { const { value, done } = await reader.read(); if (done) break; size += value.length; if (size > 1024 * 1024) throw Error('Snapshot too large'); chunks.push(value); } }
      finally { await reader.cancel(); }
      const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      const data = JSON.parse(new TextDecoder().decode(bytes));
      if (data?.version !== 2 || !Array.isArray(data.models) || !Array.isArray(data.channels) || !data.gpt || !Array.isArray(data.gpt.accounts)) throw Error('Snapshot invalid');
      snapshot = data;
    } catch { snapshot = null; }
    finally { inFlight = false; render(); }
  }
  for (const button of document.querySelectorAll('[data-platform]')) button.addEventListener('click', () => {
    platform = button.dataset.platform; page = 1;
    for (const item of document.querySelectorAll('[data-platform]')) { const active = item === button; item.classList.toggle('selected', active); item.setAttribute('aria-pressed', String(active)); }
    modelRows();
  });
  $('model-search').addEventListener('input', () => { page = 1; modelRows(); });
  $('prev-page').addEventListener('click', () => { page--; modelRows(); }); $('next-page').addEventListener('click', () => { page++; modelRows(); });
  render(); void update();
  setInterval(() => { if (!document.hidden) void update(); }, 60000);
  setInterval(() => { if (!document.hidden) render(); }, 15000);
})();
