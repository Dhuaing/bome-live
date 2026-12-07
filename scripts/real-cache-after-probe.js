#!/usr/bin/env node
/** 缓存 TTL / 单飞上线后的只读复测 */
const path = require('path');
const AUTOMATOR_DIR =
  process.env.AUTOMATOR_DIR ||
  'C:\\Users\\23374\\AppData\\Local\\Temp\\opencode\\automator\\node_modules';
const automator = require(path.join(AUTOMATOR_DIR, 'miniprogram-automator'));

const WS = process.env.AUTO_WS || 'ws://127.0.0.1:9420';
const ID = '54681081079';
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
  const srcOf = (r) => (r.ok && r.result && r.result.data ? r.result.data.source : 'err');

  if (process.env.HEALTH_ONLY) {
    const score = await call('metaReader', { mode: 'health' });
    console.log('health:', JSON.stringify(score.result).slice(0, 400));
    const meta = await call('metaReader', {});
    console.log('meta:', JSON.stringify(meta.result).slice(0, 1400));
    await mp.disconnect();
    return;
  }

  console.log('== 串行 10 次（看 TTL 90s 是否生效）==');
  const seq = [];
  for (let i = 0; i < 10; i++) {
    const r = await call('getStreamerStatus', { uniqueId: ID });
    seq.push(r.ms);
    console.log(`  #${i + 1} ${r.ms}ms code=${r.ok ? r.result.code : 'ERR'} source=${srcOf(r)}`);
  }
  console.log(`  串行 p50=${pct(seq, 50)}ms p95=${pct(seq, 95)}ms`);

  await sleep(1500);
  console.log('\n== 并发 10 次（看单飞/缓存）==');
  const rs = await Promise.all(Array.from({ length: 10 }, () => call('getStreamerStatus', { uniqueId: ID })));
  const dist = {};
  for (const r of rs) dist[srcOf(r)] = (dist[srcOf(r)] || 0) + 1;
  console.log('  来源分布:', dist);
  console.log(`  并发 p50=${pct(rs.map((r) => r.ms), 50)}ms p95=${pct(rs.map((r) => r.ms), 95)}ms`);

  console.log('\n== 巡检心跳（metaReader health）==');
  const health = await call('metaReader', { mode: 'health' });
  console.log('  ', JSON.stringify(health.result).slice(0, 400));

  await mp.disconnect();
}
main().catch((e) => {
  console.error('[cache-after] 崩溃:', e);
  process.exit(2);
});
