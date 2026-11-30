/**
 * rate-limit 单测：服务端调用放行、单用户/单实例双层上限、窗口滑过后恢复。
 */
const { test } = require('node:test');
const assert = require('node:assert');

const { createRateLimiter } = require('../cloudfunctions/_shared/rate-limit');

test('服务端调用（无 openid）放行，且不占用用户/实例额度', () => {
  const limiter = createRateLimiter({ windowMs: 1000, perUserMax: 1, perInstanceMax: 1 });
  assert.deepStrictEqual(limiter.check(undefined, 0), { limited: false });
  assert.strictEqual(limiter.check('u1', 1).limited, false, '服务端调用不应占用实例额度');
  assert.strictEqual(limiter.check('u2', 2).scope, 'instance');
});

test('单用户超限 → 窗口滑过后恢复', () => {
  const limiter = createRateLimiter({ windowMs: 1000, perUserMax: 2, perInstanceMax: 10 });
  assert.strictEqual(limiter.check('u1', 0).limited, false);
  assert.strictEqual(limiter.check('u1', 1).limited, false);
  const limited = limiter.check('u1', 2);
  assert.strictEqual(limited.limited, true);
  assert.strictEqual(limited.scope, 'user');
  assert.ok(limited.retryAfterMs > 0);

  // 窗口滑过（cutoff=1001-1000=1，旧命中 0/1 都被 prune）→ 恢复
  assert.strictEqual(limiter.check('u1', 1001).limited, false);
});

test('单实例上限对多用户合并生效，且只影响触发者之后的调用', () => {
  const limiter = createRateLimiter({ windowMs: 1000, perUserMax: 10, perInstanceMax: 2 });
  assert.strictEqual(limiter.check('u1', 0).limited, false);
  assert.strictEqual(limiter.check('u2', 1).limited, false);
  const limited = limiter.check('u3', 2);
  assert.strictEqual(limited.limited, true);
  assert.strictEqual(limited.scope, 'instance');

  // 窗口滑过后恢复
  assert.strictEqual(limiter.check('u3', 1002).limited, false);
});

test('reset 清空限流状态（测试/热重启用）', () => {
  const limiter = createRateLimiter({ windowMs: 1000, perUserMax: 1, perInstanceMax: 10 });
  assert.strictEqual(limiter.check('u1', 0).limited, false);
  assert.strictEqual(limiter.check('u1', 1).limited, true);
  limiter.reset();
  assert.strictEqual(limiter.check('u1', 2).limited, false);
});
