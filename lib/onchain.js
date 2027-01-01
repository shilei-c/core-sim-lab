'use strict';
/**
 * CORE 链上统计数据采集
 * ------------------------------------------------
 * 全部使用 Core 官方免费公开接口（无需 API Key）：
 *  1) CORE 累计销毁量：Core JSON-RPC eth_getBalance(Burn 预编译地址 0x...1008)
 *     —— 该地址为 Core 协议 Burn 合约，其余额即锁入且不可再流通的累计销毁 CORE。
 *  2) BTC 质押量 / CORE 质押量 / 活跃出块节点数：Core Staking API
 *     GET https://staking-api.coredao.org/staking/summary/overall
 *     —— 活跃节点从设计上限 31 个中按混合得分每日选举产生。
 *
 * 按北京时间自然日记录一条历史快照；同一天重复运行会更新当天那条，不产生重复点。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const HISTORY_FILES = [
  path.join(ROOT, 'data', 'onchain-history.json'),
  path.join(ROOT, 'docs', 'data', 'onchain-history.json')
];
const BURN_ADDRESS = '0x0000000000000000000000000000000000001008';
const RPCS = ['https://rpc.coredao.org', 'https://core.drpc.org'];
const STAKING_API = 'https://staking-api.coredao.org/staking/summary/overall';
const VALIDATOR_CAP = 31;
const MAX_POINTS = 400;

function round(v, digits) {
  const p = Math.pow(10, digits);
  return Math.round(v * p) / p;
}

/** 大整数最小单位转普通数值，避免 1e18 精度损失 */
function unitsToNumber(raw, decimals) {
  const val = BigInt(String(raw));
  if (val < 0n) return 0;
  const base = 10n ** BigInt(decimals);
  return Number(val / base) + Number(val % base) / Number(base);
}

function beijingDate(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

async function getJson(url, opts) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, Object.assign({ signal: controller.signal, cache: 'no-store' }, opts || {}));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function retry(fn, times) {
  let lastErr;
  for (let i = 0; i < times; i++) {
    try { return await fn(); }
    catch (e) { lastErr = e; if (i < times - 1) await new Promise(r => setTimeout(r, 1500 * (i + 1))); }
  }
  throw lastErr;
}

/** 采集 CORE 累计销毁量（Burn 预编译地址余额，单位 CORE） */
async function fetchBurn() {
  let lastErr;
  for (const rpc of RPCS) {
    try {
      const j = await retry(() => getJson(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [BURN_ADDRESS, 'latest'] })
      }), 2);
      if (!j || !j.result) throw new Error('empty balance result');
      return round(unitsToNumber(j.result, 18), 2);
    } catch (e) { lastErr = e; }
  }
  throw new Error('Burn RPC 全部不可用: ' + (lastErr && lastErr.message));
}

/** 采集 BTC 质押量、CORE 质押量、活跃出块节点数 */
async function fetchStaking() {
  const j = await retry(() => getJson(STAKING_API), 3);
  const d = j && j.data;
  if (!d || !d.stakedCoreAmount || !d.stakedBTCAmount) {
    throw new Error('Staking API 返回异常: ' + JSON.stringify(j).slice(0, 160));
  }
  return {
    coreStaked: round(unitsToNumber(d.stakedCoreAmount, 18), 2),
    btcStaked: round(unitsToNumber(d.stakedBTCAmount, 8), 4),
    activeValidators: Number(d.activeValidatorCount || 0),
    latestRound: Number(d.latestRound || 0),
    coreStakerCount: Number(d.coreStakerCount || 0),
    btcStakerCount: Number(d.btcStakerCount || 0)
  };
}

function loadHistory() {
  for (const f of HISTORY_FILES) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && Array.isArray(j.series)) return j;
    } catch (_) {}
  }
  return { series: [] };
}

async function run() {
  const ts = Date.now();
  const date = beijingDate(ts);
  let burn = null, staking = null;
  const errors = [];
  try { burn = await fetchBurn(); } catch (e) { errors.push('burn: ' + e.message); }
  try { staking = await fetchStaking(); } catch (e) { errors.push('staking: ' + e.message); }
  if (burn === null && staking === null) throw new Error(errors.join(' | '));

  const old = loadHistory();
  const series = old.series.filter(p => p && p.date && p.date !== date);
  const point = Object.assign({
    date, ts,
    burn,
    btcStaked: staking ? staking.btcStaked : null,
    coreStaked: staking ? staking.coreStaked : null,
    activeValidators: staking ? staking.activeValidators : null,
    validatorCap: VALIDATOR_CAP,
    latestRound: staking ? staking.latestRound : null
  });
  series.push(point);
  series.sort((a, b) => a.ts - b.ts);
  const trimmed = series.slice(-MAX_POINTS);

  const out = {
    generatedAt: ts,
    date,
    latest: point,
    sources: {
      burn: 'Core JSON-RPC · Burn 预编译 ' + BURN_ADDRESS,
      staking: STAKING_API
    },
    series: trimmed
  };
  const text = JSON.stringify(out);
  for (const f of HISTORY_FILES) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  console.log('[onchain] ' + date + ' burn=' + burn + ' CORE | btcStaked=' +
    (staking && staking.btcStaked) + ' BTC | coreStaked=' + (staking && staking.coreStaked) +
    ' CORE | validators=' + (staking && staking.activeValidators) + '/' + VALIDATOR_CAP +
    ' | points=' + trimmed.length + (errors.length ? ' | warn: ' + errors.join('; ') : ''));
  return out;
}

module.exports = { run, fetchBurn, fetchStaking, BURN_ADDRESS, VALIDATOR_CAP, beijingDate };
