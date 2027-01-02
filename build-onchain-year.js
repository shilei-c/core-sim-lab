'use strict';
/**
 * 一次性回填 CORE 链上四项指标的近一年（365 天）真实历史序列
 * ------------------------------------------------------------
 * 数据源（全部免费、免密钥）：
 *  1) CORE 协议累计销毁量：Core 官方 Staking API /staking/summary/rewards?round=N
 *     逐轮累加 rewardsBurnt（1 轮 ≈ 1 天；含 2026-09-03 硬分叉一次性大额销毁）
 *  2) BTC 抵押量：Core 官方归档 RPC eth_call BTCStake(0x...1014).candidateMap(op)
 *     按当前官方 Staking API stakedBTCAmount 校准（历史相对变化为真实链上数据）
 *  3) CORE 抵押量：Core 官方归档 RPC eth_getBalance(CoreAgent 0x...1011, block)
 *     按当前官方 Staking API stakedCoreAmount 校准（历史相对变化为真实链上数据）
 *  4) 实际出块节点数：Core 官方归档 RPC eth_call ValidatorSet(0x...1000).getValidators()
 *     返回数组长度即当前出块验证者数（设计上限 31）
 */
const fs = require('fs');
const path = require('path');
const { selector } = require('./lib/keccak');

const ROOT = __dirname;
const OUT_FILES = [
  path.join(ROOT, 'data', 'onchain-year.json'),
  path.join(ROOT, 'docs', 'data', 'onchain-year.json')
];
const ARCHIVE_RPC = 'https://rpcar.coredao.org';
const STAKING_API = 'https://staking-api.coredao.org/staking/summary/overall';
const REWARDS_API = 'https://staking-api.coredao.org/staking/summary/rewards?round=';
const VALIDATORS_API = 'https://staking-api.coredao.org/staking/status/validators';
const ADDR = {
  Validator: '0x0000000000000000000000000000000000001000',
  CoreAgent: '0x0000000000000000000000000000000000001011',
  BTCStake: '0x0000000000000000000000000000000000001014'
};
const VALIDATOR_CAP = 31;
const DAYS = 365;
const STEP_DAYS = Number(process.env.ONCHAIN_STEP || 2); // 每 2 天一个真实链上采样点

const SEL = {
  getValidators: selector('getValidators()'),
  candidateMap: selector('candidateMap(address)')
};

const pad = a => BigInt(a).toString(16).padStart(64, '0');
function round(v, d) { const p = 10 ** d; return Math.round(v * p) / p; }
function bjDate(ts) { return new Date(ts + 8 * 3600e3).toISOString().slice(0, 10); }
function unitsToNumber(raw, dec) {
  const v = BigInt(String(raw));
  if (v < 0n) return 0;
  const b = 10n ** BigInt(dec);
  return Number(v / b) + Number(v % b) / Number(b);
}

async function rpc(method, params, timeout = 20000) {
  for (let k = 0; k < 3; k++) {
    try {
      const r = await fetch(ARCHIVE_RPC, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeout)
      });
      const j = await r.json();
      if (j.result !== undefined) return j.result;
      throw new Error(j.error && j.error.message || 'rpc null');
    } catch (e) {
      if (k === 2) throw e;
      await new Promise(x => setTimeout(x, 600 * (k + 1)));
    }
  }
}
function words(hex) {
  if (!hex || hex === '0x') return [];
  const h = hex.slice(2); const out = [];
  for (let i = 0; i < h.length; i += 64) out.push(BigInt('0x' + h.slice(i, i + 64)));
  return out;
}
async function pool(list, n, fn) {
  let i = 0; const out = new Array(list.length);
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < list.length) { const k = i++; out[k] = await fn(list[k]); }
  }));
  return out;
}

async function fetchRewards(rounds) {
  const out = {};
  await pool(rounds, 5, async r => {
    for (let k = 0; k < 4; k++) {
      try {
        const res = await fetch(REWARDS_API + r, { signal: AbortSignal.timeout(10000) });
        const j = await res.json();
        out[r] = Number(j.data && j.data.rewardsBurnt || 0) / 1e18;
        return;
      } catch (_) { await new Promise(x => setTimeout(x, 400 * (k + 1))); }
    }
    out[r] = 0;
  });
  return out;
}

