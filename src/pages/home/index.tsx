import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Image, Input } from '@tarojs/components';
import Taro, { useDidHide, useDidShow, usePullDownRefresh, useShareAppMessage, useShareTimeline } from '@tarojs/taro';
import classnames from 'classnames';
import type { Streamer } from '@/types/streamer';
import { formatCount, formatLastLive } from '@/utils/time';
import { getNavBarMetrics } from '@/utils/navBar';
import { resolveRoomUrl } from '@/utils/followRecord';
import { parseDouyinInput, detectClipboardDouyin, type ParsedDouyinInput } from '@/utils/douyinShare';
import { describeQuota, isLowQuota, quotaProgress } from '@/utils/quota';
import { SUBS_TEMPLATE_ID } from '@/constants/notify';
import { useStreamerStore } from '@/store/streamer';
import { useFollowsWithStatus } from '@/hooks/useFollowsWithStatus';
import { getStreamerStatus } from '@/services/streamer';
import { requestLiveNotifyPermission } from '@/services/subscribeNotify';
import { getQuota, type QuotaInfo } from '@/services/notifyQuota';
import { fetchHealth, type HealthSummary } from '@/services/health';
import Icon from '@/components/Icon';
import Skeleton from '@/components/Skeleton';
import styles from './index.module.scss';

const SHARE_DEFAULT = '开播喊我——主播开播提醒，不错过每一场直播';

function healthBadge(health: HealthSummary | null | undefined) {
  if (health === undefined) return { tone: 'unknown', label: '云端连接中' };
  if (health === null) return { tone: 'unknown', label: '云端暂不可达' };
  if (health.level === 'ok') return { tone: 'ok', label: '云端正常' };
  if (health.level === 'warn') return { tone: 'warn', label: '巡检有异常' };
  return { tone: 'bad', label: '巡检已停摆' };
}

