import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import Taro from '@tarojs/taro';
import { getUserFollows, toggleFollow as requestToggleFollow } from '@/services/streamer';
import type { FollowTarget, FollowedStreamer } from '@/services/streamer';

interface StreamerStore {
  /** 关注的主播完整记录（服务端持久化） */
  follows: FollowedStreamer[];
  /** 正在关注的主播抖音号 */
  followedIds: string[];
  loading: boolean;
  isFollowed: (uniqueId?: string) => boolean;
  toggleFollow: (target: FollowTarget) => Promise<void>;
  refreshFollows: () => Promise<void>;
}

const StreamerContext = createContext<StreamerStore | null>(null);

// 抖音号允许字母/数字/下划线/点/中划线，不能为空
const VALID_UNIQUE_ID = /^[\w.-]+$/;

export const StreamerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [follows, setFollows] = useState<FollowedStreamer[]>([]);
  const [followedIds, setFollowedIds] = useState<string[]>([]);
  // 初始为 true：首帧还没拉到数据，不应被当成"确实没有关注"
  const [loading, setLoading] = useState(true);

  const refreshFollows = useCallback(async () => {
    setLoading(true);
    try {
      // H5 由本地 serve-h5 提供，微信端走云函数；两端同一套契约
      const res = await getUserFollows();
      setFollows(res.streamers || []);
      setFollowedIds(res.followedIds || []);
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
    (uniqueId?: string) => !!uniqueId && followedIds.includes(uniqueId),
    [followedIds]
  );

  const toggleFollow = useCallback(
    async (target: FollowTarget) => {
      const uniqueId = String(target?.uniqueId || '').trim();
      if (!uniqueId || !VALID_UNIQUE_ID.test(uniqueId)) {
        Taro.showToast({ title: '该主播未接入抖音号', icon: 'none' });
        return;
      }

      const action = followedIds.includes(uniqueId) ? 'unfollow' : 'follow';
      const prevFollows = follows;
      const prevIds = followedIds;

      // 乐观更新
      if (action === 'follow') {
        setFollowedIds([...prevIds, uniqueId]);
        setFollows((prev) =>
          prev.some((f) => f.uniqueId === uniqueId)
            ? prev
            : [
                ...prev,
                {
                  id: uniqueId,
                  uniqueId,
                  name: target.name || uniqueId,
                  avatar: target.avatar || '',
                  roomUrl: target.roomUrl || `https://live.douyin.com/${uniqueId}`,
                  platform: 'douyin',
                  category: '',
                  description: '',
                  status: 'offline'
                }
              ]
        );
      } else {
        setFollowedIds(prevIds.filter((x) => x !== uniqueId));
        setFollows((prev) => prev.filter((f) => f.uniqueId !== uniqueId));
      }

      try {
        await requestToggleFollow(target, action);
      } catch (e: any) {
        console.error('[StreamerStore] toggleFollow failed:', e);
        // 回滚
        setFollowedIds(prevIds);
        setFollows(prevFollows);
        Taro.showToast({ title: e?.message || '操作失败', icon: 'none' });
      }
    },
    [followedIds, follows]
  );

  return (
    <StreamerContext.Provider value={{ follows, followedIds, loading, isFollowed, toggleFollow, refreshFollows }}>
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