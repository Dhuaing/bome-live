/**
 * 颜色工具：给 hex 颜色加透明度。
 *
 * 取代 `platform.color + 透明度后缀` 的拼字符串写法：那只对 6 位 hex 成立，
 * 换成 3 位 hex / rgb() / 命名色就会悄悄产出非法颜色，样式直接失效。
 */
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * @param color `#RGB` 或 `#RRGGBB`（大小写、前后空格均可）
 * @param alpha 0~1，越界会被夹紧；非有限数按 1 处理
 * @returns `rgba(r, g, b, a)`；无法解析时原样返回 color（宁可不透明，也不产出非法值）
 */
export function withAlpha(color: string, alpha: number): string {
  const m = HEX_RE.exec(String(color || '').trim());
  if (!m) return color;
  let hex = m[1];
  if (hex.length === 3) hex = hex.replace(/./g, (c) => c + c);
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const a = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1;
  return `rgba(${r}, ${g}, ${b}, ${Math.round(a * 1000) / 1000})`;
}