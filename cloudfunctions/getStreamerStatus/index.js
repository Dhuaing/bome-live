// 抖音直播状态查询云函数（SSR 方案，无需签名）
// 原理：直播间页面 live.douyin.com/{抖音号} 的 HTML 内由服务端注水了 roomInfo，
//      其中 room.status: 2=直播中, 4=未开播
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

// 主播 ID -> 抖音号(unique_id) 映射；抖音号即直播间地址 live.douyin.com/{unique_id}
const STREAMER_MAP = {
  '1': { uniqueId: '54681081079', name: '冻腰（三角洲行动）' }
}

// 兼容多种调用入口：微信云函数直接传参、HTTP 网关（event.body / queryStringParameters）
const { parseParams } = require('./_shared/parseParams')
// 进程内限流（纯逻辑，见 _shared/rate-limit.js）
const { createRateLimiter } = require('./_shared/rate-limit')
// 结果缓存 + 单飞（纯逻辑，见 _shared/result-cache.js）
const { createResultCache } = require('./_shared/result-cache')
// 抖音号格式校验（与 toggleFollow 同一套规则）
const { normalizeUniqueId, isValidUniqueId } = require('./_shared/follow-record')
// 抖音分享口令 / 短链解析（带域名白名单防 SSRF）
const { isAllowedShareUrl, parseShareInput, extractIdFromResolvedTarget } = require('./_shared/douyin-link')
// 抖音直播间 SSR 抓取（与 watchLive 共享，含 30min 首页 Cookie 单飞缓存）
const {
  MOBILE_UA,
  REDIRECT_CODES,
  MAX_REDIRECTS,
  httpRequest,
  mergeCookies,
  queryByUniqueId
} = require('./_shared/douyin-ssr')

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
 * TTL 大于前端轮询间隔（首页 60s），并发去重见 _shared/result-cache.js。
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

    // 巡检调用（无 OPENID）可以要求最新状态；用户调用不允许 fresh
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
