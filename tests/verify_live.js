// 验证盘中实时行情模块 live.js：解析/校验/交易时段/分组切换与失败降级。
// 运行：node tests/verify_live.js
const path = require('path');

let passed = 0, failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  [OK]   ${label}`); }
  else { failed++; console.log(`  [FAIL] ${label}${detail ? ' => ' + detail : ''}`); }
}

const LIVE = require(path.resolve(__dirname, '..', 'live.js'));

function quote(code, stamp, price, rate, iopv, nav, name = 'Example ETF') {
  const fields = new Array(90).fill('');
  fields[1] = name;
  fields[2] = code.replace(/^(sh|sz)/, '');
  fields[3] = String(price);
  fields[30] = String(stamp);
  fields[77] = String(rate);
  fields[78] = String(iopv);
  fields[81] = String(nav);
  return `v_${code}="${fields.join('~')}";`;
}

function bjParts(now) {
  const d = new Date(now.getTime() + 8 * 3600000);
  const p = n => String(n).padStart(2, '0');
  return {
    date: `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`,
    stamp: `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`,
    time: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`,
  };
}

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

(async () => {
  console.log('\n=== 1. 实时快照解析与校验 ===');
  {
    const now = new Date('2026-12-31T06:25:30Z'); // 北京时间 14:25:30
    const fields = quote('sz159501', '20261231142525', 2.213, 12.64, 1.9646, 1.9146).split('="')[1].split('"')[0];
    const q = LIVE.parseQuote('sz159501', fields, now);
    check('同日收盘前快照被接受', !!q);
    check('字段映射正确（price/iopv/premium/time/date）',
      q && q.price === 2.213 && q.iopv === 1.9646 &&
      q.premium === Math.round((2.213 / 1.9646 - 1) * 100 * 10000) / 10000 &&
      q.time === '14:25:25' && q.date === '2026-12-31',
      q && JSON.stringify(q));
    check('跨日旧快照被拒绝',
      LIVE.parseQuote('sz159501', quote('sz159501', '20261230150000', 2.213, 12.64, 1.9646, 1.9146).split('="')[1].split('"')[0], now) === null);
    check('未来时间戳被拒绝',
      LIVE.parseQuote('sz159501', quote('sz159501', '20261231143000', 2.213, 12.64, 1.9646, 1.9146).split('="')[1].split('"')[0], now) === null);
    check('行情溢价与自算不一致被拒绝',
      LIVE.parseQuote('sz159501', quote('sz159501', '20261231142525', 2.213, 3.0, 1.9646, 1.9146).split('="')[1].split('"')[0], now) === null);
    check('IOPV/NAV 比值越界被拒绝',
      LIVE.parseQuote('sz159501', quote('sz159501', '20261231142525', 2.213, 12.64, 9.6, 1.9146).split('="')[1].split('"')[0], now) === null);
    check('残缺载荷被拒绝',
      LIVE.parseQuote('sz159501', 'a~b~c', now) === null && LIVE.parseQuote('sz159501', '', now) === null);
  }

  console.log('\n=== 2. 批量响应解析 ===');
  {
    const now = new Date('2026-12-31T06:25:30Z');
    const body = quote('sz159501', '20261231142525', 2.213, 12.64, 1.9646, 1.9146) + '\n' +
      quote('sh513100', '20261231142525', 2.183, 18.78, 1.8379, 1.8514) + '\n' +
      'v_pv_none_match="1";';
    const map = LIVE.parseBody(body, ['sz159501', 'sh513100'], now);
    check('多行响应解析出两只基金', Object.keys(map).sort().join(',') === 'sh513100,sz159501');
    check('只返回请求的代码', Object.keys(LIVE.parseBody(body, ['sz159501'], now)).join(',') === 'sz159501');
    check('无关变量被忽略', LIVE.parseBody('v_other="x";', ['sz159501'], now).sz159501 === undefined);
  }

  console.log('\n=== 3. 北京时间交易时段 ===');
  {
    const bj = (day, hm) => new Date(`${day}T${hm}:00+08:00`);
    check('周四 09:14 未开市', LIVE.isTradingTime(bj('2026-12-31', '09:14')) === false);
    check('周四 09:15 集合竞价时段刷新', LIVE.isTradingTime(bj('2026-12-31', '09:15')) === true);
    check('周四 11:30 上午收盘仍在刷新', LIVE.isTradingTime(bj('2026-12-31', '11:30')) === true);
    check('周四 11:31 午休不刷新', LIVE.isTradingTime(bj('2026-12-31', '11:31')) === false);
    check('周四 13:00 下午开市', LIVE.isTradingTime(bj('2026-12-31', '13:00')) === true);
    check('周四 15:05 收盘缓冲仍刷新', LIVE.isTradingTime(bj('2026-12-31', '15:05')) === true);
    check('周四 15:06 停止刷新', LIVE.isTradingTime(bj('2026-12-31', '15:06')) === false);
    check('周六 10:00 不刷新', LIVE.isTradingTime(bj('2027-01-02', '10:00')) === false);
  }

  console.log('\n=== 4. 分组生效、刷新回调与失败降级 ===');
  {
    // Node 侧注入最小环境；浏览器中由真实 document/fetch 承担。
    global.document = { hidden: false, addEventListener() {} };
    global.setInterval = () => 1;
    global.clearInterval = () => {};
    let refreshCount = 0;
    global.refreshLiveView = () => { refreshCount++; };

    const now = new Date();
    const bj = bjParts(now);
    global.fetch = async () => ({
      ok: true, status: 200,
      arrayBuffer: async () => Buffer.from(quote('sz159501', bj.stamp, 2.213, 12.64, 1.9646, 1.9146), 'ascii'),
    });
    LIVE.setGroup(['sz159501']);
    await flush(); await flush();
    const q = LIVE.quote('sz159501');
    check('拉取后 quote() 返回实时快照', !!q && q.price === 2.213, JSON.stringify(q));
    check('note() 标注实时与行情时间', /^实时 \d{2}:\d{2}:\d{2}（腾讯行情）$/.test(LIVE.note()), LIVE.note());
    check('拉取后触发页面刷新回调', refreshCount > 0, refreshCount);

    const before = refreshCount;
    LIVE.setGroup(['sh513100']);
    check('切换分组立即清除旧组快照', LIVE.quote('sz159501') === null);
    await flush(); await flush();
    check('新组响应无对应代码时不沿用旧值', LIVE.quote('sz159501') === null && LIVE.quote('sh513100') === null);

    global.fetch = async () => { throw new Error('network down'); };
    LIVE.setGroup(['sz159501']);
    await flush(); await flush();
    check('网络失败不清空已有日更逻辑、不抛异常', LIVE.quote('sz159501') === null);
    check('网络失败仍通知页面刷新（回退日更数据）', refreshCount > before + 1, refreshCount);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
