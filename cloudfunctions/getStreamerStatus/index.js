// 抖音直播状态查询云函数（SSR 方案，无需签名）
// 原理：直播间页面 live.douyin.com/{抖音号} 的 HTML 内由服务端注水了 roomInfo，
//      其中 room.status: 2=直播中, 4=未开播
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const https = require('https')
const zlib = require('zlib')

// 主播 ID -> 抖音号(unique_id) 映射；抖音号即直播间地址 live.douyin.com/{unique_id}
const STREAMER_MAP = {
  '1': { uniqueId: '54681081079', name: '冻腰（三角洲行动）' }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'

const REDIRECT_CODES = [301, 302, 303, 307, 308]

/** 默认请求头 */
function buildHeaders(extra) {
  return {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Referer': 'https://live.douyin.com/',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'same-origin',
    'Upgrade-Insecure-Requests': '1',
    ...extra
  }
}

/** 按 content-encoding 解压响应流 */
function decompress(res) {
  const encoding = res.headers['content-encoding']
  if (encoding === 'gzip') return res.pipe(zlib.createGunzip())
  if (encoding === 'br') return res.pipe(zlib.createBrotliDecompress())
  if (encoding === 'deflate') return res.pipe(zlib.createInflate())
  return res
}

/** 响应体大小上限：抖音页面正常几百 KB，超限一律视为异常响应（防 OOM） */
const MAX_BODY_BYTES = 8 * 1024 * 1024

/** 重定向次数上限：正常 1-2 跳，超限视为异常（防重定向环烧调用时长） */
const MAX_REDIRECTS = 5

/** 把响应流读完，resolve 出 { statusCode, body, headers, setCookies } */
function readResponse(res) {
  return new Promise((resolve, reject) => {
    const stream = decompress(res)
    let data = ''
    let bytes = 0
    let aborted = false
    stream.on('data', (chunk) => {
      if (aborted) return
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        aborted = true
        stream.destroy()
        reject(new Error(`响应体超过 ${MAX_BODY_BYTES} 字节上限，视为异常响应`))
        return
      }
      data += chunk
    })
    stream.on('end', () => {
      if (!aborted) {
        resolve({
          statusCode: res.statusCode,
          body: data,
          headers: res.headers,
          setCookies: res.headers['set-cookie'] || []
        })
      }
    })
    stream.on('error', (e) => {
      if (!aborted) reject(e)
    })
  })
}

/** 重定向时合并 cookie 并递归请求（带次数上限、白名单域名校验与跨域防 Cookie 泄漏） */
function followRedirect(url, options, res, headers) {
  // 立即排空 302 响应流释放底层 socket，避免连接占用直至超时
  res.resume()
  const count = (options._redirectCount || 0) + 1
  if (count > MAX_REDIRECTS) {
    return Promise.reject(new Error(`重定向超过 ${MAX_REDIRECTS} 次，视为异常`))
  }
  const location = res.headers.location
  let redirectUrl = ''
  try {
    redirectUrl = new URL(location, url).toString()
  } catch {
    return Promise.reject(new Error('重定向目标地址格式非法'))
  }
  const safeUrl = isAllowedShareUrl(redirectUrl)
  if (!safeUrl) {
    return Promise.reject(new Error('重定向目标不在抖音官方域名白名单内，已拒绝'))
  }
  const sameHost = new URL(url).hostname.toLowerCase() === new URL(safeUrl).hostname.toLowerCase()
  const newCookies = (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ')
  const existing = sameHost ? (headers['Cookie'] || '') : ''
  const nextHeaders = { ...headers }
  const mergedCookie = [existing, newCookies].filter(Boolean).join('; ')
  if (mergedCookie) nextHeaders['Cookie'] = mergedCookie
  else delete nextHeaders['Cookie']
  return httpRequest(safeUrl, { ...options, _redirectCount: count, headers: nextHeaders })
}

/** 是否应当跟随重定向 */
function shouldFollow(res, options) {
  return REDIRECT_CODES.includes(res.statusCode) && res.headers.location && options.followRedirects !== 0
}

/**
 * HTTPS 请求（自动解压 gzip/deflate/br、跟随重定向并合并 cookie）
 */
function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url)
    const headers = buildHeaders(options.headers)

    const req = https.request(
      {
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method: options.method || 'GET',
        headers
      },
      (res) => {
        if (shouldFollow(res, options)) {
          return resolve(followRedirect(url, options, res, headers))
        }
        // 显式关闭自动重定向时遇到 3xx，直接排空流返回 header/location，不白拉重定向响应体
        if (options.followRedirects === 0 && REDIRECT_CODES.includes(res.statusCode) && res.headers.location) {
          res.resume()
          return resolve({
            statusCode: res.statusCode,
            body: '',
            headers: res.headers,
            setCookies: res.headers['set-cookie'] || []
          })
        }
        readResponse(res).then(resolve, reject)
      }
    )

    req.on('error', reject)
    req.setTimeout(options.timeout || 12000, () => {
      req.destroy()
      reject(new Error('请求超时'))
    })
    req.end()
  })
}

