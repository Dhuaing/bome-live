import React, { useState } from 'react';
import { View, Text, Input } from '@tarojs/components';
import Taro from '@tarojs/taro';
import classnames from 'classnames';
import { useStreamerStore } from '@/store/streamer';
import { getStreamerStatus } from '@/services/streamer';
import { useFollowsWithStatus } from '@/hooks/useFollowsWithStatus';
import { normalizeUniqueId, isValidUniqueId } from '@/utils/followRecord';
import StreamerCard from '@/components/StreamerCard';
import EmptyState from '@/components/EmptyState';
import styles from './index.module.scss';

const SubscribePage: React.FC = () => {
  const { isFollowed, toggleFollow } = useStreamerStore();
  const [input, setInput] = useState('');
  const [adding, setAdding] = useState(false);
  // 关注列表（服务端持久化）+ 实时状态，与首页同一套逻辑
  const { list, setStatus, loading } = useFollowsWithStatus();

  const livingCount = list.filter((s) => s.status === 'living').length;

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

  return (
    <View className={styles.page}>
      <View className={styles.notifyBar}>
        <View className={styles.notifyInfo}>
          <Text className={styles.notifyIcon}>🔔</Text>
          <View>
            <Text className={styles.notifyText}>开播提醒</Text>
            <Text className={styles.notifySub}>本机每分钟巡检一次，开播即推送微信</Text>
          </View>
        </View>
      </View>

      <View className={styles.addBar}>
        <Input
          className={styles.addInput}
          placeholder="输入抖音号，如 54681081079"
          value={input}
          onInput={(e) => setInput(e.detail.value)}
          confirmType="done"
          onConfirm={handleAdd}
        />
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
              onFollow={toggleFollow}
            />
          ))
        ) : loading ? (
          <EmptyState text="加载中…" icon="⏳" />
        ) : (
          <EmptyState text="还没有关注的主播，输入抖音号添加" icon="⭐" />
        )}
      </View>
    </View>
  );
};

export default SubscribePage;