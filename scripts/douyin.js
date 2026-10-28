/**
 * 抖音号相关纯函数（Node 侧）。
 *
 * 与 src/utils/douyin.ts 保持同一套规则。
 * 之所以存在两份而不是共享一份：
 * - src/ 是 TypeScript，由 Taro 打包进前端产物
 * - scripts/ 是 Node 直接运行的 CommonJS
 * 两者构建链不同，强行共享会引入编译依赖。
 * 因此这里只保留「规则」这一处事实，两边各自实现但规则同步，
 * 并有单测校验（scripts/douyin.test.mjs）。
 */

/** 抖音号允许字母/数字/下划线/点/中划线 */
const VALID_UNIQUE_ID = /^[\w.-]+$/;

const ROOM_URL_PREFIX = 'https://live.douyin.com/';

/** 把用户输入规整成抖音号（支持粘贴直播间地址） */
function normalizeUniqueId(input) {
  return String(input ?? '')
    .trim()
    .replace(/^https?:\/\/live\.douyin\.com\//i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .trim();
}

/** 判断是否是合法的抖音号 */
function isValidUniqueId(uniqueId) {
  const id = String(uniqueId ?? '').trim();
  return id.length > 0 && VALID_UNIQUE_ID.test(id);
}

/** 由抖音号拼出直播间地址 */
function buildRoomUrl(uniqueId) {
  const id = normalizeUniqueId(uniqueId);
  return id ? `${ROOM_URL_PREFIX}${id}` : '';
}

/** 优先用给定的 roomUrl，没有则由抖音号拼 */
function resolveRoomUrl(roomUrl, uniqueId) {
  const given = String(roomUrl ?? '').trim();
  return given || buildRoomUrl(uniqueId);
}

module.exports = {
  VALID_UNIQUE_ID,
  normalizeUniqueId,
  isValidUniqueId,
  buildRoomUrl,
  resolveRoomUrl
};
