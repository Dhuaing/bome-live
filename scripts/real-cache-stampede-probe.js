#!/usr/bin/env node
/**
 * 缓存击穿（stampede）探针
 *
 * 同一 uniqueId 在缓存过期后并发 N 路请求：
 * - 若只有 1 路 ssr、其余 ssr-cache → 有并发去重
 * - 若 N 路全部 ssr → 缓存击穿，N 路同时回源抖音
 */
const path = require('path');
// 自动化驱动不在项目依赖里：用 AUTOMATOR_DIR 指向本机安装目录
const AUTOMATOR_DIR =
  process.env.AUTOMATOR_DIR ||
  'C:\\Users\\23374\\AppData\\Local\\Temp\\opencode\\automator\\node_modules';
const automator = require(path.join(AUTOMATOR_DIR, 'miniprogram-automator'));
const WS = process.env.AUTO_WS || 'ws://127.0.0.1:9420';
const IDS = ['54681081079', '32707556121qu', '66611144541'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const mp = await automator.connect({ wsEndpoint: WS });
  const call = (data) =>
    mp.evaluate(
      (fnData) =>
        new Promise((resolve) => {
          const start = Date.now();
          wx.cloud.callFunction({
            name: 'getStreamerStatus',
            data: fnData,
            success: (r) => resolve({ ms: Date.now() - start, result: r.result }),
            fail: (e) => resolve({ ms: Date.now() - start, error: String(e.errMsg || e) })
          });
        }),
      data
    );

  for (const id of IDS) {
    console.log(`\n== ${id}：等待 30s 让缓存过期 ==`);
    await sleep(30000);
    const n = 10;
    const rs = await Promise.all(Array.from({ length: n }, () => call({ uniqueId: id })));
    const dist = {};
    for (const r of rs) {
      const src = r.result && r.result.data ? r.result.data.source : r.error ? 'error' : '-';
      dist[src] = (dist[src] || 0) + 1;
    }
    console.log(`  并发 ${n} 路来源分布:`, dist);
    console.log(`  耗时: ${rs.map((r) => r.ms).join(',')}`);
  }
  await mp.disconnect();
}
main().catch((e) => {
  console.error('[stampede] 崩溃:', e);
  process.exit(2);
});
