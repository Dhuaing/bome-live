/**
 * 线性图标库（纯函数，无 React/Taro 依赖，可在 node --test 里直接单测）。
 *
 * 为什么不用 emoji：👁 ⏱ 🔔 等在不同机型上字形、大小、颜色都不一致，部分安卓会显示方框。
 * 为什么不用内联 <svg>：小程序 WXML 不支持 svg 标签，只能拼成 data URI 交给 <Image>。
 * 颜色必须烘进 SVG：<Image> 里 currentColor 不继承文字色。
 *
 * 画法与 tabbar 图标一致：24×24 viewBox、无填充、圆头圆角描边。
 */
export type IconName =
  | 'eye'
  | 'clock'
  | 'bell'
  | 'info'
  | 'help'
  | 'star'
  | 'inbox'
  | 'video'
  | 'loader'
  | 'shield'
  | 'chevron'
  | 'x'
  | 'plus'
  | 'back';

export const ICON_PATHS: Record<IconName, string> = {
  eye: `<path d='M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z'/><circle cx='12' cy='12' r='3'/>`,
  clock: `<circle cx='12' cy='12' r='9'/><path d='M12 7v5l3 2'/>`,
  bell: `<path d='M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9'/><path d='M13.7 21a2 2 0 0 1-3.4 0'/>`,
  info: `<circle cx='12' cy='12' r='9'/><path d='M12 16v-4M12 8h.01'/>`,
  help: `<circle cx='12' cy='12' r='9'/><path d='M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3'/><path d='M12 17h.01'/>`,
  star: `<path d='M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z'/>`,
  inbox: `<path d='M22 12h-6l-2 3h-4l-2-3H2'/><path d='M5.5 5.1L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z'/>`,
  video: `<rect x='2' y='6' width='14' height='12' rx='2'/><path d='M22 8l-6 4 6 4z'/>`,
  loader: `<path d='M12 3a9 9 0 1 0 9 9'/>`,
  shield: `<path d='M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z'/><path d='M9 12l2 2 4-4'/>`,
  chevron: `<path d='M9 6l6 6-6 6'/>`,
  x: `<path d='M16 8l-8 8M8 8l8 8'/>`,
  plus: `<path d='M12 5v14M5 12h14'/>`,
  back: `<path d='M15 6l-6 6 6 6'/>`
};

/** 默认图标色：与 $color-text-secondary 一致 */
export const DEFAULT_ICON_COLOR = '#86868B';

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** 只接受 hex；其他写法退回默认色，避免生成坏图 */
export function normalizeIconColor(color?: string): string {
  const c = String(color || '').trim();
  return HEX_RE.test(c) ? c : DEFAULT_ICON_COLOR;
}

/** 线宽夹在 0.5~4，非有限数按 2 */
export function normalizeStrokeWidth(w?: number): number {
  if (typeof w !== 'number' || !Number.isFinite(w)) return 2;
  return Math.min(4, Math.max(0.5, w));
}

export function buildIconSvg(name: IconName, color?: string, strokeWidth?: number): string {
  const body = ICON_PATHS[name];
  if (!body) throw new Error(`unknown icon: ${name}`);
  return (
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' ` +
    `stroke='${normalizeIconColor(color)}' stroke-width='${normalizeStrokeWidth(strokeWidth)}' ` +
    `stroke-linecap='round' stroke-linejoin='round'>${body}</svg>`
  );
}

export function iconDataUri(name: IconName, color?: string, strokeWidth?: number): string {
  // encodeURIComponent 不编码括号/单引号；括号若漏出会在 CSS url("...") 中被异常截断
  const encoded = encodeURIComponent(buildIconSvg(name, color, strokeWidth))
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
  return 'data:image/svg+xml;charset=utf-8,' + encoded;
}