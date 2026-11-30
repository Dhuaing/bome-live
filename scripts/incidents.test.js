/**
 * 事故去重单测：钉死「同类型、未办、窗口内才跳过」。
 */
const { test } = require('node:test');
const assert = require('node:assert');

const { isDuplicateIncident } = require('../cloudfunctions/_shared/incidents');

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

test('无 dedupeMs 的事故一律不跳过（心跳/孤儿等需要每次可见）', () => {
  const list = [{ type: 'heartbeat-stale', at: NOW, level: 'warn' }];
  assert.strictEqual(isDuplicateIncident(list, { type: 'heartbeat-stale', at: NOW }, NOW), false);
});

test('同类型、未办、窗口内 → 判重复', () => {
  const list = [{ type: 'round-truncated', at: NOW - 1000, level: 'warn' }];
  const entry = { type: 'round-truncated', at: NOW, dedupeMs: DAY };
  assert.strictEqual(isDuplicateIncident(list, entry, NOW), true);
});

test('同类型但已办（resolved）→ 不算重复，新问题要重新可见', () => {
  const list = [{ type: 'round-truncated', at: NOW - 1000, level: 'resolved' }];
  const entry = { type: 'round-truncated', at: NOW, dedupeMs: DAY };
  assert.strictEqual(isDuplicateIncident(list, entry, NOW), false);
});

test('同类型但超出窗口 → 允许再次记录', () => {
  const list = [{ type: 'round-truncated', at: NOW - DAY - 1, level: 'warn' }];
  const entry = { type: 'round-truncated', at: NOW, dedupeMs: DAY };
  assert.strictEqual(isDuplicateIncident(list, entry, NOW), false);
});

test('不同类型/坏数据不误判', () => {
  const list = [
    null,
    { type: 'other', at: NOW, level: 'warn' },
    { type: 'round-truncated', at: 'bad', level: 'warn' }
  ];
  const entry = { type: 'round-truncated', at: NOW, dedupeMs: DAY };
  assert.strictEqual(isDuplicateIncident(list, entry, NOW), false);
  assert.strictEqual(isDuplicateIncident(null, entry, NOW), false);
  assert.strictEqual(isDuplicateIncident(list, null, NOW), false);
});

test('窗口边界：恰好等于窗口视为重复（防整点抖动重复刷）', () => {
  const list = [{ type: 'round-truncated', at: NOW - DAY, level: 'warn' }];
  const entry = { type: 'round-truncated', at: NOW, dedupeMs: DAY };
  assert.strictEqual(isDuplicateIncident(list, entry, NOW), true);
});
