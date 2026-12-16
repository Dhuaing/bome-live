import type { LiveStatusResult, FollowedStreamer } from '@/services/streamer';
import type { Streamer } from '@/types/streamer';

/**
 * 把「关注记录 + 实时状态」合并成可直接渲染的 Streamer。
 *
 * 从 useFollowsWithStatus 里抽出来的纯函数：
 * 不依赖 React，可单独测试，也让 hook 本身只剩编排逻辑。
 */
export function mergeStreamer(
  follow: FollowedStreamer,
  status?: LiveStatusResult,
  persistedLastLive = 0
): Streamer {
  const statusStart =
    status && Number.isFinite(status.liveStartTime) && status.liveStartTime > 0
      ? status.liveStartTime
      : 0;
  const cachedStart = Number.isFinite(persistedLastLive) && persistedLastLive > 0 ? persistedLastLive : 0;
  const followStart =
    follow.lastLiveTime && Number.isFinite(follow.lastLiveTime) && follow.lastLiveTime > 0
      ? follow.lastLiveTime
      : 0;
  const lastLiveTime = Math.max(statusStart, cachedStart, followStart);

  return {
    ...follow,
    name: status?.nickname || follow.name || follow.uniqueId,
    avatar: status?.avatar || follow.avatar || '',
    status: status?.status || 'offline',
    roomTitle: status?.roomTitle || '',
    viewerCount: status?.viewerCount || 0,
    likeCount: status?.likeCount || 0,
    liveStartTime: statusStart,
    lastLiveTime: lastLiveTime > 0 ? lastLiveTime : undefined,
    roomCover: status?.roomCover || '',
    roomUrl: status?.roomUrl || follow.roomUrl,
    category: follow.category || '',
    description: follow.description || `抖音号 ${follow.uniqueId}`
  };
}

/** 在播的排前面；离线主播按最近一次开播时间倒序（常播的自然浮在上方，同分保持输入顺序） */
function livingFirst(a: Streamer, b: Streamer): number {
  const rank = (s: Streamer) => (s.status === 'living' ? 0 : 1);
  const diff = rank(a) - rank(b);
  if (diff !== 0) return diff;
  if (a.status !== 'living') {
    const ta = a.lastLiveTime || 0;
    const tb = b.lastLiveTime || 0;
    if (ta !== tb) return tb - ta;
  }
  return 0;
}

/** 批量合并并排序 */
export function mergeStreamerList(
  follows: FollowedStreamer[],
  statuses: Record<string, LiveStatusResult>,
  lastLiveMap: Record<string, number> = {}
): Streamer[] {
  return follows
    .map((f) => mergeStreamer(f, statuses[f.uniqueId], lastLiveMap[f.uniqueId] || 0))
    .sort(livingFirst);
}

/** 关注列表 → 稳定的 uniqueId 数组（排序保证依赖比较时不会反复变化） */
export function toUniqueIds(follows: FollowedStreamer[]): string[] {
  return follows
    .map((f) => f.uniqueId)
    .filter(Boolean)
    .sort();
}
