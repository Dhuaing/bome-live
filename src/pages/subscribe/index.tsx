import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Input } from '@tarojs/components';
import Taro, { useDidShow } from '@tarojs/taro';
import classnames from 'classnames';
import type { Streamer } from '@/types/streamer';
import { useStreamerStore } from '@/store/streamer';
import { getStreamerStatus } from '@/services/streamer';
import { useFollowsWithStatus } from '@/hooks/useFollowsWithStatus';
import { normalizeUniqueId, isValidUniqueId } from '@/utils/followRecord';
import { requestLiveNotifyPermission } from '@/services/subscribeNotify';
import { getQuota, QuotaInfo } from '@/services/notifyQuota';
import { describeQuota, quotaProgress } from '@/utils/quota';
import { SUBS_TEMPLATE_ID } from '@/constants/notify';
import StreamerCard from '@/components/StreamerCard';
import EmptyState from '@/components/EmptyState';
import Icon from '@/components/Icon';
import Skeleton from '@/components/Skeleton';
import styles from './index.module.scss';

const SubscribePage: React.FC = () => {
  const { isFollowed, toggleFollow } = useStreamerStore();
  const [input, setInput] = useState('');
  // 输入框聚焦态：描边 + 外发光，提示当前可输入
  const [focused, setFocused] = useState(false);
  const [adding, setAdding] = useState(false);
  const [notifyBusy, setNotifyBusy] = useState(false);
  // 订阅额度账本（推送前可见的可推送条数；null=读取失败，显示中性文案）
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  // 关注列表（服务端持久化）+ 实时状态，与首页同一套逻辑
  const { list, setStatus, loading } = useFollowsWithStatus();

  const livingCount = list.filter((s) => s.status === 'living').length;

  // 订阅消息入口在模板 ID 已配置时展示
  const canNotify = SUBS_TEMPLATE_ID !== '';
  // 额度文案抽成纯函数，便于单测「宁虚低不虚高」的展示规则
  const quotaView = describeQuota(quota);

  // 额度读取序号：并发读取时只采纳最新一次，防止旧响应覆盖新值
  const quotaSeq = useRef(0);
  const refreshQuota = async () => {
    const seq = ++quotaSeq.current;
    const q = await getQuota();
    if (seq === quotaSeq.current) setQuota(q);
  };

  // 打开页面自动补攒一条额度（静默，不出提示）+ 顺路刷新额度显示：
  // 勾过「总是允许」的用户每次进来无感 +1；未勾选的用户微信会忽略无手势调用。
  // 手动点「开启」仍是主要入口，这里只是兜底增厚额度池。
  useEffect(() => {
    let alive = true;
    (async () => {
      if (canNotify) {
        await requestLiveNotifyPermission({ silent: true });
        if (alive) await refreshQuota();
      }
    })();
    return () => {
      alive = false;
    };
    // 仅页面首次挂载（tabBar 页面只 mount 一次）时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // tabBar 页面只挂载一次：每次切回本页都重新读额度，与「我的」页一致
  useDidShow(() => {
    if (canNotify) refreshQuota();
  });

  /** 校验输入，返回可用的抖音号；不合法时给出提示并返回空串 */
  const validateInput = (raw: string): string => {
    const uniqueId = normalizeUniqueId(raw);
    if (!isValidUniqueId(uniqueId)) {
      Taro.showToast({ title: '请输入抖音号', icon: 'none' });
      return '';
    }
    if (isFollowed(uniqueId)) {
      Taro.showToast({ title: '已经关注过了', icon: 'none' });
      return '';
    }
    return uniqueId;
  };

  const handleAdd = async () => {
    const uniqueId = validateInput(input);
    if (!uniqueId) return;

    setAdding(true);
    try {
      // 先校验抖音号是否存在，同时拿到真实昵称/头像（失败必须报错，不能假装成功）
      const info = await getStreamerStatus({ uniqueId });
      await toggleFollow({
        uniqueId,
        name: info.nickname || uniqueId,
        avatar: info.avatar,
        roomUrl: info.roomUrl
      });
      setStatus(uniqueId, info);
      setInput('');
      Taro.showToast({ title: '关注成功', icon: 'success' });
    } catch (e: any) {
      Taro.showToast({ title: e?.message || '添加失败，请检查抖音号', icon: 'none' });
    } finally {
      setAdding(false);
    }
  };

  /** 开启订阅消息：一次「允许」攒一条推送额度，云端巡检开播时消费 */
  const handleEnableNotify = async () => {
    if (notifyBusy) return;
    setNotifyBusy(true);
    try {
      const result = await requestLiveNotifyPermission();
      // 攒成功后立即刷新账本显示（accept 时 subscribeNotify 内部已记账）
      if (result === 'accepted') {
        await refreshQuota();
      }
    } finally {
      setNotifyBusy(false);
    }
  };

  /**
   * 卡片上的关注按钮：已关注时先二次确认再取关，防误触。
   * 取关会同时停掉该主播的开播提醒，不该一点就生效。
   */
  const handleCardFollow = async (s: Streamer) => {
    if (isFollowed(s.uniqueId)) {
      const { confirm } = await Taro.showModal({
        title: `取消关注「${s.name}」？`,
        content: '取消后将不再收到 TA 的开播提醒',
        confirmText: '取消关注',
        confirmColor: '#FF6B6B',
        cancelText: '再想想'
      });
      if (!confirm) return;
    }
    await toggleFollow(s);
  };

  return (
    <View className={styles.page}>
      <View className={styles.notifyBar}>
        <View className={styles.notifyInfo}>
          <View className={styles.notifyIcon}>
            <Icon name="bell" size={36} color="#FF6B6B" />
          </View>
          <View>
            <Text className={styles.notifyText}>开播提醒</Text>
            <Text className={styles.notifySub}>云端每分钟巡检，开播推送微信</Text>
          </View>
        </View>
        {canNotify && (
          <View
            className={classnames(styles.notifyAction, notifyBusy && styles.notifyActionDisabled)}
            hoverClass={styles.pressed}
            hoverStayTime={80}
            onClick={handleEnableNotify}
          >
            {notifyBusy ? '…' : '开启'}
          </View>
        )}
      </View>

      {/* 额度账本可视化：余量越保守越安全（43101 校准兜底），虚低提示引导用户攒 */}
      {canNotify && quota && (
        <View className={styles.quotaCard}>
          <View className={styles.quotaHead}>
            <Text className={styles.quotaLabel}>剩余提醒</Text>
            <Text className={styles.quotaNum}>{quotaView.num}</Text>
          </View>
          <View className={styles.quotaTrack}>
            <View className={styles.quotaFill} style={{ width: `${Math.round(quotaProgress(quota) * 100)}%` }} />
          </View>
          <Text className={styles.quotaHint}>{quotaView.hint}</Text>
        </View>
      )}

      <View className={classnames(styles.addBar, focused && styles.addBarFocused)}>
        <Input
          className={styles.addInput}
          placeholder="输入抖音号，如 54681081079"
          value={input}
          onInput={(e) => setInput(e.detail.value)}
          confirmType="done"
          onConfirm={handleAdd}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
        />
        {input ? (
          <View className={styles.clearBtn} hoverClass={styles.pressed} hoverStayTime={80} onClick={() => setInput('')}>
            <Icon name="x" size={22} color="#FFFFFF" strokeWidth={3} />
          </View>
        ) : null}
        <View
          className={classnames(styles.addBtn, adding && styles.addBtnDisabled)}
          hoverClass={styles.pressed}
          hoverStayTime={80}
          onClick={adding ? undefined : handleAdd}
        >
          {adding ? '添加中' : '添加'}
        </View>
      </View>

      {list.length > 0 && (
        <View className={styles.sectionTitle}>
          {/* Text 里不能嵌套 View（小程序渲染层不支持），改用纯文本 */}
          <Text>共 {list.length} 位订阅</Text>
          {livingCount > 0 && (
            <Text className={styles.liveTag}>· {livingCount} 位直播中</Text>
          )}
        </View>
      )}

      <View className={styles.list}>
        {list.length > 0 ? (
          list.map((s) => (
            <StreamerCard
              key={s.uniqueId}
              streamer={s}
              isFollowed={isFollowed(s.uniqueId)}
              onFollow={handleCardFollow}
            />
          ))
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