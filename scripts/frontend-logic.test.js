/**
 * 前端纯逻辑单测。
 *
 * 用仓库已有的 ts-node（transpile-only）在运行时转译 TS，不引入额外测试框架，
 * 也不加载 React/Taro 运行时——只测不依赖平台 API 的纯函数。
 * 运行方式与其它单测一致：npm test（node --test scripts/*.test.js）。
 */
require('ts-node/register/transpile-only');

const { test } = require('node:test');
const assert = require('node:assert');

const { mergeStreamer, mergeStreamerList, toUniqueIds } = require('../src/hooks/streamerMerge');
const { mergeStatusSnapshot, STATUS_STALE_MS } = require('../src/hooks/statusMapMerge');
const { formatCount, formatDuration, formatMinutes, formatLastLive } = require('../src/utils/time');
const { describeQuota, isLowQuota } = require('../src/utils/quota');
const { normalizeNavBarMetrics, DEFAULT_NAV_BAR } = require('../src/utils/navBarMetrics');
const { parseDouyinInput, detectClipboardDouyin } = require('../src/utils/douyinShare');
const { mergeLastLiveMap, MAX_LAST_LIVE_ENTRIES } = require('../src/utils/lastLiveMerge');

const FOLLOW = {
  id: '123',
  uniqueId: '123',
  name: '记录里的名字',
  avatar: 'old.png',
  roomUrl: 'https://live.douyin.com/123',
  platform: 'douyin',
  category: '游戏',
  description: '',
  status: 'offline',
  createdAt: 1,
  updatedAt: 2
};

const STATUS = {
  status: 'living',
  nickname: '实时昵称',
  avatar: 'new.png',
  roomTitle: '直播中',
  viewerCount: 99,
  likeCount: 6200,
  roomCover: 'cover.jpg',
  liveStartTime: 12345,
  roomUrl: 'https://live.douyin.com/123?x=1'
};

// ── 关注记录 + 实时状态合并 ──

test('mergeStreamer：实时状态覆盖昵称/头像/房间信息（含封面与点赞）', () => {
  const s = mergeStreamer(FOLLOW, STATUS);
  assert.strictEqual(s.name, '实时昵称');
  assert.strictEqual(s.avatar, 'new.png');
  assert.strictEqual(s.status, 'living');
  assert.strictEqual(s.roomTitle, '直播中');
  assert.strictEqual(s.viewerCount, 99);
  assert.strictEqual(s.likeCount, 6200);
  assert.strictEqual(s.roomCover, 'cover.jpg');
  assert.strictEqual(s.roomUrl, 'https://live.douyin.com/123?x=1');
});

test('mergeStreamer：没有实时状态时回落关注记录，不伪造在播', () => {
  const s = mergeStreamer(FOLLOW);
  assert.strictEqual(s.status, 'offline');
  assert.strictEqual(s.name, '记录里的名字');
  assert.strictEqual(s.roomTitle, '');
  assert.strictEqual(s.viewerCount, 0);
});

test('mergeStreamer：昵称缺失回退 uniqueId', () => {
  const s = mergeStreamer({ ...FOLLOW, name: '' }, { ...STATUS, nickname: '' });
  assert.strictEqual(s.name, '123');
});

test('mergeStreamerList：在播排前，其余保持输入顺序', () => {
  const follows = [
    { ...FOLLOW, id: 'a', uniqueId: 'a' },
    { ...FOLLOW, id: 'b', uniqueId: 'b' },
    { ...FOLLOW, id: 'c', uniqueId: 'c' }
  ];
  const list = mergeStreamerList(follows, { b: { ...STATUS, status: 'living' } });
  assert.deepStrictEqual(list.map((x) => x.uniqueId), ['b', 'a', 'c']);
});

test('toUniqueIds：过滤空值并排序（依赖稳定，不随关注顺序抖动）', () => {
  const ids = toUniqueIds([
    { ...FOLLOW, uniqueId: 'c' },
    { ...FOLLOW, uniqueId: '' },
    { ...FOLLOW, uniqueId: 'a' }
  ]);
  assert.deepStrictEqual(ids, ['a', 'c']);
});

// ── 时间格式化 ──

test('formatCount：万单位与普通数字', () => {
  assert.strictEqual(formatCount(0), '0');
  assert.strictEqual(formatCount(9999), '9999');
  assert.strictEqual(formatCount(10000), '1.0万');
  assert.strictEqual(formatCount(123456), '12.3万');
});

test('formatCount：负数/NaN/Infinity 安全回退 0，小数向下取整', () => {
  assert.strictEqual(formatCount(-10), '0');
  assert.strictEqual(formatCount(NaN), '0');
  assert.strictEqual(formatCount(Infinity), '0');
  assert.strictEqual(formatCount(-Infinity), '0');
  assert.strictEqual(formatCount(12.9), '12');
});

