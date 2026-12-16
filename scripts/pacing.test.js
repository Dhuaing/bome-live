const { test } = require('node:test');
const assert = require('node:assert');
const {
  decideCooldownMinutes,
  computeWaitUntil,
  resolvePassPlan,
  COOLDOWN_JITTER_MARGIN_MS
} = require('../cloudfunctions/_shared/pacing');

test('pacing：有主播在播 → 分钟级（activeMinutes）', () => {
  assert.strictEqual(decideCooldownMinutes({ anyLiving: true, anyFailed: false }, {}), 1);
});

test('pacing：全员离线 → 冷却 idleMinutes，开播提醒延迟上限即其值', () => {
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: false }, {}), 2);
  assert.strictEqual(
    decideCooldownMinutes({ anyLiving: false, anyFailed: false }, { idleMinutes: 5 }),
    5
  );
});

test('pacing：查询失败 → 退避取 idle/fail 的较大者', () => {
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: true }, {}), 2);
  assert.strictEqual(
    decideCooldownMinutes({ anyLiving: false, anyFailed: true }, { idleMinutes: 2, failMinutes: 5 }),
    5
  );
  // 失败优先级高于 idle 但不高于 living：正在播却失败时保实时优先
  assert.strictEqual(
    decideCooldownMinutes({ anyLiving: true, anyFailed: true }, { failMinutes: 9 }),
    1
  );
});

test('pacing：配置坏值全部回退默认，且上限 30 分钟防手误停摆', () => {
  assert.strictEqual(
    decideCooldownMinutes({ anyLiving: false, anyFailed: false }, { idleMinutes: 'abc' }),
    2
  );
  assert.strictEqual(
    decideCooldownMinutes({ anyLiving: false, anyFailed: false }, { idleMinutes: 0 }),
    2
  );
  assert.strictEqual(
    decideCooldownMinutes({ anyLiving: false, anyFailed: false }, { idleMinutes: 9999 }),
    30
  );
  // 无配置对象也安全
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: false }, null), 2);
});

test('pacing：连续失败指数退避（自愈策略：抖动仅多等一分钟，持续故障自动减速）', () => {
  // 首败 failStreak=1 → 2min；二连 → 4min；三连 → 8min；四连 → 16min
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: true, failStreak: 1 }, {}), 4);
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: true, failStreak: 2 }, {}), 8);
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: true, failStreak: 3 }, {}), 16);
  // 封顶：五连及以上 ×8=16…总数封 30min
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: true, failStreak: 5 }, {}), 30);
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: true, failStreak: 99 }, {}), 30);
  // 恢复：有任何一轮没失败 → streak 清零回流常规
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: true, failStreak: 0 }, {}), 2);
  // failStreak 缺省不影响旧语义（failMinutes 兜底）
  assert.strictEqual(decideCooldownMinutes({ anyLiving: false, anyFailed: true }, {}), 2);
});

test('computeWaitUntil：<=1 分钟归 0 不误跳下一轮；>1 分钟锚定 roundStartedAt 并扣 15s 抖动裕量', () => {
  const start = 1_700_000_000_000;
  // 坑 #40 回归保护：cooldown=1 时必须返回 0，防止 4s 耗时把 15:01:00 跳成 15:02:00
  assert.strictEqual(computeWaitUntil(start, 1), 0);
  assert.strictEqual(computeWaitUntil(start, 0), 0);
  assert.strictEqual(computeWaitUntil(start, NaN), 0);
  // 2 分钟退避：必须落到 start + 2min - 15s，确保第 2 分钟整点（+120s）不会被多跳成 3 分钟
  const wu2 = computeWaitUntil(start, 2);
  assert.strictEqual(wu2, start + 2 * 60 * 1000 - COOLDOWN_JITTER_MARGIN_MS);
  assert.ok(wu2 < start + 2 * 60 * 1000);
  assert.ok(wu2 > start + 60 * 1000);
});

test('resolvePassPlan：正常配置启用轮内双扫，主播数超上限或坏值自动安全降级', () => {
  // 默认单扫
  assert.deepStrictEqual(resolvePassPlan({}, 4), { passes: 1, intervalMs: 28000 });
  // 正常双扫
  assert.deepStrictEqual(
    resolvePassPlan({ passesPerMinute: 2, passIntervalSec: 28 }, 4),
    { passes: 2, intervalMs: 28000 }
  );
  // 超过默认上限 15 主播自动降为单扫，防止挤占 60s 函数超时
  assert.deepStrictEqual(
    resolvePassPlan({ passesPerMinute: 2, passIntervalSec: 25 }, 16),
    { passes: 1, intervalMs: 25000 }
  );
  // 0 主播不双扫；非法间隔/过大 passes 安全收敛
  assert.deepStrictEqual(resolvePassPlan({ passesPerMinute: 9, passIntervalSec: 5 }, 3), {
    passes: 2,
    intervalMs: 28000
  });
  assert.deepStrictEqual(resolvePassPlan({ passesPerMinute: 2, passIntervalSec: 30 }, 0), {
    passes: 1,
    intervalMs: 30000
  });
});
