'use strict';
/**
 * CORE 链上统计数据采集（每日错峰更新 1 次，续写近一年历史序列）
 * --------------------------------------------------------------
 * 全部使用免费、免密钥的 Core 官方接口：
 *  1) CORE 累计销毁量：官方 Staking API /staking/summary/rewards?round=N
 *     逐轮累加 rewardsBurnt（近一年窗口，1 轮≈1 天；含 2026-09-03 硬分叉大额销毁）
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
async function computeBurnCumulative(old) {
  const staking = await fetchStaking();
  const lr = staking.latestRound;
  const last = old && old.series && old.series[old.series.length - 1];
  if (last && last.round && last.burn !== undefined && lr <= last.round) {
    return { burn: last.burn, latestRound: lr, staking };
  }
  if (last && last.round && last.burn !== undefined && lr - last.round <= 7) {
    let acc = last.burn;
    for (let r = last.round + 1; r <= lr; r++) acc += await fetchRoundBurnt(r);
    return { burn: round(acc, 2), latestRound: lr, staking };
  }
  const start = lr - WINDOW_DAYS + 1;
  let acc = 0;
  for (let r = start; r <= lr; r++) acc += await fetchRoundBurnt(r);
  return { burn: round(acc, 2), latestRound: lr, staking };
}
async function run() {
  const ts = Date.now();
  const date = beijingDate(ts);
  const old = loadYear();
  const { burn, latestRound, staking } = await computeBurnCumulative(old);
  let activeValidators = null;
  try { activeValidators = await fetchActiveValidators(); } catch (_) {}

  const series = (old ? old.series : []).filter(p => p && p.date && p.date !== date);
  const point = {
    date, ts, round: latestRound,
    burn, btcStaked: staking.btcStaked, coreStaked: staking.coreStaked,
    activeValidators: activeValidators !== null ? activeValidators :
      (old && old.series.length ? old.series[old.series.length - 1].activeValidators : null),
    validatorCap: VALIDATOR_CAP
  };
  series.push(point);
  series.sort((a, b) => a.ts - b.ts);
  const cutoff = Date.parse(new Date(ts - WINDOW_DAYS * 86400e3 + 8 * 3600e3).toISOString().slice(0, 10) + 'T00:00:00Z');
  const trimmed = series.filter(p => Date.parse(p.date + 'T00:00:00Z') >= cutoff);

  const out = {
    generatedAt: ts, date, range: '1y', windowDays: WINDOW_DAYS,
    latest: point,
    sources: (old && old.sources) || {
      burn: 'Core Staking API /staking/summary/rewards?round=N · rewardsBurnt 逐轮累加（1 轮≈1 天）',
      btcStaked: 'Core Archive RPC BTCStake candidateMap + 官方 Staking API 校准',
      coreStaked: 'Core Archive RPC CoreAgent 历史余额 + 官方 Staking API 校准',
      activeValidators: 'Core Archive RPC ValidatorSet getValidators()'
    },
    notes: (old && old.notes) || {},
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
  console.log('[onchain] ' + date + ' burn=' + burn + ' CORE | btcStaked=' + staking.btcStaked +
    ' BTC | coreStaked=' + staking.coreStaked + ' CORE | validators=' + point.activeValidators +
    '/' + VALIDATOR_CAP + ' | round=' + latestRound + ' | points=' + trimmed.length);
  return out;
}
module.exports = { run, fetchStaking, fetchRoundBurnt, fetchActiveValidators, VALIDATOR_CAP, beijingDate };