async function sampleBlock(blockHex, ops) {
  const v = words(await rpc('eth_call', [{ to: ADDR.Validator, data: '0x' + SEL.getValidators }, blockHex]));
  const off = Number(v[0] || 0n);
  const activeValidators = Number(v[off / 32] || 0n);
  const coreRaw = Number(BigInt(await rpc('eth_getBalance', [ADDR.CoreAgent, blockHex]) || '0x0')) / 1e18;
  const btcRows = await pool(ops, 10, async op =>
    words(await rpc('eth_call', [{ to: ADDR.BTCStake, data: '0x' + SEL.candidateMap + pad(op) }, blockHex])));
  const btcRaw = Number(btcRows.reduce((a, w) => a + (w[0] || 0n), 0n)) / 1e8;
  return { activeValidators, coreRaw, btcRaw };
}

(async () => {
  const t0 = Date.now();
  const overall = (await (await fetch(STAKING_API)).json()).data;
  const latestRound = Number(overall.latestRound);
  const officialCore = unitsToNumber(overall.stakedCoreAmount, 18);
  const officialBtc = unitsToNumber(overall.stakedBTCAmount, 8);
  const vlist = (await (await fetch(VALIDATORS_API)).json()).data;
  const ops = vlist.validatorsList.map(v => v.operatorAddress);
  console.log('official:', { latestRound, officialBtc, officialCore, ops: ops.length });

  // 近一年轮次销毁量（1 轮 = 1 天）
  const roundStart = latestRound - DAYS + 1;
  const rounds = [];
  for (let r = roundStart; r <= latestRound; r++) rounds.push(r);
  const burntByRound = await fetchRewards(rounds);
  const burnCumByRound = {};
  let acc = 0;
  for (const r of rounds) { acc += burntByRound[r]; burnCumByRound[r] = acc; }
  console.log('burn cumulative 1y:', acc.toFixed(2), 'CORE | rounds', rounds.length);

  // 用最新区块校准链上代理量到官方口径
  const tip = Number(await rpc('eth_blockNumber', []));
  const tipHex = '0x' + tip.toString(16);
  const latestSample = await sampleBlock(tipHex, ops);
  const coreScale = officialCore / latestSample.coreRaw;
  const btcScale = officialBtc / latestSample.btcRaw;
  console.log('latest sample:', latestSample, 'scales:', { coreScale, btcScale });

  // 定位近一年区块区间
  const tipBlk = await rpc('eth_getBlockByNumber', [tipHex, false]);
  const tipTs = Number(tipBlk.timestamp) * 1000;
  const startTs = tipTs - DAYS * 86400 * 1000;

  // 每日销毁量（1 轮≈1 天，官方每轮 rewardsBurnt 即为当日销毁量）
  const roundDate = {};
  for (let i = 0; i < rounds.length; i++) {
    roundDate[rounds[i]] = bjDate(tipTs - (rounds.length - 1 - i) * 86400 * 1000);
  }
  const burnDailyByRound = {};
  const burnDailySeries = rounds.map(r => {
    const v = round(burntByRound[r], 2);
    burnDailyByRound[r] = v;
    return { date: roundDate[r], round: r, v };
  });
  const burnDailyReported = burnDailySeries.slice().reverse().find(p => p.v > 0) || null;
  console.log('burn daily reported:', burnDailyReported);
  // Core 约 2 秒/块，先粗估再用时间戳二分修正
  let lo = Math.max(1, tip - Math.round(DAYS * 86400 / 2.1) - 50000);
  let hi = tip;
  for (let k = 0; k < 22; k++) {
    const mid = Math.floor((lo + hi) / 2);
    const b = await rpc('eth_getBlockByNumber', ['0x' + mid.toString(16), false]);
    if (Number(b.timestamp) * 1000 < startTs) lo = mid + 1; else hi = mid;
  }
  const startBlock = lo;
  console.log('block range:', startBlock, '->', tip, 'span', tip - startBlock);

  // 按日期采样（每 STEP_DAYS 天一个真实链上点）
  const dates = [];
  for (let d = DAYS - 1; d >= 0; d -= STEP_DAYS) dates.push(bjDate(tipTs - d * 86400 * 1000));
  if (dates[dates.length - 1] !== bjDate(tipTs)) dates.push(bjDate(tipTs));
  const BN = Math.round((tip - startBlock) / DAYS);
  const samples = [];
  for (let idx = 0; idx < dates.length; idx++) {
    const date = dates[idx];
    const daysAgo = Math.round((tipTs - Date.parse(date + 'T00:00:00Z') + 8 * 3600e3) / 86400e3);
    const blk = Math.max(startBlock, Math.min(tip, tip - daysAgo * BN));
    const hex = '0x' + blk.toString(16);
    const s = idx === dates.length - 1 ? latestSample : await sampleBlock(hex, ops);
    const blkInfo = await rpc('eth_getBlockByNumber', [hex, false]);
    const rIdx = Math.min(rounds.length - 1, Math.max(0, rounds.length - 1 - daysAgo));
    samples.push({
      date,
      ts: Number(blkInfo.timestamp) * 1000,
      block: blk,
      round: rounds[rIdx],
      burn: round(burnCumByRound[rounds[rIdx]], 2),
      burnDaily: burnDailyByRound[rounds[rIdx]],
      btcStaked: round(s.btcRaw * btcScale, 4),
      coreStaked: round(s.coreRaw * coreScale, 2),
      activeValidators: s.activeValidators,
      validatorCap: VALIDATOR_CAP
    });
    if (idx % 20 === 0 || idx === dates.length - 1) {
      console.log('  progress', idx + 1, '/', dates.length, date, 'burn', samples[samples.length - 1].burn,
        'btc', samples[samples.length - 1].btcStaked, 'core', samples[samples.length - 1].coreStaked,
        'validators', samples[samples.length - 1].activeValidators, 'elapsed', ((Date.now() - t0) / 1000).toFixed(0) + 's');
    }
  }
  // 保证最后一点与官方实时快照严格一致
  const last = samples[samples.length - 1];
  last.btcStaked = round(officialBtc, 4);
  last.coreStaked = round(officialCore, 2);
  last.activeValidators = latestSample.activeValidators;
  last.burn = round(acc, 2);
  last.burnDaily = burnDailyByRound[latestRound];
  last.round = latestRound;

  const out = {
    generatedAt: Date.now(),
    range: '1y',
    windowDays: DAYS,
    latest: {
      date: last.date, ts: last.ts, burn: last.burn, burnDaily: last.burnDaily,
      burnDailyReported, btcStaked: last.btcStaked,
      coreStaked: last.coreStaked, activeValidators: last.activeValidators,
      validatorCap: VALIDATOR_CAP, latestRound
    },
    sources: {
      burn: 'Core Staking API /staking/summary/rewards?round=N · rewardsBurnt（1 轮≈1 天，每日销毁量）',
      btcStaked: 'Core Archive RPC ' + ADDR.BTCStake + ' candidateMap + 官方 Staking API 校准',
      coreStaked: 'Core Archive RPC ' + ADDR.CoreAgent + ' 历史余额 + 官方 Staking API 校准',
      activeValidators: 'Core Archive RPC ' + ADDR.Validator + ' getValidators()'
    },
    notes: {
      burn: '每日销毁量取官方每轮 rewardsBurnt（含 2026-08-29~09-02 硬分叉集中销毁峰值）；官方接口自第 20746 轮（2026-10-20）起返回 0，图中按无新增上报记为 0；与链上 Burn 地址约 623 万静态余额口径不同',
      activeValidators: '链上实际出块验证者集合大小，设计上限 31 个；与 Staking API 活跃候选数口径不同'
    },
    burnDailySeries,
    series: samples
  };
  const text = JSON.stringify(out);
  for (const f of OUT_FILES) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  console.log('DONE points', samples.length, 'elapsed', ((Date.now() - t0) / 1000).toFixed(0) + 's', '->', OUT_FILES[0]);
})();
