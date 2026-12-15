import React, { useMemo } from 'react';
import { View } from '@tarojs/components';
import classnames from 'classnames';
import { iconDataUri, type IconName } from './icons';
import styles from './index.module.scss';

export type { IconName } from './icons';

interface IconProps {
  name: IconName;
  /** 边长，单位 rpx（默认 28） */
  size?: number;
  /** hex 颜色；非 hex 退回中性灰 */
  color?: string;
  /** 描边线宽（viewBox 24 坐标系，默认 2） */
  strokeWidth?: number;
  className?: string;
}

/**
 * 线性图标：SVG data URI → CSS background-image。
 *
 * 微信端 <image> 不支持直接渲染 data:image/svg+xml，实测在开发者工具与真机
 * 都会空白隐形；改用 <View> 的 backgroundImage 承载编码后的 SVG，零额外静态图且清晰锐利。
 */
const Icon: React.FC<IconProps> = ({ name, size = 28, color, strokeWidth, className }) => {
  const src = useMemo(() => iconDataUri(name, color, strokeWidth), [name, color, strokeWidth]);
  return (
    <View
      className={classnames(styles.icon, className)}
      style={{
        width: `${size}rpx`,
        height: `${size}rpx`,
        backgroundImage: `url("${src}")`
      }}
    />
  );
};

export default Icon;
