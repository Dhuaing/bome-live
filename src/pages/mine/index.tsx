import React, { useState } from 'react';
import { View, Text } from '@tarojs/components';
import Taro, { useDidShow } from '@tarojs/taro';
import classnames from 'classnames';
import { useFollowsWithStatus } from '@/hooks/useFollowsWithStatus';
import { fetchHealth, type HealthSummary } from '@/services/health';
import { getQuota, type QuotaInfo } from '@/services/notifyQuota';
import { SUBS_TEMPLATE_ID } from '@/constants/notify';
import { APP_VERSION } from '@/constants/app';
import Icon, { type IconName } from '@/components/Icon';
import styles from './index.module.scss';

/** 状态灯等级：决定 CSS 圆点颜色与是否呼吸（不再用 emoji，部分安卓显示方框） */
type HealthTone = 'unknown' | 'ok' | 'warn' | 'bad';

/**
 * 体检徽标文案。
 * undefined = 还在读（首次进入）/ null = 读取失败（按「未知」如实展示，不伪造 ok）
 */
function describeHealth(health: HealthSummary | null | undefined) {
  if (health === undefined) return { tone: 'unknown' as HealthTone, text: '巡检状态读取中…', detail: '' };
  if (health === null) return { tone: 'unknown' as HealthTone, text: '巡检状态未知', detail: '云端暂不可达' };
  if (health.level === 'ok') {
    const age = health.heartbeatAgeMin == null ? '' : `，最近一轮 ${health.heartbeatAgeMin} 分钟前`;
    return { tone: 'ok' as HealthTone, text: '云端巡检正常', detail: `守护者正常${age}` };
  }
  if (health.level === 'warn') {
    return { tone: 'warn' as HealthTone, text: '巡检有异常', detail: health.reasons[0] || '' };
  }
  return { tone: 'bad' as HealthTone, text: '巡检已停摆', detail: health.reasons[0] || '' };
}

/** 按本地小时给问候语 */
function greetingOf(hour: number): string {
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 13) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

/** 剩余提醒：读取中/失败显示「—」（宁虚低不虚高，也不伪造 0） */
function quotaText(q: QuotaInfo | null | undefined): string {
  if (!q) return '—';
  return String(Number.isFinite(q.quota) && q.quota > 0 ? Math.floor(q.quota) : 0);
}

const TONE_CLASS: Record<HealthTone, string> = {
  unknown: styles.toneUnknown,
  ok: styles.toneOk,
  warn: styles.toneWarn,
  bad: styles.toneBad
};

type MenuKey = 'notify' | 'health' | 'about';

const MENU: { key: MenuKey; icon: IconName; color: string; tileClass: string; text: string }[] = [
  { key: 'notify', icon: 'bell', color: '#FF6B6B', tileClass: styles.tileBrand, text: '开播提醒设置' },
  { key: 'health', icon: 'shield', color: '#34C38F', tileClass: styles.tileOk, text: '巡检状态详情' },
  { key: 'about', icon: 'info', color: '#86868B', tileClass: styles.tileMuted, text: '关于我们' }
];

const MinePage: React.FC = () => {
  // 订阅数与直播中数量都来自真实的关注列表 + 实时状态
  const { list } = useFollowsWithStatus();
  const livingCount = list.filter((s) => s.status === 'living').length;
  const canNotify = SUBS_TEMPLATE_ID !== '';

  // 云端体检摘要：把「巡检是不是活着」摆到用户看得见的地方
  // （guardian 曾掉线 18 天没人知道，因为告警只写数据库）
  const [health, setHealth] = useState<HealthSummary | null | undefined>(undefined);
  // 额度账本：undefined = 读取中，null = 读取失败
  const [quota, setQuota] = useState<QuotaInfo | null | undefined>(undefined);
  useDidShow(() => {
    fetchHealth().then(setHealth);
    if (canNotify) getQuota().then(setQuota);
  });

  const healthView = describeHealth(health);

  const subtitle =
    livingCount > 0
      ? `${livingCount} 位主播正在直播`
      : list.length > 0
        ? `已订阅 ${list.length} 位主播，暂时没人在播`
        : '还没有订阅主播';

  const stats = [
    { label: '订阅主播', value: String(list.length) },
    { label: '直播中', value: String(livingCount) },
    ...(canNotify ? [{ label: '剩余提醒', value: quotaText(quota) }] : [])
  ];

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

  const handleMenu = (key: MenuKey) => {
    switch (key) {
      case 'notify':
        Taro.switchTab({ url: '/pages/subscribe/index' });
        break;
      case 'health':
        handleHealthTap();
        break;
      case 'about':
        Taro.showModal({
          title: '关于开播喊我',
          content:
            `开播喊我 v${APP_VERSION}` +
            '\n\n实时查询已关注主播的抖音开播状态。\n开播提醒由云端定时巡检，通过微信订阅消息推送到微信。',
          showCancel: false
        });
        break;
      default:
        break;
    }
  };

  return (
    <View className={styles.page}>
      <View className={styles.profileCard}>
        <Text className={styles.profileTitle}>开播喊我</Text>
        <Text className={styles.profileGreeting}>
          {greetingOf(new Date().getHours())}，{subtitle}
        </Text>
        <View className={styles.stats}>
          {stats.map((s) => (
            <View key={s.label} className={styles.statItem}>
              <Text className={styles.statNum}>{s.value}</Text>
              <Text className={styles.statLabel}>{s.label}</Text>
            </View>
          ))}
        </View>
      </View>

      <View className={styles.healthBar} hoverClass={styles.healthPressed} hoverStayTime={80} onClick={handleHealthTap}>
        <View className={`${styles.healthDot} ${TONE_CLASS[healthView.tone]}`} />
        <View className={styles.healthTextWrap}>
          <Text className={styles.healthText}>{healthView.text}</Text>
          {healthView.detail ? <Text className={styles.healthDetail}>{healthView.detail}</Text> : null}
        </View>
        <Icon name="chevron" size={28} color="#B5B5BA" />
      </View>

      <View className={styles.menuList}>
        {MENU.map((m) => (
          <View
            key={m.key}
            className={styles.menuItem}
            hoverClass={styles.pressed}
            hoverStayTime={80}
            onClick={() => handleMenu(m.key)}
          >
            <View className={classnames(styles.menuIcon, m.tileClass)}>
              <Icon name={m.icon} size={32} color={m.color} />
            </View>
            <Text className={styles.menuText}>{m.text}</Text>
            <Icon name="chevron" size={28} color="#B5B5BA" />
          </View>
        ))}
      </View>

      <View className={styles.about}>开播喊我 v{APP_VERSION} · 实时直播状态查询</View>
    </View>
  );
};

export default MinePage;