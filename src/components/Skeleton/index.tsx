import React from 'react';
import { View } from '@tarojs/components';
import styles from './index.module.scss';

interface SkeletonProps {
  /** home：轮播大卡 + 标题 + 卡片；list：仅卡片 */
  variant?: 'home' | 'list';
  /** 卡片数量（默认 3，夹在 1~10） */
  count?: number;
}

// 每张卡片的行宽略有差异，看起来更像真实内容
const NAME_W = [45, 55, 40];
const DESC_W = [80, 70, 60];

/** 单张卡片骨架：尺寸与 StreamerCard 对齐，数据到达时布局不跳 */
const CardSkeleton: React.FC<{ index: number }> = ({ index }) => (
  <View className={styles.card}>
    <View className={`${styles.block} ${styles.avatar}`} />
    <View className={styles.lines}>
      <View className={`${styles.block} ${styles.lineName}`} style={{ width: `${NAME_W[index % 3]}%` }} />
      <View className={`${styles.block} ${styles.lineDesc}`} style={{ width: `${DESC_W[index % 3]}%` }} />
      <View className={`${styles.block} ${styles.lineMeta}`} />
    </View>
  </View>
);

/** 加载骨架屏：取代「加载中…」文字，形状与真实内容一致 */
const Skeleton: React.FC<SkeletonProps> = ({ variant = 'list', count = 3 }) => {
  const n = Math.max(1, Math.min(10, Math.floor(count) || 3));
  return (
    <View>
      {variant === 'home' && (
        <>
          <View className={`${styles.block} ${styles.hero}`} />
          <View className={`${styles.block} ${styles.title}`} />
        </>
      )}
      {Array.from({ length: n }, (_, i) => (
        <CardSkeleton key={i} index={i} />
      ))}
    </View>
  );
};

export default Skeleton;