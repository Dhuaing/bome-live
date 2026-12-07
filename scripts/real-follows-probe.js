#!/usr/bin/env node
/** 只读：当前 openid 的关注列表（排查测试残留） */
const path = require('path');
const AUTOMATOR_DIR =
  process.env.AUTOMATOR_DIR ||
  'C:\\Users\\23374\\AppData\\Local\\Temp\\opencode\\automator\\node_modules';
const automator = require(path.join(AUTOMATOR_DIR, 'miniprogram-automator'));
const WS = process.env.AUTO_WS || 'ws://127.0.0.1:9420';

async function main() {
  const mp = await automator.connect({ wsEndpoint: WS });
  const res = await mp.evaluate(
    () =>
      new Promise((resolve) => {
        wx.cloud.callFunction({
          name: 'getUserFollows',
          data: {},
          success: (r) => resolve(r.result),
          fail: (e) => resolve({ code: -1, message: String(e.errMsg || e) })
        });
      })
  );
  const d = (res && res.data) || {};
  const ids = d.followedIds || [];
  console.log(`code=${res && res.code} count=${ids.length}`);
  for (const s of d.streamers || []) {
    console.log(`  ${s.uniqueId}  name=${s.name || ''}  createdAt=${s.createdAt || ''}`);
  }
  await mp.disconnect();
}
main().catch((e) => {
  console.error('[follows] 崩溃:', e);
  process.exit(2);
});
