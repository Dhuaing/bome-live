import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Input, Image } from '@tarojs/components';
import Taro, { useDidHide, useDidShow } from '@tarojs/taro';
import classnames from 'classnames';
import type { Streamer } from '@/types/streamer';
import { useStreamerStore } from '@/store/streamer';
import { getStreamerStatus } from '@/services/streamer';
import { useFollowsWithStatus } from '@/hooks/useFollowsWithStatus';
import { parseDouyinInput, detectClipboardDouyin, type ParsedDouyinInput } from '@/utils/douyinShare';
import { requestLiveNotifyPermission } from '@/services/subscribeNotify';
import { getQuota, type QuotaInfo } from '@/services/notifyQuota';
import { describeQuota, isLowQuota, quotaProgress } from '@/utils/quota';
import { formatCount } from '@/utils/time';
import { getNavBarMetrics } from '@/utils/navBar';
import { SUBS_TEMPLATE_ID } from '@/constants/notify';
import EmptyState from '@/components/EmptyState';
import Icon from '@/components/Icon';
import Skeleton from '@/components/Skeleton';
import styles from './index.module.scss';

const SubscribePage: React.FC = () => {
  const { isFollowed, followStreamer, toggleFollow } = useStreamerStore();
  const nav = getNavBarMetrics();
  const [input, setInput] = useState('');
  const [focused, setFocused] = useState(false);
  const [adding, setAdding] = useState(false);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [failedAvatars, setFailedAvatars] = useState<Record<string, boolean>>({});
  const [clipHint, setClipHint] = useState<Exclude<ParsedDouyinInput, { kind: 'invalid' }> | null>(null);
  const { list, setStatus, loading } = useFollowsWithStatus();

  const livingCount = list.filter((s) => s.status === 'living').length;
  const canNotify = SUBS_TEMPLATE_ID !== '';
  const quotaView = describeQuota(quota);
  const quotaDisplay = quota && Number.isFinite(quota.quota) && quota.quota > 0 ? Math.floor(quota.quota) : 0;
  const lowQuota = canNotify && isLowQuota(quota);

  const aliveRef = useRef(true);
  const quotaSeq = useRef(0);
  const addingRef = useRef(false);
  const notifyBusyRef = useRef(false);
  const clipCheckedRef = useRef(false);
  const dismissedClipRef = useRef('');
  const clipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearClipTimer = () => {
    if (clipTimerRef.current !== null) {
      clearTimeout(clipTimerRef.current);
      clipTimerRef.current = null;
    }
  };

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
      clearClipTimer();
    };
    // 仅页面首次挂载时静默补攒
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useDidShow(() => {
    clipCheckedRef.current = false;
    if (canNotify) refreshQuota();
  });

  useDidHide(() => {
    clearClipTimer();
  });

  const checkClipboardOnce = () => {
    if (clipCheckedRef.current) return;
    clipCheckedRef.current = true;
    clearClipTimer();
    clipTimerRef.current = setTimeout(() => {
      clipTimerRef.current = null;
      if (!aliveRef.current) return;
      Taro.getClipboardData({
        success: (res) => {
          if (!aliveRef.current) return;
          const raw = String(res?.data || '').trim();
          if (!raw || raw === dismissedClipRef.current) {
            setClipHint(null);
            return;
          }
          const detected = detectClipboardDouyin(raw);
          if (detected.kind === 'invalid') {
            setClipHint(null);
            return;
          }
          if (detected.kind === 'uniqueId' && isFollowed(detected.uniqueId)) {
            setClipHint(null);
            return;
          }
          setClipHint(detected);
        },
        fail: () => {
          if (aliveRef.current) setClipHint(null);
        }
      });
    }, 100);
  };

  const dismissClip = (rawText: string) => {
    dismissedClipRef.current = rawText;
    setClipHint(null);
  };

  const handleAdd = async (overrideText?: string) => {
    if (addingRef.current || adding) return;
    const raw = typeof overrideText === 'string' ? overrideText : input;
    const parsed = parseDouyinInput(raw);
    if (parsed.kind === 'invalid') {
      Taro.showToast({ title: '请输入抖音号或粘贴抖音分享链接', icon: 'none' });
      return;
    }
    if (parsed.kind === 'uniqueId' && isFollowed(parsed.uniqueId)) {
      Taro.showToast({ title: '已经关注过了', icon: 'none' });
      return;
    }

    addingRef.current = true;
    setAdding(true);
    try {
      const info =
        parsed.kind === 'shareUrl'
          ? await getStreamerStatus({ shareText: parsed.url })
          : await getStreamerStatus({ uniqueId: parsed.uniqueId });
      const resolvedId = info.uniqueId || (parsed.kind === 'uniqueId' ? parsed.uniqueId : '');
      if (!resolvedId) {
        Taro.showToast({ title: '未能识别主播抖音号', icon: 'none' });
        return;
      }
      // 使用严格幂等的 followStreamer：即使 await 期间关注列表并发更新也永不反向取关
      const outcome = await followStreamer({
        uniqueId: resolvedId,
        name: info.nickname || resolvedId,
        avatar: info.avatar,
        roomUrl: info.roomUrl
      });
      if (outcome === 'failed') return;
      if (outcome === 'already') {
        if (aliveRef.current) {
          dismissedClipRef.current = parsed.rawText;
          setClipHint(null);
        }
        Taro.showToast({ title: '已经关注过了', icon: 'none' });
        return;
      }
      setStatus(resolvedId, info);
      if (aliveRef.current) {
        dismissedClipRef.current = parsed.rawText;
        setClipHint(null);
        setInput('');
      }
      Taro.showToast({ title: '关注成功', icon: 'success' });
    } catch (e: any) {
      Taro.showToast({ title: e?.message || '添加失败，请检查抖音号或链接', icon: 'none' });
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
          placeholder="输入抖音号或粘贴抖音分享链接"
          value={input}
          onInput={(e) => setInput(e.detail.value)}
          confirmType="done"
          onConfirm={() => handleAdd()}
          onFocus={() => {
            setFocused(true);
            checkClipboardOnce();
          }}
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
          onClick={adding ? undefined : () => handleAdd()}
        >
          <Text>{adding ? '解析中' : '添加'}</Text>
        </View>
      </View>

      {clipHint && (
        <View className={styles.clipPill}>
          <View
            className={styles.clipMain}
            hoverClass={styles.pressed}
            hoverStayTime={80}
            onClick={adding ? undefined : () => handleAdd(clipHint.rawText)}
          >
            <Text className={styles.clipText}>剪贴板：{clipHint.label}</Text>
            <Text className={styles.clipAction}>{adding ? '解析中…' : '一键添加'}</Text>
          </View>
          <View
            className={styles.clipClose}
            hoverClass={styles.pressed}
            hoverStayTime={80}
            onClick={() => dismissClip(clipHint.rawText)}
          >
            <Icon name="x" size={20} color="#9BA1AE" strokeWidth={2.5} />
          </View>
        </View>
      )}

      {/* 极简一体化提醒额度条 */}
      {canNotify && (
        <View className={styles.quotaStrip}>
          <View className={styles.quotaHead}>
            <View className={styles.quotaTextWrap}>
              <Text className={styles.quotaTitle}>
                剩余 {quota ? quotaDisplay : '—'} 次提醒
              </Text>
              <Text className={classnames(styles.quotaHint, lowQuota && styles.quotaHintLow)}>
                {lowQuota ? '额度偏低，建议先 +1 续攒防漏看' : quotaView.hint}
              </Text>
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
              className={classnames(styles.quotaFill, lowQuota && styles.quotaFillWarn)}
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
