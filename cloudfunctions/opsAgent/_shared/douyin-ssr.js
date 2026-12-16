/**
 * 抖音直播间 SSR 状态抓取共享模块（getStreamerStatus 与 watchLive 共用）。
 *
 * 相比旧架构（watchLive 逐主播调 cloud.callFunction('getStreamerStatus')）：
 * 1. 消除每轮 N 次跨函数 RPC 延迟与调用量开销；
 * 2. 进程内单飞缓存首页 ttwid Cookie（TTL 30 分钟），4 路并发只抓一次首页；
 * 3. 若使用缓存 Cookie 遇到异常响应/解析失败，自动清缓存重试一次防粘滞；
 * 4. 所有重定向严格校验抖音官方域名白名单（防 SSRF）、跨域不带 Cookie、3xx 立刻排空流。
 */
const https = require('https');
const zlib = require('zlib');
const { classifyRoomStatus } = require('./douyin');
const { isAllowedShareUrl } = require('./douyin-link');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

const REDIRECT_CODES = [301, 302, 303, 307, 308];

/** 响应体大小上限：抖音页面正常几百 KB，超限一律视为异常响应（防 OOM） */
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** 重定向次数上限：正常 1-2 跳，超限视为异常（防重定向环烧调用时长） */
const MAX_REDIRECTS = 5;
/** 首页基础 Cookie（ttwid 等）进程内缓存时长 */
const COOKIE_TTL_MS = 30 * 60 * 1000;

let cachedCookie = '';
let cookieExpireAt = 0;
let cookieInFlight = null;

function clearCookieCache(expectedCookie) {
  if (expectedCookie !== undefined && cachedCookie !== expectedCookie) {
    return false;
  }
  cachedCookie = '';
  cookieExpireAt = 0;
  return true;
}

/** 默认请求头 */
function buildHeaders(extra) {
  return {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    Referer: 'https://live.douyin.com/',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'same-origin',
    'Upgrade-Insecure-Requests': '1',
    ...extra
  };
}

/** 按 content-encoding 解压响应流 */
function decompress(res) {
  const encoding = res.headers['content-encoding'];
  if (encoding === 'gzip') return res.pipe(zlib.createGunzip());
  if (encoding === 'br') return res.pipe(zlib.createBrotliDecompress());
  if (encoding === 'deflate') return res.pipe(zlib.createInflate());
  return res;
}

/** 把响应流读完，resolve 出 { statusCode, body, headers, setCookies } */
function readResponse(res) {
  return new Promise((resolve, reject) => {
    const stream = decompress(res);
    let data = '';
    let bytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        if (stream !== res && typeof stream.destroy === 'function') stream.destroy();
      } catch {
        // ignore destroy error
      }
      try {
        if (typeof res.destroy === 'function') res.destroy();
      } catch {
        // ignore destroy error
      }
      reject(err);
    };

    // res.pipe(gunzip) 不会把 res 的 error 转发给下游；必须监听源 res 防止断连触发未捕获异常崩进程
    if (stream !== res) {
      res.on('error', fail);
    }

    stream.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        fail(new Error(`响应体超过 ${MAX_BODY_BYTES} 字节上限，视为异常响应`));
        return;
      }
      data += chunk;
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({
        statusCode: res.statusCode,
        body: data,
        headers: res.headers,
        setCookies: res.headers['set-cookie'] || []
      });
    });
    stream.on('error', fail);
  });
}

function mergeCookies(setCookies) {
  return (setCookies || []).map((c) => c.split(';')[0]).join('; ');
}

/** 是否应当跟随重定向 */
function shouldFollow(res, options) {
  return REDIRECT_CODES.includes(res.statusCode) && res.headers.location && options.followRedirects !== 0;
}

/** 重定向时合并 cookie 并递归请求（带次数上限、白名单域名校验与跨域防 Cookie 泄漏） */
function followRedirect(url, options, res, headers) {
  res.resume();
  const count = (options._redirectCount || 0) + 1;
  if (count > MAX_REDIRECTS) {
    return Promise.reject(new Error(`重定向超过 ${MAX_REDIRECTS} 次，视为异常`));
  }
  const location = res.headers.location;
  let redirectUrl = '';
  try {
    redirectUrl = new URL(location, url).toString();
  } catch {
    return Promise.reject(new Error('重定向目标地址格式非法'));
  }
  const safeUrl = isAllowedShareUrl(redirectUrl);
  if (!safeUrl) {
    return Promise.reject(new Error('重定向目标不在抖音官方域名白名单内，已拒绝'));
  }
  const sameHost = new URL(url).hostname.toLowerCase() === new URL(safeUrl).hostname.toLowerCase();
  const newCookies = mergeCookies(res.headers['set-cookie']);
  const existing = sameHost ? headers.Cookie || '' : '';
  const nextHeaders = { ...headers };
  const mergedCookie = [existing, newCookies].filter(Boolean).join('; ');
  if (mergedCookie) nextHeaders.Cookie = mergedCookie;
  else delete nextHeaders.Cookie;
  return httpRequest(safeUrl, { ...options, _redirectCount: count, headers: nextHeaders });
}

/**
 * HTTPS 请求（自动解压 gzip/deflate/br、跟随重定向并合并 cookie）
 */
