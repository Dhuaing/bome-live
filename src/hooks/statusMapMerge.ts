import type { LiveStatusResult } from '@/services/streamer';

/**
 * 最近一次成功查询超过这么久，就不再沿用旧状态。
 *
 * 背景：轮询失败时如果直接丢弃状态，会把「正在直播」闪成「未开播」（假离线）；
 * 但一直沿用又会把已经下播/失效的主播永远显示成在播（假在播）。
 * 折中：5 分钟内的失败沿用上一轮，超过就回落到关注记录（offline）。
 */
export const STATUS_STALE_MS = 5 * 60 * 1000;

export interface StatusSnapshot {
  statuses: Record<string, LiveStatusResult>;
  /** uniqueId → 最近一次成功查询时刻（仅用于判断陈旧，不下发 UI） */
  lastGoodAt: Record<string, number>;
}

/**
 * 用本轮查询结果更新状态快照（纯函数，可单测）。
 *
 * - 本轮成功：覆盖状态并刷新 lastGoodAt
 * - 本轮失败：陈旧窗口内沿用上一轮，超窗丢弃
 * - 已取关的主播：从两份表里清掉，防止会话内无限累积
 */
export function mergeStatusSnapshot(
  ids: string[],
  prev: StatusSnapshot,
  fresh: Record<string, LiveStatusResult>,
  now: number = Date.now()
): StatusSnapshot {
  const statuses: Record<string, LiveStatusResult> = {};
  const lastGoodAt: Record<string, number> = {};

  for (const id of ids) {
    const latest = fresh[id];
    if (latest) {
      statuses[id] = latest;
      lastGoodAt[id] = now;
      continue;
    }

    const known = prev.statuses[id];
    if (!known) continue;
    const goodAt = Number(prev.lastGoodAt[id]) || 0;
    // 没有可信时间戳（历史状态）或已超窗：不沿用，宁可回落 offline
    if (!goodAt || now - goodAt > STATUS_STALE_MS) continue;
    statuses[id] = known;
    lastGoodAt[id] = goodAt;
  }

  return { statuses, lastGoodAt };
}
