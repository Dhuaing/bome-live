import React from 'react';
import { View, Text, Image, Button } from '@tarojs/components';
import Taro, { useDidShow, usePullDownRefresh } from '@tarojs/taro';
import { platformMap } from '@/constants/platform';
import type { Streamer } from '@/types/streamer';
import { formatCount, formatDuration } from '@/utils/time';
import { useStreamerStore } from '@/store/streamer';
import { useFollowsWithStatus } from '@/hooks/useFollowsWithStatus';
import StreamerCard from '@/components/StreamerCard';
import EmptyState from '@/components/EmptyState';
import styles from './index.module.scss';

const HomePage: React.FC = () => {
  const { isFollowed, toggleFollow } = useStreamerStore();
  // 关注列表 + 实时状态，与订阅页同一套真实数据
  const { list: followedStreamers, refresh, loading } = useFollowsWithStatus();
  // 大屏手动切换：-1 = 自动（在播优先，否则第一位）；>=0 = 用户点「换一换」锁定的位次
  const [heroIndex, setHeroIndex] = React.useState(-1);

  // 主打卡片：用户手动锁定 > 在播优先 > 第一位
  const featured: Streamer | undefined =
    (heroIndex >= 0 && followedStreamers[heroIndex % followedStreamers.length]) ||
    followedStreamers.find((s) => s.status === 'living') ||
    followedStreamers[0];

  /** 循环切换大屏主播：换一换（列表只剩 1 人时点了等于没换，静默即可） */
  const cycleHero = () => {
    if (followedStreamers.length <= 1) return;
    setHeroIndex((prev) => {
      const next = prev + 1;
      // 越界（列表变短）自动回到 0 重新轮转
      return next >= followedStreamers.length ? 0 : next;
    });
  };

  usePullDownRefresh(() => {
    refresh();
    Taro.stopPullDownRefresh();
  });

  useDidShow(() => {
    refresh();
  });

  const handleEnterRoom = () => {
    if (!featured) return;
    if (featured.status === 'living' && featured.roomUrl) {
      Taro.setClipboardData({
        data: featured.roomUrl,
        success: () => Taro.showToast({ title: '直播间链接已复制', icon: 'success' })
      });
    } else {
      Taro.showToast({ title: '主播暂未开播', icon: 'none' });
    }
  };

  const handleViewDetail = () => {
    if (!featured) return;
    Taro.navigateTo({ url: `/pages/streamer-detail/index?id=${featured.uniqueId}` });
  };

  const goSubscribe = () => {
    Taro.switchTab({ url: '/pages/subscribe/index' });
  };

  // 加载中：不能直接渲染空态，否则首屏会闪一下"还没有关注的主播"
  if (loading && !featured) {
    return (
      <View className={styles.page}>
        <View className={styles.section}>
          <EmptyState text="加载中…" icon="⏳" />
        </View>
      </View>
    );
  }

  if (!featured) {
    return (
      <View className={styles.page}>
        <View className={styles.section}>
          <EmptyState text="还没有关注的主播，去订阅页输入抖音号添加" icon="🎬" />
        </View>
      </View>
    );
  }

  const platform = platformMap[featured.platform];
  const platformLabel = featured.category
    ? `${platform.name} · ${featured.category}`
    : platform.name;

  return (
    <View className={styles.page}>
      <View className={styles.heroSection}>
        <View
          className={`${styles.heroCard} ${featured.status === 'living' ? styles.heroLiving : styles.heroOffline}`}
        >
          <View className={styles.heroHeader}>
            <Image
              className={styles.heroAvatar}
              src={featured.avatar}
              mode="aspectFill"
              onError={() => console.error('[Home] featured avatar load failed')}
            />
            <View className={styles.heroInfo}>
              <Text className={styles.heroName}>{featured.name}</Text>
              <Text
                className={styles.heroPlatform}
                style={{ background: platform.color + '30', color: platform.color }}
              >
                {platformLabel}
              </Text>
            </View>
            {followedStreamers.length > 1 && (
              <View className={styles.heroCycle} hoverClass={styles.pressed} hoverStayTime={80} onClick={cycleHero}>
                <Text>⇄ 换一换</Text>
              </View>
            )}
          </View>

          <View className={styles.heroStatus}>
            {featured.status === 'living' ? (
              <View className={styles.statusLiving}>
                <View className={styles.liveDot} />
                <Text>正在直播</Text>
              </View>
            ) : (
              <Text className={styles.statusOffline}>暂未开播</Text>
            )}
          </View>

          {featured.status === 'living' ? (
            <View className={styles.heroRoom}>
              <Text className={styles.roomTitle}>{featured.roomTitle}</Text>
              <View className={styles.roomMeta}>
                <Text className={styles.roomMetaItem}>👁 {formatCount(featured.viewerCount || 0)} 在线</Text>
                <Text className={styles.roomMetaItem}>⏱ 已播 {formatDuration(featured.liveStartTime || 0)}</Text>
              </View>
            </View>
          ) : (
            <View className={styles.offlineTip}>
              <Text>抖音号：{featured.uniqueId}</Text>
            </View>
          )}

          <View className={styles.heroActions}>
            <Button
              className={styles.primaryBtn}
              hoverClass={styles.pressed}
              hoverStayTime={80}
              onClick={handleEnterRoom}
            >
              {featured.status === 'living' ? '进入直播间' : '开播提醒我'}
            </Button>
            <Button
              className={styles.secondaryBtn}
              hoverClass={styles.pressed}
              hoverStayTime={80}
              onClick={handleViewDetail}
            >
              详情
            </Button>
          </View>
        </View>
      </View>

      <View className={styles.section}>
        <View className={styles.sectionHeader}>
          <Text className={styles.sectionTitle}>我的订阅</Text>
          <Text className={styles.sectionMore} onClick={goSubscribe}>
            查看全部 ›
          </Text>
        </View>
        {followedStreamers.map((s) => (
          <StreamerCard
            key={s.uniqueId}
            streamer={s}
            isFollowed={isFollowed(s.uniqueId)}
            onFollow={toggleFollow}
          />
        ))}
      </View>
    </View>
  );
};

export default HomePage;