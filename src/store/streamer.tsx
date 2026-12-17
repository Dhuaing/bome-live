import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import Taro from '@tarojs/taro';
import { cloudFollowRepository } from '@/services/streamer';
import type { FollowTarget, FollowedStreamer } from '@/services/streamer';
import { isValidUniqueId, buildFollowRecord } from '@/utils/followRecord';

export type FollowOutcome = 'added' | 'already' | 'failed';

interface StreamerStore {
  /** 关注的主播完整记录（服务端持久化） */
  follows: FollowedStreamer[];
  /** 正在关注的主播抖音号 */
  followedIds: string[];
  loading: boolean;
  isFollowed: (uniqueId?: string) => boolean;
  /**
   * 仅关注（严格幂等，永不反向取关）：
   * 即使在异步解析期间关注列表并发更新，也绝不会把「添加主播」误变成「取消关注」。
   */
  followStreamer: (target: FollowTarget) => Promise<FollowOutcome>;
  /** 返回 true 表示服务端写入成功，false 表示校验未通过 / 重复点击 / 写入失败并已回滚 */
  toggleFollow: (target: FollowTarget) => Promise<boolean>;
  refreshFollows: () => Promise<void>;
}

const StreamerContext = createContext<StreamerStore | null>(null);

/** in-flight 锁：同一主播上一次请求未完成时忽略重复点击（防并发双插/竞态回滚错乱） */
const pendingFollows = new Set<string>();

export const StreamerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [follows, setFollows] = useState<FollowedStreamer[]>([]);
  const [followedIds, setFollowedIds] = useState<string[]>([]);
  // 初始为 true：首帧还没拉到数据，不应被当成"确实没有关注"
  const [loading, setLoading] = useState(true);
  // 始终指向最新关注集合，避免异步 await 后的过期闭包把已关注主播误判为未关注
  const followedIdsRef = useRef<string[]>([]);
  followedIdsRef.current = followedIds;

  const refreshFollows = useCallback(async () => {
    setLoading(true);
    try {
      // 通过 FollowRepository 接口访问，不直接依赖云函数
      const res = await cloudFollowRepository.list();
      setFollows(res.streamers);
      setFollowedIds(res.followedIds);
    } catch (e: any) {
      console.error('[StreamerStore] refreshFollows failed:', e);
      Taro.showToast({ title: e?.message || '获取关注列表失败', icon: 'none' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshFollows();
  }, [refreshFollows]);

  const isFollowed = useCallback(
    (uniqueId?: string) => !!uniqueId && followedIdsRef.current.includes(uniqueId),
    []
  );

  const followStreamer = useCallback(async (target: FollowTarget): Promise<FollowOutcome> => {
    const uniqueId = String(target?.uniqueId || '').trim();
    if (!isValidUniqueId(uniqueId)) {
      Taro.showToast({ title: '该主播未接入抖音号', icon: 'none' });
      return 'failed';
    }
    if (followedIdsRef.current.includes(uniqueId)) {
      return 'already';
    }
    if (pendingFollows.has(uniqueId)) return 'failed';
    pendingFollows.add(uniqueId);

    setFollowedIds((prev) => (prev.includes(uniqueId) ? prev : [...prev, uniqueId]));
    setFollows((prev) =>
      prev.some((f) => f.uniqueId === uniqueId)
        ? prev
        : [...prev, buildFollowRecord({ ...target, uniqueId }, null) as FollowedStreamer]
    );

    try {
      await cloudFollowRepository.follow({ ...target, uniqueId });
      return 'added';
    } catch (e: any) {
      console.error('[StreamerStore] followStreamer failed:', e);
      setFollowedIds((prev) => prev.filter((x) => x !== uniqueId));
      setFollows((prev) => prev.filter((f) => f.uniqueId !== uniqueId));
      Taro.showToast({ title: e?.message || '操作失败', icon: 'none' });
      return 'failed';
    } finally {
      pendingFollows.delete(uniqueId);
    }
  }, []);

  const toggleFollow = useCallback(
    async (target: FollowTarget): Promise<boolean> => {
      const uniqueId = String(target?.uniqueId || '').trim();
      if (!isValidUniqueId(uniqueId)) {
        Taro.showToast({ title: '该主播未接入抖音号', icon: 'none' });
        return false;
      }
      // in-flight 去重：同一主播请求没回来之前，重复点击直接忽略
      // （防网络慢时双击 → 两路并发请求 → 云端 findExisting 读-写窗口双插）
      if (pendingFollows.has(uniqueId)) return false;
      pendingFollows.add(uniqueId);

      const action = followedIds.includes(uniqueId) ? 'unfollow' : 'follow';
      const prevFollows = follows;

      // 乐观更新：记录结构由 buildFollowRecord 统一构造，
      // 与 H5 服务端、云函数使用同一套规则
      if (action === 'follow') {
        setFollowedIds((prev) => (prev.includes(uniqueId) ? prev : [...prev, uniqueId]));
        setFollows((prev) =>
          prev.some((f) => f.uniqueId === uniqueId)
            ? prev
            : [
                ...prev,
                buildFollowRecord({ ...target, uniqueId }, null) as FollowedStreamer
              ]
        );
      } else {
        setFollowedIds((prev) => prev.filter((x) => x !== uniqueId));
        setFollows((prev) => prev.filter((f) => f.uniqueId !== uniqueId));
      }

      try {
        // 通过 FollowRepository 接口，区分 follow / unfollow 两个动作
        if (action === 'follow') {
          await cloudFollowRepository.follow(target);
        } else {
          await cloudFollowRepository.unfollow(uniqueId);
        }
        return true;
      } catch (e: any) {
        console.error('[StreamerStore] toggleFollow failed:', e);
        // 回滚按 id 差异恢复（函数式 setState），不用整表快照——
        // 快照恢复会把另一个主播并发操作刚落下的乐观态一并抹掉
        if (action === 'follow') {
          setFollowedIds((prev) => prev.filter((x) => x !== uniqueId));
          setFollows((prev) => prev.filter((f) => f.uniqueId !== uniqueId));
        } else {
          const record = prevFollows.find((f) => f.uniqueId === uniqueId);
          if (record) {
            setFollows((prev) =>
              prev.some((f) => f.uniqueId === uniqueId) ? prev : [...prev, record]
            );
            setFollowedIds((prev) => (prev.includes(uniqueId) ? prev : [...prev, uniqueId]));
          } else {
            // 本地快照里找不到（如列表刚被刷新改写）：以服务端为准刷新一次
            refreshFollows();
          }
        }
        Taro.showToast({ title: e?.message || '操作失败', icon: 'none' });
        return false;
      } finally {
        pendingFollows.delete(uniqueId);
      }
    },
    [followedIds, follows, refreshFollows]
  );

  return (
    <StreamerContext.Provider
      value={{ follows, followedIds, loading, isFollowed, followStreamer, toggleFollow, refreshFollows }}
    >
      {children}
    </StreamerContext.Provider>
  );
};

export const useStreamerStore = (): StreamerStore => {
  const ctx = useContext(StreamerContext);
  if (!ctx) {
    throw new Error('useStreamerStore must be used within StreamerProvider');
  }
  return ctx;
};