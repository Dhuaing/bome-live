/**
 * 事故去重规则（纯函数，可单测）。
 *
 * 背景：guardian 每天跑两次；某类持续性异常（如巡检预算截断）每次都会
 * 重新生成同一条事故，几天就把 meta__incidents（上限 50 条）刷满，
 * 反而把真正的新事故挤掉。
 *
 * 规则：事故可带 dedupeMs；同类型、未办（level !== 'resolved'）且
 * 最近一条落在窗口内 → 视为重复，不再追加。
 */

/**
 * @param {Array<object>} list 现有人工/事故列表（新→旧）
 * @param {{type?: string, at?: number, dedupeMs?: number}} entry 待写入事故
 * @param {number} [now] 判定时刻（默认 entry.at）
 * @returns {boolean}
 */
function isDuplicateIncident(list, entry, now) {
  if (!entry || !(Number(entry.dedupeMs) > 0)) return false;
  const at = Number.isFinite(Number(now)) ? Number(now) : Number(entry.at) || 0;
  const cutoff = at - Number(entry.dedupeMs);
  return (Array.isArray(list) ? list : []).some(
    (x) => x && x.type === entry.type && x.level !== 'resolved' && Number(x.at) >= cutoff
  );
}

module.exports = { isDuplicateIncident };
