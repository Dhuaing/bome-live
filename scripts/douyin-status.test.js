/**
 * room.status 归一的单测。
 *
 * 钉死的是「静默误报离线」：未知状态码不能当成 offline，
 * 否则抖音改版后查询全部"成功"、全员离线、无任何失败告警。
 */
const { test } = require('node:test');
const assert = require('node:assert');

const {
  classifyRoomStatus,
  ROOM_STATUS_LIVING,
  ROOM_STATUS_OFFLINE
} = require('../cloudfunctions/_shared/douyin');

test('classifyRoomStatus：2 → living', () => {
  assert.strictEqual(classifyRoomStatus({ status: ROOM_STATUS_LIVING }), 'living');
});

test('classifyRoomStatus：4 → offline', () => {
  assert.strictEqual(classifyRoomStatus({ status: ROOM_STATUS_OFFLINE }), 'offline');
});

test('classifyRoomStatus：字符串数字也归一（SSR 数据类型可能漂移）', () => {
  assert.strictEqual(classifyRoomStatus({ status: '2' }), 'living');
  assert.strictEqual(classifyRoomStatus({ status: '4' }), 'offline');
});

test('classifyRoomStatus：未知状态码抛错，不静默伪造 offline', () => {
  for (const status of [0, 1, 3, 5, -1, 'living', null, undefined]) {
    assert.throws(
      () => classifyRoomStatus({ status }),
      /未知的直播间状态/,
      `status=${String(status)} 应抛错`
    );
  }
});

test('classifyRoomStatus：room 缺失/非对象也抛错', () => {
  assert.throws(() => classifyRoomStatus(null), /未知的直播间状态/);
  assert.throws(() => classifyRoomStatus(undefined), /未知的直播间状态/);
  assert.throws(() => classifyRoomStatus({}), /未知的直播间状态/);
});

test('douyin-ssr：导出完整且 clearCookieCache 支持 CAS 精确比对', () => {
  const ssr = require('../cloudfunctions/_shared/douyin-ssr');
  assert.strictEqual(typeof ssr.queryByUniqueId, 'function');
  assert.strictEqual(typeof ssr.httpRequest, 'function');
  assert.strictEqual(typeof ssr.extractEscapedObject, 'function');
  assert.strictEqual(typeof ssr.clearCookieCache, 'function');
  // 初始缓存为空：无参清空返回 true，不匹配期望值返回 false（避免误清兄弟协程刚刷新的 Cookie）
  assert.strictEqual(ssr.clearCookieCache(), true);
  assert.strictEqual(ssr.clearCookieCache('non-matching-cookie'), false);
  assert.strictEqual(ssr.clearCookieCache(''), true);
});
