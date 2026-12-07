#!/usr/bin/env node
/**
 * 真机并发双击「关注」探针（真实云函数 + 真实数据库，可自清理）
 *
 * 模拟用户快速连点 / 网络重试导致同一 uniqueId 并发 follow：
 *   A) 2 路并发 follow
 *   B) 5 路并发 follow
 *   C) 串行 follow 两次
 *   D) follow 与 unfollow 并发
 * 结束后统一 unfollow 清理临时号，并核对关注数回到基线。
 *
 * 前置：cli.bat auto --project D:\projects\bome-live --auto-port 9420
 */
const path = require('path');
// 自动化驱动不在项目依赖里：用 AUTOMATOR_DIR 指向本机安装目录
const AUTOMATOR_DIR =
  process.env.AUTOMATOR_DIR ||
  'C:\\Users\\23374\\AppData\\Local\\Temp\\opencode\\automator\\node_modules';
const automator = require(path.join(AUTOMATOR_DIR, 'miniprogram-automator'));

const WS = process.env.AUTO_WS || 'ws://127.0.0.1:9420';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = Date.now().toString(36);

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
  const follow = (id) => call('toggleFollow', { uniqueId: id, action: 'follow' });
  const unfollow = (id) => call('toggleFollow', { uniqueId: id, action: 'unfollow' });
  const list = () => call('getUserFollows', {});

  const ids = [];
  const makeId = (name) => {
    const id = `dtap${tag}${name}`;
    ids.push(id);
    return id;
  };

  const base = await list();
  const baseIds = (base.result && base.result.data && base.result.data.followedIds) || [];
  console.log(`[baseline] code=${base.result && base.result.code} count=${baseIds.length}`);

  async function scenario(label, id, n) {
    console.log(`\n== ${label} uniqueId=${id} n=${n} ==`);
    const rs = await Promise.all(Array.from({ length: n }, () => follow(id)));
    for (const [i, r] of rs.entries()) {
      const res = r.result || {};
      console.log(
        `  #${i + 1} ${r.ms}ms ok=${r.ok} code=${res.code} msg=${String(res.message || r.error || '').slice(0, 80)}`
      );
    }
    const after = await list();
    const afterIds = (after.result && after.result.data && after.result.data.followedIds) || [];
    console.log(`  列表含该号: ${afterIds.includes(id)}  当前关注数: ${afterIds.length}`);
  }

  await scenario('A 两路并发 follow（双击）', makeId('a'), 2);
  await scenario('B 五路并发 follow', makeId('b'), 5);

  console.log('\n== C 串行 follow 两次 ==');
  const idc = makeId('c');
  for (let i = 0; i < 2; i++) {
    const r = await follow(idc);
    console.log(`  #${i + 1} ${r.ms}ms code=${r.result && r.result.code} msg=${r.result && r.result.message}`);
  }

  console.log('\n== D follow 与 unfollow 并发 ==');
  const idd = makeId('d');
  const rd = await Promise.all([follow(idd), unfollow(idd)]);
  for (const [i, r] of rd.entries()) {
    console.log(`  #${i + 1} ${r.ms}ms code=${r.result && r.result.code} msg=${r.result && r.result.message}`);
  }
  const afterD = await list();
  const idsD = (afterD.result && afterD.result.data && afterD.result.data.followedIds) || [];
  console.log(`  并发后列表含该号: ${idsD.includes(idd)}（最终状态取决于完成顺序，仅记录）`);

  console.log('\n== 清理 ==');
  for (const id of ids) {
    const r = await unfollow(id);
    const res = r.result || {};
    if (res.code !== 0) console.log(`  清理 ${id} 返回 code=${res.code} msg=${res.message}`);
  }
  await sleep(300);
  const final = await list();
  const finalIds = (final.result && final.result.data && final.result.data.followedIds) || [];
  const leaked = ids.filter((id) => finalIds.includes(id));
  console.log(`[cleanup] 剩余临时号: ${leaked.length} 关注数: ${finalIds.length}（基线 ${baseIds.length}）`);
  if (leaked.length) console.log('  leaked:', leaked.join(','));

  await mp.disconnect();
  process.exitCode = leaked.length ? 1 : 0;
}

main().catch((e) => {
  console.error('[doubletap] 崩溃:', e);
  process.exit(2);
});
