#!/usr/bin/env node
/**
 * 多币成交明细变动监控 → 个人微信推送（多通道自动识别）
 *
 * 监控币种：CORE / MMT / STX，每币独立指纹、互不干扰。
 *  1. CORE 读 docs/data/backtest.json 的 12m 窗口最新成交；
 *     MMT / STX 读 docs/data/multicoin.json 对应币种的 12m 窗口最新成交。
 *  2. 用 "时间戳_方向" 作为成交指纹（价格会随实时价微调，不进指纹以免重复推送）。
 *  3. 与状态文件 data/trade-notify-state.json 中该币的已推送指纹对比：
 *     - 首次运行（无该币记录）：推送一条「当前最新成交」并记为基线，便于确认纳入监控；
 *       设置 SKIP_BASELINE_PUSH=1 可改为只记基线、不推送。
 *     - 指纹变化：推送消息，成功后写回状态文件。
 *     - 指纹未变：什么都不做。
 *  4. 状态文件 v2 按币种存放指纹；旧版单币格式会自动迁移为 CORE 的记录。
 *
 * 推送通道（按优先级自动选第一个已配置的，个人微信优先）：
 *  1. SERVERCHAN_SENDKEY  Server酱 → 个人微信「Server酱」服务号（免费 5 条/天）
 *  2. PUSHPLUS_TOKEN      PushPlus 推送加 → 个人微信服务号（免费 200 条/天）
 *  3. WECOM_WEBHOOK       企业微信群机器人（旧通道，保留兼容）
 *  均未配置则跳过推送，不报错。
 *
 * 环境变量：
 *   SERVERCHAN_SENDKEY   Server酱 SendKey（SCT 开头；sctp 开头会自动走 ft07 域名）
 *   PUSHPLUS_TOKEN       PushPlus token
 *   WECOM_WEBHOOK        企业微信群机器人 Webhook 地址
 *   DRY_RUN=1            本地测试：只打印将要发送的内容，不真正发送、不写状态文件
 *   SKIP_BASELINE_PUSH=1 首次运行的币只记录基线、不推送（默认会推送一条当前最新成交）
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = __dirname;
const BACKTEST = path.join(ROOT, 'docs', 'data', 'backtest.json');
const MULTICOIN = path.join(ROOT, 'docs', 'data', 'multicoin.json');
const STATE_FILE = path.join(ROOT, 'data', 'trade-notify-state.json');
const COINS = ['CORE', 'MMT', 'STX'];
const DRY_RUN = process.env.DRY_RUN === '1';
const SKIP_BASELINE_PUSH = process.env.SKIP_BASELINE_PUSH === '1';

const SERVERCHAN_KEY = process.env.SERVERCHAN_SENDKEY || '';
const PUSHPLUS_TOKEN = process.env.PUSHPLUS_TOKEN || '';
const WECOM_WEBHOOK = process.env.WECOM_WEBHOOK || '';

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return null; }
}

/** 通用 HTTP 请求：支持 JSON 与表单两种 body */
function request(url, body, form) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = form
      ? Buffer.from(new URLSearchParams(body).toString(), 'utf8')
      : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = form
      ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': data.length }
      : { 'Content-Type': 'application/json', 'Content-Length': data.length };
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST', headers
    }, res => {
      let buf = '';
      res.on('data', d => buf += d);
      res.on('end', () => resolve({ code: res.statusCode, body: buf }));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

/** 取某币 12m 窗口的最新一笔成交（五区间口径一致，统一取最长窗口） */
function latestTradeOf(sym) {
  let rows;
  if (sym === 'CORE') {
    const bt = readJson(BACKTEST);
    rows = bt && bt.results && bt.results['12m'];
  } else {
    const mc = readJson(MULTICOIN);
    const coin = mc && mc.coins && mc.coins[sym];
    rows = coin && coin.results && coin.results['12m'];
  }
  const row = Array.isArray(rows) ? rows[0] : rows;
  const ledger = row && row.tradeLedger;
  return Array.isArray(ledger) && ledger.length ? ledger[0] : null;
}

/** 构造通用消息：标题 + Markdown 正文（个人微信与企业微信通用，不用专有标签） */
function buildMessage(sym, t, isBaseline) {
  const side = t.side === 'buy' ? '买入' : '卖出';
  const pnlLine = (t.side === 'sell' && t.pnl != null)
    ? `\n- 本笔盈亏：**${t.pnl >= 0 ? '+' : ''}${t.pnl} USDT**`
    : '';
  const body = [
    `### ${sym} 模拟交易 · 新成交提醒`,
    `- 时间：**${t.beijing || t.utc || '-'}**（北京时间）`,
    `- 方向：**${side}**`,
    `- 价格：**${t.price}** USDT`,
    `- 数量：${t.amount}`,
    `- 原因：${t.reason || '-'}` + pnlLine,
    ...(isBaseline ? [`> ${sym} 已纳入成交提醒，这是当前最新一笔成交。`] : []),
    ``,
    `> 历史 4H K 线虚拟回测成交，非实盘交易，仅供参考。`
  ].join('\n');
  return { title: `${sym} 成交提醒 · ${side}`, body };
}

/** 选择通道并返回 {name, send} */
function pickChannel() {
  if (SERVERCHAN_KEY) {
    return {
      name: 'Server酱（个人微信）',
      send: async (msg) => {
        // sctp 前缀的 Turbo key 走独立域名：https://{uid}.push.ft07.com/send/{key}.send
        let url;
        const m = SERVERCHAN_KEY.match(/^sctp(\d+)t/);
        if (m) url = `https://${m[1]}.push.ft07.com/send/${SERVERCHAN_KEY}.send`;
        else url = `https://sctapi.ftqq.com/${SERVERCHAN_KEY}.send`;
        const res = await request(url, { title: msg.title, desp: msg.body }, true);
        let ok = false, detail = '';
        try { const j = JSON.parse(res.body); ok = (j.code === 0); detail = 'code=' + j.code + (j.message ? ' ' + j.message : ''); }
        catch (_) { detail = res.body.slice(0, 120); }
        return { ok: res.code === 200 && ok, detail, url };
      }
    };
  }
  if (PUSHPLUS_TOKEN) {
    return {
      name: 'PushPlus（个人微信）',
      send: async (msg) => {
        const res = await request('https://www.pushplus.plus/send', {
          token: PUSHPLUS_TOKEN,
          title: msg.title,
          content: msg.body,
          template: 'markdown'
        });
        let ok = false, detail = '';
        try { const j = JSON.parse(res.body); ok = (j.code === 200); detail = 'code=' + j.code + (j.msg ? ' ' + j.msg : ''); }
        catch (_) { detail = res.body.slice(0, 120); }
        return { ok: res.code === 200 && ok, detail, url: 'https://www.pushplus.plus/send' };
      }
    };
  }
  if (WECOM_WEBHOOK) {
    return {
      name: '企业微信群机器人',
      send: async (msg) => {
        const res = await request(WECOM_WEBHOOK, {
          msgtype: 'markdown', markdown: { content: msg.title + '\n\n' + msg.body }
        });
        let ok = false, detail = '';
        try { const j = JSON.parse(res.body); ok = (j.errcode === 0); detail = 'errcode=' + j.errcode + (j.errmsg ? ' ' + j.errmsg : ''); }
        catch (_) { detail = res.body.slice(0, 120); }
        return { ok: res.code === 200 && ok, detail, url: WECOM_WEBHOOK.split('?')[0] };
      }
    };
  }
  return null;
}

/** 兼容旧版单币状态文件：迁移到 v2 按币种结构 */
function loadState() {
  const raw = readJson(STATE_FILE);
  if (!raw) return null;
  if (raw.coins) return raw;
  return { version: 2, coins: { CORE: raw }, migratedAt: Date.now(), note: '由旧版单币状态迁移' };
}

(async () => {
  const state = loadState();
  const coins = (state && state.coins) || {};
  let stateCleaned = false;
  // 清理已不再监控的币种残留（例如取消 STX 推送后）
  for (const sym of Object.keys(coins)) {
    if (!COINS.includes(sym)) { delete coins[sym]; stateCleaned = true; }
  }
  const records = {};
  let anyChanged = false;
  let anyFailed = false;
  const channel = pickChannel();

  for (const sym of COINS) {
    const t = latestTradeOf(sym);
    if (!t) { console.log(`[notify] ${sym} 无成交记录，跳过`); continue; }

    const fingerprint = `${t.ts}_${t.side}`;
    const prev = coins[sym];
    if (prev && prev.fingerprint === fingerprint) {
      console.log(`[notify] ${sym} 成交未变（${fingerprint}）`);
      continue;
    }
    anyChanged = true;
    const isBaseline = !prev;
    const msg = buildMessage(sym, t, isBaseline);
    const record = {
      fingerprint,
      beijing: t.beijing,
      side: t.side,
      price: t.price,
      ...(isBaseline
        ? { note: SKIP_BASELINE_PUSH ? '首次运行记录的基线成交（未推送）' : '首次推送的基线成交', notifiedAt: Date.now(), channel: channel ? channel.name : '未配置', message: '已推送' }
        : { notifiedAt: Date.now(), channel: channel ? channel.name : '未配置', message: '已推送' })
    };

    if (DRY_RUN) {
      console.log(`[notify][DRY_RUN] ${sym} ${isBaseline ? '首次运行' : '检测到新成交'}`);
      console.log('  通道:', channel ? channel.name : '未配置（将跳过）');
      console.log('  标题:', msg.title);
      console.log('  正文:\n' + msg.body);
      continue;
    }

    // 首次运行：默认推送一条当前最新成交作为基线；SKIP_BASELINE_PUSH=1 时只记录不推送
    if (isBaseline && SKIP_BASELINE_PUSH) {
      records[sym] = record;
      console.log(`[notify] ${sym} 首次运行，已记录基线指纹 ${fingerprint}（未推送）`);
      continue;
    }

    if (!channel) {
      console.log(`[notify] ${sym} 有${isBaseline ? '基线' : '新'}成交但未配置任何推送通道（SERVERCHAN_SENDKEY / PUSHPLUS_TOKEN / WECOM_WEBHOOK），跳过`);
      anyFailed = true;
      continue;
    }

    try {
      console.log(`[notify] ${sym} 推送通道: ${channel.name}`);
      const res = await channel.send(msg);
      if (!res.ok) {
        console.error(`[notify] ${sym} 推送失败`, res.detail);
        anyFailed = true;   // 不写该币状态，下次会重试
        continue;
      }
      records[sym] = record;
      console.log(`[notify] ${sym} 已推送 ${fingerprint}（${res.detail}）`);
    } catch (e) {
      console.error(`[notify] ${sym} 推送异常:`, e.message);
      anyFailed = true;
    }
  }

  if (!DRY_RUN && (Object.keys(records).length || stateCleaned)) {
    const next = { version: 2, coins: { ...coins, ...records }, updatedAt: Date.now() };
    fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2));
    console.log('[notify] 状态已更新:', Object.keys(next.coins).join(', '));
  }

  if (!anyChanged) console.log('[notify] CORE / MMT / STX 成交均未变化，无需推送');
  if (anyFailed) process.exitCode = 1;   // 让 Actions 步骤失败便于发现；失败的币状态不更新，下次重试
})();
