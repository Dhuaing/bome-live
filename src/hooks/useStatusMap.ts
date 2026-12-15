import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clearLiveStatusCache, primeLiveStatus } from '@/services/liveStatusCache';
import { fetchStatuses } from './fetchStatuses';
import { mergeStatusSnapshot, type StatusSnapshot } from './statusMapMerge';
import type { LiveStatusResult } from '@/services/streamer';

interface UseStatusMapResult {
  statuses: Record<string, LiveStatusResult>;
  loading: boolean;
  /** 拉取一批 uniqueId 的状态；silent=true 不闪 loading */
  load: (silent: boolean) => Promise<void>;
  /** 写入单个主播的最新状态（缓存 + state 同步） */
  setOne: (uniqueId: string, result: LiveStatusResult) => void;
  /** 手动刷新：清缓存并让调用方重拉 */
  requestRefresh: () => void;
  /** 外部刷新信号，交给 usePolling 的 refreshKey */
  refreshKey: number;
  /** 是否至少完成过一轮加载 */
  hasLoaded: boolean;
}

/**
 * 多主播状态的「状态表」管理。
 *
 * 从 useFollowsWithStatus 里抽出：
 * 这个 hook 只关心「一堆 uniqueId 的状态映射 + loading + 刷新」，
 * 不关心关注列表从哪来、也不关心列表怎么排序渲染。
 */
export function useStatusMap(uniqueIdsKey: string): UseStatusMapResult {
  // 状态与「最近成功时间」放在同一快照里，保证两者永远一致
  const [snapshot, setSnapshot] = useState<StatusSnapshot>({ statuses: {}, lastGoodAt: {} });
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);

  // 首轮是否完成：用于忽略挂载瞬间造成的重复请求
  const loadedRef = useRef(false);

  // 全部取关（uniqueIdsKey 归空）时同步清空状态快照，避免重关时沿用旧缓存
  useEffect(() => {
    if (uniqueIdsKey !== '') return;
    setSnapshot({ statuses: {}, lastGoodAt: {} });
    setLoading(false);
  }, [uniqueIdsKey]);

  const load = useCallback(
    async (silent: boolean) => {
      if (!silent) setLoading(true);
      const ids = uniqueIdsKey ? uniqueIdsKey.split(',') : [];
      try {
        const fresh = await fetchStatuses(ids);
        // 增量合并 + 陈旧窗口 + 按关注集合裁剪，规则见 statusMapMerge.ts：
        // - 弱网单次失败：5 分钟内沿用上一轮，避免「正在直播」闪成「未开播」
        // - 持续失败超过 5 分钟：回落到 offline，避免一直误显在播
        // - 已取关的主播：从状态表清掉，避免会话内累积
        const now = Date.now();
        setSnapshot((prev) => mergeStatusSnapshot(ids, prev, fresh, now));
      } finally {
        // fetchStatuses 约定不抛错，但兜底保证 loading 一定结束，
        // 否则页面会永远停在「加载中…」（错误由 usePolling 记录）。
        setLoading(false);
        loadedRef.current = true;
      }
    },
    [uniqueIdsKey]
  );

  const setOne = useCallback((uniqueId: string, result: LiveStatusResult) => {
    primeLiveStatus(uniqueId, result);
    setSnapshot((prev) => ({
      statuses: { ...prev.statuses, [uniqueId]: result },
      lastGoodAt: { ...prev.lastGoodAt, [uniqueId]: Date.now() }
    }));
  }, []);

  const requestRefresh = useCallback(() => {
    if (!loadedRef.current) return; // 首轮未完成，忽略
    clearLiveStatusCache();
    setRefreshKey((t) => t + 1);
  }, []);

  return useMemo(
    () => ({
      statuses: snapshot.statuses,
      loading,
      load,
      setOne,
      requestRefresh,
      refreshKey,
      hasLoaded: loadedRef.current
    }),
    [snapshot, loading, load, setOne, requestRefresh, refreshKey]
  );
}
