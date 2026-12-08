import React from 'react';
import { View, Image, Text } from '@tarojs/components';
import classnames from 'classnames';
import type { LiveStatus } from '@/types/streamer';
import styles from './index.module.scss';

interface StreamerAvatarProps {
  src: string;
  name: string;
  status: LiveStatus;
  size?: 'sm' | 'md' | 'lg';
}

/**
 * 主播头像。在播时：珊瑚色脉冲描边 + 底部 LIVE 小标
 * （旧版是右下角绿点，与品牌色不搭，且小尺寸下几乎看不见）。
 */
const StreamerAvatar: React.FC<StreamerAvatarProps> = ({ src, name, status, size = 'md' }) => {
  const living = status === 'living';
  return (
    <View className={classnames(styles.avatarWrap, styles[size], living && styles.living)}>
      {living && <View className={styles.liveRing} />}
      <Image
        className={styles.avatar}
        src={src}
        mode="aspectFill"
        onError={() => console.error('[StreamerAvatar] image load failed', name)}
      />
      {living && (
        <View className={styles.liveTag}>
          <Text>LIVE</Text>
        </View>
      )}
    </View>
  );
};

export default StreamerAvatar;