test('formatDuration：零值/负数/NaN 安全，正常时分格式化', () => {
  assert.strictEqual(formatDuration(0), '0分钟');
  assert.strictEqual(formatDuration(-1), '0分钟');
  assert.strictEqual(formatDuration(NaN), '0分钟');
  const start = Date.now() - (2 * 3600 + 3 * 60 + 5) * 1000;
  assert.strictEqual(formatDuration(start), '2小时3分钟');
  assert.strictEqual(formatDuration(Date.now() - 5 * 60 * 1000), '5分钟');
});

test('formatDuration：设备时钟偏差导致未来时间 → 钳到 0 分钟', () => {
  assert.strictEqual(formatDuration(Date.now() + 60 * 1000), '0分钟');
});

test('formatMinutes：分钟转时分与非法值防护', () => {
  assert.strictEqual(formatMinutes(125), '2小时5分');
  assert.strictEqual(formatMinutes(30), '30分钟');
  assert.strictEqual(formatMinutes(0), '0分钟');
  assert.strictEqual(formatMinutes(-15), '0分钟');
  assert.strictEqual(formatMinutes(NaN), '0分钟');
  assert.strictEqual(formatMinutes(Infinity), '0分钟');
  assert.strictEqual(formatMinutes(61.9), '1小时1分');
});

// ── 订阅额度展示（宁虚低不虚高）──

const ZERO_QUOTA = { num: '0 条可推', hint: '点「开启」或下次打开本页攒额度' };

test('describeQuota：有余额显示条数与累计推送数', () => {
  assert.deepStrictEqual(describeQuota({ quota: 3, totalSpent: 7 }), {
    num: '3 条可推',
    hint: '已推送 7 条 · 打开本页自动续攒'
  });
});

test('describeQuota：零余额/读取失败（null）都按 0 展示，不虚高', () => {
  assert.deepStrictEqual(describeQuota({ quota: 0, totalSpent: 7 }), ZERO_QUOTA);
  assert.deepStrictEqual(describeQuota(null), ZERO_QUOTA);
  assert.deepStrictEqual(describeQuota(undefined), ZERO_QUOTA);
});

test('describeQuota：非法/负数一律按 0，绝不让用户误以为有额度', () => {
  assert.deepStrictEqual(describeQuota({ quota: -5, totalSpent: -1 }), ZERO_QUOTA);
  assert.deepStrictEqual(describeQuota({ quota: NaN, totalSpent: NaN }), ZERO_QUOTA);
  assert.strictEqual(describeQuota({ quota: 2.9, totalSpent: 1.9 }).num, '2 条可推');
});

// ── 状态表合并：弱网沿用 vs 陈旧丢弃 ──

const LIVING = { status: 'living' };
const OFFLINE = { status: 'offline' };

test('mergeStatusSnapshot：本轮成功覆盖状态并刷新时间戳', () => {
  const prev = { statuses: { a: OFFLINE }, lastGoodAt: { a: 1 } };
  const out = mergeStatusSnapshot(['a'], prev, { a: LIVING }, 1000);
  assert.strictEqual(out.statuses.a.status, 'living');
  assert.strictEqual(out.lastGoodAt.a, 1000);
});

test('mergeStatusSnapshot：失败但仍在 5 分钟窗口内 → 沿用上一轮（防假离线）', () => {
  const now = 10_000;
  const prev = { statuses: { a: LIVING }, lastGoodAt: { a: now - 1000 } };
  const out = mergeStatusSnapshot(['a'], prev, {}, now);
  assert.strictEqual(out.statuses.a.status, 'living');
  assert.strictEqual(out.lastGoodAt.a, now - 1000);
});

test('mergeStatusSnapshot：失败超过 5 分钟 → 丢弃（防长期假在播）', () => {
  const now = 10_000;
  const prev = {
    statuses: { a: LIVING },
    lastGoodAt: { a: now - STATUS_STALE_MS - 1 }
  };
  const out = mergeStatusSnapshot(['a'], prev, {}, now);
  assert.strictEqual(out.statuses.a, undefined);
  assert.strictEqual(out.lastGoodAt.a, undefined);
});

test('mergeStatusSnapshot：没有可信时间戳的旧状态不沿用', () => {
  const prev = { statuses: { a: LIVING }, lastGoodAt: {} };
  const out = mergeStatusSnapshot(['a'], prev, {}, 10_000);
  assert.strictEqual(out.statuses.a, undefined);
});

