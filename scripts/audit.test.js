/**
 * meta__audit 审计记录构造与合并的单测。
 */
const { test } = require('node:test');
const assert = require('node:assert');

const { MAX_AUDIT, buildAuditEntry, mergeAuditList } = require('../cloudfunctions/_shared/audit');

const DECISION = {
  reason: 'living-same-session-merge',
  checkedAt: 1_800_000_000_000,
  previousStatus: 'living',
  currentStatus: 'living',
  previousStartTime: 1_700_000_000_000,
  startTime: 1_700_002_580_000,
  driftMs: 2_580_000,
  titlesComparable: true,
  sameTitle: true,
  // 这些字段不应被写进审计
  openid: 'oHM8Xxsecret',
  roomTitle: '完整标题不应该落库'
};

test('buildAuditEntry：白名单字段，不泄露 openid / 完整标题', () => {
  const e = buildAuditEntry({
    roundAt: 1_800_000_000_000,
    uniqueId: '32707556121qu',
    decision: DECISION,
    notify: false,
    result: 'not-pushed',
    errCode: 0,
    at: 1_800_000_000_100
  });
  assert.deepStrictEqual(e, {
    at: 1_800_000_000_100,
    roundAt: 1_800_000_000_000,
    uniqueId: '32707556121qu',
    reason: 'living-same-session-merge',
    previousStatus: 'living',
    currentStatus: 'living',
    previousStartTime: 1_700_000_000_000,
    startTime: 1_700_002_580_000,
    driftMs: 2_580_000,
    titlesComparable: true,
    sameTitle: true,
    notify: false,
    result: 'not-pushed',
    errCode: 0
  });
  assert.strictEqual('openid' in e, false);
  assert.strictEqual('roomTitle' in e, false);
});

test('buildAuditEntry：notify=true 未给 result 时标 unknown，缺省值安全', () => {
  const e = buildAuditEntry({ uniqueId: 'u1', decision: DECISION, notify: true });
  assert.strictEqual(e.result, 'unknown');
  assert.strictEqual(e.errCode, 0);
  assert.strictEqual(e.roundAt, 0);
  assert.ok(e.at > 0);
});

test('mergeAuditList：本轮条目按 at 倒序在前，旧列表随后，超上限截断', () => {
  const prev = [{ at: 10, uniqueId: 'old' }];
  const fresh = [
    { at: 20, uniqueId: 'a' },
    { at: 30, uniqueId: 'b' }
  ];
  const out = mergeAuditList(prev, fresh, 2);
  assert.deepStrictEqual(out, [
    { at: 30, uniqueId: 'b' },
    { at: 20, uniqueId: 'a' }
  ]);
  // 不修改入参
  assert.deepStrictEqual(fresh.map((x) => x.uniqueId), ['a', 'b']);
});

test('mergeAuditList：空/坏数据安全，默认上限生效', () => {
  assert.deepStrictEqual(mergeAuditList(null, null), []);
  const many = Array.from({ length: MAX_AUDIT + 10 }, (_, i) => ({ at: i }));
  const out = mergeAuditList([], many);
  assert.strictEqual(out.length, MAX_AUDIT);
  assert.strictEqual(out[0].at, MAX_AUDIT + 9);
});
