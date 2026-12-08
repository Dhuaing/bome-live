import React, { useMemo } from 'react';
import { Image } from '@tarojs/components';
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

/** 线性图标：SVG → data URI → <Image>（小程序不支持内联 svg 标签） */
const Icon: React.FC<IconProps> = ({ name, size = 28, color, strokeWidth, className }) => {
  const src = useMemo(() => iconDataUri(name, color, strokeWidth), [name, color, strokeWidth]);
  return (
    <Image
      className={classnames(styles.icon, className)}
      src={src}
      mode="aspectFit"
      style={{ width: `${size}rpx`, height: `${size}rpx` }}
    />
  );
};

export default Icon;