test('mergeStatusSnapshot：无历史且本轮失败 → 不伪造状态', () => {
  const out = mergeStatusSnapshot(['a'], { statuses: {}, lastGoodAt: {} }, {}, 10_000);
  assert.deepStrictEqual(out, { statuses: {}, lastGoodAt: {} });
});

test('mergeStatusSnapshot：已取关的主播从状态与时间表里清掉', () => {
  const prev = { statuses: { a: LIVING, x: LIVING }, lastGoodAt: { a: 1, x: 1 } };
  const out = mergeStatusSnapshot(['a'], prev, {}, 100);
  assert.ok(out.statuses.a);
  assert.strictEqual(out.statuses.x, undefined);
  assert.strictEqual(out.lastGoodAt.x, undefined);
});

// ── 自定义导航栏几何归一化（防止异常机型胶囊 rect 塌陷/顶出视口）──

test('normalizeNavBarMetrics：正常 iOS 胶囊 rect 精确透传并预留 8px 间距', () => {
  assert.deepStrictEqual(normalizeNavBarMetrics({ top: 50, height: 32, bottom: 82 }), {
    capsuleTop: 50,
    capsuleHeight: 32,
    safeTop: 90
  });
});

test('normalizeNavBarMetrics：缺失/全零/负数/NaN 退回默认安全值', () => {
  assert.deepStrictEqual(normalizeNavBarMetrics(null), DEFAULT_NAV_BAR);
  assert.deepStrictEqual(normalizeNavBarMetrics(undefined), DEFAULT_NAV_BAR);
  assert.deepStrictEqual(normalizeNavBarMetrics({ top: 0, height: 0, bottom: 0 }), DEFAULT_NAV_BAR);
  assert.deepStrictEqual(normalizeNavBarMetrics({ top: -10, height: 32, bottom: 22 }), DEFAULT_NAV_BAR);
  assert.deepStrictEqual(normalizeNavBarMetrics({ top: NaN, height: 32, bottom: 80 }), DEFAULT_NAV_BAR);
});

test('normalizeNavBarMetrics：越界极端值夹紧到合理安全区间，损坏的 bottom 按 top+height 修正', () => {
  assert.deepStrictEqual(normalizeNavBarMetrics({ top: 5, height: 10, bottom: 15 }), {
    capsuleTop: 20,
    capsuleHeight: 26,
    safeTop: 60
  });
  assert.deepStrictEqual(normalizeNavBarMetrics({ top: 300, height: 120, bottom: 500 }), {
    capsuleTop: 90,
    capsuleHeight: 48,
    safeTop: 140
  });
  assert.deepStrictEqual(normalizeNavBarMetrics({ top: 48, height: 32, bottom: 40 }), {
    capsuleTop: 48,
    capsuleHeight: 32,
    safeTop: 88
  });
});

// ── 低额度预警判据 ──

test('isLowQuota：未拉取(null/undefined)不误警；<=2 触发，>=3 不触发', () => {
  assert.strictEqual(isLowQuota(null), false);
  assert.strictEqual(isLowQuota(undefined), false);
  assert.strictEqual(isLowQuota({ quota: 0, totalSpent: 5 }), true);
  assert.strictEqual(isLowQuota({ quota: 2, totalSpent: 5 }), true);
  assert.strictEqual(isLowQuota({ quota: 2.9, totalSpent: 5 }), true);
  assert.strictEqual(isLowQuota({ quota: 3, totalSpent: 5 }), false);
  assert.strictEqual(isLowQuota({ quota: -1, totalSpent: 0 }), true);
});

// ── 离线主播按最近开播时间倒序 + 时间文案 ──

test('mergeStreamerList：离线主播按 lastLiveTime 倒序，无记录的靠后且保持原序', () => {
  const follows = [
    { ...FOLLOW, id: 'a', uniqueId: 'a' },
    { ...FOLLOW, id: 'b', uniqueId: 'b' },
    { ...FOLLOW, id: 'c', uniqueId: 'c' },
    { ...FOLLOW, id: 'd', uniqueId: 'd' }
  ];
  const statuses = {
    a: { ...STATUS, status: 'offline', liveStartTime: 1000 },
    b: { ...STATUS, status: 'living', liveStartTime: 500 },
    c: { ...STATUS, status: 'offline', liveStartTime: 3000 }
  };
  const list = mergeStreamerList(follows, statuses, { d: 2000 });
  assert.deepStrictEqual(
    list.map((x) => x.uniqueId),
    ['b', 'c', 'd', 'a']
  );
  assert.strictEqual(list[2].lastLiveTime, 2000);
});

