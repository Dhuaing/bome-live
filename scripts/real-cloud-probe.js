#!/usr/bin/env node
/**
 * 真机（开发者工具模拟器）用户行为 + 真实云函数探针
 *
 * 前置：已执行
 *   cli.bat auto --project D:\projects\bome-live --auto-port 9420
 *
 * 做的事：
 * 1. 真实 wx.cloud.callFunction 并发读（getStreamerStatus / getUserFollows / notifyQuota get）
 * 2. 关注→取关一个临时抖音号（自动清理，不碰真实主播）
 * 3. 页面切换、快速连点、错误监听
 *
 * 注意：会使用当前开发者工具登录用户的 openid；只做只读 + 可清理的写。
 */
const path = require('path');
// 自动化驱动不在项目依赖里：用 AUTOMATOR_DIR 指向本机安装目录
const AUTOMATOR_DIR =
  process.env.AUTOMATOR_DIR ||
  'C:\\Users\\23374\\AppData\\Local\\Temp\\opencode\\automator\\node_modules';
const automator = require(path.join(AUTOMATOR_DIR, 'miniprogram-automator'));

const WS = process.env.AUTO_WS || 'ws://127.0.0.1:9420';
const KNOWN_ID = '54681081079';
const TEST_ID = `simprobe${Date.now().toString(36)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

async function main() {
  console.log(`[probe] connecting ${WS}`);
  const mp = await automator.connect({ wsEndpoint: WS });
  console.log('[probe] connected');

  const consoleErrors = [];
  const exceptions = [];
  mp.on('console', (msg) => {
    if (msg.type === 'error') consoleErrors.push(String(msg.args ? msg.args.join(' ') : msg).slice(0, 200));
  });
  mp.on('exception', (e) => exceptions.push(String((e && e.message) || e).slice(0, 200)));

  const evaluate = (fn, ...args) => mp.evaluate(fn, ...args);

  // ── 1. 真实云函数并发读 ──
  async function burst(name, data, n, concurrency) {
    const t0 = Date.now();
    let next = 0;
    const lat = [];
    const results = [];
    async function worker() {
      for (;;) {
        const i = next++;
        if (i >= n) return;
        const t = Date.now();
        try {
          const res = await evaluate(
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
          lat.push(Date.now() - t);
          results.push(res);
        } catch (e) {
          lat.push(Date.now() - t);
          results.push({ ok: false, error: String(e.message || e) });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, n) }, worker));
    const ok = results.filter((r) => r.ok && r.result && r.result.code === 0).length;
    console.log(
      `[burst ${name}] n=${n} c=${concurrency} ok=${ok} p50=${pct(lat, 50)}ms p95=${pct(lat, 95)}ms ` +
        `p99=${pct(lat, 99)}ms wall=${Date.now() - t0}ms`
    );
    const bad = results.filter((r) => !r.ok || !r.result || r.result.code !== 0).slice(0, 3);
    for (const b of bad) console.log('  fail sample:', JSON.stringify(b).slice(0, 200));
    return { ok, total: n, results };
  }

  await burst('getStreamerStatus', { uniqueId: KNOWN_ID }, 30, 10);
  await burst('getUserFollows', {}, 10, 5);
  await burst('notifyQuota', { action: 'get' }, 10, 5);

  // ── 2. 关注 → 列表 → 取关（临时号，自动清理）──
  const followRes = await evaluate(
    (fnName, fnData) =>
      new Promise((resolve) => {
        wx.cloud.callFunction({
          name: fnName,
          data: fnData,
          success: (r) => resolve(r.result),
          fail: (e) => resolve({ code: -1, message: String(e.errMsg || e) })
        });
      }),
    'toggleFollow',
    { uniqueId: TEST_ID, name: '探针临时主播', action: 'follow' }
  );
  console.log('[follow]', JSON.stringify(followRes).slice(0, 160));

  const listAfterFollow = await evaluate(
    (fnName) =>
      new Promise((resolve) => {
        wx.cloud.callFunction({
          name: fnName,
          data: {},
          success: (r) => resolve(r.result),
          fail: (e) => resolve({ code: -1, message: String(e.errMsg || e) })
        });
      }),
    'getUserFollows'
  );
  const ids = (listAfterFollow && listAfterFollow.data && listAfterFollow.data.followedIds) || [];
  console.log(`[list] code=${listAfterFollow && listAfterFollow.code} count=${ids.length} containsTest=${ids.includes(TEST_ID)}`);

  const unfollowRes = await evaluate(
    (fnName, fnData) =>
      new Promise((resolve) => {
        wx.cloud.callFunction({
          name: fnName,
          data: fnData,
          success: (r) => resolve(r.result),
          fail: (e) => resolve({ code: -1, message: String(e.errMsg || e) })
        });
      }),
    'toggleFollow',
    { uniqueId: TEST_ID, action: 'unfollow' }
  );
  console.log('[unfollow]', JSON.stringify(unfollowRes).slice(0, 160));

  const listAfterUnfollow = await evaluate(
    (fnName) =>
      new Promise((resolve) => {
        wx.cloud.callFunction({
          name: fnName,
          data: {},
          success: (r) => resolve(r.result),
          fail: (e) => resolve({ code: -1, message: String(e.errMsg || e) })
        });
      }),
    'getUserFollows'
  );
  const ids2 = (listAfterUnfollow && listAfterUnfollow.data && listAfterUnfollow.data.followedIds) || [];
  console.log(`[cleanup] containsTest=${ids2.includes(TEST_ID)} count=${ids2.length}`);

  // ── 3. 页面切换 / 快速连点 ──
  for (const url of ['/pages/home/index', '/pages/subscribe/index', '/pages/mine/index']) {
    try {
      await mp.switchTab(url);
      await sleep(600);
      const page = await mp.currentPage();
      console.log(`[page] ${url} -> ${page && page.path}`);
    } catch (e) {
      console.log(`[page] ${url} 失败: ${String(e.message || e)}`);
    }
  }

  // 快速来回切 tab，模拟用户手滑/连点
  for (let i = 0; i < 8; i++) {
    try {
      await mp.switchTab(i % 2 === 0 ? '/pages/home/index' : '/pages/subscribe/index');
    } catch (e) {
      console.log(`[tab-rapid ${i}] ${String(e.message || e)}`);
    }
  }
  await sleep(800);
  const finalPage = await mp.currentPage();
  console.log(`[tab-rapid] final=${finalPage && finalPage.path}`);

  // 订阅页输入框快速输入 + 空提交（不触发真实关注）
  try {
    await mp.switchTab('/pages/subscribe/index');
    await sleep(500);
    const page = await mp.currentPage();
    const input = await page.$('.addInput');
    if (input) {
      await input.input('   ');
      await sleep(200);
      await input.input('');
    }
    const addBtn = await page.$('.addBtn');
    if (addBtn) {
      await addBtn.tap();
      await sleep(500);
    }
    console.log('[ui] 订阅页空输入提交完成');
  } catch (e) {
    console.log('[ui] 订阅页操作失败:', String(e.message || e));
  }

  await sleep(500);
  console.log(`\n== 前端错误 ==\nconsole.error=${consoleErrors.length} exception=${exceptions.length}`);
  for (const e of consoleErrors.slice(0, 10)) console.log('  console:', e);
  for (const e of exceptions.slice(0, 10)) console.log('  exception:', e);

  await mp.disconnect();
  process.exitCode = exceptions.length ? 1 : 0;
}

main().catch((e) => {
  console.error('[probe] 崩溃:', e);
  process.exit(2);
});
