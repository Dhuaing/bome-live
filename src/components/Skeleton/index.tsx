import React from 'react';
import { View } from '@tarojs/components';
import styles from './index.module.scss';

interface SkeletonProps {
  /** home：悬浮封面主卡 + 清单骨架；list：仅清单行骨架 */
  variant?: 'home' | 'list';
  /** 骨架行数（默认 3，夹在 1~10） */
  count?: number;
}

const NAME_W = [42, 54, 38];

const RowSkeleton: React.FC<{ index: number }> = ({ index }) => (
  <View className={styles.row}>
    <View className={`${styles.block} ${styles.avatar}`} />
    <View className={styles.lines}>
      <View className={`${styles.block} ${styles.lineName}`} style={{ width: `${NAME_W[index % 3]}%` }} />
    </View>
    <View className={`${styles.block} ${styles.pill}`} />
  </View>
);

/** 加载骨架屏：与 Things 3 × Arc 纯净白底布局对齐 */
const Skeleton: React.FC<SkeletonProps> = ({ variant = 'list', count = 3 }) => {
  const n = Math.max(1, Math.min(10, Math.floor(count) || 3));
  return (
    <View>
      {variant === 'home' && (
        <View className={styles.heroCard}>
          <View className={`${styles.block} ${styles.heroCover}`} />
          <View className={styles.heroFooter}>
            <View className={styles.heroLines}>
              <View className={`${styles.block} ${styles.heroTitle}`} />
              <View className={`${styles.block} ${styles.heroSub}`} />
            </View>
            <View className={`${styles.block} ${styles.heroBtn}`} />
          </View>
        </View>
      )}
      {Array.from({ length: n }, (_, i) => (
        <RowSkeleton key={i} index={i} />
      ))}
    </View>
  );
};

export default Skeleton;