function mergeCookies(setCookies) {
  return (setCookies || []).map(c => c.split(';')[0]).join('; ')
}

/**
 * 从 SSR HTML 中提取注水的转义 JSON 对象。
 * html 中的房间数据形如：\"roomInfo\":{\"room\":{\"id_str\":\"...\" ... }}（JS 字符串里的转义 JSON）
 * 通过括号配平截取对象，再做双重 JSON.parse 还原转义。
 */
function extractEscapedObject(html, marker) {
  const start = html.indexOf(marker)
  if (start === -1) return null
  const braceStart = html.indexOf('{', start)
  if (braceStart === -1) return null

  let depth = 0
  let inString = false
  let escaped = false
  for (let i = braceStart; i < html.length; i++) {
    const ch = html[i]
    if (escaped) { escaped = false; continue }
    if (ch === '\\') { escaped = true; continue }
    if (ch === '"') inString = !inString
    if (inString) continue
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        const raw = html.substring(braceStart, i + 1)
        try {
          // 第一步：把转义的 JS 字符串内容还原为纯 JSON 文本；第二步：解析为对象
          const jsonText = JSON.parse('"' + raw + '"')
          return JSON.parse(jsonText)
        } catch (e) {
          // 兜底：手工反转义。
          // 顺序必须先 `\\\\` 后 `\\"`：反着来，`\\\"`（目标文本「反斜杠+引号」）
          // 里的 `\\"` 会先被当成引号终结符吃掉，兜底分支几乎必失败
          const text = raw
            .replace(/\\\\/g, '\\')
            .replace(/\\"/g, '"')
            .replace(/\\\//g, '/')
            .replace(/\\u0026/g, '&')
            .replace(/\\u003c/g, '<')
            .replace(/\\u003e/g, '>')
          try { return JSON.parse(text) } catch (e2) { return null }
        }
      }
    }
  }
  return null
}

/**
 * 查询单个抖音号的直播状态
 */
async function queryByUniqueId(uniqueId) {
  // 1. 访问首页获取 ttwid 等基础 cookie
  let cookie = ''
  try {
    const home = await httpRequest('https://live.douyin.com/')
    cookie = mergeCookies(home.setCookies)
  } catch (e) {
    console.warn('[dy] 获取首页 cookie 失败（继续尝试）:', e.message)
  }

  // 2. 拉取直播间 SSR 页面
  const pageUrl = `https://live.douyin.com/${uniqueId}`
  const res = await httpRequest(pageUrl, { headers: { Cookie: cookie } })
  if (res.statusCode !== 200 || res.body.length < 10000) {
    throw new Error(`直播间页面异常: HTTP ${res.statusCode}, ${res.body.length} bytes`)
  }

  // 3. 提取注水的 roomInfo（页面中有两处 roomInfo，第一处是空的 Redux 初始状态，
  //    带 room.id_str 的才是真实数据）
  const roomInfo = extractEscapedObject(res.body, '\\"roomInfo\\":{\\"room\\":{\\"id_str\\"')
  if (!roomInfo || !roomInfo.room) {
    throw new Error('未解析到房间数据（主播可能不存在或页面结构变更）')
  }

  const room = roomInfo.room
  const anchor = roomInfo.anchor || {}
  // 未知状态码必须抛错（不能静默当离线，否则抖音改版 = 全站静默失效）
  const liveStatus = classifyRoomStatus(room)
  const isLiving = liveStatus === 'living'

  const avatar = anchor.avatar_thumb && anchor.avatar_thumb.url_list
    ? anchor.avatar_thumb.url_list[0]
    : ''
  const cover = room.cover && room.cover.url_list ? room.cover.url_list[0] : ''
  const viewerCount = parseInt(room.user_count_str, 10) || 0
  const likeCount = parseInt(room.like_count, 10) || 0
  const startTime = room.create_time ? room.create_time * 1000 : (isLiving ? Date.now() : 0)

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
  }
}

