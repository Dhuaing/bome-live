/**
 * mapLimit 单测：钉死并发上限与结果顺序。
 * watchLive 的轮级 deadline/并发巡检依赖这两个语义。
 */
const { test } = require('node:test');
const assert = require('node:assert');

const { mapLimit, withTimeout } = require('../cloudfunctions/_shared/concurrency');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('mapLimit：结果顺序与输入顺序一致', async () => {
  const out = await mapLimit([5, 1, 3, 2], 2, async (x) => {
    await sleep(x * 2);
    return x * 10;
  });
  assert.deepStrictEqual(out, [50, 10, 30, 20]);
});

test('mapLimit：并发度不超过 limit', async () => {
  let active = 0;
  let maxActive = 0;
  await mapLimit(Array.from({ length: 10 }, (_, i) => i), 3, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(5);
    active -= 1;
  });
  assert.strictEqual(maxActive, 3);
});

test('mapLimit：limit 非法/大于长度时退化为安全行为', async () => {
  assert.deepStrictEqual(await mapLimit([], 3, async () => 1), []);

  let active = 0;
  let maxActive = 0;
  const out = await mapLimit([1, 2, 3], 0, async (x) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(1);
    active -= 1;
    return x;
  });
  assert.deepStrictEqual(out, [1, 2, 3]);
  assert.strictEqual(maxActive, 1, 'limit<=0 应退化为串行');

  assert.deepStrictEqual(await mapLimit([1, 2], 99, async (x) => x), [1, 2]);
});

test('mapLimit：任务抛错会让整体 reject（调用方负责收敛）', async () => {
  await assert.rejects(
    () =>
      mapLimit([1, 2], 2, async (x) => {
        if (x === 2) throw new Error('boom');
        return x;
      }),
    /boom/
  );
});

test('withTimeout：超时拒绝，正常完成原样返回', async () => {
  await assert.rejects(() => withTimeout(sleep(50), 5, '太慢了'), /太慢了/);
  assert.strictEqual(await withTimeout(Promise.resolve(7), 50), 7);
});
