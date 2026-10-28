import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStreamerStore } from '@/store/streamer';
import {
  fetchLiveStatus,
  clearLiveStatusCache,
  primeLiveStatus
} from '@/services/liveStatusCache';
import type { LiveStatusResult } from '@/services/streamer';
import type { Streamer } from '@/types/streamer';

/**
 * 关注列表（服务端持久化）+ 实时开播状态，合并成可直接渲染的列表。
 * 订阅页 / 首页 / 我的页共用。
 *
 * 设计要点：
 * 1. 状态查询走 services/liveStatusCache 的 TTL 缓存 + inflight 合并，
 *    多个页面同时挂载不会各查一遍，切 tab 也不会立刻重复打接口。
 * 2. 暴露 loading，让页面首屏能区分「还没加载完」和「确实没有关注」，
 *    避免刚进页面就闪一下"还没有关注的主播"。
 * 3. 状态查询失败不伪造数据：该主播沿用关注记录里的状态（通常为未开播）。
 * 4. 返回 setStatuses，关注成功后立刻写入刚拿到的真实信息。
 */
export function useFollowsWithStatus(interval = 60000) {
  const { follows, loading: followsLoading } = useStreamerStore();
  const [statuses, setStatuses] = useState<Record<string, LiveStatusResult>>({});
  const [statusLoading, setStatusLoading] = useState(true);
  const [reloadToken, setReloadToken] = useState(0);

  // 首轮是否已完成：用于跳过 useDidShow 在挂载瞬间造成的重复请求
  const firstLoadDoneRef = useRef(false);

  // 关注列表变化时才重新计算，排序保证同一批主播的 key 稳定
  const uniqueIdsKey = useMemo(
    () =>
      follows
        .map((f) => f.uniqueId)
        .filter(Boolean)
        .sort()
        .join(','),
    [follows]
  );

  useEffect(() => {
    let cancelled = false;

    if (!uniqueIdsKey) {
      setStatuses({});
      setStatusLoading(false);
      firstLoadDoneRef.current = true;
      return () => {
        cancelled = true;
      };
    }

    const load = async (silent: boolean) => {
      if (!silent) setStatusLoading(true);
      const ids = uniqueIdsKey.split(',');
      const results = await Promise.all(
        ids.map(async (id) => {
          try {
            return [id, await fetchLiveStatus(id)] as const;
          } catch (e) {
            console.warn('[Follows] 状态查询失败，沿用记录中的状态:', id, e);
            return null;
          }
        })
      );
      if (cancelled) return;
      const next: Record<string, LiveStatusResult> = {};
      results.forEach((r) => {
        if (r) next[r[0]] = r[1];
      });
      setStatuses(next);
      setStatusLoading(false);
      firstLoadDoneRef.current = true;
    };

    load(false);
    // 后台轮询用 silent 模式，不闪 loading
    const timer = setInterval(() => load(true), interval);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [uniqueIdsKey, interval, reloadToken]);

  /**
   * 手动刷新（下拉刷新 / useDidShow）。
   * 首次加载完成前的调用会被忽略，避免挂载瞬间又触发一次同样的请求。
   */
  const refresh = useCallback(() => {
    if (!firstLoadDoneRef.current) return;
    clearLiveStatusCache();
    setReloadToken((t) => t + 1);
  }, []);

  const list = useMemo<Streamer[]>(
    () =>
      follows
        .map((f) => {
          const st = statuses[f.uniqueId];
          return {
            ...f,
            name: st?.nickname || f.name || f.uniqueId,
            avatar: st?.avatar || f.avatar || '',
            status: st?.status || 'offline',
            roomTitle: st?.roomTitle || '',
            viewerCount: st?.viewerCount || 0,
            liveStartTime: st?.liveStartTime || 0,
            roomUrl: st?.roomUrl || f.roomUrl,
            category: f.category || '',
            description: f.description || `抖音号 ${f.uniqueId}`
          };
        })
        // 在播的排前面。比较器必须返回三值之一，
        // 只返回 -1/1 会让结果依赖具体实现。
        .sort((a, b) => {
          const rank = (s: Streamer) => (s.status === 'living' ? 0 : 1);
          return rank(a) - rank(b);
        }),
    [follows, statuses]
  );

  /** 关注成功后把刚拿到的真实状态写进缓存与本地 state */
  const setStatus = useCallback((uniqueId: string, result: LiveStatusResult) => {
    primeLiveStatus(uniqueId, result);
    setStatuses((prev) => ({ ...prev, [uniqueId]: result }));
  }, []);

  // 关注列表和状态两者都还没回来才算 loading
  const loading = followsLoading || statusLoading;

  return { list, statuses, setStatus, refresh, loading };
}
