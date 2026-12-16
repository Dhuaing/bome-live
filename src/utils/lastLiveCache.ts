import Taro from '@tarojs/taro';
import type { LiveStatusResult } from '@/services/streamer';

const STORAGE_KEY = 'bome_last_live_v1';
const MAX_ENTRIES = 100;

export function readLastLiveMap(): Record<string, number> {
  try {
    const raw = Taro.getStorageSync(STORAGE_KEY);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const ts = Number(v);
      if (k && Number.isFinite(ts) && ts > 0) out[k] = ts;
    }
    return out;
  } catch {
    return {};
  }
}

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
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => b[1] - a[1]);
      next = Object.fromEntries(entries.slice(0, MAX_ENTRIES));
    }
  }
  return { next, changed };
}

export function saveLastLiveMap(map: Record<string, number>): void {
  try {
    Taro.setStorageSync(STORAGE_KEY, map);
  } catch {
    // 存储满或隐私环境不可写时静默忽略，不影响主流程
  }
}