// 兼容多种调用入口：微信云函数直接传参、HTTP 网关（event.body / queryStringParameters）
const { parseParams } = require('./_shared/parseParams')
// room.status 归一规则（未知状态码抛错，见 _shared/douyin.js）
const { classifyRoomStatus } = require('./_shared/douyin')
// 进程内限流（纯逻辑，见 _shared/rate-limit.js）
const { createRateLimiter } = require('./_shared/rate-limit')
// 结果缓存 + 单飞（纯逻辑，见 _shared/result-cache.js）
const { createResultCache } = require('./_shared/result-cache')
// 抖音号格式校验（与 toggleFollow 同一套规则）
const { normalizeUniqueId, isValidUniqueId } = require('./_shared/follow-record')
// 抖音分享口令 / 短链解析（带域名白名单防 SSRF）
const { isAllowedShareUrl, parseShareInput, extractIdFromResolvedTarget } = require('./_shared/douyin-link')

/** 短链解析缓存（短链 -> uniqueId），避免重复粘贴同一条口令反复回源 */
const shareUrlCache = createResultCache({ ttlMs: 10 * 60 * 1000, maxEntries: 200 })

/**
 * 跟随抖音官方短链跳转（严格校验每一跳域名白名单，防 SSRF），提取主播唯一标识。
 */
async function resolveShareUrlToUniqueId(rawUrl) {
  let currentUrl = isAllowedShareUrl(rawUrl)
  if (!currentUrl) {
    throw new Error('仅支持抖音官方直播间或分享链接')
  }

  let cookie = ''
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // 跳转终点已经落到 live.douyin.com/{id} 时无需再拉 HTML
    const fromUrlOnly = extractIdFromResolvedTarget(currentUrl, '')
    if (fromUrlOnly) return fromUrlOnly

    const res = await httpRequest(currentUrl, {
      followRedirects: 0,
      timeout: 8000,
      headers: {
        'User-Agent': MOBILE_UA,
        'Referer': 'https://www.douyin.com/',
        ...(cookie ? { Cookie: cookie } : {})
      }
    })

    const nextCookie = mergeCookies(res.setCookies)
    if (nextCookie) cookie = cookie ? `${cookie}; ${nextCookie}` : nextCookie

    if (REDIRECT_CODES.includes(res.statusCode) && res.headers.location) {
      const loc = res.headers.location
      let resolved = ''
      try {
        resolved = new URL(loc, currentUrl).toString()
      } catch {
        throw new Error('分享链接重定向地址异常，请直接输入抖音号')
      }
      const safeNext = isAllowedShareUrl(resolved)
      if (!safeNext) {
        throw new Error('分享链接跳转到非抖音域名，已拒绝解析')
      }
      // 跨域跳转不沿用上一域名 Cookie，避免多余头信息与潜在串域
      if (new URL(currentUrl).hostname.toLowerCase() !== new URL(safeNext).hostname.toLowerCase()) {
        cookie = ''
      }
      currentUrl = safeNext
      continue
    }

    const extracted = extractIdFromResolvedTarget(currentUrl, res.body)
    if (extracted) return extracted
    break
  }

  throw new Error('未能从该分享链接识别主播，请直接输入抖音号或直播间地址')
}

/**
 * 防刷：单用户 240/min、单实例 600/min。
 * 正常重度用户（50 关注 × 3 个 tab 页 + 下拉刷新）峰值约 200/min，留了余量；
 * 服务端调用（watchLive 巡检）没有 OPENID，限流器自动放行。
 */
const rateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  perUserMax: 240,
  perInstanceMax: 600
})