const HomePage: React.FC = () => {
  const { isFollowed, followStreamer } = useStreamerStore();
  const { list, refresh, setStatus, loading } = useFollowsWithStatus();
  const nav = getNavBarMetrics();
  const canNotify = SUBS_TEMPLATE_ID !== '';

  const [health, setHealth] = useState<HealthSummary | null | undefined>(undefined);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [input, setInput] = useState('');
  const [adding, setAdding] = useState(false);
  const [notifyBusy, setNotifyBusy] = useState(false);
  const [failedImgs, setFailedImgs] = useState<Record<string, boolean>>({});
  const [clipHint, setClipHint] = useState<Exclude<ParsedDouyinInput, { kind: 'invalid' }> | null>(null);
  const [topupPrompt, setTopupPrompt] = useState<'notify' | 'low' | null>(null);
  const aliveRef = useRef(true);
  const quotaSeq = useRef(0);
  const healthSeq = useRef(0);
  const addingRef = useRef(false);
  const notifyBusyRef = useRef(false);
  const dismissedClipRef = useRef('');
  const notifyPromptShownRef = useRef(false);
  const sheetOpenRef = useRef(false);
  const clipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearClipTimer = () => {
    if (clipTimerRef.current !== null) {
      clearTimeout(clipTimerRef.current);
      clipTimerRef.current = null;
    }
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearClipTimer();
    };
  }, []);

  const markImgFailed = (url?: string) => {
    if (!url) return;
    setFailedImgs((prev) => (prev[url] ? prev : { ...prev, [url]: true }));
  };

  const living = list.filter((s) => s.status === 'living');
  const offline = list.filter((s) => s.status !== 'living');
  const multiLive = living.length > 1;
  const healthInfo = healthBadge(health);
  const quotaView = describeQuota(quota);
  const quotaDisplay = quota && Number.isFinite(quota.quota) && quota.quota > 0 ? Math.floor(quota.quota) : 0;
  const lowQuota = canNotify && isLowQuota(quota);

  // 跨页或在抽屉内补够额度后，自动消隐低额度提示条
  useEffect(() => {
    if (topupPrompt === 'low' && !lowQuota) {
      setTopupPrompt(null);
    }
  }, [topupPrompt, lowQuota]);

  const refreshHealth = async () => {
    const seq = ++healthSeq.current;
    try {
      const h = await fetchHealth();
      if (aliveRef.current && seq === healthSeq.current) setHealth(h);
    } catch {
      if (aliveRef.current && seq === healthSeq.current) setHealth(null);
    }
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

  usePullDownRefresh(() => {
    refresh();
    const tasks: Promise<unknown>[] = [refreshHealth()];
    if (canNotify) tasks.push(refreshQuota());
    Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>((resolve) => setTimeout(resolve, 4000))
    ]).finally(() => {
      Taro.stopPullDownRefresh();
    });
  });

  useDidShow(() => {
    refresh();
    refreshHealth();
    if (canNotify) {
      refreshQuota();
      // 从微信订阅消息卡片点进小程序（scene 1014 / 1107）时，展示轻量顺手 +1 续攒条
      if (!notifyPromptShownRef.current) {
        try {
          const opts = typeof Taro.getEnterOptionsSync === 'function' ? Taro.getEnterOptionsSync() : null;
          const scene = Number(opts?.scene || 0);
          const fromNotify = scene === 1014 || scene === 1107 || opts?.query?.from === 'notify';
          if (fromNotify) {
            notifyPromptShownRef.current = true;
            setTopupPrompt('notify');
          }
        } catch {
          // ignore unsupported runtime
        }
      }
    }
  });

  useDidHide(() => {
    clearClipTimer();
  });

  useShareAppMessage(() => ({
    title: living[0] ? `${living[0].name} 正在直播 · 开播喊我` : SHARE_DEFAULT,
    path: '/pages/home/index'
  }));
  useShareTimeline(() => ({
    title: SHARE_DEFAULT,
    path: '/pages/home/index'
  }));

  const handleEnterRoom = (e: any, s: Streamer) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    const roomUrl = resolveRoomUrl(s.roomUrl, s.uniqueId || s.id);
    if (roomUrl) {
      Taro.setClipboardData({
        data: roomUrl,
        success: () => {
          Taro.showToast({ title: '直播间链接已复制', icon: 'success' });
          if (lowQuota) setTopupPrompt('low');
        }
      });
      return;
    }
    Taro.showToast({ title: '暂未获取到直播间地址', icon: 'none' });
  };

  const handleViewDetail = (s: Streamer) => {
    const id = encodeURIComponent(s.uniqueId || s.id);
    Taro.navigateTo({ url: `/pages/streamer-detail/index?id=${id}` });
  };

  const handleHealthTap = () => {
    if (!health) {
      Taro.showToast({ title: health === null ? '云端暂不可达' : '读取中，请稍候', icon: 'none' });
      return;
    }
    const min = (v: number | null) => (v == null ? '无数据' : `${v} 分钟前`);
    Taro.showModal({
      title: '云端巡检状态',
      content: [
        `巡检心跳：${min(health.heartbeatAgeMin)}`,
        `守护者自检：${min(health.guardianAgeMin)}`,
        `连续失败：${health.failStreak} 轮`,
        `待处理事故：${health.incidentsOpen} 条`,
        health.reasons.length ? `异常：${health.reasons.join('；')}` : '状态正常，放心等待开播提醒'
      ].join('\n'),
      showCancel: false
    });
  };

  const handleEarnQuota = async () => {
    if (notifyBusyRef.current || notifyBusy) return;
    notifyBusyRef.current = true;
    setNotifyBusy(true);
    try {
      const result = await requestLiveNotifyPermission();
      if (result === 'accepted') {
        await refreshQuota();
        if (aliveRef.current) setTopupPrompt(null);
      }
    } finally {
      notifyBusyRef.current = false;
      if (aliveRef.current) setNotifyBusy(false);
    }
  };

  const closeSheet = () => {
    sheetOpenRef.current = false;
    clearClipTimer();
    setSheetOpen(false);
  };

  const openSheet = () => {
    sheetOpenRef.current = true;
    setSheetOpen(true);
    clearClipTimer();
    clipTimerRef.current = setTimeout(() => {
      clipTimerRef.current = null;
      if (!aliveRef.current || !sheetOpenRef.current) return;
      Taro.getClipboardData({
        success: (res) => {
          if (!aliveRef.current || !sheetOpenRef.current) return;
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
    }, 120);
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
        closeSheet();
      }
      Taro.showToast({ title: '关注成功', icon: 'success' });
    } catch (e: any) {
      Taro.showToast({ title: e?.message || '添加失败，请检查抖音号或链接', icon: 'none' });
    } finally {
      addingRef.current = false;
      if (aliveRef.current) setAdding(false);
    }
  };

  const renderHeader = () => (
    <View className={styles.header}>
      <View className={styles.headerLeft}>
        <Text className={styles.brandTitle}>开播喊我</Text>
        <View className={styles.healthPill} hoverClass={styles.pressed} hoverStayTime={80} onClick={handleHealthTap}>
          <View className={classnames(styles.healthDot, styles[`tone_${healthInfo.tone}`])} />
          <Text className={styles.healthText}>{healthInfo.label}</Text>
        </View>
      </View>
      {canNotify && (
        <View
          className={classnames(styles.quotaPill, lowQuota && styles.quotaPillLow)}
          hoverClass={styles.pressed}
          hoverStayTime={80}
          onClick={openSheet}
        >
          {lowQuota && <View className={styles.quotaWarnDot} />}
          <Icon name="bell" size={26} color={lowQuota ? '#D97706' : '#666B76'} />
          <Text className={classnames(styles.quotaPillNum, lowQuota && styles.quotaPillNumLow)}>
            {quota ? quotaDisplay : '—'}
          </Text>
        </View>
      )}
    </View>
  );

  return (
    <View className={styles.page} style={{ paddingTop: `${nav.safeTop}px` }}>
      {renderHeader()}

      {/* 顺手 +1 续攒轻提示条（从通知卡片进入或低额度复制直播间后出现，克制不打扰） */}
      {canNotify && topupPrompt && (
        <View className={styles.whisperBar}>
          <View className={styles.whisperDot} />
          <Text className={styles.whisperText}>
            {topupPrompt === 'notify'
              ? '刚收到开播提醒？顺手 +1 续攒下次提醒'
              : `剩余 ${quotaDisplay} 次提醒，顺手 +1 补攒防漏看`}
          </Text>
          <View
            className={classnames(styles.whisperBtn, notifyBusy && styles.disabled)}
            hoverClass={styles.pressed}
            hoverStayTime={80}
            onClick={handleEarnQuota}
          >
            <Text>{notifyBusy ? '…' : '+1 续攒'}</Text>
          </View>
          <View
            className={styles.whisperClose}
            hoverClass={styles.pressed}
            hoverStayTime={80}
            onClick={() => setTopupPrompt(null)}
          >
            <Icon name="x" size={20} color="#9BA1AE" strokeWidth={2.5} />
          </View>
        </View>
      )}

      {loading && list.length === 0 ? (
        <View className={styles.skeletonWrap}>
          <Skeleton variant="home" count={3} />
        </View>
      ) : list.length === 0 ? (
        <View className={styles.emptyCard}>
          <View className={styles.emptyIconWrap}>
            <Icon name="bell" size={40} color="#141518" />
          </View>
          <Text className={styles.emptyTitle}>添加你常追的抖音主播</Text>
          <Text className={styles.emptySub}>输入抖音号或粘贴直播间链接，云端每分钟替你守候</Text>
          <View
            className={styles.primaryPillBtn}
            hoverClass={styles.pressed}
            hoverStayTime={80}
            onClick={openSheet}
          >
            <Text>添加第一位主播</Text>
          </View>
        </View>
      ) : (
        <View className={styles.content}>
          {/* 在播区：纯净悬浮白卡 + 真实直播间封面 */}
          {living.length > 0 ? (
            <View className={styles.liveList}>
              {living.map((s) => {
                const key = s.uniqueId || s.id;
                const coverUrl = s.roomCover || '';
                const hasCover = !!coverUrl && !failedImgs[coverUrl];
                const hasFallbackAvatar = !!s.avatar && !failedImgs[s.avatar];
                return (
                  <View
                    key={key}
                    className={styles.liveCard}
                    hoverClass={styles.cardPressed}
                    hoverStayTime={80}
                    onClick={() => handleViewDetail(s)}
                  >
                    <View className={classnames(styles.coverWrap, multiLive && styles.coverWrapCompact)}>
                      {hasCover ? (
                        <Image
                          className={styles.coverImg}
                          src={coverUrl}
                          mode="aspectFill"
                          onError={() => markImgFailed(coverUrl)}
                        />
                      ) : (
                        <View className={styles.coverFallback}>
                          {hasFallbackAvatar ? (
                            <Image
                              className={styles.coverFallbackAvatar}
                              src={s.avatar as string}
                              mode="aspectFill"
                              onError={() => markImgFailed(s.avatar)}
                            />
                          ) : null}
                          <Text className={styles.coverFallbackTitle}>{s.roomTitle || s.name}</Text>
                        </View>
                      )}
                    </View>

                    <View className={styles.liveFooter}>
                      <View className={styles.liveInfo}>
                        <View className={styles.liveTitleRow}>
                          <Text className={styles.liveName}>{s.name}</Text>
                          <View className={styles.liveDot} />
                          <Text className={styles.liveMeta}>
                            正在直播 · {formatCount(s.viewerCount || 0)}
                          </Text>
                        </View>
                        <Text className={styles.liveRoomTitle}>{s.roomTitle || '正在直播中'}</Text>
                      </View>
                      <View
                        className={styles.enterBtn}
                        hoverClass={styles.pressed}
                        hoverStayTime={80}
                        onClick={(e) => handleEnterRoom(e, s)}
                      >
                        <Text>进入直播间</Text>
                      </View>
                    </View>
                  </View>
                );
              })}
            </View>
          ) : (
            <View className={styles.idleCard}>
              <View className={styles.idleIconWrap}>
                <Icon name="bell" size={38} color="#141518" />
              </View>
              <Text className={styles.idleTitle}>此刻安静守候中</Text>
              <Text className={styles.idleSub}>
                已守护 {list.length} 位主播，任一开播将自动推送微信
              </Text>
              {canNotify && (
                <View
                  className={styles.primaryPillBtn}
                  hoverClass={styles.pressed}
                  hoverStayTime={80}
                  onClick={handleEarnQuota}
                >
                  <Text>{notifyBusy ? '授权中…' : '+1 储备开播提醒'}</Text>
                </View>
              )}
            </View>
          )}

          {/* 未开播区：Things 3 极简清单行，按最近开播时间倒序呼吸在纯白画布上 */}
          {offline.length > 0 && (
            <View className={styles.offlineList}>
              {offline.map((s, idx) => {
                const lastLiveLabel = formatLastLive(s.lastLiveTime || 0);
                return (
                  <View
                    key={s.uniqueId || s.id}
                    className={classnames(styles.offlineRow, idx > 0 && styles.offlineRowBorder)}
                    hoverClass={styles.rowPressed}
                    hoverStayTime={80}
                    onClick={() => handleViewDetail(s)}
                  >
                    {s.avatar && !failedImgs[s.avatar] ? (
                      <Image
                        className={styles.rowAvatar}
                        src={s.avatar}
                        mode="aspectFill"
                        onError={() => markImgFailed(s.avatar)}
                      />
                    ) : (
                      <View className={styles.rowAvatarFallback}>
                        <Text>{(s.name || '?').slice(0, 1)}</Text>
                      </View>
                    )}
                    <View className={styles.rowTextWrap}>
                      <Text className={styles.rowName}>{s.name}</Text>
                      {lastLiveLabel ? <Text className={styles.rowSub}>{lastLiveLabel}</Text> : null}
                    </View>
                    <Text className={styles.offlineTag}>未开播</Text>
                  </View>
                );
              })}
            </View>
          )}
        </View>
      )}

      {/* 右下角 Things 3 风格浮动 + 快速添加键 */}
      <View
        className={styles.fab}
        hoverClass={styles.fabPressed}
        hoverStayTime={80}
        onClick={openSheet}
      >
        <Icon name="plus" size={40} color="#FFFFFF" strokeWidth={2.2} />
      </View>

      {/* 快速添加与提醒额度半屏白抽屉 */}
      {sheetOpen && (
        <View className={styles.sheetMask} catchMove onClick={closeSheet}>
          <View className={styles.sheetPanel} onClick={(e) => e.stopPropagation()}>
            <View className={styles.sheetHandle} />
            <View className={styles.sheetAddRow}>
              <Input
                className={styles.sheetInput}
                placeholder="输入抖音号或粘贴抖音分享链接"
                value={input}
                onInput={(e) => setInput(e.detail.value)}
                confirmType="done"
                adjustPosition
                onConfirm={() => handleAdd()}
              />
              <View
                className={classnames(styles.sheetAddBtn, adding && styles.disabled)}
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

            {canNotify && (
              <View className={styles.sheetQuotaBox}>
                <View className={styles.sheetQuotaHead}>
                  <View>
                    <Text className={styles.sheetQuotaTitle}>
                      剩余 {quota ? quotaDisplay : '—'} 次提醒
                    </Text>
                    <Text className={classnames(styles.sheetQuotaHint, lowQuota && styles.sheetQuotaHintLow)}>
                      {lowQuota ? '额度偏低，建议先 +1 续攒防漏看' : quotaView.hint}
                    </Text>
                  </View>
                  <View
                    className={classnames(styles.sheetEarnBtn, notifyBusy && styles.disabled)}
                    hoverClass={styles.pressed}
                    hoverStayTime={80}
                    onClick={handleEarnQuota}
                  >
                    <Text>{notifyBusy ? '…' : '+1 攒额度'}</Text>
                  </View>
                </View>
                <View className={styles.sheetTrack}>
                  <View
                    className={classnames(styles.sheetFill, lowQuota && styles.sheetFillWarn)}
                    style={{ width: `${Math.round(quotaProgress(quota) * 100)}%` }}
                  />
                </View>
              </View>
            )}
          </View>
        </View>
      )}
    </View>
  );
};

export default HomePage;
