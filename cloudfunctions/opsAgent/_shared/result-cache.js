/**
 * 结果缓存 + 单飞（single-flight）。
 *
 * 为什么需要：
 * - getStreamerStatus 未命中时要真实回源抖音（约 1.5–2s）。首页 60s 轮询，
 *   如果 TTL 比轮询间隔还短，每一轮都会看到「缓存过期」并各自回源。
 * - 同一实例内把并发请求合并到同一个 Promise，过期瞬间只回源一次。
 *
 * 注意：这是进程内缓存，跨实例不共享。实例数本身就是并发回源的上限，
 * 这里先消掉「单实例内同一 uniqueId 重复回源」。
 */

function createResultCache({ ttlMs, maxEntries = 200, now = Date.now } = {}) {
  if (!(Number(ttlMs) > 0)) throw new Error('createResultCache: ttlMs 必须为正数')
  const ttl = Number(ttlMs)
  const max = Number(maxEntries) > 0 ? Math.floor(Number(maxEntries)) : 200

  /** @type {Map<string, {value: any, at: number}>} */
  const entries = new Map()
  /** @type {Map<string, Promise<any>>} 正在回源的请求 */
  const inflight = new Map()

  function get(key) {
    const entry = entries.get(key)
    if (!entry) return null
    if (now() - entry.at > ttl) {
      entries.delete(key)
      return null
    }
    return entry.value
  }

  function set(key, value) {
    // 简单容量控制：超出上限时丢最早写入的键
    if (entries.size >= max) {
      const oldest = entries.keys().next().value
      if (oldest !== undefined) entries.delete(oldest)
    }
    entries.set(key, { value, at: now() })
  }

  /**
   * 读缓存或回源。回源结果写回缓存。
   *
   * fresh=true 时跳过读缓存（用于定时巡检要最新状态），
   * 但仍复用已经在途的请求，避免同一时刻重复回源。
   *
   * @param {string} key
   * @param {() => Promise<any>} fetcher
   * @param {{fresh?: boolean}} [opts]
   * @returns {Promise<{value: any, hit: boolean, coalesced: boolean}>}
   */
  async function load(key, fetcher, opts = {}) {
    if (!opts.fresh) {
      const cached = get(key)
      if (cached !== null) return { value: cached, hit: true, coalesced: false }
    }

    const pending = inflight.get(key)
    if (pending) {
      return { value: await pending, hit: false, coalesced: true }
    }

    const task = (async () => {
      const value = await fetcher()
      set(key, value)
      return value
    })()
    inflight.set(key, task)
    try {
      return { value: await task, hit: false, coalesced: false }
    } finally {
      inflight.delete(key)
    }
  }

  /** 仅供测试/诊断：清空缓存与在途请求 */
  function clear() {
    entries.clear()
    inflight.clear()
  }

  function size() {
    return entries.size
  }

  return { get, set, load, clear, size }
}

module.exports = { createResultCache }