function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const headers = buildHeaders(options.headers);

    const req = https.request(
      {
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method: options.method || 'GET',
        headers
      },
      (res) => {
        if (shouldFollow(res, options)) {
          return resolve(followRedirect(url, options, res, headers));
        }
        if (options.followRedirects === 0 && REDIRECT_CODES.includes(res.statusCode) && res.headers.location) {
          res.resume();
          return resolve({
            statusCode: res.statusCode,
            body: '',
            headers: res.headers,
            setCookies: res.headers['set-cookie'] || []
          });
        }
        readResponse(res).then(resolve, reject);
      }
    );

    req.on('error', reject);
    req.setTimeout(options.timeout || 12000, () => {
      req.destroy();
      reject(new Error('请求超时'));
    });
    req.end();
  });
}

/**
 * 获取抖音直播首页基础 Cookie（单飞并发去重 + 30 分钟缓存）。
 */
async function getHomeCookie(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedCookie && now < cookieExpireAt) {
    return { cookie: cachedCookie, fromCache: true };
  }
  // 无论是否 forceRefresh，只要已有在途刷新请求就单飞复用，防 4 路并发同时失败引发首页请求惊群
  if (cookieInFlight) {
    const c = await cookieInFlight;
    return { cookie: c, fromCache: false };
  }

  const loader = (async () => {
    try {
      const home = await httpRequest('https://live.douyin.com/', { timeout: 8000 });
      const fresh = mergeCookies(home.setCookies);
      if (fresh) {
        cachedCookie = fresh;
        cookieExpireAt = Date.now() + COOKIE_TTL_MS;
      }
      return fresh;
    } catch (e) {
      console.warn('[dy] 获取首页 cookie 失败（继续尝试）:', e.message);
      return '';
    } finally {
      if (cookieInFlight === loader) cookieInFlight = null;
    }
  })();

  cookieInFlight = loader;
  const cookie = await loader;
  return { cookie, fromCache: false };
}

/**
 * 从 SSR HTML 中提取注水的转义 JSON 对象。
 */
function extractEscapedObject(html, marker) {
  const start = html.indexOf(marker);
  if (start === -1) return null;
  const braceStart = html.indexOf('{', start);
  if (braceStart === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = braceStart; i < html.length; i++) {
    const ch = html[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') inString = !inString;
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const raw = html.substring(braceStart, i + 1);
        try {
          const jsonText = JSON.parse('"' + raw + '"');
          return JSON.parse(jsonText);
        } catch {
          const text = raw
            .replace(/\\\\/g, '\\')
            .replace(/\\"/g, '"')
            .replace(/\\\//g, '/')
            .replace(/\\u0026/g, '&')
            .replace(/\\u003c/g, '<')
            .replace(/\\u003e/g, '>');
          try {
            return JSON.parse(text);
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

async function fetchAndParseRoom(uniqueId, cookie) {
  const pageUrl = `https://live.douyin.com/${uniqueId}`;
  const res = await httpRequest(pageUrl, {
    timeout: 10000,
    headers: cookie ? { Cookie: cookie } : {}
  });
  if (res.statusCode !== 200 || res.body.length < 10000) {
    throw new Error(`直播间页面异常: HTTP ${res.statusCode}, ${res.body.length} bytes`);
  }

  const roomInfo = extractEscapedObject(res.body, '\\"roomInfo\\":{\\"room\\":{\\"id_str\\"');
  if (!roomInfo || !roomInfo.room) {
    throw new Error('未解析到房间数据（主播可能不存在或页面结构变更）');
  }

  const room = roomInfo.room;
  const anchor = roomInfo.anchor || {};
  const liveStatus = classifyRoomStatus(room);
  const isLiving = liveStatus === 'living';

  const avatar =
    anchor.avatar_thumb && anchor.avatar_thumb.url_list ? anchor.avatar_thumb.url_list[0] : '';
  const cover = room.cover && room.cover.url_list ? room.cover.url_list[0] : '';
  const viewerCount = parseInt(room.user_count_str, 10) || 0;
  const likeCount = parseInt(room.like_count, 10) || 0;
  const startTime = room.create_time ? room.create_time * 1000 : isLiving ? Date.now() : 0;

  return {
    uniqueId,
    webRid: roomInfo.web_rid || uniqueId,
    roomId: room.id_str || '',
    anchorId: anchor.id_str || '',
    secUid: anchor.sec_uid || '',
    nickname: anchor.nickname || '',
    avatar,
    status: liveStatus,
    roomStatus: Number(room.status),
    roomTitle: room.title || '',
    viewerCount,
    likeCount,
    roomCover: cover,
    roomUrl: pageUrl,
    liveStartTime: startTime
  };
}

/**
 * 查询单个抖音号的直播状态（优先复用缓存 Cookie，异常时清缓存重拉一次）。
 */
async function queryByUniqueId(uniqueId) {
  const { cookie, fromCache } = await getHomeCookie(false);
  try {
    return await fetchAndParseRoom(uniqueId, cookie);
  } catch (err) {
    if (!fromCache) throw err;
    // CAS 清缓存：只清掉自己刚才用过的那份旧 Cookie，不误抹兄弟协程刚刚刷新好的新 Cookie
    clearCookieCache(cookie);
    const fresh = await getHomeCookie(true);
    return fetchAndParseRoom(uniqueId, fresh.cookie);
  }
}

module.exports = {
  UA,
  MOBILE_UA,
  REDIRECT_CODES,
  MAX_REDIRECTS,
  httpRequest,
  mergeCookies,
  extractEscapedObject,
  queryByUniqueId,
  clearCookieCache
};
