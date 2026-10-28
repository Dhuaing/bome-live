/**
 * 关注记录字段清洗（Node 侧）。
 *
 * 与 cloudfunctions/_shared/sanitize.js 保持同一套规则：
 * 前端提交的 name / avatar / roomUrl 会被直接渲染，
 * 必须限长并限制协议，避免写入超长字符串或 javascript: 之类的 URL。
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
