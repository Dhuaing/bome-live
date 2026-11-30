/**
 * 有限并发 map（纯逻辑，无 I/O，可单测）。
 *
 * 背景：watchLive 原先串行查询每个主播，主播数一多单轮就会吃满 60s
 * 函数超时，实例被硬杀 → 锁靠 5min 过期、状态不落、推送丢失。
 * 现在按固定并发度跑，并由调用方传入轮级 deadline 控制总时长。
 *
 * 语义：
 * - 结果顺序与输入顺序一致（results[i] 对应 items[i]）
 * - 任一任务抛错会让整体 reject（调用方应在任务内部 try/catch）
 * - limit 非法时退化为 1 路串行
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const n = Number(limit) > 0 ? Math.floor(Number(limit)) : 1;
  const results = new Array(list.length);
  let next = 0;

  async function worker() {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= list.length) return;
      results[i] = await fn(list[i], i);
    }
  }

  const workers = [];
  const workerCount = Math.min(n, list.length);
  for (let i = 0; i < workerCount; i += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/**
 * 给任意 Promise 加硬超时（到点 reject，并在结束时清理计时器）。
 * 用于给「内部还有多层网络超时」的调用封顶，避免单次调用吃满函数超时。
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} [message]
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, message = '操作超时') {
  const timeoutMs = Number(ms) > 0 ? Number(ms) : 1;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = { mapLimit, withTimeout };
