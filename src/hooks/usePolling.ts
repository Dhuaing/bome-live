import { useCallback, useEffect, useRef } from 'react';

// 小程序全局 wx（Taro 类型库未透出 App 级 hide/show 监听，这里窄声明只用到的四个方法）
declare const wx: {
  onAppHide: (cb: () => void) => void;
  offAppHide: (cb: () => void) => void;
  onAppShow: (cb: () => void) => void;
  offAppShow: (cb: () => void) => void;
};

interface UsePollingOptions {
  /** 轮询间隔(ms)；0 或负数表示只拉首次 */
  interval: number;
  /** 是否启用 */
  enabled?: boolean;
  /**
   * 每次执行的函数。
   * silent=true 表示后台轮询（不引起 loading 闪烁）。
   */
  task: (silent: boolean) => void | Promise<void>;
  /** 外部变化时触发一次重取（手动刷新或关注列表变化） */
  refreshKey?: unknown;
}

/**
 * 通用轮询：先拉一次，之后按间隔重复，直到清理。
 *
 * - 后台感知：onHide 暂停周期轮询，onShow 补拉一轮静默刷新
 * - 并发保护（单飞 + 尾部合并）：上一轮还在路上时，周期拍跳过；
 *   但显式 refresh / onShow 若撞上在途请求，记一次 pendingRerun，
 *   待在途结束后自动补跑一轮（不堆积、也不静默丢失新关注/手动刷新）。
 */
export function usePolling({
  interval,
  enabled = true,
  task,
  refreshKey
}: UsePollingOptions): void {
  const taskRef = useRef(task);
  taskRef.current = task;

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const pausedRef = useRef(false);
  const aliveRef = useRef(true);
  const inFlightRef = useRef(false);
  /** 在途期间收到的显式刷新请求：最多合并为 1 次尾部补跑 */
  const pendingRerunRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      pendingRerunRef.current = false;
    };
  }, []);

  const run = useCallback((silent: boolean, coalesceIfBusy = false) => {
    if (!aliveRef.current || !enabledRef.current) return;
    if (inFlightRef.current) {
      if (coalesceIfBusy) pendingRerunRef.current = true;
      return;
    }
    inFlightRef.current = true;
    Promise.resolve()
      .then(() => taskRef.current(silent))
      .catch((e) => {
        console.error('[usePolling] 轮询任务失败:', e);
      })
      .finally(() => {
        inFlightRef.current = false;
        if (pendingRerunRef.current && aliveRef.current && enabledRef.current) {
          pendingRerunRef.current = false;
          run(true, false);
        }
      });
  }, []);

  // 主循环只在 interval / enabled 变化时重建
  const prevEnabledRef = useRef(false);
  useEffect(() => {
    if (!enabled) {
      prevEnabledRef.current = false;
      pendingRerunRef.current = false;
      return;
    }

    prevEnabledRef.current = true;
    run(false, true);

    if (interval <= 0) return;

    const timer = setInterval(() => {
      if (pausedRef.current) return;
      run(true, false);
    }, interval);

    return () => clearInterval(timer);
  }, [interval, enabled, run]);

  // 前后台感知：hide 暂停 · show 补拉
  useEffect(() => {
    if (!enabled) return;
    const onHide = () => {
      pausedRef.current = true;
    };
    const onShow = () => {
      if (!pausedRef.current) return;
      pausedRef.current = false;
      run(true, true);
    };
    wx.onAppHide(onHide);
    wx.onAppShow(onShow);
    return () => {
      try { wx.offAppHide(onHide); } catch (e) { /* 老基础库无 off 版本时忽略 */ }
      try { wx.offAppShow(onShow); } catch (e) { /* 同上 */ }
    };
  }, [enabled, run]);

  // 外部要求刷新：仅在 enabled 已处于激活态且 refreshKey 真实变化时补拉
  const lastRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    const changed = lastRefreshKeyRef.current !== refreshKey;
    lastRefreshKeyRef.current = refreshKey;
    if (!changed || !enabled || !prevEnabledRef.current) return;
    run(true, true);
  }, [refreshKey, enabled, run]);
}
