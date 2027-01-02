'use strict';
/**
 * CORE 链上统计数据采集（每日错峰更新 1 次，续写近一年历史序列）
 * --------------------------------------------------------------
 * 全部使用免费、免密钥的 Core 官方接口：
 *  1) CORE 每日销毁量：官方 Staking API /staking/summary/rewards?round=N
 *     rewardsBurnt 即每轮（1 轮≈1 天）销毁量；同时保留近一年累计口径 burn 供参考
 *  2) BTC 抵押量 / CORE 抵押量：官方 Staking API /staking/summary/overall
 *  3) 实际出块节点数：官方归档 RPC eth_call ValidatorSet(0x...1000).getValidators()
 *     返回数组长度即当前出块验证者数（设计上限 31）
 *
 * 历史回填由 build-onchain-year.js 完成；本模块每天追加/更新当日点，保持近一年滚动窗口。
 */
const fs = require('fs');
const path = require('path');
const { selector } = require('./keccak');

const ROOT = path.join(__dirname, '..');
const YEAR_FILES = [
  path.join(ROOT, 'data', 'onchain-year.json'),
  path.join(ROOT, 'docs', 'data', 'onchain-year.json')
];
const OLD_FILES = [
  path.join(ROOT, 'data', 'onchain-history.json'),
  path.join(ROOT, 'docs', 'data', 'onchain-history.json')
];
const ARCHIVE_RPC = 'https://rpcar.coredao.org';
const STAKING_API = 'https://staking-api.coredao.org/staking/summary/overall';
const REWARDS_API = 'https://staking-api.coredao.org/staking/summary/rewards?round=';
const VALIDATOR_ADDR = '0x0000000000000000000000000000000000001000';
const SEL_GET_VALIDATORS = selector('getValidators()');
const VALIDATOR_CAP = 31;
const WINDOW_DAYS = 365;

