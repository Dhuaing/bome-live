import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Image } from '@tarojs/components';
import Taro, { useRouter, useShareAppMessage, useShareTimeline } from '@tarojs/taro';
import classnames from 'classnames';
import { formatCount, formatDuration } from '@/utils/time';
import { resolveRoomUrl } from '@/utils/followRecord';
import { getNavBarMetrics } from '@/utils/navBar';
import { SUBS_TEMPLATE_ID } from '@/constants/notify';
import { useStreamerStore } from '@/store/streamer';
import { useLiveStatus } from '@/hooks/useLiveStatus';
import { requestLiveNotifyPermission } from '@/services/subscribeNotify';
import EmptyState from '@/components/EmptyState';
import Icon from '@/components/Icon';
import styles from './index.module.scss';

const StreamerDetailPage: React.FC = () => {
  const router = useRouter();
  const rawId = router.params.id || '';
  let uniqueId = rawId;
  try {
    uniqueId = decodeURIComponent(rawId);
  } catch {
    uniqueId = rawId;
  }
  const nav = getNavBarMetrics();
  const canNotify = SUBS_TEMPLATE_ID !== '';

  const { follows, isFollowed, toggleFollow } = useStreamerStore();
  const record = follows.find((f) => f.uniqueId === uniqueId);
  const { status: liveStatus, loading } = useLiveStatus({ uniqueId, interval: 60000 });
  const [failedUrls, setFailedUrls] = useState<Record<string, boolean>>({});
  const [notifyBusy, setNotifyBusy] = useState(false);
  const aliveRef = useRef(true);
  const notifyBusyRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const markFailed = (url?: string) => {
    if (!url) return;
    setFailedUrls((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };

  useShareAppMessage(() => ({
    title: `${record?.name || uniqueId} 的开播提醒 · 开播喊我`,
    path: `/pages/streamer-detail/index?id=${uniqueId}`
  }));
  useShareTimeline(() => ({
    title: `${record?.name || uniqueId} 的开播提醒 · 开播喊我`,
    path: `/pages/streamer-detail/index?id=${uniqueId}`
  }));

  const handleBack = () => {
    let canGoBack = false;
    try {
      canGoBack = Taro.getCurrentPages().length > 1;
    } catch {
      canGoBack = false;
    }
    if (canGoBack) {
      Taro.navigateBack();
    } else {
      Taro.switchTab({ url: '/pages/home/index' });
    }
  };

  if (!uniqueId) {
    return (
      <View className={styles.page} style={{ paddingTop: `${nav.safeTop}px` }}>
        <EmptyState text="缺少主播参数" icon="help" />
      </View>
    );
  }

  const isLiving = liveStatus?.status === 'living';
  const displayName = liveStatus?.nickname || record?.name || uniqueId;
  const displayAvatar = liveStatus?.avatar || record?.avatar || '';
  const displayCover = liveStatus?.roomCover || '';
  const displayRoomUrl = resolveRoomUrl(liveStatus?.roomUrl || record?.roomUrl, uniqueId);
  const displayRoomTitle = liveStatus?.roomTitle || '';
  const followed = isFollowed(uniqueId);

  const handleFollow = async () => {
    if (followed) {
      const { confirm } = await Taro.showModal({
        title: `取消关注「${displayName}」？`,
        content: '取消后将不再收到 TA 的开播提醒',
        confirmText: '取消关注',
        confirmColor: '#E53935',
        cancelText: '再想想'
      });
      if (!confirm) return;
    }
    const ok = await toggleFollow({
      uniqueId,
      name: displayName,
      avatar: displayAvatar,
      roomUrl: displayRoomUrl
    });
    if (ok && !followed) {
      Taro.showToast({ title: '已关注', icon: 'success' });
    }
  };

  const handleEarnNotify = async () => {
    if (notifyBusyRef.current || notifyBusy) return;
    notifyBusyRef.current = true;
    setNotifyBusy(true);
    try {
      await requestLiveNotifyPermission();
    } finally {
      notifyBusyRef.current = false;
      if (aliveRef.current) setNotifyBusy(false);
    }
  };

  const handleCopyRoom = () => {
    Taro.setClipboardData({
      data: displayRoomUrl,
      success: () => Taro.showToast({ title: '直播间链接已复制', icon: 'success' })
    }).catch(() => {});
  };

  return (
    <View className={styles.page}>
      {/* 悬浮返回按钮：与微信胶囊垂直齐平 */}
      <View
        className={styles.backBtn}
        style={{ top: `${nav.capsuleTop}px`, height: `${nav.capsuleHeight}px`, width: `${nav.capsuleHeight}px` }}
        hoverClass={styles.pressed}
        hoverStayTime={80}
        onClick={handleBack}
      >
        <Icon name="back" size={34} color="#141518" strokeWidth={2.2} />
      </View>

      {/* 全幅顶通影棚封面 + 底部丝滑融入纯白画布 */}
      <View className={styles.heroCoverWrap}>
        {displayCover && !failedUrls[displayCover] ? (
          <Image
            className={styles.heroCoverImg}
            src={displayCover}
            mode="aspectFill"
            onError={() => markFailed(displayCover)}
          />
        ) : (
          <View className={styles.heroCoverFallback} />
        )}
        <View className={styles.heroFade} />
      </View>

      <View className={styles.body}>
        {/* 居中头像 + 名称 + 状态胶囊 */}
        <View className={styles.identity}>
          {displayAvatar && !failedUrls[displayAvatar] ? (
            <Image
              className={styles.avatar}
              src={displayAvatar}
              mode="aspectFill"
              onError={() => markFailed(displayAvatar)}
            />
          ) : (
            <View className={styles.avatarFallback}>
              <Text>{displayName.slice(0, 1)}</Text>
            </View>
          )}
          <Text className={styles.name}>{displayName}</Text>
          <View className={classnames(styles.statusPill, isLiving ? styles.statusLiving : styles.statusOffline)}>
            {isLiving && <View className={styles.liveDot} />}
            <Text>{isLiving ? '正在直播' : '暂未开播'}</Text>
            {loading && <View className={styles.syncDot} />}
          </View>
        </View>

        {/* 精密三列发丝线指标条 */}
        <View className={styles.metrics}>
          {isLiving ? (
            <>
              <View className={styles.metricItem}>
                <Text className={styles.metricVal}>{formatCount(liveStatus?.viewerCount || 0)}</Text>
                <Text className={styles.metricLabel}>在线</Text>
              </View>
              <View className={classnames(styles.metricItem, styles.metricMid)}>
                <Text className={styles.metricVal}>{formatCount(liveStatus?.likeCount || 0)}</Text>
                <Text className={styles.metricLabel}>点赞</Text>
              </View>
              <View className={styles.metricItem}>
                <Text className={styles.metricVal}>{formatDuration(liveStatus?.liveStartTime || 0)}</Text>
                <Text className={styles.metricLabel}>已播</Text>
              </View>
            </>
          ) : (
            <>
              <View className={styles.metricItem}>
                <Text className={styles.metricVal}>抖音</Text>
                <Text className={styles.metricLabel}>平台</Text>
              </View>
              <View className={classnames(styles.metricItem, styles.metricMid)}>
                <Text className={styles.metricVal}>未开播</Text>
                <Text className={styles.metricLabel}>状态</Text>
              </View>
              <View className={styles.metricItem}>
                <Text className={styles.metricVal}>{followed ? '守候中' : '未订阅'}</Text>
                <Text className={styles.metricLabel}>提醒</Text>
              </View>
            </>
          )}
        </View>

        {/* 直播标题与克制次级元信息 */}
        {displayRoomTitle ? (
          <Text className={styles.roomTitle}>
            {isLiving ? displayRoomTitle : `最近直播：${displayRoomTitle}`}
          </Text>
        ) : null}

        <View className={styles.metaRow}>
          <Text className={styles.metaId}>抖音号 {uniqueId}</Text>
          <Text className={styles.metaSep}>·</Text>
          <Text
            className={classnames(styles.metaAction, !followed && styles.metaActionPrimary)}
            onClick={handleFollow}
          >
            {followed ? '已关注' : '+ 关注主播'}
          </Text>
        </View>

        {/* 底部大气操作按钮 */}
        <View className={styles.actions}>
          <View
            className={styles.primaryBtn}
            hoverClass={styles.pressed}
            hoverStayTime={80}
            onClick={handleCopyRoom}
          >
            <Text>{isLiving ? '进入直播间' : '复制直播间地址'}</Text>
          </View>
          {canNotify && (
            <View
              className={classnames(styles.secondaryBtn, notifyBusy && styles.disabled)}
              hoverClass={styles.pressed}
              hoverStayTime={80}
              onClick={handleEarnNotify}
            >
              <Text>{notifyBusy ? '授权中…' : '+1 储备开播提醒'}</Text>
            </View>
          )}
        </View>
      </View>
    </View>
  );
};

export default StreamerDetailPage;
