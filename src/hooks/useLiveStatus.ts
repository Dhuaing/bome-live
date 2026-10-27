import { useState, useEffect, useCallback } from 'react';
import { getStreamerStatus } from '@/services/streamer';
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
 * 查询失败不回退 mock，保留上一次结果并记录 error。
 */
export function useLiveStatus({ uniqueId, autoFetch = true, interval = 0 }: UseLiveStatusOptions): UseLiveStatusResult {
  const [status, setStatus] = useState<LiveStatusResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetch = useCallback(async () => {
    if (!uniqueId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await getStreamerStatus({ uniqueId });
      setStatus(res);
    } catch (e: any) {
      setError(e.message || '获取直播状态失败');
      console.error('[useLiveStatus] failed:', e);
    } finally {
      setLoading(false);
    }
  }, [uniqueId]);

  useEffect(() => {
    if (autoFetch) {
      fetch();
    }
  }, [autoFetch, fetch]);

  // 轮询
  useEffect(() => {
    if (!interval || !autoFetch) return;
    const timer = setInterval(fetch, interval);
    return () => clearInterval(timer);
  }, [interval, autoFetch, fetch]);

  return { status, loading, error, refresh: fetch };
}