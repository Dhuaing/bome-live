/**
 * 进程内滑动窗口限流（纯逻辑，可单测）。
 *
 * 为什么需要：getStreamerStatus 对任意 uniqueId 都能触发两次外网抓取。
 * 小程序端虽然有 30s 缓存，但同一用户仍可绕过前端直接调用云函数，
 * 枚举 uniqueId 刷调用量、消耗云资源，并把云函数出口 IP 打到抖音风控上。
 *
 * 设计：
 * - 只限「带 OPENID 的用户调用」；云函数间调用（watchLive → getStreamerStatus）
 *   没有 OPENID，必须放行，否则巡检会被自己的限流挡住。
 * - 双层上限：单用户 / 单实例。实例上限防止多账号合谋把单容器打满。
 * - 窗口内超限才拒绝；窗口滑过后自动恢复，不需要额外清理任务。
 *
 * 注意：这是「尽力而为」的单实例限流，不跨实例共享——目的是防刷，
 * 不是精确计费。真要全局配额得落库（成本高于收益）。
 */

/** 默认窗口：1 分钟 */
const DEFAULT_WINDOW_MS = 60 * 1000;
/** 单用户每分钟上限：正常重度用户（50 关注 × 多页）约 150/min，留余量 */
const DEFAULT_PER_USER_MAX = 180;
/** 单实例每分钟上限：约等于 3~4 个重度用户 */
const DEFAULT_PER_INSTANCE_MAX = 600;

/**
 * @param {{windowMs?: number, perUserMax?: number, perInstanceMax?: number}} [opts]
 */
function createRateLimiter(opts = {}) {
  const windowMs = Number(opts.windowMs) > 0 ? Number(opts.windowMs) : DEFAULT_WINDOW_MS;
  const perUserMax = Number(opts.perUserMax) > 0 ? Math.floor(Number(opts.perUserMax)) : DEFAULT_PER_USER_MAX;
  const perInstanceMax =
    Number(opts.perInstanceMax) > 0 ? Math.floor(Number(opts.perInstanceMax)) : DEFAULT_PER_INSTANCE_MAX;

  /** @type {Map<string, number[]>} openid → 窗口内命中时间 */
  const users = new Map();
  /** @type {number[]} 窗口内所有用户命中时间 */
  let instanceHits = [];

  function prune(list, cutoff) {
    return list.filter((t) => t > cutoff);
  }

  /**
   * 记一次调用并判断是否超限。
   * @param {string} openid 为空表示服务端调用（放行且不计数）
   * @param {number} [now]
   * @returns {{limited: boolean, scope?: 'user'|'instance', retryAfterMs?: number}}
   */
  function check(openid, now = Date.now()) {
    const at = Number.isFinite(now) ? now : Date.now();
    const cutoff = at - windowMs;

    // 云函数间调用：没有用户身份，属于可信内部链路，不参与限流
    if (!openid) return { limited: false };

    instanceHits = prune(instanceHits, cutoff);

    const prev = users.get(openid);
    const hits = prev ? prune(prev, cutoff) : [];
    if (hits.length >= perUserMax) {
      users.set(openid, hits);
      return { limited: true, scope: 'user', retryAfterMs: hits[0] + windowMs - at };
    }
    if (instanceHits.length >= perInstanceMax) {
      users.set(openid, hits);
      return { limited: true, scope: 'instance', retryAfterMs: instanceHits[0] + windowMs - at };
    }

    hits.push(at);
    users.set(openid, hits);
    instanceHits.push(at);
    return { limited: false };
  }

  /** 仅测试用：清空状态 */
  function reset() {
    users.clear();
    instanceHits = [];
  }

  return { check, reset };
}

module.exports = { createRateLimiter };
