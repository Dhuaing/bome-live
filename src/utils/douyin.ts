/**
 * 抖音号相关的纯函数（单一真相）。
 *
 * 原先「从输入里提取抖音号」在 src/pages/subscribe/index.tsx 和
 * scripts/follows-store.js 各写了一份，「拼直播间地址」散落 5 处。
 * 这里统一收口，改规则只改这一处。
 */

/** 抖音号允许字母/数字/下划线/点/中划线 */
export const VALID_UNIQUE_ID = /^[\w.-]+$/;

/** 直播间地址前缀 */
const ROOM_URL_PREFIX = 'https://live.douyin.com/';

/**
 * 把用户输入规整成抖音号。
 * 支持直接填数字，也支持粘贴完整直播间地址（含 query / hash / 尾斜杠）。
 */
export function normalizeUniqueId(input?: string | null): string {
  return String(input ?? '')
    .trim()
    .replace(/^https?:\/\/live\.douyin\.com\//i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .trim();
}

/** 判断是否是合法的抖音号 */
export function isValidUniqueId(uniqueId?: string | null): boolean {
  const id = String(uniqueId ?? '').trim();
  return id.length > 0 && VALID_UNIQUE_ID.test(id);
}

/** 由抖音号拼出直播间地址 */
export function buildRoomUrl(uniqueId?: string | null): string {
  const id = normalizeUniqueId(uniqueId);
  return id ? `${ROOM_URL_PREFIX}${id}` : '';
}

/** 优先用给定的 roomUrl，没有则由抖音号拼 */
export function resolveRoomUrl(roomUrl?: string | null, uniqueId?: string | null): string {
  const given = String(roomUrl ?? '').trim();
  return given || buildRoomUrl(uniqueId);
}
