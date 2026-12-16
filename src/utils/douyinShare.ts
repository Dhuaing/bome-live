/**
 * 抖音分享口令 / 短链 / 抖音号前端纯解析工具（无 Taro 依赖，可单测）。
 *
 * 与云函数 cloudfunctions/_shared/douyin-link.js 保持同一套识别规则：
 * - 支持裸抖音号（如 54681081079）
 * - 支持含中文文案的 live.douyin.com/{id} 链接（含无空格紧贴中文场景）
 * - 支持手机抖音「分享 → 复制链接」产出的 v.douyin.com 短链口令
 */
import { normalizeUniqueId, isValidUniqueId } from './followRecord';

export type ParsedDouyinInput =
  | { kind: 'uniqueId'; uniqueId: string; rawText: string; label: string }
  | { kind: 'shareUrl'; url: string; rawText: string; label: string }
  | { kind: 'invalid' };

const MAX_INPUT_LEN = 2000;
const MAX_SHARE_URL_LEN = 512;

// 仅匹配 ASCII URL 字符，避免「https://v.douyin.com/abc/打开抖音」把紧贴的中文吃进路径
const LIVE_URL_RE = /https?:\/\/live\.douyin\.com\/([\w.-]+)/i;
const SHARE_URL_RE =
  /https?:\/\/(?:v\.douyin\.com|webcast\.amemv\.com|www\.iesdouyin\.com|iesdouyin\.com|www\.douyin\.com|m\.douyin\.com)\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/i;
const DOUYIN_ID_LABEL_RE = /抖音号\s*[:：]\s*([\w.-]{2,64})/;
const TRAILING_PUNCT_RE = /[，。！？、；）】》"'.,!?;:)\]]+$/;
const RESERVED_SLUGS = new Set([
  'home',
  'category',
  'search',
  'root',
  'share',
  'user',
  'favicon.ico',
  'null',
  'undefined'
]);
const PURE_DIGITS_RE = /^\d+$/;
const CLIPBOARD_MIXED_ID_RE = /^[a-zA-Z0-9_.-]{6,24}$/;

function isUsableId(id: string): boolean {
  return isValidUniqueId(id) && id !== '0' && !RESERVED_SLUGS.has(id.toLowerCase());
}

/**
 * 解析用户在输入框主动提交的任意内容。
 */
export function parseDouyinInput(raw?: string | null): ParsedDouyinInput {
  const text = String(raw == null ? '' : raw).trim().slice(0, MAX_INPUT_LEN);
  if (!text) return { kind: 'invalid' };

  const liveMatch = LIVE_URL_RE.exec(text);
  if (liveMatch) {
    const id = liveMatch[1].replace(TRAILING_PUNCT_RE, '');
    if (isUsableId(id)) {
      return { kind: 'uniqueId', uniqueId: id, rawText: text, label: `直播间 · ${id}` };
    }
  }

  const shareMatch = SHARE_URL_RE.exec(text);
  if (shareMatch) {
    const url = shareMatch[0].replace(TRAILING_PUNCT_RE, '').replace(/^http:/i, 'https:');
    if (url.length <= MAX_SHARE_URL_LEN) {
      return { kind: 'shareUrl', url, rawText: text, label: '抖音分享链接' };
    }
  }

  const labelMatch = DOUYIN_ID_LABEL_RE.exec(text);
  if (labelMatch) {
    const id = labelMatch[1].replace(TRAILING_PUNCT_RE, '');
    if (isUsableId(id)) {
      return { kind: 'uniqueId', uniqueId: id, rawText: text, label: `抖音号 ${id}` };
    }
  }

  const direct = normalizeUniqueId(text);
  if (isUsableId(direct)) {
    return { kind: 'uniqueId', uniqueId: direct, rawText: text, label: `抖音号 ${direct}` };
  }

  return { kind: 'invalid' };
}

/**
 * 剪贴板自动识别（比手动提交更克制，避免把普通英文词或 6 位短信验证码误判成抖音号）：
 * 1) 命中明确的抖音官方链接或「抖音号：xxx」文案直接识别
 * 2) 裸文本：纯数字需 8~20 位（避开 4~6 位短信验证码）；字母数字混合需 6~24 位且含至少 4 位数字
 */
export function detectClipboardDouyin(raw?: string | null): ParsedDouyinInput {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || text.length > 600) return { kind: 'invalid' };

  if (LIVE_URL_RE.test(text) || SHARE_URL_RE.test(text) || DOUYIN_ID_LABEL_RE.test(text)) {
    return parseDouyinInput(text);
  }

  if (PURE_DIGITS_RE.test(text)) {
    if (text.length >= 8 && text.length <= 20 && isUsableId(text)) {
      return { kind: 'uniqueId', uniqueId: text, rawText: text, label: `抖音号 ${text}` };
    }
    return { kind: 'invalid' };
  }

  if (CLIPBOARD_MIXED_ID_RE.test(text) && /\d{4,}/.test(text) && isUsableId(text)) {
    return { kind: 'uniqueId', uniqueId: text, rawText: text, label: `抖音号 ${text}` };
  }

  return { kind: 'invalid' };
}
