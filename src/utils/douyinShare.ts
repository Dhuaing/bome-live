/**
 * 抖音分享口令 / 短链 / 抖音号前端纯解析工具（无 Taro 依赖，可单测）。
 *
 * 与云函数 cloudfunctions/_shared/douyin-link.js 保持同一套识别规则：
 * - 支持裸抖音号（如 54681081079）
 * - 支持含中文文案的 live.douyin.com/{id} 链接
 * - 支持手机抖音「分享 → 复制链接」产出的 v.douyin.com 短链口令
 */
import { normalizeUniqueId, isValidUniqueId } from './followRecord';

export type ParsedDouyinInput =
  | { kind: 'uniqueId'; uniqueId: string; rawText: string; label: string }
  | { kind: 'shareUrl'; url: string; rawText: string; label: string }
  | { kind: 'invalid' };

const LIVE_URL_RE = /https?:\/\/live\.douyin\.com\/([\w.-]+)/i;
const SHARE_URL_RE =
  /https?:\/\/(?:v\.douyin\.com|webcast\.amemv\.com|www\.iesdouyin\.com|iesdouyin\.com|www\.douyin\.com|m\.douyin\.com)\/[^\s"'<>]+/i;
const DOUYIN_ID_LABEL_RE = /抖音号\s*[:：]\s*([\w.-]{2,64})/;
const TRAILING_PUNCT_RE = /[，。！？、；）】》"'.,!?;:]+$/;
const RESERVED_SLUGS = new Set(['home', 'category', 'search', 'root', 'share', 'user', 'favicon.ico']);
const STRICT_CLIPBOARD_ID_RE = /^(?:\d{6,20}|[a-zA-Z0-9_.-]{6,24})$/;

/**
 * 解析用户在输入框主动提交的任意内容。
 */
export function parseDouyinInput(raw?: string | null): ParsedDouyinInput {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { kind: 'invalid' };

  const liveMatch = LIVE_URL_RE.exec(text);
  if (liveMatch) {
    const id = liveMatch[1].replace(TRAILING_PUNCT_RE, '');
    if (isValidUniqueId(id) && !RESERVED_SLUGS.has(id.toLowerCase())) {
      return { kind: 'uniqueId', uniqueId: id, rawText: text, label: `直播间 · ${id}` };
    }
  }

  const shareMatch = SHARE_URL_RE.exec(text);
  if (shareMatch) {
    const url = shareMatch[0].replace(TRAILING_PUNCT_RE, '').replace(/^http:/i, 'https:');
    return { kind: 'shareUrl', url, rawText: text, label: '抖音分享链接' };
  }

  const labelMatch = DOUYIN_ID_LABEL_RE.exec(text);
  if (labelMatch) {
    const id = labelMatch[1].replace(TRAILING_PUNCT_RE, '');
    if (isValidUniqueId(id)) {
      return { kind: 'uniqueId', uniqueId: id, rawText: text, label: `抖音号 ${id}` };
    }
  }

  const direct = normalizeUniqueId(text);
  if (isValidUniqueId(direct)) {
    return { kind: 'uniqueId', uniqueId: direct, rawText: text, label: `抖音号 ${direct}` };
  }

  return { kind: 'invalid' };
}

/**
 * 剪贴板自动识别（比手动提交更克制，避免把普通英文词误判成抖音号）：
 * 仅命中明确的抖音链接、「抖音号：xxx」文案，或含数字的纯 6~24 位 ID 才提示一键添加。
 */
export function detectClipboardDouyin(raw?: string | null): ParsedDouyinInput {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || text.length > 600) return { kind: 'invalid' };

  if (LIVE_URL_RE.test(text) || SHARE_URL_RE.test(text) || DOUYIN_ID_LABEL_RE.test(text)) {
    return parseDouyinInput(text);
  }

  // 裸剪贴板文本：至少包含 4 位数字且满足抖音号字符集（过滤普通英文句子/单词）
  if (STRICT_CLIPBOARD_ID_RE.test(text) && /\d{4,}/.test(text) && isValidUniqueId(text)) {
    return { kind: 'uniqueId', uniqueId: text, rawText: text, label: `抖音号 ${text}` };
  }

  return { kind: 'invalid' };
}
