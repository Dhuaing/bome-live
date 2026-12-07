#!/usr/bin/env node
/** 真实云函数参数校验探针（只读） */
const path = require('path');
// 自动化驱动不在项目依赖里：用 AUTOMATOR_DIR 指向本机安装目录
const AUTOMATOR_DIR =
  process.env.AUTOMATOR_DIR ||
  'C:\\Users\\23374\\AppData\\Local\\Temp\\opencode\\automator\\node_modules';
const automator = require(path.join(AUTOMATOR_DIR, 'miniprogram-automator'));
const WS = process.env.AUTO_WS || 'ws://127.0.0.1:9420';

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

  const cases = [
    ['未知 streamerId', { streamerId: 'unknown-id' }],
    ['空 uniqueId', { uniqueId: '' }],
    ['只有空格', { uniqueId: '   ' }],
    ['200 字符', { uniqueId: 'a'.repeat(200) }],
    ['路径穿越', { uniqueId: '../../etc/passwd' }],
    ['带斜杠', { uniqueId: 'foo/bar' }],
    ['中文', { uniqueId: '主播测试' }],
    ['超长 streamerId', { streamerId: 'x'.repeat(300) }],
    ['空对象', {}],
    ['合法 uniqueId', { uniqueId: '54681081079' }],
    ['完整直播间地址', { uniqueId: 'https://live.douyin.com/54681081079?x=1' }]
  ];
  for (const [label, data] of cases) {
    const r = await call('getStreamerStatus', data);
    const res = r.result || {};
    const d = res.data || {};
    console.log(
      `[${label}] ${r.ms}ms ok=${r.ok} code=${res.code} msg=${String(res.message || r.error || '').slice(0, 60)} source=${d.source || '-'} status=${d.status || '-'}`
    );
  }
  await mp.disconnect();
}
main().catch((e) => {
  console.error('[params] 崩溃:', e);
  process.exit(2);
});
