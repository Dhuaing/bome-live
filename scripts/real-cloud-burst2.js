#!/usr/bin/env node
/**
 * 真实云函数第二轮探针：缓存命中 + 纯 DB 读并发
 * 前置：cli.bat auto --project D:\projects\bome-live --auto-port 9420
 */
const path = require('path');
// 自动化驱动不在项目依赖里：用 AUTOMATOR_DIR 指向本机安装目录
const AUTOMATOR_DIR =
  process.env.AUTOMATOR_DIR ||
  'C:\\Users\\23374\\AppData\\Local\\Temp\\opencode\\automator\\node_modules';
const automator = require(path.join(AUTOMATOR_DIR, 'miniprogram-automator'));

const WS = process.env.AUTO_WS || 'ws://127.0.0.1:9420';
const KNOWN_ID = '54681081079';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function main() {
  const mp = await automator.connect({ wsEndpoint: WS });
  const call = (name, data) =>
    mp.evaluate(
      (fnName, fnData) =>
        new Promise((resolve) => {
          const start = Date.now();
          wx.cloud.callFunction({
            name: fnName,
            data: fnData,
            success: (r) => resolve({ ok: true, ms: Date.now() - start, result: r.result }),
            fail: (e) => resolve({ ok: false, ms: Date.now() - start, error: String(e.errMsg || e) })
          });
        }),
      name,
      data
    );

  console.log('== 同一 uniqueId 连续 10 次（看缓存）==');
  const sources = {};
  for (let i = 0; i < 10; i++) {
    const r = await call('getStreamerStatus', { uniqueId: KNOWN_ID });
    const src = r.ok && r.result && r.result.data ? r.result.data.source : 'err';
    sources[src] = (sources[src] || 0) + 1;
    console.log(`  #${i + 1} ${r.ms}ms code=${r.ok ? r.result.code : 'ERR'} source=${src}`);
  }
  console.log('  来源分布:', sources);

  async function burst(name, data, n, c) {
    let next = 0;
    const lat = [];
    const errs = [];
    async function worker() {
      for (;;) {
        const i = next++;
        if (i >= n) return;
        const r = await call(name, data);
        lat.push(r.ms);
        if (!r.ok || !r.result || r.result.code !== 0) {
          errs.push(r.ok ? r.result : r);
        }
      }
    }
    const t0 = Date.now();
    await Promise.all(Array.from({ length: Math.min(c, n) }, worker));
    console.log(
      `[${name}] n=${n} c=${c} ok=${n - errs.length} p50=${pct(lat, 50)}ms p95=${pct(lat, 95)}ms ` +
        `p99=${pct(lat, 99)}ms wall=${Date.now() - t0}ms`
    );
    for (const e of errs.slice(0, 3)) console.log('  err:', JSON.stringify(e).slice(0, 160));
  }

  console.log('== 单发基线（串行各 5 次）==');
  for (const [name, data] of [
    ['getUserFollows', {}],
    ['notifyQuota', { action: 'get' }]
  ]) {
    const lat = [];
    for (let i = 0; i < 5; i++) {
      const r = await call(name, data);
      lat.push(r.ms);
      console.log(`  ${name} #${i + 1} ${r.ms}ms code=${r.ok ? r.result.code : 'ERR'}`);
    }
    console.log(`  ${name} 单发 p50=${pct(lat, 50)}ms`);
  }

  await burst('getUserFollows', {}, 30, 15);
  await burst('notifyQuota', { action: 'get' }, 30, 15);
  await sleep(300);
  await mp.disconnect();
}

main().catch((e) => {
  console.error('[burst2] 崩溃:', e);
  process.exit(2);
});
