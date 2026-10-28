/**
 * 云函数入参清洗（单一实现）。
 *
 * 来自 STRIDE 的 T-3：toggleFollow 原先对 name / avatar / roomUrl
 * 不做任何校验，可写入任意长度的字符串和任意协议的 URL。
 *
 * 这些字段会被前端直接渲染，因此必须：
 * - 限制长度，避免撑爆数据库单条记录（云开发上限 1MB）与渲染性能
 * - 限制 URL 协议，避免 javascript: / data: 之类被当作图片地址
 */

/** 昵称最大长度 */
const MAX_NAME = 64;
/** URL 最大长度 */
const MAX_URL = 512;
/** 只接受 http(s) */
const SAFE_URL = /^https?:\/\//i;

/** 去掉控制字符并截断 */
function cleanText(value, maxLen) {
  return String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

/** 只保留安全的 http(s) URL，否则返回空串 */
function cleanUrl(value, maxLen = MAX_URL) {
  const text = cleanText(value, maxLen);
  return SAFE_URL.test(text) ? text : '';
}

/** 清洗关注记录里的展示字段 */
function sanitizeFollowFields(params = {}) {
  return {
    name: cleanText(params.name, MAX_NAME),
    avatar: cleanUrl(params.avatar),
    roomUrl: cleanUrl(params.roomUrl)
  };
}

module.exports = { MAX_NAME, MAX_URL, cleanText, cleanUrl, sanitizeFollowFields };
