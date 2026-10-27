import { callFunction } from './cloud';
import type { Streamer } from '@/types/streamer';

export interface LiveStatusResult {
  streamerId: string;
  status: 'living' | 'offline';
  roomTitle: string;
  viewerCount: number;
  liveStartTime: number;
  source: string;
  // 云函数 SSR 方案返回的真实字段
  nickname?: string;
  avatar?: string;
  roomUrl?: string;
  roomCover?: string;
  uniqueId?: string;
  roomId?: string;
  likeCount?: number;
}

/** 关注列表里的一条记录（服务端持久化，巡检脚本直接消费） */
export interface FollowedStreamer extends Streamer {
  uniqueId: string;
  createdAt?: number;
  updatedAt?: number;
}

/** 关注时携带的主播快照（昵称头像来自 getStreamerStatus 的真实结果） */
export interface FollowTarget {
  uniqueId?: string;
  name?: string;
  avatar?: string;
  roomUrl?: string;
}

/**
 * 按抖音号查询直播状态
 */
export async function getStreamerStatus(params: { uniqueId?: string }): Promise<LiveStatusResult> {
  return callFunction<LiveStatusResult>('getStreamerStatus', params);
}

/**
 * 关注/取关主播
 */
export async function toggleFollow(
  target: FollowTarget,
  action: 'follow' | 'unfollow'
): Promise<{ followed: boolean }> {
  return callFunction<{ followed: boolean }>('toggleFollow', { ...target, action });
}

/**
 * 获取关注列表（巡检脚本与网页共用同一份数据）
 */
export async function getUserFollows(): Promise<{ followedIds: string[]; streamers: FollowedStreamer[] }> {
  return callFunction<{ followedIds: string[]; streamers: FollowedStreamer[] }>('getUserFollows', {});
}