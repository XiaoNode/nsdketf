/* ============================================================
 * 我的持仓 (Portfolio) —— 跨市场聚合 + GitHub Gist 跨设备同步
 * 依赖全局: ETF_DATA / SP500_DATA / US50_DATA / DJIA_DATA (index.html)
 * 存储: 已连接 GitHub -> 私有 Gist (跨设备); 未连接 -> localStorage (本浏览器)
 * 清算: 每次渲染读取各 ETF 最新价 (数据文件每日 21:30 自动更新 -> 即"每日清算")
 * ============================================================ */
(function () {
  'use strict';

  /* ---------- 跨市场合并查找表 ---------- */
  const ALL_ETF = Object.assign({}, ETF_DATA, SP500_DATA, US50_DATA, DJIA_DATA);
  const MARKET_LABEL = { ndx: '纳斯达克100', sp500: '标普500', us50: '美国50', djia: '道琼斯' };
  const MARKET_ORDER = [['ndx', '纳斯达克100'], ['sp500', '标普500'], ['us50', '美国50'], ['djia', '道琼斯']];
  const MARKET_OF = {};
  MARKET_ORDER.forEach(([m]) => {
    const src = m === 'ndx' ? ETF_DATA : m === 'sp500' ? SP500_DATA : m === 'us50' ? US50_DATA : DJIA_DATA;
    Object.keys(src).forEach(c => { MARKET_OF[c] = m; });
  });

  /* ---------- GitHub Gist 存储适配器 ---------- */
  const GistStore = {
    TOKEN_KEY: 'nsdketf_gh_token',
    GIST_KEY: 'nsdketf_gist_id',
    USER_KEY: 'nsdketf_gh_user',
    CACHE_KEY: 'nsdketf_holdings_cache',
    FILENAME: 'nsdketf-holdings.json',
    rawToken() { return localStorage.getItem(this.TOKEN_KEY) || ''; },
    token() { return this.rawToken().trim(); },
    gistId() { return localStorage.getItem(this.GIST_KEY); },
    user() { return localStorage.getItem(this.USER_KEY); },
    headers() {
      return {
        'Authorization': 'Bearer ' + this.token(),
        'Content-Type': 'application/json',
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      };
    },
    async verifyToken() {
      const r = await fetch('https://api.github.com/user', { headers: this.headers() });
      if (!r.ok) {
        let msg = 'Token 校验失败 (HTTP ' + r.status + ')';
        try {
          const body = await r.json();
          if (body && body.message) msg += ': ' + body.message;
        } catch (_) { /* ignore */ }
        throw new Error(msg);
      }
      return r.json();
    },
    async findExistingGist() {
      // 跨设备：先在本账号下查找已存在的持仓 Gist 并复用，避免每台浏览器各建一个
      let url = 'https://api.github.com/gists?per_page=100';
      while (url) {
        const r = await fetch(url, { headers: this.headers() });
        if (!r.ok) return null;
        const list = await r.json();
        if (!Array.isArray(list) || list.length === 0) break;
        for (const g of list) {
          if (g.files && g.files[this.FILENAME]) return g.id;
        }
        const link = (typeof r.headers && r.headers.get) ? r.headers.get('link') : null;
        url = null;
        if (link) {
          const m = link.match(/<([^>]+)>;\s*rel="next"/);
          if (m) url = m[1];
        }
      }
      return null;
    },
    async ensureGist() {
      let id = this.gistId();
      if (id) return id;
      // 跨设备：先查本账号下是否已有持仓 Gist，复用之
      id = await this.findExistingGist();
      if (id) { localStorage.setItem(this.GIST_KEY, id); return id; }
      const r = await fetch('https://api.github.com/gists', {
        method: 'POST', headers: this.headers(),
        body: JSON.stringify({ description: 'nsdketf 持仓数据 (自动生成)', public: false, files: { [this.FILENAME]: { content: JSON.stringify({ version: 1, holdings: [] }, null, 2) } } })
      });
      if (!r.ok) throw new Error('创建 Gist 失败 (HTTP ' + r.status + ')');
      const data = await r.json();
      localStorage.setItem(this.GIST_KEY, data.id);
      return data.id;
    },
    async load() {
      const id = this.gistId();
      if (!id) return [];
      const r = await fetch('https://api.github.com/gists/' + id, { headers: this.headers() });
      if (!r.ok) throw new Error('读取 Gist 失败 (HTTP ' + r.status + ')');
      const data = await r.json();
      const content = data.files && data.files[this.FILENAME] && data.files[this.FILENAME].content;
      if (!content) return [];
      const parsed = JSON.parse(content);
      return Array.isArray(parsed.holdings) ? parsed.holdings : [];
    },
    async save(holdings) {
      const id = await this.ensureGist();
      const r = await fetch('https://api.github.com/gists/' + id, {
        method: 'PATCH', headers: this.headers(),
        body: JSON.stringify({ files: { [this.FILENAME]: { content: JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), holdings }, null, 2) } } })
      });
      if (!r.ok) throw new Error('保存 Gist 失败 (HTTP ' + r.status + ')');
    }
  };

  /* ---------- 持仓状态 ---------- */
  let HOLDINGS = [];      // [{code, lots:[{date, shares, price, fee?, buyPremium?}]}]
  let GH_CONNECTED = false;
  // 展开的 ETF code 集合; 默认空集 = 每个 ETF 下的建仓明细默认折叠
  const EXPANDED = new Set();
  // 正在编辑的建仓记录 {code, lot}; null 表示当前无编辑行
  let EDITING = null;

  /* ---------- 交易费设置 (默认万 1 + 单笔最低 0.1 元; 可改) ---------- */
  const FEE_DEFAULTS = { rate: 0.0001, min: 0.1, custom: false };  // 万1 = 0.0001
  const FEE_KEY = 'nsdketf_fee_settings';
  function loadFeeSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(FEE_KEY) || 'null');
      if (raw && typeof raw.rate === 'number') {
        return {
          rate: raw.rate,
          min: typeof raw.min === 'number' ? raw.min : 0,
          custom: true
        };
      }
    } catch (_) { /* ignore */ }
    return Object.assign({}, FEE_DEFAULTS);
  }
  function saveFeeSettings(s) {
    localStorage.setItem(FEE_KEY, JSON.stringify({ rate: s.rate, min: s.min }));
  }
  // 单笔手续费 = max(成交额 * 费率, 单笔最低)
  function calcFee(amount, settings) {
    const r = settings ? settings.rate : FEE_DEFAULTS.rate;
    const m = settings && typeof settings.min === 'number' ? settings.min : FEE_DEFAULTS.min;
    return Math.max(amount * r, m);
  }
  // 费率换算: 输入框按百分比填写, 旁注同步显示"万分之几"
  function formatRatePct(rate) { return String(+((rate || 0) * 100).toFixed(6)); }
  function formatRateWan(rate) { return '万' + String(+((rate || 0) * 10000).toFixed(4)); }

  async function initHoldings() {
    // 1) 本地缓存优先 (离线可用)
    try {
      const c = localStorage.getItem(GistStore.CACHE_KEY);
      if (c) HOLDINGS = loadHoldings(JSON.parse(c));
    } catch (e) { /* ignore */ }
    // 2) 若已连接, 以 Gist 为准覆盖
    if (GistStore.token() && GistStore.gistId()) {
      try {
        const h = await GistStore.load();
        HOLDINGS = loadHoldings(h);
        localStorage.setItem(GistStore.CACHE_KEY, JSON.stringify(HOLDINGS));
        GH_CONNECTED = true;
      } catch (e) {
        GH_CONNECTED = false; // 保留本地缓存
      }
    }
  }

  async function persistHoldings() {
    localStorage.setItem(GistStore.CACHE_KEY, JSON.stringify(HOLDINGS));
    if (GH_CONNECTED && GistStore.token() && GistStore.gistId()) {
      try {
        await GistStore.save(HOLDINGS);
        toast('已同步到 GitHub Gist');
      } catch (e) {
        toast('Gist 同步失败: ' + e.message + '（已保存到本浏览器）', true);
      }
    }
  }

  /* ---------- 计算 ---------- */
  function livePrice(code) {
    try {
      const live = typeof window !== 'undefined' && window.LIVE && typeof window.LIVE.quote === 'function'
        ? window.LIVE.quote(code) : null;
      if (live && typeof live.price === 'number' && Number.isFinite(live.price) && live.price > 0) {
        return live.price;
      }
    } catch (_) { /* 实时源异常时回退日更价 */ }
    return null;
  }

  function computeRow(h, feeSettings) {
    const etf = ALL_ETF[h.code];
    if (!etf) return null;
    const live = livePrice(h.code);
    const price = live != null ? live
      : (etf.price && etf.price.length) ? etf.price[etf.price.length - 1].value : null;
    const lots = (h.lots || []).filter(l => Number(l.shares) > 0);
    let shares = 0, cost = 0, totalFee = 0;
    lots.forEach(l => {
      const s = Number(l.shares), p = Number(l.price);
      shares += s;
      const amount = s * p;
      cost += amount;
      // 旧数据没 fee 字段视为 0; 新数据按当时费率算
      totalFee += (typeof l.fee === 'number' && l.fee >= 0) ? l.fee : 0;
    });
    const avgCost = shares > 0 ? cost / shares : null;
    const netCost = cost + totalFee;          // 实际投入 = 买入金额 + 手续费
    const marketValue = price != null ? shares * price : null;
    const pnl = marketValue != null ? marketValue - netCost : null;   // 扣除手续费
    const pnlPct = (netCost > 0 && pnl != null) ? (pnl / netCost * 100) : null;
    return { etf, price, shares, avgCost, cost, totalFee, netCost, marketValue, pnl, pnlPct, lots };
  }

  function lotValues(lot, price, feeSettings) {
    const s = Number(lot.shares), p = Number(lot.price);
    const amount = s * p;
    const mv = price != null ? s * price : null;
    // 优先用当时保存的 fee; 没保存则视为 0 (旧数据不重算, 避免历史费率不同导致结果突变)
    const fee = (typeof lot.fee === 'number' && lot.fee >= 0) ? lot.fee : 0;
    const netCost = amount + fee;
    const pnl = mv != null ? mv - netCost : null;
    const pct = (netCost > 0 && pnl != null) ? (pnl / netCost * 100) : null;
    return { s, p, amount, fee, netCost, mv, pnl, pct, date: lot.date };
  }

  // 未手填时仅匹配买入日的日终历史溢价，不用相邻日或最新值冒充盘中成交溢价。
  function buyPremiumInfo(lot, etf) {
    if (typeof lot.buyPremium === 'number' && Number.isFinite(lot.buyPremium)) {
      return { value: lot.buyPremium, source: '手填买入时溢价' };
    }
    const match = lot.date && etf && Array.isArray(etf.premium)
      ? etf.premium.find(p => p.date === lot.date && typeof p.value === 'number' && Number.isFinite(p.value))
      : null;
    return match ? { value: match.value, source: lot.date + ' 日终历史溢价（自动）' }
      : { value: null, source: '买入日期无有效历史溢价' };
  }

  function optionalPremium(input) {
    const raw = String(input == null ? '' : input).trim();
    if (!raw) return { value: null, valid: true };
    const value = Number(raw);
    return { value, valid: Number.isFinite(value) };
  }

  function validFxValue(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 100;
  }

  function verifiedFx(date) {
    const fx = window.FX;
    const record = date && fx && typeof fx.lookup === 'function' ? fx.lookup(date) : null;
    return record && record.date === date && record.status === 'verified' && validFxValue(record.value)
      ? { value: record.value, date, source: 'ecb_fred', status: 'verified', ...(record.cached ? { cached: true } : {}) } : null;
  }

  function normalizeBuyFx(input, date) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !validFxValue(input.value) || !date || input.date !== date) return null;
    if (input.source === 'manual') return { value: input.value, date, source: 'manual', status: 'manual' };
    if (input.source === 'ecb_fred') return verifiedFx(date) || { value: input.value, date, source: 'ecb_fred', status: 'unverified' };
    return null;
  }

  function buyFxInfo(lot) {
    const saved = normalizeBuyFx(lot.buyFx, lot.date);
    if (saved && saved.source === 'manual') return { ...saved, label: '手填，未双源验证' };
    const verified = verifiedFx(lot.date);
    if (verified) return { ...verified, label: verified.cached ? '自动参考 · 历史已核验缓存，本轮未复核' : '自动参考 · ECB-FRED同日跨时点参考核验' };
    const status = window.FX && typeof window.FX.status === 'function' ? window.FX.status(lot.date) : '汇率数据未加载';
    if (saved) return { ...saved, label: '已存参考，未复核 · ' + status };
    return { value: null, date: lot.date, status: 'missing', label: status };
  }

  function optionalFx(input, date) {
    const raw = String(input == null ? '' : input).trim();
    if (!raw) return { valid: true, value: verifiedFx(date) };
    const value = Number(raw);
    return { valid: validFxValue(value) && !!date, value: { value, date, source: 'manual', status: 'manual' } };
  }

  function fxInfoHTML(info) {
    return `${info.value == null ? '—' : info.value.toFixed(4)}<small style="display:block;font-size:11px;color:var(--text2)">${esc(info.date || '未选日期')} · ${esc(info.label)}</small>`;
  }

  function updateFxPreview(editing) {
    const dateEl = document.getElementById(editing ? 'pfEditDate' : 'pfDate');
    const input = document.getElementById(editing ? 'pfEditBuyFx' : 'pfBuyFx');
    const preview = document.getElementById(editing ? 'pfEditFxPreview' : 'pfFxPreview');
    if (!dateEl || !input || !preview) return;
    const parsed = optionalFx(input.value, dateEl.value);
    const invalid = !parsed.valid || (input.validity && input.validity.badInput);
    const stored = editing && EDITING && EDITING.lot.buyFx && EDITING.lot.buyFx.source === 'ecb_fred'
      ? normalizeBuyFx(EDITING.lot.buyFx, dateEl.value) : null;
    preview.innerHTML = invalid ? '请输入大于 0 且小于 100 的有效汇率，并选择买入日期'
      : fxInfoHTML(buyFxInfo({ date: dateEl.value, buyFx: parsed.value || stored }));
  }

  function refreshFxDisplay() {
    updateFxPreview(false);
    updateFxPreview(true);
    document.querySelectorAll('[data-fx-lot]').forEach(cell => {
      const [code, index] = cell.dataset.fxLot.split('|');
      const holding = HOLDINGS.find(h => h.code === code);
      const lot = holding && computeRow(holding).lots[Number(index)];
      if (lot) cell.innerHTML = fxInfoHTML(buyFxInfo(lot));
    });
  }

  function normalizeHolding(h) {
    if (!h || !h.code || !ALL_ETF[h.code]) return null;
    if (Array.isArray(h.lots)) {
      h.lots = h.lots
        .filter(l => l && Number(l.shares) > 0)
        .map(l => ({
          date: (l.date || '').toString(),
          shares: Number(l.shares),
          price: Number(l.price),
          fee: (typeof l.fee === 'number' && l.fee >= 0) ? l.fee : 0, // 旧数据无 fee 视为 0, 不重算
          ...(typeof l.buyPremium === 'number' && Number.isFinite(l.buyPremium) ? { buyPremium: l.buyPremium } : {}),
          ...(normalizeBuyFx(l.buyFx, (l.date || '').toString()) ? { buyFx: normalizeBuyFx(l.buyFx, (l.date || '').toString()) } : {})
        }));
    } else if (h.shares != null && h.costPerShare != null) {
      // 兼容旧版单笔均价格式
      h.lots = [{ date: '', shares: Number(h.shares), price: Number(h.costPerShare), fee: 0 }];
    } else {
      h.lots = [];
    }
    return h;
  }

  function loadHoldings(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(normalizeHolding).filter(Boolean);
  }

  function computeSummary() {
    let totalMV = 0, totalCost = 0, totalFee = 0, hasPrice = false;
    HOLDINGS.forEach(h => {
      const r = computeRow(h);
      if (r && r.marketValue != null) {
        totalMV += r.marketValue;
        totalCost += r.netCost;   // 投入含费
        totalFee += r.totalFee;
        hasPrice = true;
      }
    });
    const totalPnl = totalMV - totalCost;
    const totalPnlPct = totalCost > 0 ? (totalPnl / totalCost * 100) : null;
    return { totalMV, totalCost, totalFee, totalPnl, totalPnlPct, hasPrice };
  }

  /* ---------- 格式化 ---------- */
  const fmtMoney = v => v == null ? '—' : '¥' + v.toFixed(2);
  const fmtPrice = v => v == null ? '—' : '¥' + v.toFixed(3);
  const fmtPct = v => v == null ? '—' : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
  function pnlClass(v) { return v == null ? 'zero-val' : v >= 0 ? 'pos-val' : 'neg-val'; }
  const fmtPnl = v => v == null ? '—' : (v >= 0 ? '+' : '') + '¥' + v.toFixed(2);

  // 读取面板上当前的费率设置 (供新增与编辑保存共用)
  function currentFeeSettings() {
    const rateEl = document.getElementById('pfFeeRate');
    const minEl = document.getElementById('pfMinFee');
    const rate = rateEl ? parseFloat(rateEl.value) / 100 : NaN;
    const min = minEl ? parseFloat(minEl.value) : NaN;
    return {
      rate: isFinite(rate) && rate >= 0 ? rate : FEE_DEFAULTS.rate,
      min: isFinite(min) && min >= 0 ? min : FEE_DEFAULTS.min
    };
  }

  function toast(msg, isErr) {
    const el = document.getElementById('pfToast');
    if (!el) return;
    el.textContent = msg;
    el.style.display = 'block';
    el.style.borderColor = isErr ? 'rgba(239,68,68,.4)' : 'rgba(34,197,94,.4)';
    el.style.color = isErr ? '#f87171' : '#4ade80';
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.display = 'none'; }, 3200);
  }

  /* ---------- 顶层渲染分发 ---------- */
  function renderHoldings() {
    const area = document.getElementById('chartArea');
    if (!area) return;
    if (!GH_CONNECTED && !GistStore.token()) {
      area.innerHTML = connectCardHTML();
      bindConnect();
    } else {
      area.innerHTML = holdingsPanelHTML();
      bindHoldingsPanel();
      renderHoldingsTable();
    }
  }

  function refreshHoldingsLive() {
    if (EDITING) return;
    renderHoldingsTable();
  }

  /* ---------- 连接卡片 (未连接) ---------- */
  function connectCardHTML() {
    return `
<div class="chart-card">
  <h3>&#128274; 连接 GitHub 以跨设备同步持仓</h3>
  <div class="chart-desc">持仓数据保存在你自己的<strong>私有 Gist</strong>，可在任意设备/地区访问。仅需具备 <code>gist</code> 权限的 Personal Access Token。未连接时数据仅保存在当前浏览器。</div>
  <div class="pf-toolbar" style="margin-top:16px">
    <div class="pf-field" style="flex:1;min-width:280px">
      <label>GitHub Token（gist 权限）</label>
      <input type="password" id="ghToken" class="pf-input" placeholder="ghp_xxx 或 github_pat_xxx" autocomplete="off">
    </div>
    <button class="pf-btn" id="btnConnect">连接</button>
  </div>
  <div class="pf-toolbar" style="margin-top:4px">
    <a href="https://github.com/settings/tokens?type=beta" target="_blank" style="color:var(--accent);font-size:12px">如何创建 Token（勾选 gist 即可）</a>
    <span style="color:var(--text2);font-size:12px">· Token 仅存于本浏览器 localStorage，仅用于读写你的私有 Gist</span>
  </div>
  <div id="connectMsg"></div>
</div>`;
  }

  function bindConnect() {
    const btn = document.getElementById('btnConnect');
    const input = document.getElementById('ghToken');
    if (!btn || !input) return;
    btn.addEventListener('click', async () => {
      const tok = input.value.trim();
      if (!tok) { document.getElementById('connectMsg').innerHTML = '<div class="alert-warn" style="margin-top:12px"><span>&#9888;</span>请输入 Token</div>'; return; }
      btn.disabled = true; btn.textContent = '连接中…';
      localStorage.setItem(GistStore.TOKEN_KEY, tok); // 先写入，verifyToken 才能读到
      try {
        const me = await GistStore.verifyToken();
        localStorage.setItem(GistStore.USER_KEY, me.login);
        await GistStore.ensureGist();
        GH_CONNECTED = true;
        const h = await GistStore.load();
        HOLDINGS = loadHoldings(h);
        localStorage.setItem(GistStore.CACHE_KEY, JSON.stringify(HOLDINGS));
        toast('已连接 @' + me.login);
        renderHoldings();
      } catch (e) {
        localStorage.removeItem(GistStore.TOKEN_KEY);
        localStorage.removeItem(GistStore.GIST_KEY);
        GH_CONNECTED = false;
        let hint = '请检查 Token 是否有效且具备 gist 权限。';
        if (e.message && e.message.includes('401')) {
          hint += '<br><strong>常见原因</strong>：<br>1. Token 被撤销或过期；<br>2. 复制时带上了空格（已自动去除）；<br>3. 浏览器走了本地代理（截图中 Remote Address 为 127.0.0.1:10808），代理可能篡改/丢弃了 Authorization 头，请尝试关闭 Clash/V2Ray 等代理后重试。';
        }
        document.getElementById('connectMsg').innerHTML = '<div class="alert-warn" style="margin-top:12px"><span>&#9888;</span>' + esc(e.message) + '。' + hint + '</div>';
        btn.disabled = false; btn.textContent = '连接';
      }
    });
  }

  /* ---------- 持仓面板 (已连接 / 本浏览器模式) ---------- */
  function holdingsPanelHTML() {
    const user = GistStore.user();
    const statusHtml = GH_CONNECTED
      ? `<span style="color:#4ade80">&#10003; 已连接 @${esc(user || '')} · 私有 Gist 同步</span>`
      : `<span style="color:var(--text2)">&#128274; 未连接 GitHub · 数据仅存于本浏览器（连接后可跨设备）</span>`;
    return `
<div class="pf-account">
  <div style="font-size:14px;font-weight:600">&#128722; 我的持仓（跨市场汇总）</div>
  <div style="font-size:12px">${statusHtml}</div>
  <div style="margin-left:auto;display:flex;gap:8px">
    <button class="pf-btn-ghost" id="btnRefresh">&#8635; 刷新</button>
    <button class="pf-btn-ghost" id="btnExport">&#11015; 导出</button>
    <button class="pf-btn-ghost" id="btnImport">&#11014; 导入</button>
    <input type="file" id="pfImportFile" accept=".json" style="display:none">
    ${GH_CONNECTED ? '<button class="pf-btn-ghost" id="btnLogout">退出</button>' : ''}
  </div>
</div>
<div id="pfToast" style="display:none;padding:8px 14px;border-radius:8px;margin-bottom:12px;font-size:12px;background:rgba(34,197,94,.08);border:1px solid rgba(34,197,94,.3)"></div>

<div class="chart-card">
  <h3>&#10133; 添加建仓记录</h3>
  <div class="chart-desc">按买入日期记录每笔建仓（分批买入可加多条）。手续费可修改；买入时溢价可选填，留空按买入日期显示日终历史溢价（不是盘中成交时溢价），无当日数据则显示“—”。</div>
  <div class="pf-toolbar" style="margin-top:12px;align-items:flex-end;flex-wrap:wrap">
    <div class="pf-field"><label>ETF</label><select id="pfCode" class="pf-select">${codeOptionsHTML()}</select></div>
    <div class="pf-field"><label>买入日期</label><input type="date" id="pfDate" class="pf-input"></div>
    <div class="pf-field"><label>份额</label><input type="number" id="pfShares" class="pf-input" placeholder="如 100" min="0" step="any"></div>
    <div class="pf-field"><label>买入单价(¥/份)</label><input type="number" id="pfCost" class="pf-input" placeholder="如 1.234" min="0" step="any"></div>
    <div class="pf-field"><label>买入时溢价(%，选填)</label><input type="number" id="pfBuyPremium" class="pf-input" placeholder="留空取买入日" step="any"></div>
    <div class="pf-field"><label>买入汇率(USD/CNY，选填)</label><input type="number" id="pfBuyFx" class="pf-input" placeholder="留空取买入日参考" min="0" max="100" step="any"></div>
    <div class="pf-field"><label>手续费(¥)</label><input type="number" id="pfFee" class="pf-input" placeholder="自动" min="0" step="any"></div>
    <div class="pf-field" style="min-width:110px"><label>成交额</label><span id="pfAmountPreview" style="padding:6px 10px;font-weight:600">¥0.00</span></div>
    <div class="pf-field" style="min-width:110px"><label>成本(含费)</label><span id="pfNetCostPreview" style="padding:6px 10px;font-weight:600;color:var(--text)">¥0.00</span></div>
    <button class="pf-btn" id="btnAdd">添加记录</button>
  </div>
  <div class="chart-desc" style="margin-top:10px">1 USD 对应人民币元；手填未双源验证。留空仅取买入当日已核验参考，不使用相邻日；并非成交时汇率，不参与人民币盈亏计算。</div>
  <div id="pfFxPreview" style="font-size:12px;margin-top:6px" aria-live="polite"></div>
  <div class="pf-toolbar" style="margin-top:10px;gap:12px;flex-wrap:wrap;border-top:1px solid rgba(128,128,128,.15);padding-top:10px">
    <div style="font-size:12px;color:var(--text2)">默认费率</div>
    <div class="pf-field" style="min-width:90px"><label style="font-size:11px">佣金费率(%)</label><input type="number" id="pfFeeRate" class="pf-input" value="${formatRatePct(loadFeeSettings().rate)}" min="0" step="any" style="font-size:12px"></div>
    <div class="pf-field" style="min-width:80px"><label style="font-size:11px">单笔最低(¥)</label><input type="number" id="pfMinFee" class="pf-input" value="${loadFeeSettings().min}" min="0" step="any" style="font-size:12px"></div>
    <div class="pf-field" style="min-width:60px"><label style="font-size:11px">换算</label><span id="pfRateHint" style="padding:6px 0;font-size:12px;color:var(--text)">${formatRateWan(loadFeeSettings().rate)}</span></div>
    <div style="font-size:12px;color:var(--text2);margin-left:auto">默认万1、最低0.1元；修改后只影响新添加与编辑保存的记录。</div>
  </div>
</div>

<div id="pfSummary"></div>

<div class="chart-card">
  <h3>&#128202; 持仓明细</h3>
  <div class="chart-desc">每笔建仓独立清算，同一 ETF 的多笔合并为汇总行并<strong>默认折叠</strong>，点击汇总行展开/收起明细，每笔均可编辑。红=盈利，绿=亏损（A股惯例）。</div>
  <div style="overflow-x:auto">
  <table class="premium-table" style="margin-top:8px;min-width:1200px">
    <thead><tr><th>名称 / 代码</th><th>市场</th><th>日期</th><th>份额</th><th>买入单价</th><th>买入溢价</th><th>买入汇率(USD/CNY)</th><th>手续费</th><th>投入(含费)</th><th>最新价</th><th>当前市值</th><th>盈亏额</th><th>盈亏%</th><th></th></tr></thead>
    <tbody id="pfTbody"></tbody>
  </table>
  </div>
</div>`;
  }

  function codeOptionsHTML() {
    let html = '';
    MARKET_ORDER.forEach(([m, label]) => {
      const src = m === 'ndx' ? ETF_DATA : m === 'sp500' ? SP500_DATA : m === 'us50' ? US50_DATA : DJIA_DATA;
      const codes = Object.keys(src).sort((a, b) => src[a].name.localeCompare(src[b].name, 'zh'));
      if (!codes.length) return;
      html += `<optgroup label="${esc(label)}">`;
      codes.forEach(c => { html += `<option value="${c}">${esc(src[c].name)} (${c.toUpperCase()})</option>`; });
      html += '</optgroup>';
    });
    return html;
  }

  function bindHoldingsPanel() {
    const add = document.getElementById('btnAdd');
    const codeEl = document.getElementById('pfCode');
    const dateEl = document.getElementById('pfDate');
    const sharesEl = document.getElementById('pfShares');
    const costEl = document.getElementById('pfCost');
    const premiumEl = document.getElementById('pfBuyPremium');
    const fxEl = document.getElementById('pfBuyFx');
    const feeEl = document.getElementById('pfFee');
    const rateEl = document.getElementById('pfFeeRate');
    const minEl = document.getElementById('pfMinFee');
    const amtEl = document.getElementById('pfAmountPreview');
    const netEl = document.getElementById('pfNetCostPreview');
    if (dateEl && !dateEl.value) dateEl.value = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    if (dateEl) dateEl.addEventListener('input', () => updateFxPreview(false));
    if (dateEl) dateEl.addEventListener('change', () => updateFxPreview(false));
    if (fxEl) fxEl.addEventListener('input', () => updateFxPreview(false));
    updateFxPreview(false);

    const getSettings = currentFeeSettings;
    const previewAmount = () => {
      const s = parseFloat(sharesEl.value), p = parseFloat(costEl.value);
      const amount = (isFinite(s) && isFinite(p)) ? s * p : 0;
      if (amtEl) amtEl.textContent = '¥' + amount.toFixed(2);
      const settings = getSettings();
      const hintEl = document.getElementById('pfRateHint');
      if (hintEl) hintEl.textContent = formatRateWan(settings.rate);
      // 如果用户没手动改过手续费, 按当前费率自动算
      if (feeEl && !feeEl.dataset.userEdited) {
        feeEl.value = amount > 0 ? calcFee(amount, settings).toFixed(2) : '';
      }
      const fee = parseFloat(feeEl ? feeEl.value : '');
      const net = (isFinite(fee) && fee >= 0) ? amount + fee : amount;
      if (netEl) netEl.textContent = '¥' + net.toFixed(2);
    };
    if (sharesEl) sharesEl.addEventListener('input', previewAmount);
    if (costEl) costEl.addEventListener('input', previewAmount);
    if (feeEl) feeEl.addEventListener('input', () => { feeEl.dataset.userEdited = '1'; previewAmount(); });
    if (rateEl) rateEl.addEventListener('input', previewAmount);
    if (minEl) minEl.addEventListener('input', previewAmount);

    if (add) add.addEventListener('click', () => {
      const code = codeEl.value;
      const date = dateEl ? dateEl.value : '';
      const shares = parseFloat(sharesEl.value);
      const price = parseFloat(costEl.value);
      const premium = optionalPremium(premiumEl ? premiumEl.value : '');
      if (!premium.valid) { toast('请输入有效的买入时溢价，或留空自动匹配买入日', true); return; }
      const fx = optionalFx(fxEl ? fxEl.value : '', date);
      if (!fx.valid || (fxEl && fxEl.validity && fxEl.validity.badInput)) { toast('请输入大于 0 且小于 100 的有效汇率，并选择买入日期', true); return; }
      const amount = shares * price;
      let fee = parseFloat(feeEl ? feeEl.value : '');
      if (!isFinite(fee) || fee < 0) fee = calcFee(amount, getSettings());
      if (!code || !(shares > 0) || !(price > 0)) { toast('请填写有效的 ETF / 份额 / 买入单价', true); return; }
      // 保存用户设置的默认费率
      const settings = getSettings();
      saveFeeSettings(settings);
      let ex = HOLDINGS.find(h => h.code === code);
      if (!ex) { ex = { code, lots: [] }; HOLDINGS.push(ex); }
      ex.lots.push({ date: date || '', shares, price, fee, ...(premium.value != null ? { buyPremium: premium.value } : {}), ...(fx.value ? { buyFx: fx.value } : {}) });
      EXPANDED.add(code);          // 刚添加的 ETF 自动展开, 便于确认记录已写入
      persistHoldings(); renderHoldingsTable();
      sharesEl.value = ''; costEl.value = ''; if (premiumEl) premiumEl.value = ''; if (feeEl) { feeEl.value = ''; delete feeEl.dataset.userEdited; }
      if (fxEl) fxEl.value = '';
      updateFxPreview(false);
      if (amtEl) amtEl.textContent = '¥0.00'; if (netEl) netEl.textContent = '¥0.00';
    });

    const refresh = document.getElementById('btnRefresh');
    if (refresh) refresh.addEventListener('click', async () => {
      if (!GH_CONNECTED) { toast('未连接，使用本浏览器数据'); renderHoldingsTable(); return; }
      try { HOLDINGS = loadHoldings(await GistStore.load()); localStorage.setItem(GistStore.CACHE_KEY, JSON.stringify(HOLDINGS)); renderHoldingsTable(); toast('已从 Gist 刷新'); }
      catch (e) { toast('刷新失败: ' + e.message, true); }
    });

    const exp = document.getElementById('btnExport');
    if (exp) exp.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), holdings: HOLDINGS }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'nsdketf-holdings.json';
      a.click();
      URL.revokeObjectURL(a.href);
    });

    const imp = document.getElementById('btnImport');
    const file = document.getElementById('pfImportFile');
    if (imp && file) imp.addEventListener('click', () => file.click());
    if (file) file.addEventListener('change', e => {
      const f = e.target.files[0]; if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const data = JSON.parse(reader.result);
          if (!Array.isArray(data.holdings)) throw new Error('格式错误');
          HOLDINGS = loadHoldings(data.holdings);
          persistHoldings(); renderHoldingsTable(); toast('已导入 ' + HOLDINGS.length + ' 只 ETF');
        } catch (err) { toast('导入失败: ' + err.message, true); }
      };
      reader.readAsText(f);
    });

    const logout = document.getElementById('btnLogout');
    if (logout) logout.addEventListener('click', () => {
      localStorage.removeItem(GistStore.TOKEN_KEY);
      localStorage.removeItem(GistStore.GIST_KEY);
      localStorage.removeItem(GistStore.USER_KEY);
      GH_CONNECTED = false;
      renderHoldings();
    });
  }

  function renderHoldingsTable() {
    const tbody = document.getElementById('pfTbody');
    const sumBox = document.getElementById('pfSummary');
    if (!tbody) return;
    if (!HOLDINGS.length) {
      tbody.innerHTML = '<tr><td colspan="14" style="color:var(--text2);text-align:center;padding:24px">暂无持仓，先在上方添加建仓记录。</td></tr>';
      if (sumBox) sumBox.innerHTML = '';
      return;
    }
    let rows = '';
    HOLDINGS.forEach(h => {
      const r = computeRow(h);
      if (!r || !r.lots.length) return;
      const mkt = MARKET_LABEL[MARKET_OF[h.code]] || '—';
      const open = EXPANDED.has(h.code);
      // 该 ETF 汇总行 (整行可点击展开/折叠该 ETF 的建仓明细)
      rows += `<tr class="pf-subtotal" data-toggle-code="${h.code}" title="点击${open ? '折叠' : '展开'}建仓明细">
        <td><div style="display:flex;align-items:center;gap:8px"><span class="pf-caret">${open ? '&#9662;' : '&#9656;'}</span><div><div style="font-weight:700">${esc(r.etf.name)}</div><div class="etf-code">${h.code.toUpperCase()}</div></div></div></td>
        <td>${mkt}</td>
        <td style="color:var(--text2)">${r.lots.length} 笔</td>
        <td style="font-weight:600">${r.shares}</td>
        <td>${fmtPrice(r.avgCost)}</td>
        <td>—</td>
        <td>—</td>
        <td style="font-weight:600">${fmtMoney(r.totalFee)}</td>
        <td style="font-weight:600">${fmtMoney(r.netCost)}</td>
        <td>${fmtPrice(r.price)}</td>
        <td style="font-weight:600">${fmtMoney(r.marketValue)}</td>
        <td class="${pnlClass(r.pnl)}" style="font-weight:600">${fmtPnl(r.pnl)}</td>
        <td class="${pnlClass(r.pnlPct)}" style="font-weight:600">${fmtPct(r.pnlPct)}</td>
        <td><button class="pf-btn-mini" data-clear-code="${h.code}">清仓</button></td>
      </tr>`;
      if (!open) return;
      // 每笔建仓明细 (折叠时不渲染)
      r.lots.forEach((lot, i) => {
        const lv = lotValues(lot, r.price);
        const premiumInfo = buyPremiumInfo(lot, r.etf);
        const premiumTitle = esc(premiumInfo.source);
        const editing = EDITING && EDITING.code === h.code && EDITING.lot === lot;
        if (editing) {
          rows += `<tr class="pf-lot pf-lot-editing">
            <td></td><td></td>
            <td><input type="date" id="pfEditDate" class="pf-input-mini" value="${esc(lot.date || '')}"></td>
            <td><input type="number" id="pfEditShares" class="pf-input-mini" value="${lv.s}" min="0" step="any"></td>
            <td><input type="number" id="pfEditPrice" class="pf-input-mini" value="${lv.p}" min="0" step="any"></td>
            <td><input type="number" id="pfEditBuyPremium" class="pf-input-mini" value="${typeof lot.buyPremium === 'number' ? lot.buyPremium : ''}" placeholder="自动匹配买入日" step="any" title="留空按买入日期显示日终历史溢价"></td>
            <td><input type="number" id="pfEditBuyFx" class="pf-input-mini" value="${lot.buyFx && lot.buyFx.source === 'manual' && validFxValue(lot.buyFx.value) ? lot.buyFx.value : ''}" placeholder="自动匹配买入日" min="0" max="100" step="any" title="手填未双源验证；清空恢复买入日自动参考"><div id="pfEditFxPreview" style="min-width:160px;font-size:12px" aria-live="polite">${fxInfoHTML(buyFxInfo(lot))}</div></td>
            <td><input type="number" id="pfEditFee" class="pf-input-mini" value="${lv.fee}" min="0" step="any"></td>
            <td id="pfEditNet">${fmtMoney(lv.netCost)}</td>
            <td>${fmtPrice(r.price)}</td>
            <td>${fmtMoney(lv.mv)}</td>
            <td class="${pnlClass(lv.pnl)}">${fmtPnl(lv.pnl)}</td>
            <td class="${pnlClass(lv.pct)}">${fmtPct(lv.pct)}</td>
            <td><button class="pf-btn-mini" data-edit-save="${h.code}|${i}">保存</button><button class="pf-btn-mini" data-edit-cancel="1">取消</button></td>
          </tr>`;
          return;
        }
        rows += `<tr class="pf-lot">
          <td></td><td></td>
          <td>${esc(lot.date || '—')}</td>
          <td>${lv.s}</td>
          <td>${fmtPrice(lv.p)}</td>
          <td title="${premiumTitle}">${fmtPct(premiumInfo.value)}${premiumInfo.value != null && typeof lot.buyPremium !== 'number' ? ' <small>自动</small>' : ''}</td>
          <td data-fx-lot="${h.code}|${i}" style="min-width:160px">${fxInfoHTML(buyFxInfo(lot))}</td>
          <td>${fmtMoney(lv.fee)}</td>
          <td>${fmtMoney(lv.netCost)}</td>
          <td>${fmtPrice(r.price)}</td>
          <td>${fmtMoney(lv.mv)}</td>
          <td class="${pnlClass(lv.pnl)}">${fmtPnl(lv.pnl)}</td>
          <td class="${pnlClass(lv.pct)}">${fmtPct(lv.pct)}</td>
          <td><button class="pf-btn-mini" data-edit-lot="${h.code}|${i}">编辑</button><button class="pf-btn-mini pf-btn-mini-danger" data-del-lot="${h.code}|${i}">删除</button></td>
        </tr>`;
      });
    });
    tbody.innerHTML = rows;

    // 展开 / 折叠某一 ETF 的建仓明细
    tbody.querySelectorAll('[data-toggle-code]').forEach(tr => tr.addEventListener('click', e => {
      if (e.target.closest('button')) return;
      const code = tr.dataset.toggleCode;
      if (EXPANDED.has(code)) EXPANDED.delete(code); else EXPANDED.add(code);
      renderHoldingsTable();
    }));

    // 进入编辑
    tbody.querySelectorAll('[data-edit-lot]').forEach(b => b.addEventListener('click', () => {
      const [code, idx] = b.dataset.editLot.split('|');
      const ex = HOLDINGS.find(h => h.code === code);
      if (!ex) return;
      const lot = computeRow(ex).lots[Number(idx)];
      if (!lot) return;
      EXPANDED.add(code);            // 编辑时强制展开, 避免编辑行被折叠隐藏
      EDITING = { code, lot };
      renderHoldingsTable();
      const first = document.getElementById('pfEditShares');
      if (first) first.focus();
    }));

    // 取消编辑
    tbody.querySelectorAll('[data-edit-cancel]').forEach(b => b.addEventListener('click', () => {
      EDITING = null; renderHoldingsTable();
    }));

    // 编辑态: 份额/单价变化时按当前费率自动重算手续费与投入(含费)
    const syncEditPreview = () => {
      const sEl = document.getElementById('pfEditShares');
      const pEl = document.getElementById('pfEditPrice');
      const fEl = document.getElementById('pfEditFee');
      const nEl = document.getElementById('pfEditNet');
      if (!sEl || !pEl) return;
      const s = parseFloat(sEl.value), p = parseFloat(pEl.value);
      const amount = (isFinite(s) && isFinite(p)) ? s * p : 0;
      if (fEl && !fEl.dataset.userEdited) {
        fEl.value = amount > 0 ? calcFee(amount, currentFeeSettings()).toFixed(2) : '';
      }
      const fee = parseFloat(fEl ? fEl.value : '');
      if (nEl) nEl.textContent = fmtMoney((isFinite(fee) && fee >= 0) ? amount + fee : amount);
    };
    ['pfEditShares', 'pfEditPrice'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', syncEditPreview);
    });
    const editFeeEl = document.getElementById('pfEditFee');
    if (editFeeEl) editFeeEl.addEventListener('input', () => { editFeeEl.dataset.userEdited = '1'; syncEditPreview(); });

    ['pfEditDate', 'pfEditBuyFx'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('input', () => updateFxPreview(true));
        el.addEventListener('change', () => updateFxPreview(true));
      }
    });

    // 保存编辑
    tbody.querySelectorAll('[data-edit-save]').forEach(b => b.addEventListener('click', () => {
      const [code, idx] = b.dataset.editSave.split('|');
      const ex = HOLDINGS.find(h => h.code === code);
      if (!ex) return;
      const lot = computeRow(ex).lots[Number(idx)];
      if (!lot) return;
      const dEl = document.getElementById('pfEditDate');
      const sEl = document.getElementById('pfEditShares');
      const pEl = document.getElementById('pfEditPrice');
      const premiumEl = document.getElementById('pfEditBuyPremium');
      const fxEl = document.getElementById('pfEditBuyFx');
      const date = dEl ? dEl.value : lot.date;
      const fx = optionalFx(fxEl ? fxEl.value : '', date);
      if (!fx.valid || (fxEl && fxEl.validity && fxEl.validity.badInput)) { toast('请输入大于 0 且小于 100 的有效汇率，并选择买入日期', true); return; }
      const fEl = document.getElementById('pfEditFee');
      const premium = optionalPremium(premiumEl ? premiumEl.value : '');
      if (!premium.valid) { toast('请输入有效的买入时溢价，或留空自动匹配买入日', true); return; }
      const shares = parseFloat(sEl.value);
      const price = parseFloat(pEl.value);
      if (!(shares > 0) || !(price > 0)) { toast('请填写有效的份额 / 买入单价', true); return; }
      let fee = parseFloat(fEl.value);
      if (!isFinite(fee) || fee < 0) fee = calcFee(shares * price, currentFeeSettings());
      const realIdx = ex.lots.indexOf(lot);
      if (realIdx < 0) return;
      // 离线编辑同日记录不丢弃已存自动参考，但不能继承“已核验”状态。
      const buyFx = fx.value || (lot.buyFx && lot.buyFx.source === 'ecb_fred' ? normalizeBuyFx(lot.buyFx, date) : null);
      ex.lots[realIdx] = { date, shares: shares, price: price, fee: fee,
        ...(premium.value != null ? { buyPremium: premium.value } : {}), ...(buyFx ? { buyFx } : {}) };
      EDITING = null;
      persistHoldings(); renderHoldingsTable();
      toast('已保存该笔建仓记录');
    }));

    // 删除单笔 (入口已淡化, 另加二次确认)
    tbody.querySelectorAll('[data-del-lot]').forEach(b => b.addEventListener('click', () => {
      const [code, idx] = b.dataset.delLot.split('|');
      const ex = HOLDINGS.find(h => h.code === code);
      if (!ex) return;
      const lot = computeRow(ex).lots[Number(idx)];
      if (!lot) return;
      if (!confirm('确定删除这笔建仓记录吗？\n\n' + (lot.date || '—') + ' · ' + lot.shares + ' 份 · 单价 ¥' + lot.price)) return;
      const realIdx = ex.lots.indexOf(lot);
      if (realIdx < 0) return;
      ex.lots.splice(realIdx, 1);
      if (EDITING && EDITING.lot === lot) EDITING = null;
      if (!ex.lots.length) { HOLDINGS = HOLDINGS.filter(h => h.code !== code); EXPANDED.delete(code); }
      persistHoldings(); renderHoldingsTable();
    }));

    // 清仓 (二次确认)
    tbody.querySelectorAll('[data-clear-code]').forEach(b => b.addEventListener('click', () => {
      const code = b.dataset.clearCode;
      const ex = HOLDINGS.find(h => h.code === code);
      const n = ex ? ex.lots.length : 0;
      if (!confirm('确定清空 ' + code.toUpperCase() + ' 的全部 ' + n + ' 笔持仓记录吗？此操作不可撤销。')) return;
      HOLDINGS = HOLDINGS.filter(h => h.code !== code);
      EXPANDED.delete(code);
      if (EDITING && EDITING.code === code) EDITING = null;
      persistHoldings(); renderHoldingsTable();
    }));

    if (sumBox) {
      const s = computeSummary();
      sumBox.innerHTML = `
<div class="pf-summary">
  <div class="info-card"><div class="card-header"><div class="card-name">总市值</div></div><div class="metric"><span class="metric-label">按最新价合计</span><span class="metric-value" style="font-size:16px">${fmtMoney(s.totalMV)}</span></div></div>
  <div class="info-card"><div class="card-header"><div class="card-name">总投入(含费)</div></div><div class="metric"><span class="metric-label">Σ 成交额 + 手续费</span><span class="metric-value" style="font-size:16px">${fmtMoney(s.totalCost)}</span></div></div>
  <div class="info-card"><div class="card-header"><div class="card-name">总手续费</div></div><div class="metric"><span class="metric-label">Σ 每笔交易费用</span><span class="metric-value" style="font-size:16px">${fmtMoney(s.totalFee)}</span></div></div>
  <div class="info-card"><div class="card-header"><div class="card-name">总盈亏</div></div><div class="metric"><span class="metric-label">市值 − 投入(含费)</span><span class="metric-value ${pnlClass(s.totalPnl)}" style="font-size:16px">${s.totalPnl == null ? '—' : (s.totalPnl >= 0 ? '+' : '') + '¥' + s.totalPnl.toFixed(2)}</span></div></div>
  <div class="info-card"><div class="card-header"><div class="card-name">总收益率</div></div><div class="metric"><span class="metric-label">盈亏 / 投入(含费)</span><span class="metric-value ${pnlClass(s.totalPnlPct)}" style="font-size:16px">${fmtPct(s.totalPnlPct)}</span></div></div>
</div>`;
    }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ---------- 启动 ---------- */
  if (typeof document !== 'undefined') {
    initHoldings();
    if (window.FX && typeof window.FX.ready === 'function') {
      Promise.resolve(window.FX.ready()).then(refreshFxDisplay).catch(refreshFxDisplay);
    }
    // 暴露给 index.html 的 switchIndex 调用
    window.renderHoldings = renderHoldings;
    window.refreshHoldingsLive = refreshHoldingsLive;
  }

  // 仅 Node 环境导出 (供单元测试, 浏览器中 module 未定义, 无副作用)
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      computeRow, computeSummary, lotValues, calcFee, currentFeeSettings,
      fmtPct, fmtMoney, fmtPrice, fmtPnl, formatRatePct, formatRateWan,
      FEE_DEFAULTS, ALL_ETF, MARKET_OF, loadHoldings, buyPremiumInfo, optionalPremium,
      holdingsPanelHTML, bindHoldingsPanel, renderHoldingsTable,
      buyFxInfo, optionalFx, normalizeBuyFx, refreshFxDisplay,
      refreshHoldingsLive,
      setHoldings: function (h) { HOLDINGS = h; },
      getHoldings: function () { return HOLDINGS; },
      isExpanded: function (code) { return EXPANDED.has(code); },
      expand: function (code) { EXPANDED.add(code); },
      getEditing: function () { return EDITING; },
      setEditing: function (v) { EDITING = v; }
    };
  }
})();
