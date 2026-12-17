import { useEffect, useMemo, useRef, useState } from 'react';
import { useStreamerStore } from '@/store/streamer';
import { mergeStreamerList, toUniqueIds } from './streamerMerge';
import { useStatusMap } from './useStatusMap';
import { usePolling } from './usePolling';
import { readLastLiveMap, mergeLastLiveMap, saveLastLiveMap } from '@/utils/lastLiveCache';
import type { LiveStatusResult } from '@/services/streamer';
import type { Streamer } from '@/types/streamer';

interface UseFollowsWithStatusResult {
  list: Streamer[];
  statuses: Record<string, LiveStatusResult>;
  /** 关注成功后写入刚拿到的真实状态，避免新卡片闪"未开播" */
  setStatus: (uniqueId: string, result: LiveStatusResult) => void;
  refresh: () => void;
  loading: boolean;
}

/**
 * 关注列表（服务端持久化）+ 实时开播状态，合并成可直接渲染的列表。
 * 订阅页 / 首页 / 我的页共用。
 *
 * 只做编排：
 * - 关注列表来自 store
 * - 状态表与刷新委托给 useStatusMap
 * - 轮询委托给 usePolling
 * - 合并排序委托给 streamerMerge（离线按最近开播时间倒序）
 */
export function useFollowsWithStatus(interval = 60000): UseFollowsWithStatusResult {
  const { follows, loading: followsLoading } = useStreamerStore();
  const [lastLiveMap, setLastLiveMap] = useState<Record<string, number>>(() => readLastLiveMap());
  const lastLiveRef = useRef(lastLiveMap);
  lastLiveRef.current = lastLiveMap;

  // 用字符串做依赖，避免数组引用变化导致反复拉取
  const uniqueIdsKey = useMemo(() => toUniqueIds(follows).join(','), [follows]);

  const { statuses, loading: statusLoading, load, setOne, requestRefresh, refreshKey } =
    useStatusMap(uniqueIdsKey);

  // follows 未就绪时不空跑；就绪或关注集合变化时立刻拉取真实开播状态
  usePolling({
    interval,
    enabled: uniqueIdsKey !== '',
    task: load,
    refreshKey: `${uniqueIdsKey}#${refreshKey}`
  });

  // 拿到带 liveStartTime 的真实状态时刷新本地缓存：先与最新存储快照合并，避免首页/订阅页双挂载互相覆盖
  useEffect(() => {
    const stored = readLastLiveMap();
    const base: Record<string, number> = { ...stored };
    for (const [id, ts] of Object.entries(lastLiveRef.current)) {
      if (ts > (base[id] || 0)) base[id] = ts;
    }
    const { next, changed } = mergeLastLiveMap(base, statuses);
    const localDiffers =
      changed ||
      Object.keys(next).some((id) => (next[id] || 0) !== (lastLiveRef.current[id] || 0));
    if (changed) {
      saveLastLiveMap(next);
    }
    if (localDiffers) {
      lastLiveRef.current = next;
      setLastLiveMap(next);
    }
  }, [statuses]);

  const list = useMemo(
    () => mergeStreamerList(follows, statuses, lastLiveMap),
    [follows, statuses, lastLiveMap]
  );

  return {
    list,
    statuses,
    setStatus: setOne,
    refresh: requestRefresh,
    loading: followsLoading || (uniqueIdsKey !== '' && statusLoading)
  };
}
