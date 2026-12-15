import React, { useEffect, useRef, useState } from 'react';
import { View, Text } from '@tarojs/components';
import Taro, { useDidShow } from '@tarojs/taro';
import classnames from 'classnames';
import { useFollowsWithStatus } from '@/hooks/useFollowsWithStatus';
import { fetchHealth, type HealthSummary } from '@/services/health';
import { getQuota, type QuotaInfo } from '@/services/notifyQuota';
import { requestLiveNotifyPermission } from '@/services/subscribeNotify';
import { quotaProgress } from '@/utils/quota';
import { getNavBarMetrics } from '@/utils/navBar';
import { SUBS_TEMPLATE_ID } from '@/constants/notify';
import { APP_VERSION } from '@/constants/app';
import Icon from '@/components/Icon';
import styles from './index.module.scss';

type HealthTone = 'unknown' | 'ok' | 'warn' | 'bad';

function describeHealth(health: HealthSummary | null | undefined) {
  if (health === undefined) return { tone: 'unknown' as HealthTone, label: '读取中…' };
  if (health === null) return { tone: 'unknown' as HealthTone, label: '暂不可达' };
  if (health.level === 'ok') {
    const age = health.heartbeatAgeMin == null ? '' : ` · ${health.heartbeatAgeMin}分钟前`;
    return { tone: 'ok' as HealthTone, label: `正常${age}` };
  }
  if (health.level === 'warn') return { tone: 'warn' as HealthTone, label: health.reasons[0] || '有异常' };
  return { tone: 'bad' as HealthTone, label: '已停摆' };
}

function greetingOf(hour: number): string {
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 13) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function quotaText(q: QuotaInfo | null | undefined): string {
  if (!q) return '—';
  return String(Number.isFinite(q.quota) && q.quota > 0 ? Math.floor(q.quota) : 0);
}

const MinePage: React.FC = () => {
  const { list } = useFollowsWithStatus();
  const nav = getNavBarMetrics();
  const livingCount = list.filter((s) => s.status === 'living').length;
  const canNotify = SUBS_TEMPLATE_ID !== '';

  const [health, setHealth] = useState<HealthSummary | null | undefined>(undefined);
  const [quota, setQuota] = useState<QuotaInfo | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);
  const quotaSeq = useRef(0);
  const healthSeq = useRef(0);
  const busyRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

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

  useDidShow(() => {
    refreshHealth();
    if (canNotify) refreshQuota();
  });

  const healthView = describeHealth(health);
  const totalSpent = quota && Number.isFinite(quota.totalSpent) && quota.totalSpent > 0 ? Math.floor(quota.totalSpent) : 0;

  const handleHealthTap = () => {
    if (!health) {
      Taro.showToast({ title: health === null ? '云端暂不可达' : '读取中，请稍候', icon: 'none' });
      return;
    }
    const min = (v: number | null) => (v == null ? '无数据' : `${v} 分钟前`);
    Taro.showModal({
      title: '云端巡检状态',
      content: [
        `分级：${health.level}`,
        `巡检心跳：${min(health.heartbeatAgeMin)}`,
        `守护者自检：${min(health.guardianAgeMin)}`,
        `连续失败：${health.failStreak} 轮`,
        `待处理事故：${health.incidentsOpen} 条`,
        health.reasons.length ? `异常：${health.reasons.join('；')}` : '异常：无'
      ].join('\n'),
      showCancel: false
    });
  };

  const handleEarn = async () => {
    if (busyRef.current || busy) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await requestLiveNotifyPermission();
      if (res === 'accepted') await refreshQuota();
    } finally {
      busyRef.current = false;
      if (aliveRef.current) setBusy(false);
    }
  };

  const handleAbout = () => {
    Taro.showModal({
      title: '关于开播喊我',
      content:
        `开播喊我 v${APP_VERSION}` +
        '\n\n实时查询已关注主播的抖音开播状态。\n开播提醒由云端定时巡检，通过微信订阅消息推送到微信。',
      showCancel: false
    });
  };

  return (
    <View className={styles.page} style={{ paddingTop: `${nav.safeTop}px` }}>
      <View className={styles.header}>
        <Text className={styles.title}>我的</Text>
        <Text className={styles.greeting}>
          {greetingOf(new Date().getHours())} · 云端正为你静默守候
        </Text>
      </View>

      {/* 纯白微边三数横条（零压抑黑块） */}
      <View className={styles.statsCard}>
        <View className={styles.statItem}>
          <Text className={styles.statNum}>{list.length}</Text>
          <Text className={styles.statLabel}>常追主播</Text>
        </View>
        <View className={classnames(styles.statItem, styles.statMid)}>
          <Text className={classnames(styles.statNum, livingCount > 0 && styles.statLive)}>
            {livingCount}
          </Text>
          <Text className={styles.statLabel}>正在直播</Text>
        </View>
        {canNotify && (
          <View className={styles.statItem}>
            <Text className={styles.statNum}>{quotaText(quota)}</Text>
            <Text className={styles.statLabel}>剩余提醒</Text>
          </View>
        )}
      </View>

      {/* 微信提醒额度进度条 */}
      {canNotify && (
        <View className={styles.quotaCard}>
          <View className={styles.quotaHead}>
            <Text className={styles.quotaTitle}>微信开播提醒额度</Text>
            <View
              className={classnames(styles.earnBtn, busy && styles.disabled)}
              hoverClass={styles.pressed}
              hoverStayTime={80}
              onClick={handleEarn}
            >
              <Text>{busy ? '…' : '+1 补攒'}</Text>
            </View>
          </View>
          <View className={styles.quotaTrack}>
            <View
              className={styles.quotaFill}
              style={{ width: `${Math.round(quotaProgress(quota || null) * 100)}%` }}
            />
          </View>
        </View>
      )}

      {/* 发丝线极净功能清单 */}
      <View className={styles.menuList}>
        <View
          className={styles.menuRow}
          hoverClass={styles.rowPressed}
          hoverStayTime={80}
          onClick={handleHealthTap}
        >
          <View className={classnames(styles.healthDot, styles[`tone_${healthView.tone}`])} />
          <Text className={styles.menuTitle}>云端巡检状态</Text>
          <Text className={classnames(styles.menuValue, styles[`val_${healthView.tone}`])}>
            {healthView.label}
          </Text>
          <Icon name="chevron" size={26} color="#C5C9D2" />
        </View>

        <View
          className={styles.menuRow}
          hoverClass={styles.rowPressed}
          hoverStayTime={80}
          onClick={() => Taro.switchTab({ url: '/pages/subscribe/index' })}
        >
          <Text className={styles.menuTitle}>提醒记录与订阅管理</Text>
          <Text className={styles.menuValue}>
            {totalSpent > 0 ? `累计推送 ${totalSpent} 次` : `共 ${list.length} 位`}
          </Text>
          <Icon name="chevron" size={26} color="#C5C9D2" />
        </View>

        <View
          className={classnames(styles.menuRow, styles.menuRowLast)}
          hoverClass={styles.rowPressed}
          hoverStayTime={80}
          onClick={handleAbout}
        >
          <Text className={styles.menuTitle}>关于开播喊我</Text>
          <Text className={styles.menuVersion}>v{APP_VERSION}</Text>
          <Icon name="chevron" size={26} color="#C5C9D2" />
        </View>
      </View>
    </View>
  );
};

export default MinePage;
