import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Input, Image } from '@tarojs/components';
import Taro, { useDidShow } from '@tarojs/taro';
import classnames from 'classnames';
import type { Streamer } from '@/types/streamer';
import { useStreamerStore } from '@/store/streamer';
import { getStreamerStatus } from '@/services/streamer';
import { useFollowsWithStatus } from '@/hooks/useFollowsWithStatus';
import { normalizeUniqueId, isValidUniqueId } from '@/utils/followRecord';
import { requestLiveNotifyPermission } from '@/services/subscribeNotify';
import { getQuota, type QuotaInfo } from '@/services/notifyQuota';
import { describeQuota, quotaProgress } from '@/utils/quota';
import { formatCount } from '@/utils/time';
import { getNavBarMetrics } from '@/utils/navBar';
import { SUBS_TEMPLATE_ID } from '@/constants/notify';
import EmptyState from '@/components/EmptyState';
import Icon from '@/components/Icon';
import Skeleton from '@/components/Skeleton';
import styles from './index.module.scss';

const SubscribePage: React.FC = () => {
  const { isFollowed, toggleFollow } = useStreamerStore();
  const nav = getNavBarMetrics();
  const [input, setInput] = useState('');
  const [focused, setFocused] = useState(false);
  const [adding, setAdding] = useState(false);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [failedAvatars, setFailedAvatars] = useState<Record<string, boolean>>({});
  const { list, setStatus, loading } = useFollowsWithStatus();

  const livingCount = list.filter((s) => s.status === 'living').length;
  const canNotify = SUBS_TEMPLATE_ID !== '';
  const quotaView = describeQuota(quota);
  const quotaDisplay = quota && Number.isFinite(quota.quota) && quota.quota > 0 ? Math.floor(quota.quota) : 0;

  const aliveRef = useRef(true);
  const quotaSeq = useRef(0);
  const addingRef = useRef(false);
  const notifyBusyRef = useRef(false);

  const markAvatarFailed = (url?: string) => {
    if (!url) return;
    setFailedAvatars((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };

  const refreshQuota = async () => {
    const seq = ++quotaSeq.current;
    try {
      const q = await getQuota();
      if (aliveRef.current && seq === quotaSeq.current) setQuota(q);
    } catch {
      // ignore transient quota read errors
    }
  };

  useEffect(() => {
    aliveRef.current = true;
    (async () => {
      if (canNotify) {
        await requestLiveNotifyPermission({ silent: true });
        if (aliveRef.current) await refreshQuota();
      }
    })();
    return () => {
      aliveRef.current = false;
    };
    // 仅页面首次挂载时静默补攒
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useDidShow(() => {
    if (canNotify) refreshQuota();
  });

  const validateInput = (raw: string): string => {
    const uniqueId = normalizeUniqueId(raw);
    if (!isValidUniqueId(uniqueId)) {
      Taro.showToast({ title: '请输入抖音号或直播间链接', icon: 'none' });
      return '';
    }
    if (isFollowed(uniqueId)) {
      Taro.showToast({ title: '已经关注过了', icon: 'none' });
      return '';
    }
    return uniqueId;
  };

  const handleAdd = async () => {
    if (addingRef.current || adding) return;
    const uniqueId = validateInput(input);
    if (!uniqueId) return;

    addingRef.current = true;
    setAdding(true);
    try {
      const info = await getStreamerStatus({ uniqueId });
      const ok = await toggleFollow({
        uniqueId,
        name: info.nickname || uniqueId,
        avatar: info.avatar,
        roomUrl: info.roomUrl
      });
      if (!ok) return;
      setStatus(uniqueId, info);
      if (aliveRef.current) setInput('');
      Taro.showToast({ title: '关注成功', icon: 'success' });
    } catch (e: any) {
      Taro.showToast({ title: e?.message || '添加失败，请检查抖音号', icon: 'none' });
    } finally {
      addingRef.current = false;
      if (aliveRef.current) setAdding(false);
    }
  };

  const handleEnableNotify = async () => {
    if (notifyBusyRef.current || notifyBusy) return;
    notifyBusyRef.current = true;
    setNotifyBusy(true);
    try {
      const result = await requestLiveNotifyPermission();
      if (result === 'accepted') {
        await refreshQuota();
      }
    } finally {
      notifyBusyRef.current = false;
      if (aliveRef.current) setNotifyBusy(false);
    }
  };

  const handleRowClick = (s: Streamer) => {
    const id = encodeURIComponent(s.uniqueId || s.id);
    Taro.navigateTo({ url: `/pages/streamer-detail/index?id=${id}` });
  };

  const handleUnfollowClick = async (e: any, s: Streamer) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (isFollowed(s.uniqueId)) {
      const { confirm } = await Taro.showModal({
        title: `取消关注「${s.name}」？`,
        content: '取消后将不再收到 TA 的开播提醒',
        confirmText: '取消关注',
        confirmColor: '#E53935',
        cancelText: '再想想'
      });
      if (!confirm) return;
    }
    await toggleFollow(s);
  };

  return (
    <View className={styles.page} style={{ paddingTop: `${nav.safeTop}px` }}>
      <View className={styles.header}>
        <Text className={styles.title}>订阅</Text>
        <Text className={styles.subtitle}>
          {list.length > 0
            ? `已关注 ${list.length} 位主播${livingCount > 0 ? ` · ${livingCount} 位直播中` : ''}`
            : '输入抖音号或粘贴直播间链接关注主播'}
        </Text>
      </View>

      {/* 单行简洁添加条 */}
      <View className={classnames(styles.addBar, focused && styles.addBarFocused)}>
        <Input
          className={styles.addInput}
          placeholder="输入抖音号或粘贴直播间链接"
          value={input}
          onInput={(e) => setInput(e.detail.value)}
          confirmType="done"
          onConfirm={handleAdd}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
        {input ? (
          <View
            className={styles.clearBtn}
            hoverClass={styles.pressed}
            hoverStayTime={80}
            onClick={() => setInput('')}
          >
            <Icon name="x" size={20} color="#FFFFFF" strokeWidth={3} />
          </View>
        ) : null}
        <View
          className={classnames(styles.addBtn, adding && styles.disabled)}
          hoverClass={styles.pressed}
          hoverStayTime={80}
          onClick={adding ? undefined : handleAdd}
        >
          <Text>{adding ? '添加中' : '添加'}</Text>
        </View>
      </View>

      {/* 极简一体化提醒额度条 */}
      {canNotify && (
        <View className={styles.quotaStrip}>
          <View className={styles.quotaHead}>
            <View className={styles.quotaTextWrap}>
              <Text className={styles.quotaTitle}>
                剩余 {quota ? quotaDisplay : '—'} 次提醒
              </Text>
              <Text className={styles.quotaHint}>{quotaView.hint}</Text>
            </View>
            <View
              className={classnames(styles.earnBtn, notifyBusy && styles.disabled)}
              hoverClass={styles.pressed}
              hoverStayTime={80}
              onClick={handleEnableNotify}
            >
              <Text>{notifyBusy ? '…' : '+1 攒额度'}</Text>
            </View>
          </View>
          <View className={styles.quotaTrack}>
            <View
              className={styles.quotaFill}
              style={{ width: `${Math.round(quotaProgress(quota) * 100)}%` }}
            />
          </View>
        </View>
      )}

      {/* Things 3 发丝线订阅清单 */}
      <View className={styles.list}>
        {list.length > 0 ? (
          list.map((s, idx) => {
            const isLiving = s.status === 'living';
            return (
              <View
                key={s.uniqueId || s.id}
                className={classnames(styles.row, idx > 0 && styles.rowBorder)}
                hoverClass={styles.rowPressed}
                hoverStayTime={80}
                onClick={() => handleRowClick(s)}
              >
                <View className={styles.avatarWrap}>
                  {s.avatar && !failedAvatars[s.avatar] ? (
                    <Image
                      className={styles.avatar}
                      src={s.avatar}
                      mode="aspectFill"
                      onError={() => markAvatarFailed(s.avatar)}
                    />
                  ) : (
                    <View className={styles.avatarFallback}>
                      <Text>{(s.name || '?').slice(0, 1)}</Text>
                    </View>
                  )}
                  {isLiving && <View className={styles.avatarLiveDot} />}
                </View>

                <View className={styles.rowInfo}>
                  <Text className={styles.rowName}>{s.name}</Text>
                  <Text className={classnames(styles.rowSub, isLiving && styles.rowSubLive)}>
                    {isLiving
                      ? `正在直播 · ${formatCount(s.viewerCount || 0)} 在线`
                      : `抖音号 ${s.uniqueId || s.id}`}
                  </Text>
                </View>

                <View
                  className={styles.followBtn}
                  hoverClass={styles.pressed}
                  hoverStayTime={80}
                  onClick={(e) => handleUnfollowClick(e, s)}
                >
                  <Text>已关注</Text>
                </View>
              </View>
            );
          })
        ) : loading ? (
          <Skeleton variant="list" count={3} />
        ) : (
          <EmptyState text="还没有关注的主播，输入抖音号添加" icon="star" />
        )}
      </View>
    </View>
  );
};

export default SubscribePage;
