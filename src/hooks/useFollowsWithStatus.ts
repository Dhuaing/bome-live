import { useCallback, useEffect, useMemo, useState } from 'react';
import { useStreamerStore } from '@/store/streamer';
import { getStreamerStatus } from '@/services/streamer';
import type { LiveStatusResult } from '@/services/streamer';
import type { Streamer } from '@/types/streamer';

/**
 * 关注列表（服务端持久化）+ 实时开播状态，合并成可直接渲染的列表。
 * 进页面拉一次，之后每 interval 毫秒刷新。订阅页 / 首页 / 我的页共用。
 *
 * 状态查询失败不伪造数据：该主播沿用关注记录里的状态（通常为未开播）。
 * 返回的 setStatuses 用于关注成功后立刻写入刚拿到的真实信息，
 * 避免新卡片在下一轮轮询到达前短暂显示"未开播"。
 */
export function useFollowsWithStatus(interval = 60000) {
  const { follows } = useStreamerStore();
  const [statuses, setStatuses] = useState<Record<string, LiveStatusResult>>({});
  const [reloadToken, setReloadToken] = useState(0);

  const uniqueIdsKey = useMemo(() => follows.map((f) => f.uniqueId).join(','), [follows]);

  useEffect(() => {
    if (!uniqueIdsKey) {
      setStatuses({});
      return;
    }
    let cancelled = false;

    const load = async () => {
      const ids = uniqueIdsKey.split(',');
      const results = await Promise.all(
        ids.map(async (id) => {
          try {
            return [id, await getStreamerStatus({ uniqueId: id })] as const;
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
    };

    load();
    const timer = setInterval(load, interval);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [uniqueIdsKey, interval, reloadToken]);

  const refresh = useCallback(() => setReloadToken((t) => t + 1), []);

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
        .sort((a) => (a.status === 'living' ? -1 : 1)),
    [follows, statuses]
  );

  return { list, statuses, setStatuses, refresh };
}