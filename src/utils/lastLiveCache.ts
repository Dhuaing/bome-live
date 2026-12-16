import Taro from '@tarojs/taro';
export { mergeLastLiveMap, MAX_LAST_LIVE_ENTRIES } from './lastLiveMerge';

const STORAGE_KEY = 'bome_last_live_v1';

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

export function saveLastLiveMap(map: Record<string, number>): void {
  try {
    Taro.setStorageSync(STORAGE_KEY, map);
  } catch {
    // 存储满或隐私环境不可写时静默忽略，不影响主流程
  }
}