test('formatLastLive：按北京时间展示今天/昨天/N天前/跨年，异常或未来值返回空串', () => {
  // 固定基准时刻：北京时间 2026-12-16 10:00:00（UTC 02:00:00）
  const now = Date.UTC(2026, 11, 16, 2, 0, 0);
  const todayEarlier = Date.UTC(2026, 11, 16, 0, 15, 0); // 北京 08:15
  const yesterday = Date.UTC(2026, 11, 15, 13, 30, 0); // 北京 昨天 21:30
  const threeDaysAgo = Date.UTC(2026, 11, 13, 12, 0, 0); // 北京 12-13 20:00
  const tenDaysAgo = Date.UTC(2026, 11, 6, 12, 0, 0); // 北京 12-06
  const lastYear = Date.UTC(2025, 10, 20, 12, 0, 0); // 北京 2025-11-20

  assert.strictEqual(formatLastLive(todayEarlier, now), '今天 08:15 播过');
  assert.strictEqual(formatLastLive(yesterday, now), '昨天 21:30 播过');
  assert.strictEqual(formatLastLive(threeDaysAgo, now), '3天前 播过');
  assert.strictEqual(formatLastLive(tenDaysAgo, now), '12月6日 播过');
  assert.strictEqual(formatLastLive(lastYear, now), '2025年11月20日 播过');
  assert.strictEqual(formatLastLive(0, now), '');
  assert.strictEqual(formatLastLive(NaN, now), '');
  assert.strictEqual(formatLastLive(now + 10 * 60 * 1000, now), '');
});

// ── 前端抖音分享口令与剪贴板克制识别 ──

test('parseDouyinInput & detectClipboardDouyin：支持短链与分享文案，剪贴板不误报普通文本', () => {
  const shortRes = parseDouyinInput('复制打开抖音 https://v.douyin.com/iY3xK9Ab/ 看看直播');
  assert.strictEqual(shortRes.kind, 'shareUrl');
  assert.strictEqual(shortRes.url, 'https://v.douyin.com/iY3xK9Ab/');

  const liveRes = detectClipboardDouyin('来看看 https://live.douyin.com/54681081079?x=1');
  assert.strictEqual(liveRes.kind, 'uniqueId');
  assert.strictEqual(liveRes.uniqueId, '54681081079');

  const idRes = detectClipboardDouyin('54681081079');
  assert.strictEqual(idRes.kind, 'uniqueId');

  // 普通英文词、中文句子或 6 位短信验证码不应触发剪贴板弹窗
  assert.strictEqual(detectClipboardDouyin('hello_world').kind, 'invalid');
  assert.strictEqual(detectClipboardDouyin('今天晚上吃什么').kind, 'invalid');
  assert.strictEqual(detectClipboardDouyin('482910').kind, 'invalid');
  assert.strictEqual(detectClipboardDouyin('https://github.com/Dhuaing/bome-live').kind, 'invalid');

  // 紧贴中文无空格的抖音短链也能精准提取
  const glued = parseDouyinInput('复制打开https://v.douyin.com/iY3xK9Ab/打开抖音');
  assert.strictEqual(glued.kind, 'shareUrl');
  assert.strictEqual(glued.url, 'https://v.douyin.com/iY3xK9Ab/');
});

// ── 本地最近开播时间表纯合并逻辑 ──

test('mergeLastLiveMap：只保留更新的有效时间、忽略未来值，并在超上限时按最新裁剪', () => {
  const now = 1_700_000_000_000;
  const r1 = mergeLastLiveMap({ a: 5000 }, {
    a: { liveStartTime: 4000 }, // 更旧，不覆盖
    b: { liveStartTime: 9000 }, // 新增
    c: { liveStartTime: now + 60 * 60 * 1000 } // 异常未来时间，忽略
  }, now);
  assert.strictEqual(r1.changed, true);
  assert.deepStrictEqual(r1.next, { a: 5000, b: 9000 });

  // 无变更时返回原引用且 changed=false
  const r2 = mergeLastLiveMap(r1.next, { a: { liveStartTime: 3000 }, b: { liveStartTime: 9000 } }, now);
  assert.strictEqual(r2.changed, false);
  assert.strictEqual(r2.next, r1.next);

  // 超过上限裁剪，保留最新 MAX_LAST_LIVE_ENTRIES 条
  const many = {};
  for (let i = 1; i <= MAX_LAST_LIVE_ENTRIES + 5; i++) {
    many[`u${i}`] = { liveStartTime: i * 1000 };
  }
  const r3 = mergeLastLiveMap({}, many, now);
  assert.strictEqual(Object.keys(r3.next).length, MAX_LAST_LIVE_ENTRIES);
  assert.strictEqual(r3.next.u1, undefined);
  assert.strictEqual(r3.next[`u${MAX_LAST_LIVE_ENTRIES + 5}`], (MAX_LAST_LIVE_ENTRIES + 5) * 1000);
});
