// 盘中实时行情：交易时段从腾讯行情拉取 ETF 现价/IOPV 并叠加到面板。
// 只负责取数与校验；页面渲染由 index.html 的 refreshLiveView() 完成。
(function (root) {
  'use strict';

  var POLL_MS = 15000;
  var codes = [];
  var quotes = {};
  var timer = null;
  var groupVersion = 0;
  var requestSeq = 0;
  var appliedSeq = 0;
  var lastError = false;
  var visibilityBound = false;

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function bjDate(now) {
    var d = new Date(now.getTime() + 8 * 3600000);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }

  // 北京时间交易时段（含集合竞价与收盘后 5 分钟缓冲）；周末不刷新。
  function isTradingTime(now) {
    now = now || new Date();
    var d = new Date(now.getTime() + 8 * 3600000);
    var day = d.getUTCDay();
    if (day === 0 || day === 6) return false;
    var m = d.getUTCHours() * 60 + d.getUTCMinutes();
    return (m >= 555 && m <= 690) || (m >= 780 && m <= 905);
  }

  // 解析单条腾讯行情串（v_code="..." 引号内的内容）。
  // 只接受北京时间当天的快照，避免把旧行情当成实时数据。
  function parseQuote(code, payload, now) {
    now = now || new Date();
    if (typeof payload !== 'string') return null;
    var f = payload.split('~');
    if (f.length <= 81) return null;
    var stamp = f[30];
    if (!/^\d{14}$/.test(stamp || '')) return null;
    var y = +stamp.slice(0, 4), mo = +stamp.slice(4, 6), d = +stamp.slice(6, 8);
    var h = +stamp.slice(8, 10), mi = +stamp.slice(10, 12), se = +stamp.slice(12, 14);
    var ms = Date.UTC(y, mo - 1, d, h - 8, mi, se);
    var chk = new Date(ms + 8 * 3600000);
    if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d ||
        chk.getUTCHours() !== h || chk.getUTCMinutes() !== mi || chk.getUTCSeconds() !== se) return null;
    if (ms > now.getTime() + 120000) return null;
    var date = stamp.slice(0, 4) + '-' + stamp.slice(4, 6) + '-' + stamp.slice(6, 8);
    if (date !== bjDate(now)) return null;

    var price = Number(f[3]);
    var rate = Number(f[77]);
    var iopv = Number(f[78]);
    var nav = Number(f[81]);
    if (![price, rate, iopv, nav].every(Number.isFinite)) return null;
    if (price <= 0 || iopv <= 0 || nav <= 0) return null;
    var ratio = iopv / nav;
    if (ratio < 0.5 || ratio > 2) return null;
    var premium = Math.round((price / iopv - 1) * 100 * 10000) / 10000;
    if (Math.abs(premium) > 50) return null;
    if (Math.abs(premium - rate) > 0.5) return null;
    return {
      code: code,
      date: date,
      time: stamp.slice(8, 10) + ':' + stamp.slice(10, 12) + ':' + stamp.slice(12, 14),
      price: price,
      iopv: iopv,
      nav: nav,
      premium: premium
    };
  }

  // 解析批量响应，只保留请求的代码。
  function parseBody(text, wantedCodes, now) {
    var out = {};
    if (typeof text !== 'string') return out;
    var wanted = new Set(wantedCodes || []);
    var re = /v_([A-Za-z0-9_]+)="([^"]*)"/g;
    var m;
    while ((m = re.exec(text))) {
      if (!wanted.has(m[1])) continue;
      var q = parseQuote(m[1], m[2], now);
      if (q) out[m[1]] = q;
    }
    return out;
  }

  function notify() {
    if (typeof root.refreshLiveView === 'function') {
      try { root.refreshLiveView(); } catch (e) { /* 页面渲染异常不影响后续轮询 */ }
    }
  }

  function decode(buf) {
    try {
      return new root.TextDecoder('gbk').decode(buf);
    } catch (e) {
      return new root.TextDecoder().decode(buf);
    }
  }

  async function fetchNow() {
    if (!codes.length) return;
    var myCodes = codes.slice();
    var gen = groupVersion;
    var seq = ++requestSeq;
    var controller = null;
    var timeoutId = null;
    try {
      if (typeof root.AbortController === 'function') {
        controller = new root.AbortController();
        timeoutId = root.setTimeout(function () { controller.abort(); }, 8000);
      }
      var url = 'https://qt.gtimg.cn/q=' + myCodes.join(',') + '&_=' + Date.now();
      var resp = await root.fetch(url, { cache: 'no-store', signal: controller ? controller.signal : undefined });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var buf = await resp.arrayBuffer();
      if (gen !== groupVersion || seq <= appliedSeq) return;
      var parsed = parseBody(decode(buf), myCodes, new Date());
      appliedSeq = seq;
      quotes = parsed;
      lastError = Object.keys(parsed).length === 0;
      notify();
    } catch (err) {
      if (gen !== groupVersion) return;
      lastError = true;
      notify();
    } finally {
      if (timeoutId !== null) root.clearTimeout(timeoutId);
    }
  }

  function tick() {
    if (!codes.length) return;
    if (root.document && root.document.hidden) return;
    if (isTradingTime(new Date())) fetchNow();
  }

  function bindVisibility() {
    if (visibilityBound || !root.document || typeof root.document.addEventListener !== 'function') return;
    visibilityBound = true;
    root.document.addEventListener('visibilitychange', function () {
      if (!root.document.hidden && codes.length) fetchNow();
    });
  }

  function setGroup(nextCodes) {
    groupVersion++;
    codes = Array.from(new Set(nextCodes || [])).filter(function (c) { return typeof c === 'string' && c; });
    quotes = {};
    requestSeq = 0;
    appliedSeq = 0;
    lastError = false;
    bindVisibility();
    if (!codes.length) {
      if (timer !== null) { root.clearInterval(timer); timer = null; }
      notify();
      return;
    }
    if (timer === null) timer = root.setInterval(tick, POLL_MS);
    notify();
    fetchNow();
  }

  // 返回北京时间当天的实时快照；没有则返回 null，由页面回退到日更数据。
  function quote(code) {
    var q = quotes[code];
    if (!q) return null;
    return q.date === bjDate(new Date()) ? q : null;
  }

  function note() {
    if (!codes.length) return '';
    var now = new Date();
    var today = bjDate(now);
    var best = null;
    Object.keys(quotes).forEach(function (k) {
      var q = quotes[k];
      if (q && q.date === today && (!best || q.time > best.time)) best = q;
    });
    if (best) return '实时 ' + best.time + '（腾讯行情）';
    if (lastError) return isTradingTime(now) ? '实时行情暂不可用，显示日更数据' : '';
    return isTradingTime(now) ? '实时行情加载中…' : '';
  }

  var LIVE = {
    parseQuote: parseQuote,
    parseBody: parseBody,
    isTradingTime: isTradingTime,
    quote: quote,
    note: note,
    setGroup: setGroup
  };
  root.LIVE = LIVE;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = LIVE;
  } else if (typeof document !== 'undefined' && typeof ETF_CODES !== 'undefined' && typeof currentIndex !== 'undefined') {
    // 浏览器页面：内联脚本已执行，按当前指数分组启动实时叠加。
    if (currentIndex !== 'ndx_passive' && currentIndex !== 'holdings') setGroup(ETF_CODES);
  }
})(typeof window !== 'undefined' ? window : globalThis);
