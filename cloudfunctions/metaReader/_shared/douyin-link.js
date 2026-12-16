/**
 * 抖音分享口令 / v.douyin.com 短链解析纯逻辑（单一来源，可单测）。
 *
 * 安全红线（SSRF 防护）：
 * 云函数只允许请求抖音官方域名白名单内的 HTTPS 地址；初始链接与重定向
 * 每一跳都必须通过 isAllowedShareUrl 校验，拒绝内网 IP、非标准端口、
 * 带凭证 URL 及任意第三方域名。
 */
const { normalizeUniqueId, isValidUniqueId } = require('./follow-record');

const MAX_INPUT_LEN = 2000;
const MAX_SHARE_URL_LEN = 512;

const ALLOWED_SHARE_HOSTS = new Set([
  'v.douyin.com',
  'live.douyin.com',
  'webcast.amemv.com',
  'www.iesdouyin.com',
  'iesdouyin.com',
  'www.douyin.com',
  'm.douyin.com'
]);

const RESERVED_PATH_SLUGS = new Set([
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

// 仅匹配 ASCII URL 字符，避免抖音分享文案里紧贴链接的中文（如 https://v.douyin.com/abc/打开抖音）被吃进路径导致 404
const LIVE_URL_RE = /https?:\/\/live\.douyin\.com\/([\w.-]+)/i;
const ANY_DOUYIN_URL_RE =
  /https?:\/\/(?:v\.douyin\.com|live\.douyin\.com|webcast\.amemv\.com|www\.iesdouyin\.com|iesdouyin\.com|www\.douyin\.com|m\.douyin\.com)\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/i;
const DOUYIN_ID_LABEL_RE = /抖音号\s*[:：]\s*([\w.-]{2,64})/;
const TRAILING_PUNCT_RE = /[，。！？、；）】》"'.,!?;:)\]]+$/;

/**
 * 校验并规整允许云函数访问的抖音分享链接（仅允许白名单域名 + HTTPS + 长度上限）。
 * 不合规一律返回空串。
 */
function isAllowedShareUrl(rawUrl) {
  const cleaned = String(rawUrl == null ? '' : rawUrl)
    .trim()
    .replace(TRAILING_PUNCT_RE, '');
  if (!cleaned || cleaned.length > MAX_SHARE_URL_LEN) return '';
  let u;
  try {
    u = new URL(cleaned);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (u.username || u.password || u.port) return '';
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_SHARE_HOSTS.has(host)) return '';
  u.protocol = 'https:';
  return u.toString();
}

/**
 * 解析用户输入（支持：裸抖音号、带前后中文的 live.douyin.com 链接、
 * 「抖音号：xxx」文案、以及 v.douyin.com 等官方分享短链）。
 */
function parseShareInput(raw) {
  const text = String(raw == null ? '' : raw).trim().slice(0, MAX_INPUT_LEN);
  if (!text) return { kind: 'invalid' };

  // 1) 文本中直接包含 live.douyin.com/{id}：无需走短链跳转
  const liveMatch = LIVE_URL_RE.exec(text);
  if (liveMatch) {
    const id = liveMatch[1].replace(TRAILING_PUNCT_RE, '');
    if (isUsableId(id)) {
      return { kind: 'uniqueId', uniqueId: id };
    }
  }

  // 2) 文本中包含抖音官方分享短链（v.douyin.com / webcast.amemv.com / iesdouyin.com 等）
  const urlMatch = ANY_DOUYIN_URL_RE.exec(text);
  if (urlMatch) {
    const safeUrl = isAllowedShareUrl(urlMatch[0]);
    if (safeUrl) {
      return { kind: 'shareUrl', url: safeUrl };
    }
  }

  // 3) 文本中包含「抖音号：xxx」
  const labelMatch = DOUYIN_ID_LABEL_RE.exec(text);
  if (labelMatch) {
    const id = labelMatch[1].replace(TRAILING_PUNCT_RE, '');
    if (isUsableId(id)) {
      return { kind: 'uniqueId', uniqueId: id };
    }
  }

  // 4) 回退标准裸抖音号 / live.douyin.com 前缀剥离
  const direct = normalizeUniqueId(text);
  if (isUsableId(direct)) {
    return { kind: 'uniqueId', uniqueId: direct };
  }

  return { kind: 'invalid' };
}

function isUsableId(candidate) {
  const id = String(candidate == null ? '' : candidate).trim();
  if (!isValidUniqueId(id)) return false;
  if (id === '0' || RESERVED_PATH_SLUGS.has(id.toLowerCase())) return false;
  return true;
}

/**
 * 从短链重定向终点 URL 与 HTML 源码中提取可供 live.douyin.com/{id} 查询的 ID。
 * HTML 内可能先出现空的 Redux 初始占位（如 "web_rid":"0" / "unique_id":"null"），
 * 必须全局扫描跳过无效占位，避免遮蔽后方的真实数据。
 */
function extractIdFromResolvedTarget(finalUrl, html) {
  // 1) 终点 URL 路径或查询参数
  if (finalUrl) {
    try {
      const u = new URL(finalUrl);
      const host = u.hostname.toLowerCase();
      if (host === 'live.douyin.com') {
        const seg = u.pathname.replace(/^\/+/, '').split('/')[0] || '';
        if (isUsableId(seg)) return seg;
      }
      for (const param of ['web_rid', 'unique_id']) {
        const val = u.searchParams.get(param);
        if (isUsableId(val)) return val.trim();
      }
    } catch {
      // ignore malformed URL
    }
  }

  // 2) 终点 HTML 内嵌 JSON（兼容普通 JSON 与 SSR 转义 JSON，全局遍历跳过占位值）
  const body = String(html == null ? '' : html);
  if (body) {
    const patterns = [
      /\\?"web_rid\\?"\s*:\s*\\?"([\w.-]+)\\?"/g,
      /\\?"unique_id\\?"\s*:\s*\\?"([\w.-]+)\\?"/g,
      /\\?"display_id\\?"\s*:\s*\\?"([\w.-]+)\\?"/g
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(body)) !== null) {
        if (isUsableId(m[1])) return m[1];
      }
    }
  }

  return '';
}

module.exports = {
  MAX_INPUT_LEN,
  MAX_SHARE_URL_LEN,
  ALLOWED_SHARE_HOSTS,
  isAllowedShareUrl,
  parseShareInput,
  extractIdFromResolvedTarget
};
