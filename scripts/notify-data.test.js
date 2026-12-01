/**
 * notify-data 单测（开播通知 data 构造）。
 * 故障告警不得走订阅消息通道——这里同时守住「配置里不要再出现告警模板」。
 */
const { test } = require('node:test');
const assert = require('node:assert');

const {
  formatTime,
  buildSubsData,
  NOTIFY_SUPPLY
} = require('../cloudfunctions/_shared/notify-data');

const INFO = {
  uniqueId: '54681081079',
  nickname: '冻腰',
  roomTitle: '晚间冲分',
  viewerCount: 12345,
  // 用 Date.UTC 构造绝对时刻（= 北京时间 2026-10-31 20:31，Windows CI UTC 上值一致）。
  // 踩过：原先用 new Date(2026,9,31,20,31) 按本地时区构造，Windows(+8) 全绿、
  // Linux UTC 容器上 formatTime 渲染成次日 04:31，四条断言全炸（坑 #7 的测试变体）
  liveStartTime: Date.UTC(2026, 9, 31, 12, 31)
};

test('formatTime：标准输出、无效值空串', () => {
  assert.strictEqual(formatTime(INFO.liveStartTime), '2026-10-31 20:31');
  assert.strictEqual(formatTime(0), '');
  assert.strictEqual(formatTime(-1), '');
  assert.strictEqual(formatTime(NaN), '');
});

test('formatTime：固定按东八区渲染，不随运行环境时区漂移（SCF 容器 UTC 踩坑）', () => {
  // 北京时间 2026-11-02 14:59:00 = UTC 06:59（云函数容器曾错误显示成 06:59）
  const beijingTs = Date.parse('2026-11-02T14:59:00+08:00');
  assert.strictEqual(formatTime(beijingTs), '2026-11-02 14:59');
  // UTC 23:59 应进位到东八区次日 07:59，跨日不穿帮
  const utcLateTs = Date.parse('2026-11-02T23:59:00Z');
  assert.strictEqual(formatTime(utcLateTs), '2026-11-03 07:59');
});

test('buildSubsData：按 keys 映射生成，加 { value } 包装', () => {
  const keys = {
    name: 'thing1',
    roomTitle: 'thing2',
    viewerCount: 'number3',
    liveStartTime: 'time4',
    note: 'thing5'
  };
  const data = buildSubsData(INFO, keys);
  assert.deepStrictEqual(data, {
    thing1: { value: '冻腰' },
    thing2: { value: '晚间冲分' },
    number3: { value: '12345' },
    time4: { value: '2026-10-31 20:31' },
    thing5: { value: '关注的主播开播啦，点进来看' }
  });
});

test('buildSubsData：昵称缺失回退 uniqueId', () => {
  const data = buildSubsData({ ...INFO, nickname: '' }, { name: 'thing1' });
  assert.strictEqual(data.thing1.value, '54681081079');
});

test('buildSubsData：空值字段不出现在 data（模板可选字段留空最稳）', () => {
  const data = buildSubsData({ ...INFO, viewerCount: 0 }, { name: 'thing1', viewerCount: 'number3' });
  assert.deepStrictEqual(data, { thing1: { value: '冻腰' } });
});

test('buildSubsData：超长截断（thing 上限 20 字）', () => {
  const data = buildSubsData({ ...INFO, nickname: '字'.repeat(50) }, { name: 'thing1' });
  assert.strictEqual(data.thing1.value.length, 20);
});

test('buildSubsData：time 字段保留完整时间格式（不按 thing 截断）', () => {
  const data = buildSubsData(INFO, { liveStartTime: 'time3' });
  assert.strictEqual(data.time3.value, '2026-10-31 20:31');
});

test('buildSubsData：keys 为空/未配置时返回空对象（仅巡检不推送）', () => {
  assert.deepStrictEqual(buildSubsData(INFO, undefined), {});
  assert.deepStrictEqual(buildSubsData(INFO, {}), {});
});

test('NOTIFY_SUPPLY 只声明已实现的字段，防键名笔误静默丢弃', () => {
  assert.deepStrictEqual(Object.keys(NOTIFY_SUPPLY).sort(), [
    'liveStartTime', 'name', 'note', 'roomTitle', 'viewerCount'
  ]);
});

test('watch-config.json 的字段映射必须配得上实际取值器（防键名笔误静默丢字段）', () => {
  // 需要访问 fs/path，单独引入
  const fs = require('node:fs');
  const path = require('node:path');
  const cfg = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '..', 'cloudfunctions', 'watchLive', 'watch-config.json'),
      'utf8'
    )
  );

  assert.ok(cfg.keys, 'watch-config.json 缺少 keys');
  for (const field of Object.keys(cfg.keys)) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(NOTIFY_SUPPLY, field),
      `keys.${field} 在 notify-data.js 的取值器里不存在，请核对字段名拼写`
    );
  }
  // 回归守卫：故障告警不得再接回订阅消息通道。
  // 一旦复用主模板，用户会收到冒充「开播通知」的运维告警，并消耗真实开播额度。
  assert.strictEqual(cfg.alertTemplateId, undefined, 'watch-config 不应再配置告警订阅模板');
  assert.strictEqual(cfg.alertKeys, undefined, 'watch-config 不应再配置告警字段映射');
});
