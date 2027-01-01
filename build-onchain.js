'use strict';
/** 每日错峰采集 CORE 链上四项统计，写入 data/ 与 docs/data/onchain-history.json */
const onchain = require('./lib/onchain');

onchain.run().then(() => process.exit(0)).catch(e => {
  console.error('[onchain] FATAL', e.message);
  process.exit(1);
});
