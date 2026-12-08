import React from 'react';
import { View, Text, Image, Button, Swiper, SwiperItem } from '@tarojs/components';
import Taro, { useDidShow, usePullDownRefresh, useShareAppMessage, useShareTimeline } from '@tarojs/taro';
import { platformMap } from '@/constants/platform';
import { withAlpha } from '@/utils/color';
import type { Streamer } from '@/types/streamer';
import { formatCount, formatDuration } from '@/utils/time';
import { useStreamerStore } from '@/store/streamer';
import { useFollowsWithStatus } from '@/hooks/useFollowsWithStatus';
import { requestLiveNotifyPermission } from '@/services/subscribeNotify';
import StreamerCard from '@/components/StreamerCard';
import EmptyState from '@/components/EmptyState';
import Icon from '@/components/Icon';
import Skeleton from '@/components/Skeleton';
import styles from './index.module.scss';

const SHARE_DEFAULT = '开播喊我——主播开播提醒，不错过每一场直播';

const HomePage: React.FC = () => {
  const { isFollowed, toggleFollow } = useStreamerStore();
  // 关注列表 + 实时状态，与订阅页同一套真实数据
  const { list, refresh, loading } = useFollowsWithStatus();

  // 信息架构：轮播只放在播主播；列表按「直播中 / 未开播」分组
  const living = list.filter((s) => s.status === 'living');
  const offline = list.filter((s) => s.status !== 'living');
  const multiLive = living.length > 1;
  // 在播集合变化时用 key 重建 Swiper：回到第一屏，避免 current 指向已下播的人
  const livingKey = living.map((s) => s.uniqueId).join(',');

  usePullDownRefresh(() => {
    refresh();
    Taro.stopPullDownRefresh();
  });

  useDidShow(() => {
    refresh();
  });

  // 转发/朋友圈：在播时带上主播名，更有点击欲
  useShareAppMessage(() => ({
    title: living[0] ? `${living[0].name} 正在直播 · 开播喊我` : SHARE_DEFAULT,
    path: '/pages/home/index'
  }));
  useShareTimeline(() => ({
    title: SHARE_DEFAULT,
    path: '/pages/home/index'
  }));

  /** 在播且有链接 → 复制直播间链接；否则兜底申请开播提醒（攒一条额度） */
  const handleEnterRoom = (s: Streamer) => {
    if (s.status === 'living' && s.roomUrl) {
      Taro.setClipboardData({
        data: s.roomUrl,
        success: () => Taro.showToast({ title: '直播间链接已复制', icon: 'success' })
      });
      return;
    }
    requestLiveNotifyPermission();
  };

  const handleViewDetail = (s: Streamer) => {
    Taro.navigateTo({ url: `/pages/streamer-detail/index?id=${s.uniqueId}` });
  };

  const goSubscribe = () => {
    Taro.switchTab({ url: '/pages/subscribe/index' });
  };

  // 加载中：骨架屏占位，不能先渲染空态，否则首屏会闪一下「还没有关注的主播」
  if (loading && list.length === 0) {
    return (
      <View className={styles.page}>
        <View className={styles.skeletonWrap}>
          <Skeleton variant="home" />
        </View>
      </View>
    );
  }

  if (list.length === 0) {
    return (
      <View className={styles.page}>
        <View className={styles.section}>
          <EmptyState text="还没有关注的主播，去订阅页输入抖音号添加" icon="video" />
        </View>
      </View>
    );
  }

  const renderCards = (arr: Streamer[]) =>
    arr.map((s) => (
      <StreamerCard
        key={s.uniqueId}
        streamer={s}
        isFollowed={isFollowed(s.uniqueId)}
        onFollow={toggleFollow}
        showFollow={false}
      />
    ));

  /** 分组标题：「管理订阅 ›」只挂在第一个可见分组上 */
  const renderGroupHeader = (title: string, count: number, muted: boolean, showMore: boolean) => (
    <View className={styles.sectionHeader}>
      <View className={styles.titleRow}>
        <Text className={styles.sectionTitle}>{title}</Text>
        <Text className={`${styles.groupCount} ${muted ? styles.groupCountMuted : ''}`}>{count} 位</Text>
      </View>
      {showMore && (
        <Text className={styles.sectionMore} onClick={goSubscribe}>
          管理订阅 ›
        </Text>
      )}
    </View>
  );

  return (
    <View className={styles.page}>
      <View className={styles.heroSection}>
        {living.length > 0 ? (
          <Swiper
            key={livingKey}
            className={styles.heroSwiper}
            autoplay={multiLive}
            circular={multiLive}
            interval={4500}
            duration={450}
            indicatorDots={multiLive}
            indicatorColor="rgba(30, 30, 40, 0.15)"
            indicatorActiveColor="#FF6B6B"
          >
            {living.map((s) => {
              const platform = platformMap[s.platform];
              const platformLabel = s.category ? `${platform.name} · ${s.category}` : platform.name;
              return (
                <SwiperItem key={s.uniqueId}>
                  <View className={`${styles.heroCard} ${styles.heroLiving}`}>
                    <View className={styles.heroHeader}>
                      <Image
                        className={styles.heroAvatar}
                        src={s.avatar}
                        mode="aspectFill"
                        onError={() => console.error('[Home] hero avatar load failed:', s.uniqueId)}
                      />
                      <View className={styles.heroInfo}>
                        <Text className={styles.heroName}>{s.name}</Text>
                        <Text
                          className={styles.heroPlatform}
                          style={{ background: withAlpha(platform.color, 0.08), color: platform.color }}
                        >
                          {platformLabel}
                        </Text>
                      </View>
                    </View>

                    <View className={styles.heroStatus}>
                      <View className={styles.statusLiving}>
                        <View className={styles.liveDot} />
                        <Text>正在直播</Text>
                      </View>
                    </View>

                    <View className={styles.heroRoom}>
                      <Text className={styles.roomTitle}>{s.roomTitle}</Text>
                      <View className={styles.roomMeta}>
                        <View className={styles.roomMetaItem}>
                          <Icon name="eye" size={24} className={styles.metaIcon} />
                          <Text>{formatCount(s.viewerCount || 0)} 在线</Text>
                        </View>
                        <View className={styles.roomMetaItem}>
                          <Icon name="clock" size={24} className={styles.metaIcon} />
                          <Text>已播 {formatDuration(s.liveStartTime || 0)}</Text>
                        </View>
                      </View>
                    </View>

                    <View className={styles.heroActions}>
                      <Button
                        className={styles.primaryBtn}
                        hoverClass={styles.pressed}
                        hoverStayTime={80}
                        onClick={() => handleEnterRoom(s)}
                      >
                        进入直播间
                      </Button>
                      <Button
                        className={styles.secondaryBtn}
                        hoverClass={styles.pressed}
                        hoverStayTime={80}
                        onClick={() => handleViewDetail(s)}
                      >
                        详情
                      </Button>
                    </View>
                  </View>
                </SwiperItem>
              );
            })}
          </Swiper>
        ) : (
          // 没人在播：一张汇总卡，不再把离线主播塞进轮播（离线大卡下半截空白的问题随之消失）
          <View className={`${styles.heroCard} ${styles.heroSummary}`}>
            <View className={styles.summaryIcon}>
              <Icon name="bell" size={44} color="#FF6B6B" />
            </View>
            <Text className={styles.summaryTitle}>暂时没有主播在直播</Text>
            <Text className={styles.summarySub}>已订阅 {list.length} 位主播，开播时会通过微信提醒你</Text>
            <View className={styles.heroActions}>
              <Button
                className={styles.primaryBtn}
                hoverClass={styles.pressed}
                hoverStayTime={80}
                onClick={() => requestLiveNotifyPermission()}
              >
                开播提醒我
              </Button>
              <Button
                className={styles.secondaryBtn}
                hoverClass={styles.pressed}
                hoverStayTime={80}
                onClick={goSubscribe}
              >
                管理订阅
              </Button>
            </View>
          </View>
        )}
      </View>

      {living.length > 0 && (
        <View className={styles.section}>
          {renderGroupHeader('直播中', living.length, false, true)}
          {renderCards(living)}
        </View>
      )}

      {offline.length > 0 && (
        <View className={styles.section}>
          {renderGroupHeader('未开播', offline.length, true, living.length === 0)}
          {renderCards(offline)}
        </View>
      )}
    </View>
  );
};

export default HomePage;