function round(v, d) { const p = 10 ** d; return Math.round(v * p) / p; }
function beijingDate(ts) { return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10); }
function unitsToNumber(raw, decimals) {
  const val = BigInt(String(raw));
  if (val < 0n) return 0;
  const base = 10n ** BigInt(decimals);
  return Number(val / base) + Number(val % base) / Number(base);
}
async function getJson(url, opts) {
  const res = await fetch(url, Object.assign({ cache: 'no-store', signal: AbortSignal.timeout(15000) }, opts || {}));
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return await res.json();
}
async function retry(fn, times) {
  let lastErr;
  for (let i = 0; i < times; i++) {
    try { return await fn(); }
    catch (e) { lastErr = e; if (i < times - 1) await new Promise(r => setTimeout(r, 1200 * (i + 1))); }
  }
  throw lastErr;
}
async function fetchStaking() {
  const j = await retry(() => getJson(STAKING_API), 3);
  const d = j && j.data;
  if (!d || !d.stakedCoreAmount || !d.stakedBTCAmount) throw new Error('Staking API 返回异常');
  return {
    coreStaked: round(unitsToNumber(d.stakedCoreAmount, 18), 2),
    btcStaked: round(unitsToNumber(d.stakedBTCAmount, 8), 4),
    latestRound: Number(d.latestRound || 0)
  };
}
async function fetchRoundBurnt(r) {
  const j = await retry(() => getJson(REWARDS_API + r), 3);
  return Number(j.data && j.data.rewardsBurnt || 0) / 1e18;
}
async function fetchActiveValidators() {
  const j = await retry(() => getJson(ARCHIVE_RPC, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call',
      params: [{ to: VALIDATOR_ADDR, data: '0x' + SEL_GET_VALIDATORS }, 'latest'] })
  }), 3);
  const hex = j && j.result && j.result.slice(2);
  if (!hex || hex.length < 128) throw new Error('ValidatorSet.getValidators 返回异常');
  const off = Number(BigInt('0x' + hex.slice(0, 64)));
  if (off + 64 > hex.length) throw new Error('ValidatorSet.getValidators 返回长度异常');
  return Number(BigInt('0x' + hex.slice(off * 2, off * 2 + 64)));
}
function loadYear() {
  for (const f of YEAR_FILES) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && Array.isArray(j.series) && j.series.length) return j;
    } catch (_) {}
  }
  return null;
}
function dailySeriesFrom(old) {
  if (old && Array.isArray(old.burnDailySeries) && old.burnDailySeries.length) {
    return old.burnDailySeries.map(p => ({ date: p.date, round: p.round, v: Number(p.v) || 0 }));
  }
  const src = (old && Array.isArray(old.series)) ? old.series : [];
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const p = src[i];
    if (!p || !p.date) continue;
    let v = p.burnDaily;
    if (v === undefined && i > 0 && p.burn !== undefined && src[i - 1].burn !== undefined) {
      const dr = (p.round || 0) - (src[i - 1].round || 0);
      v = dr > 0 ? (p.burn - src[i - 1].burn) / dr : 0;
    }
    out.push({ date: p.date, round: p.round, v: round(Number(v) || 0, 2) });
  }
  return out;
}
async function computeBurn(old, ts) {
  const staking = await fetchStaking();
  const lr = staking.latestRound;
  const last = old && old.series && old.series[old.series.length - 1];
  const start = lr - WINDOW_DAYS + 1;
  let fromRound = last && last.round ? last.round + 1 : start;
  if (fromRound < start) fromRound = start;
  let acc = (last && last.burn !== undefined && fromRound > start) ? last.burn : 0;
  const dailyPoints = [];
  for (let r = fromRound; r <= lr; r++) {
    const v = round(await fetchRoundBurnt(r), 2);
    acc += v;
    dailyPoints.push({ round: r, v, date: beijingDate(ts - (lr - r) * 86400e3) });
  }
  return {
    burn: round(acc, 2),
    burnDaily: dailyPoints.length ? dailyPoints[dailyPoints.length - 1].v : 0,
    dailyPoints, latestRound: lr, staking
  };
}
async function run() {
  const ts = Date.now();
  const date = beijingDate(ts);
  const old = loadYear();
  const { burn, burnDaily, dailyPoints, latestRound, staking } = await computeBurn(old, ts);
  let activeValidators = null;
  try { activeValidators = await fetchActiveValidators(); } catch (_) {}

  // 逐日销毁量序列：合并历史与新增轮次，按轮次去重，保留近一年滚动窗口
  const byRound = new Map();
  for (const p of dailySeriesFrom(old)) {
    if (p.round) byRound.set(p.round, p);
    else byRound.set('d:' + p.date, p);
  }
  for (const p of dailyPoints) byRound.set(p.round, p);
  const cutoff = Date.parse(new Date(ts - WINDOW_DAYS * 86400e3 + 8 * 3600e3).toISOString().slice(0, 10) + 'T00:00:00Z');
  const burnDailySeries = Array.from(byRound.values())
    .filter(p => p.date && Date.parse(p.date + 'T00:00:00Z') >= cutoff)
    .sort((a, b) => a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));
  const burnDailyReported = burnDailySeries.slice().reverse().find(p => p.v > 0) || null;

  const series = (old ? old.series : []).filter(p => p && p.date && p.date !== date);
  const point = {
    date, ts, round: latestRound,
    burn, burnDaily, btcStaked: staking.btcStaked, coreStaked: staking.coreStaked,
    activeValidators: activeValidators !== null ? activeValidators :
      (old && old.series.length ? old.series[old.series.length - 1].activeValidators : null),
    validatorCap: VALIDATOR_CAP
  };
  series.push(point);
  series.sort((a, b) => a.ts - b.ts);
  const trimmed = series.filter(p => Date.parse(p.date + 'T00:00:00Z') >= cutoff);
  const latest = Object.assign({}, point, { burnDailyReported });

  const out = {
    generatedAt: ts, date, range: '1y', windowDays: WINDOW_DAYS,
    latest,
    sources: (old && old.sources) || {
      burn: 'Core Staking API /staking/summary/rewards?round=N · rewardsBurnt（1 轮≈1 天，每日销毁量）',
      btcStaked: 'Core Archive RPC BTCStake candidateMap + 官方 Staking API 校准',
      coreStaked: 'Core Archive RPC CoreAgent 历史余额 + 官方 Staking API 校准',
      activeValidators: 'Core Archive RPC ValidatorSet getValidators()'
    },
    notes: (old && old.notes) || {
      burn: '每日销毁量取官方每轮 rewardsBurnt；官方接口自第 20746 轮（2026-10-20）起返回 0，图中按无新增上报记为 0',
      activeValidators: '链上实际出块验证者集合大小，设计上限 31 个；与 Staking API 活跃候选数口径不同'
    },
    burnDailySeries,
    series: trimmed
  };
  const text = JSON.stringify(out);
  for (const f of YEAR_FILES) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  const legacy = Object.assign({}, out, { date, series: trimmed });
  for (const f of OLD_FILES) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(legacy));
  }
  console.log('[onchain] ' + date + ' burnDaily=' + burnDaily + ' CORE | burn1y=' + burn +
    ' | btcStaked=' + staking.btcStaked + ' BTC | coreStaked=' + staking.coreStaked +
    ' CORE | validators=' + point.activeValidators + '/' + VALIDATOR_CAP +
    ' | round=' + latestRound + ' | points=' + trimmed.length + ' | dailyPoints=' + burnDailySeries.length);
  return out;
}
module.exports = { run, fetchStaking, fetchRoundBurnt, fetchActiveValidators, VALIDATOR_CAP, beijingDate };
