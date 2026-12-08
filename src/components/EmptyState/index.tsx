import React from 'react';
import { View, Text } from '@tarojs/components';
import Icon, { type IconName } from '@/components/Icon';
import styles from './index.module.scss';

interface EmptyStateProps {
  text?: string;
  /** 线性图标名（不再接受 emoji：各机型字形不一致） */
  icon?: IconName;
}

const EmptyState: React.FC<EmptyStateProps> = ({ text = '暂无数据', icon = 'inbox' }) => {
  return (
    <View className={styles.empty}>
      <View className={styles.iconWrap}>
        <Icon name={icon} size={56} color="#B5B5BA" strokeWidth={1.6} />
      </View>
      <Text className={styles.text}>{text}</Text>
    </View>
  );
};

export default EmptyState;