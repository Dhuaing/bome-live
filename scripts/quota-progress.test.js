// quotaProgress 单测：进度条宁虚低不虚高
const test = require('node:test');
const assert = require('node:assert');
require('ts-node/register/transpile-only');
const { quotaProgress, QUOTA_BAR_CAP } = require('../src/utils/quota.ts');

test('quotaProgress: 按 cap 线性换算', () => {
  assert.strictEqual(quotaProgress({ quota: 0, totalSpent: 0 }), 0);
  assert.strictEqual(quotaProgress({ quota: 1, totalSpent: 0 }), 1 / QUOTA_BAR_CAP);
  assert.strictEqual(quotaProgress({ quota: 2, totalSpent: 0 }, 4), 0.5);
});

test('quotaProgress: 超过 cap 满格', () => {
  assert.strictEqual(quotaProgress({ quota: 99, totalSpent: 0 }), 1);
});

test('quotaProgress: 非法值/负数/小数向下按保守处理', () => {
  assert.strictEqual(quotaProgress(null), 0);
  assert.strictEqual(quotaProgress(undefined), 0);
  assert.strictEqual(quotaProgress({ quota: -3, totalSpent: 0 }), 0);
  assert.strictEqual(quotaProgress({ quota: NaN, totalSpent: 0 }), 0);
  assert.strictEqual(quotaProgress({ quota: 1.9, totalSpent: 0 }, 2), 0.5);
});

test('quotaProgress: 非法 cap 退回默认刻度', () => {
  assert.strictEqual(quotaProgress({ quota: 1, totalSpent: 0 }, 0), 1 / QUOTA_BAR_CAP);
  assert.strictEqual(quotaProgress({ quota: 1, totalSpent: 0 }, NaN), 1 / QUOTA_BAR_CAP);
});