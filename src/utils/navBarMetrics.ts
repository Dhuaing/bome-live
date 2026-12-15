/**
 * 微信自定义导航栏几何尺寸归一化（纯函数，无 Taro 依赖，便于单测）。
 *
 * 部分安卓 / 鸿蒙机型或冷启动极早期调用 getMenuButtonBoundingClientRect
 * 可能返回 0、NaN 或越界值；这里统一做范围夹紧，避免顶栏塌陷或把整页挤出视口。
 */
export interface NavBarMetrics {
  /** 胶囊顶部距屏幕顶部的 px（用于自定义返回按钮与胶囊齐平） */
  capsuleTop: number;
  /** 胶囊高度 px */
  capsuleHeight: number;
  /** 自定义顶栏底部安全起点 px（内容区从此下方展开，不与胶囊重叠） */
  safeTop: number;
}

export interface RawCapsuleRect {
  top?: number;
  bottom?: number;
  height?: number;
}

export const DEFAULT_NAV_BAR: NavBarMetrics = {
  capsuleTop: 48,
  capsuleHeight: 32,
  safeTop: 88
};

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeNavBarMetrics(rect?: RawCapsuleRect | null): NavBarMetrics {
  if (!rect) return { ...DEFAULT_NAV_BAR };
  const top = Number(rect.top);
  const height = Number(rect.height);
  const bottom = Number(rect.bottom);
  if (!Number.isFinite(top) || !Number.isFinite(height) || top <= 0 || height <= 0) {
    return { ...DEFAULT_NAV_BAR };
  }
  const capsuleTop = clampInt(top, 20, 90);
  const capsuleHeight = clampInt(height, 26, 48);
  const rawBottom = Number.isFinite(bottom) && bottom > top ? bottom : capsuleTop + capsuleHeight;
  const safeTop = clampInt(Math.max(rawBottom + 8, capsuleTop + capsuleHeight + 8), 60, 140);
  return { capsuleTop, capsuleHeight, safeTop };
}
