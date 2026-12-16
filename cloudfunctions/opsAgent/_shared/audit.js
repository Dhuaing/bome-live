/**
 * 判定审计记录（纯函数，可单测）。
 *
 * 为什么需要：审计日志只在 CLS 里（保留期有限，且读取依赖 IDE/CDP）。
 * 把「值得复盘」的判定落一份到 meta__audit（最近 100 条），
 * 用于验收「为什么发 / 为什么没推」以及分析抖音 create_time 漂移。
 *
 * 隐私：只存公开的 uniqueId 与判定字段，不存 openid、不存完整直播间标题。
 */

/** 单文档最多保留多少条审计 */
const MAX_AUDIT = 100;

/**
 * 构造一条审计记录（白名单字段，防止把 info/prev 里的其他数据带进去）。
 *
 * @param {{
 *   roundAt?: number,
 *   uniqueId?: string,
 *   decision?: object,
 *   notify?: boolean,
 *   result?: string,
 *   errCode?: number|string,
 *   at?: number
 * }} input
 */
function buildAuditEntry(input) {
  const d = (input && input.decision) || {};
  const notify = !!(input && input.notify);
  return {
    at: Number(input && input.at) || Number(d.checkedAt) || Date.now(),
    roundAt: Number(input && input.roundAt) || 0,
    uniqueId: String((input && input.uniqueId) || ''),
    reason: String(d.reason || ''),
    previousStatus: d.previousStatus == null ? null : d.previousStatus,
    currentStatus: d.currentStatus == null ? null : d.currentStatus,
    previousStartTime: Number(d.previousStartTime) || 0,
    startTime: Number(d.startTime) || 0,
    driftMs: d.driftMs == null ? null : Number(d.driftMs),
    titlesComparable: !!d.titlesComparable,
    sameTitle: !!d.sameTitle,
    notify,
    result: String((input && input.result) || (notify ? 'unknown' : 'not-pushed')),
    errCode: input && input.errCode != null ? input.errCode : 0
  };
}

/**
 * 合并审计列表：本轮条目按 at 倒序放在最前，再接旧列表，最后截断上限。
 * 不修改入参数组。
 *
 * @param {Array<object>} prevList
 * @param {Array<object>} entries
 * @param {number} [max]
 */
function mergeAuditList(prevList, entries, max = MAX_AUDIT) {
  const prev = Array.isArray(prevList) ? prevList : [];
  const fresh = (Array.isArray(entries) ? entries : [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
  const limit = Number(max) > 0 ? Math.floor(Number(max)) : MAX_AUDIT;
  return fresh.concat(prev).slice(0, limit);
}

module.exports = { MAX_AUDIT, buildAuditEntry, mergeAuditList };
