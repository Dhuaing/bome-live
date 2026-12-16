/**
 * 本地最近开播时间表合并纯逻辑（无 Taro 依赖，便于单测与 React 严格模式纯渲染）。
 */
import type { LiveStatusResult } from '@/services/streamer';

export const MAX_LAST_LIVE_ENTRIES = 100;

export function mergeLastLiveMap(
  prev: Record<string, number>,
  statuses: Record<string, LiveStatusResult>,
  now: number = Date.now()
): { next: Record<string, number>; changed: boolean } {
  let changed = false;
  let next = prev;
  const maxAllowed = now + 5 * 60 * 1000;

  for (const [id, st] of Object.entries(statuses)) {
    const ts = Number(st?.liveStartTime || 0);
    if (!id || !Number.isFinite(ts) || ts <= 0 || ts > maxAllowed) continue;
    const prevTs = prev[id] || 0;
    if (ts > prevTs) {
      if (!changed) {
        next = { ...prev };
        changed = true;
      }
      next[id] = ts;
    }
  }

  if (changed) {
    const entries = Object.entries(next);
    if (entries.length > MAX_LAST_LIVE_ENTRIES) {
      entries.sort((a, b) => b[1] - a[1]);
      next = Object.fromEntries(entries.slice(0, MAX_LAST_LIVE_ENTRIES));
    }
  }
  return { next, changed };
}