/**
 * 结果缓存：同一 uniqueId 在 TTL 内复用上次抓取结果。
 *
 * 为什么需要：
 * 每次查询要抓 2 个页面（首页拿 cookie + 直播间页），而前端有多个页面
 * 会查同一个主播。没有缓存时请求量会成倍放大，很容易触发抖音风控。
 *
 * TTL 必须大于前端轮询间隔（首页 60s）：旧值 25s 会让每一轮轮询都
 * 恰好错过缓存、各自回源。巡检侧（watchLive）传 fresh=true 强制拿最新
 * 状态，并顺手把缓存刷新，用户侧多数请求直接吃缓存。
 *
 * 并发去重见 _shared/result-cache.js：同实例内过期瞬间只回源一次。
 * 冷启动/跨实例仍是进程内缓存，实例数就是并发回源的上限。
 */
const resultCache = createResultCache({ ttlMs: 90 * 1000, maxEntries: 200 })

exports.main = async (event) => {
  try {
    // 限流放在参数校验之前：恶意枚举 uniqueId 的无效请求也要被计数
    const { OPENID } = cloud.getWXContext()
    const verdict = rateLimiter.check(OPENID)
    if (verdict.limited) {
      const retrySec = Math.max(1, Math.ceil((verdict.retryAfterMs || 0) / 1000))
      console.warn(
        `[dy] 限流 scope=${verdict.scope} user=${OPENID ? OPENID.slice(0, 6) + '…' : '(server)'} retry=${retrySec}s`
      )
      return { code: -1, message: `请求过于频繁，请 ${retrySec} 秒后再试`, data: null }
    }

    const { streamerId, uniqueId: inputUniqueId, shareText } = parseParams(event, [
      'streamerId',
      'uniqueId',
      'shareText'
    ])

    // 支持直接传入抖音号、直播间链接或抖音分享口令/短链；否则按内置映射表查询
    let uniqueId = ''
    let fallbackName = ''
    const rawTarget = shareText || inputUniqueId
    if (rawTarget) {
      const parsed = parseShareInput(rawTarget)
      if (parsed.kind === 'uniqueId') {
        uniqueId = parsed.uniqueId
      } else if (parsed.kind === 'shareUrl') {
        const resolved = await shareUrlCache.load(parsed.url, () => resolveShareUrlToUniqueId(parsed.url))
        uniqueId = resolved.value
      } else {
        return { code: -1, message: '请输入有效的抖音号或抖音分享链接', data: null }
      }
    } else {
      if (!streamerId) return { code: -1, message: '缺少 streamerId 或 uniqueId', data: null }
      const conf = STREAMER_MAP[streamerId]
      if (!conf) {
        // 未知 streamerId 按业务错误返回：伪造 status:'offline' + code:0 会让
        // 调用方把「查无此人」当「真实未开播」，违反「失败不伪造数据」原则
        return { code: -1, message: `未知的 streamerId: ${streamerId}`, data: null }
      }
      uniqueId = conf.uniqueId
      fallbackName = conf.name
    }

    // 二次兜底校验，确保进入回源抓取前一定合法
    uniqueId = normalizeUniqueId(uniqueId)
    if (!isValidUniqueId(uniqueId)) {
      return { code: -1, message: '抖音号不合法', data: null }
    }

    // 巡检调用（无 OPENID）可以要求最新状态；用户调用不允许 fresh，
    // 否则等于给了一个绕过缓存的开关。
    const forceFresh = !OPENID && !!(event && event.fresh === true)
    const loaded = await resultCache.load(uniqueId, () => queryByUniqueId(uniqueId), {
      fresh: forceFresh
    })
    const info = loaded.value

    return {
      code: 0,
      message: 'success',
      data: {
        streamerId: streamerId || info.uniqueId,
        uniqueId: info.uniqueId,
        nickname: info.nickname || fallbackName,
        avatar: info.avatar,
        secUid: info.secUid,
        roomId: info.roomId,
        anchorId: info.anchorId,
        webRid: info.webRid,
        status: info.status,
        roomStatus: info.roomStatus,
        roomTitle: info.roomTitle || info.nickname || fallbackName,
        viewerCount: info.viewerCount,
        likeCount: info.likeCount,
        roomCover: info.roomCover,
        roomUrl: info.roomUrl,
        liveStartTime: info.liveStartTime,
        source: loaded.hit ? 'ssr-cache' : loaded.coalesced ? 'ssr-coalesced' : 'ssr'
      }
    }
  } catch (err) {
    console.error('[dy] getStreamerStatus error:', err)
    return { code: -1, message: err.message || '查询直播状态失败', data: null }
  }
}
