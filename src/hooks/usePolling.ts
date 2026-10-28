import { useEffect, useRef } from 'react';

interface UsePollingOptions {
  /** 轮询间隔(ms)，0 或负数表示只跑首轮 */
  interval: number;
  /** 是否启用 */
  enabled?: boolean;
  /**
   * 每轮执行的函数。
   * silent=true 表示后台轮询（调用方据此避免闪 loading）。
   *
   * 注意：task 的「引用变化」不会重建定时器（避免每次 render 都重挂），
   * 但会触发一次立即执行 —— 调用方可用它实现「手动刷新」。
   */
  task: (silent: boolean) => void | Promise<void>;
  /** 依赖变化时重新拉取一次（不重建定时器，只补跑一轮） */
  refreshKey?: unknown;
}

/**
 * 通用轮询：挂载即跑一次，之后按间隔重复，卸载时清理。
 *
 * 从 useLiveStatus 和 useFollowsWithStatus 里抽出来：
 * 这两个 hook 原先各自实现了一遍 setInterval + 清理逻辑。
 */
export function usePolling({
  interval,
  enabled = true,
  task,
  refreshKey
}: UsePollingOptions): void {
  const taskRef = useRef(task);
  taskRef.current = task;

  // 主循环：只在 interval / enabled 变化时重建
  useEffect(() => {
    if (!enabled) return;

    taskRef.current(false);

    if (interval <= 0) return;

    const timer = setInterval(() => {
      taskRef.current(true);
    }, interval);

    return () => clearInterval(timer);
  }, [interval, enabled]);

  // 外部要求刷新：只补跑一轮，不动定时器
  const firstRefreshRef = useRef(true);
  useEffect(() => {
    if (firstRefreshRef.current) {
      firstRefreshRef.current = false;
      return; // 挂载时主循环已经跑过首轮
    }
    if (!enabled) return;
    taskRef.current(false);
  }, [refreshKey, enabled]);
}
