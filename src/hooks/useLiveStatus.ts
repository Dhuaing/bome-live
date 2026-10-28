import { useState, useEffect, useCallback, useRef } from 'react';
import { fetchLiveStatus, invalidateLiveStatus } from '@/services/liveStatusCache';
import type { LiveStatusResult } from '@/services/streamer';

interface UseLiveStatusOptions {
  /** 抖音号（唯一标识，关注记录的 id 与它相同） */
  uniqueId: string;
  autoFetch?: boolean;
  interval?: number; // 轮询间隔(ms)，0 表示不轮询
}

interface UseLiveStatusResult {
  status: LiveStatusResult | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

/**
 * 查询单个主播的实时直播状态，支持轮询。
 * 走 services/liveStatusCache 的共享缓存，与列表页共用同一份结果，
 * 避免详情页和列表页对同一主播各查一遍。
 * 查询失败不回退 mock，保留上一次结果并记录 error。
 */
export function useLiveStatus({
  uniqueId,
  autoFetch = true,
  interval = 0
}: UseLiveStatusOptions): UseLiveStatusResult {
  const [status, setStatus] = useState<LiveStatusResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const cancelledRef = useRef(false);

  const load = useCallback(
    async (force = false) => {
      if (!uniqueId) {
        setLoading(false);
        return;
      }
      if (force) invalidateLiveStatus(uniqueId);
      setLoading(true);
      setError(null);
      try {
        const res = await fetchLiveStatus(uniqueId);
        if (cancelledRef.current) return;
        setStatus(res);
      } catch (e: any) {
        if (cancelledRef.current) return;
        setError(e?.message || '获取直播状态失败');
        console.error('[useLiveStatus] failed:', e);
      } finally {
        if (!cancelledRef.current) setLoading(false);
      }
    },
    [uniqueId]
  );

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  useEffect(() => {
    if (autoFetch) {
      load();
    }
  }, [autoFetch, load]);

  // 轮询
  useEffect(() => {
    if (!interval || !autoFetch) return;
    const timer = setInterval(() => load(true), interval);
    return () => clearInterval(timer);
  }, [interval, autoFetch, load]);

  const refresh = useCallback(() => load(true), [load]);

  return { status, loading, error, refresh };
}
