import React from 'react';
import { View, Text, Image, Button } from '@tarojs/components';
import Taro, { useRouter, useShareAppMessage, useShareTimeline } from '@tarojs/taro';
import classnames from 'classnames';
import { platformMap } from '@/constants/platform';
import { withAlpha } from '@/utils/color';
import { formatCount, formatDuration } from '@/utils/time';
import { resolveRoomUrl } from '@/utils/followRecord';
import { useStreamerStore } from '@/store/streamer';
import { useLiveStatus } from '@/hooks/useLiveStatus';
import EmptyState from '@/components/EmptyState';
import Icon from '@/components/Icon';
import styles from './index.module.scss';

const StreamerDetailPage: React.FC = () => {
  const router = useRouter();
  // 路由参数 id 就是抖音号（关注记录的 id 与 uniqueId 相同）
  const uniqueId = router.params.id || '';

  const { follows, isFollowed, toggleFollow } = useStreamerStore();
  const record = follows.find((f) => f.uniqueId === uniqueId);

  const { status: liveStatus, loading } = useLiveStatus({ uniqueId, interval: 60000 });

  // 转发/朋友圈：公开传播通道（任何人都能把卡片转给好友；对方点开即用）
  useShareAppMessage(() => ({
    title: `${record?.name || uniqueId} 的开播提醒 · 开播喊我`,
    path: `/pages/streamer-detail/index?id=${uniqueId}`
  }));
  useShareTimeline(() => ({
    title: `${record?.name || uniqueId} 的开播提醒 · 开播喊我`,
    path: `/pages/streamer-detail/index?id=${uniqueId}`
  }));

  if (!uniqueId) {
    return (
      <View className={styles.page}>
        <EmptyState text="缺少主播参数" icon="help" />
      </View>
    );
  }

  const isLiving = liveStatus?.status === 'living';
  const displayName = liveStatus?.nickname || record?.name || uniqueId;
  const displayAvatar = liveStatus?.avatar || record?.avatar || '';
  const displayRoomUrl = resolveRoomUrl(liveStatus?.roomUrl || record?.roomUrl, uniqueId);
  const displayRoomTitle = liveStatus?.roomTitle || '';
  const followed = isFollowed(uniqueId);
  const platform = platformMap.douyin;

  const handleFollow = () => {
    toggleFollow({
      uniqueId,
      name: displayName,
      avatar: displayAvatar,
      roomUrl: displayRoomUrl
    });
  };

  const handleCopyRoom = () => {
    Taro.setClipboardData({
      data: displayRoomUrl,
      success: () => Taro.showToast({ title: '直播间链接已复制', icon: 'success' })
    });
  };

  return (
    <View className={styles.page}>
      <View className={styles.header}>
        <Image
          className={styles.avatar}
          src={displayAvatar}
          mode="aspectFill"
          onError={() => console.error('[Detail] avatar load failed')}
        />
        <View className={styles.info}>
          <Text className={styles.name}>{displayName}</Text>
          <View className={styles.platformRow}>
            <Text
              className={styles.platformTag}
              style={{ background: withAlpha(platform.color, 0.08), color: platform.color }}
            >
              {platform.name}
            </Text>
            <Text className={styles.category}>抖音号 {uniqueId}</Text>
          </View>
        </View>
        <Button
          className={classnames(styles.followBtn, followed && styles.followed)}
          hoverClass={styles.pressed}
          hoverStayTime={80}
          onClick={handleFollow}
        >
          {followed ? '已关注' : '+ 关注'}
        </Button>
      </View>

      <View className={classnames(styles.liveCard, isLiving && styles.liveCardLiving)}>
        <View className={styles.liveCardContent}>
          {isLiving ? (
            <>
              <View className={styles.statusRow}>
                <View className={styles.liveDot} />
                <Text className={styles.statusText}>正在直播</Text>
                <View className={classnames(styles.syncDot, loading && styles.syncing)} />
              </View>
              <Text className={styles.roomTitle}>{displayRoomTitle}</Text>
              <View className={styles.roomMeta}>
                <View className={styles.metaItem}><Icon name="eye" size={24} className={styles.metaIcon} /><Text>{formatCount(liveStatus?.viewerCount || 0)}</Text></View>
                <View className={styles.metaItem}><Icon name="clock" size={24} className={styles.metaIcon} /><Text>{formatDuration(liveStatus?.liveStartTime || 0)}</Text></View>
              </View>
              <Button className={styles.enterBtn} hoverClass={styles.pressed} hoverStayTime={80} onClick={handleCopyRoom}>
                进入直播间
              </Button>
            </>
          ) : (
            <>
              <View className={styles.statusRow}>
                <Text className={styles.offlineStatus}>暂未开播</Text>
                <View className={classnames(styles.syncDot, loading && styles.syncing)} />
              </View>
              {displayRoomTitle ? (
                <Text className={styles.roomTitle}>最近直播间：{displayRoomTitle}</Text>
              ) : null}
              <Button className={styles.offlineBtn} hoverClass={styles.pressed} hoverStayTime={80} onClick={handleCopyRoom}>
                复制直播间地址
              </Button>
            </>
          )}
        </View>
      </View>

      <View className={styles.description}>
        <Text className={styles.descTitle}>主播信息</Text>
        <View className={styles.infoRow}>
          <Text className={styles.infoLabel}>昵称</Text>
          <Text className={styles.infoValue}>{displayName}</Text>
        </View>
        <View className={styles.infoRow}>
          <Text className={styles.infoLabel}>抖音号</Text>
          <Text className={styles.infoValue}>{uniqueId}</Text>
        </View>
        {/* 原始 URL 很长会撑破布局：不直接展示，点整行复制 */}
        <View className={styles.infoRow} hoverClass={styles.pressed} hoverStayTime={80} onClick={handleCopyRoom}>
          <Text className={styles.infoLabel}>直播间链接</Text>
          <Text className={styles.infoAction}>复制</Text>
        </View>
      </View>
    </View>
  );
};

export default StreamerDetailPage;