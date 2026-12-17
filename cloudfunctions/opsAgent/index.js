// 7×24 云端自愈运维 Agent 云函数（参考 DeepSeek Harness `dsh` 插件化 + Router-Worker 架构）
//
// 环境变量配置（全部可选；未配 API Key 时自动降级为确定性规则自愈，零报错开箱即用）：
//   OPS_AGENT_BASE_URL      OpenAI 兼容接口地址（默认 https://api.deepseek.com/v1）
//   OPS_AGENT_API_KEY       大模型 API Key（配置后激活 ReAct 工具推理）
//   OPS_AGENT_MODEL         模型名（默认 deepseek-chat）
//   OPS_AGENT_GITHUB_TOKEN  GitHub Personal Access Token（仅 issues:write 权限，高危故障自动提 Issue）
//   OPS_AGENT_GITHUB_REPO   目标仓库（默认 Dhuaing/bome-live）
//   OPS_AGENT_WEBHOOK_URL   可选告警 Webhook（企业微信 / 钉钉 / 飞书文本消息格式）
//   ADMIN_OPENIDS           允许手动调用的管理员 openid 白名单（逗号分隔）；服务端调用默认放行
const cloud = require('wx-server-sdk')
const https = require('https')
const net = require('net')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const STATE_COLLECTION = 'watchState'
const OPS_AGENT_DOC = 'meta__ops_agent'
const INCIDENTS_DOC = 'meta__incidents'
// 60s SCF 硬超时下留足 22s 余量给落库、解锁与可选 Webhook（避免硬杀丢写）
const AGENT_BUDGET_MS = 38 * 1000
const IN_FLIGHT_LOCK_MS = 60 * 1000
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024
const VALID_GITHUB_REPO = /^[\w.-]+\/[\w.-]+$/
const VALID_STREAM_FAIL_TYPE = /^stream-fail:[\w.-]+$/

const { readDocOrNull } = require('./_shared/state-doc')
const { summarizeHealth } = require('./_shared/watchdog')
const { isValidUniqueId } = require('./_shared/follow-record')
const { queryByUniqueId } = require('./_shared/douyin-ssr')
const { withTimeout } = require('./_shared/concurrency')
const {
  toSingleLine,
  normalizeFingerprint,
  isSevereEnoughForIssue,
  sanitizeSnapshotForPrompt,
  routeEvent,
  canOpenGithubIssue,
  createOpsHarness,
  runAgentLoop,
  mergeAgentHistory
} = require('./_shared/ops-agent-core')

/** 脱敏错误信息中的密钥/令牌（防上游报错回显泄漏进 meta__ops_agent） */
function redactSecrets(text) {
  return toSingleLine(
    String(text == null ? '' : text)
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:sk|ghp|gho|ghu|ghs|ghr|github_pat)[_-][A-Za-z0-9._-]{8,}\b/gi, '[REDACTED_TOKEN]'),
    200
  )
}

/** 拦截私网 / 回环 / 链路本地主机，防出站 SSRF */
function isPrivateHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  const ipVer = net.isIP(host)
  if (ipVer === 4) {
    const parts = host.split('.').map(Number)
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true
    if (parts[0] === 169 && parts[1] === 254) return true
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
    if (parts[0] === 192 && parts[1] === 168) return true
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true
    return false
  }
  if (ipVer === 6) {
    if (host === '::1' || host === '::') return true
    if (host.startsWith('fc') || host.startsWith('fd') || /^fe[89ab]/.test(host)) return true
    // Node URL 会把 ::ffff:127.0.0.1 归一成十六进制 ::ffff:7f00:1，直接拦截全部 IPv4-mapped IPv6
    if (host.startsWith('::ffff:')) return true
    return false
  }
  return false
}

/** 管理员白名单（服务端调用 OPENID 为空时放行，拒绝普通小程序用户消耗 Token） */
function isAuthorizedCaller() {
  const { OPENID } = cloud.getWXContext()
  if (!OPENID) return { ok: true, caller: 'server' }
  const raw = (process.env.ADMIN_OPENIDS || '').trim()
  if (!raw) {
    return { ok: false, reason: '未配置 ADMIN_OPENIDS，禁止客户端直接触发 opsAgent' }
  }
  const admins = raw.split(',').map((s) => s.trim()).filter(Boolean)
  if (!admins.includes(OPENID)) {
    return { ok: false, reason: '无权限触发 opsAgent' }
  }
  return { ok: true, caller: `admin:${OPENID.slice(0, 6)}…` }
}

/**
 * 轻量 HTTPS JSON POST（Node 内置 https，零三方依赖）：
 * - Buffer.concat 整体 UTF-8 解码（防中文跨包拆字节乱码）
 * - 硬墙钟超时 + 空闲超时双保险（防慢速滴答响应拖死 60s SCF）
 * - 响应体上限 2MB + 拒绝凭据内嵌 URL 与私网地址
 */
function httpsJsonPost(urlStr, payload, headers = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let urlObj
    try {
      urlObj = new URL(urlStr)
    } catch {
      return reject(new Error('非法的 HTTPS URL'))
    }
    if (urlObj.protocol !== 'https:') {
      return reject(new Error('仅允许 HTTPS 出站请求'))
    }
    if (urlObj.username || urlObj.password) {
      return reject(new Error('禁止在 URL 中内嵌凭据'))
    }
    if (isPrivateHost(urlObj.hostname)) {
      return reject(new Error('禁止访问私网或回环地址'))
    }

    const effectiveTimeout = Math.max(1000, Math.floor(Number(timeoutMs) || 15000))
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8')
    let settled = false
    let req = null
    const wallTimer = setTimeout(() => {
      if (req) req.destroy()
      finish(new Error(`HTTPS 请求总耗时超时（>${effectiveTimeout}ms）`))
    }, effectiveTimeout)
    if (wallTimer.unref) wallTimer.unref()

    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(wallTimer)
      if (err) reject(err)
      else resolve(val)
    }

    req = https.request(
      {
        hostname: urlObj.hostname,
        port: urlObj.port || 443,
        path: urlObj.pathname + urlObj.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': bodyBuf.length,
          'User-Agent': 'bome-live-ops-agent/1.0',
          ...headers
        }
      },
      (res) => {
        const chunks = []
        let bytes = 0
        res.on('error', (e) => finish(e))
        res.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          bytes += buf.length
          if (bytes > MAX_HTTP_BODY_BYTES) {
            res.destroy()
            finish(new Error('HTTP 响应体超过上限'))
            return
          }
          chunks.push(buf)
        })
        res.on('end', () => {
          const data = Buffer.concat(chunks).toString('utf8')
          let json = null
          try { json = data ? JSON.parse(data) : null } catch { json = null }
          finish(null, { statusCode: res.statusCode, body: data, json })
        })
      }
    )

    req.on('error', (e) => finish(e))
    req.setTimeout(effectiveTimeout, () => {
      req.destroy()
      finish(new Error(`HTTPS 请求空闲超时（>${effectiveTimeout}ms）`))
    })
    req.write(bodyBuf)
    req.end()
  })
}

function updatedCount(res) {
  return (res && res.stats && Number(res.stats.updated)) || 0
}

/**
 * 经校验的状态文档写入（对齐 watchLive/putStateDoc，坑 #6 & #16）：
 * - 绝不用静默 updated===0 的 update 吞掉 add 异常；
 * - 支持 replaceFields（通过 db.command.set 整对象替换），避免 CloudBase update 局部合并导致删除键失效。
 */
async function writeStateDoc(docId, data, { database = db, replaceFields = [] } = {}) {
  const coll = database.collection(STATE_COLLECTION)
  const _ = database.command
  const buildUpdateData = () => {
    const out = { ...data }
    if (_ && typeof _.set === 'function') {
      for (const field of replaceFields) {
        if (Object.prototype.hasOwnProperty.call(out, field) && out[field] !== undefined) {
          out[field] = _.set(out[field])
        }
      }
    }
    return out
  }

  const existing = await readDocOrNull(database, STATE_COLLECTION, docId)
  if (existing) {
    const res = await coll.doc(docId).update({ data: buildUpdateData() })
    if (updatedCount(res) > 0) return
    if (await readDocOrNull(database, STATE_COLLECTION, docId)) return
  }
  try {
    await coll.add({ data: { _id: docId, ...data } })
  } catch (addErr) {
    let res
    try {
      res = await coll.doc(docId).update({ data: buildUpdateData() })
    } catch {
      throw addErr
    }
    if (updatedCount(res) > 0) return
    if (await readDocOrNull(database, STATE_COLLECTION, docId)) return
    throw addErr
  }
}

/**
 * 抢占并发执行锁（CAS，防 guardian + watchLive + 手动调用并发双跑/双提 Issue）。
 */
async function acquireAgentLock(now, { database = db } = {}) {
  const coll = database.collection(STATE_COLLECTION)
  const _ = database.command
  const token = `${now.toString(36)}x${Math.floor(Math.random() * 1e9).toString(36)}`
  const inFlightUntil = now + IN_FLIGHT_LOCK_MS

  for (let attempt = 0; attempt < 3; attempt++) {
    const prev = await readDocOrNull(database, STATE_COLLECTION, OPS_AGENT_DOC)
    if (prev && Number(prev.inFlightUntil) > now) {
      return { ok: false, reason: 'in-flight' }
    }
    if (!prev) {
      try {
        await coll.add({
          data: {
            _id: OPS_AGENT_DOC,
            inFlightUntil,
            inFlightToken: token,
            lastRunAt: 0,
            history: [],
            issueHistory: {},
            updatedAt: now
          }
        })
        return { ok: true, token }
      } catch {
        continue
      }
    }
    const cond = prev.inFlightUntil === undefined
      ? { inFlightUntil: _.exists(false) }
      : { inFlightUntil: prev.inFlightUntil }
    const r = await coll
      .where({ _id: OPS_AGENT_DOC, ...cond })
      .update({ data: { inFlightUntil, inFlightToken: token } })
    if (updatedCount(r) > 0) return { ok: true, token }
  }
  return { ok: false, reason: 'lock-contention' }
}

/** 释放并发锁（仅释放自己持有的 token） */
async function releaseAgentLock(token, { database = db } = {}) {
  if (!token) return
  try {
    await database
      .collection(STATE_COLLECTION)
      .where({ _id: OPS_AGENT_DOC, inFlightToken: token })
      .update({ data: { inFlightUntil: 0, inFlightToken: '' } })
  } catch (e) {
    console.warn('[opsAgent] 释放并发锁失败（将由 60s 过期兜底）:', e && e.message)
  }
}

/**
 * 乐观 CAS 消警（最多重试 3 次）：
 * 防止在 read → map → write 窗口内覆盖 watchLive / notifyQuota / guardian 并发写入的新事故。
 */
async function resolveIncidentWithCas(targetType, note, { database = db, nowFn = Date.now } = {}) {
  const coll = database.collection(STATE_COLLECTION)
  const _ = database.command
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await readDocOrNull(database, STATE_COLLECTION, INCIDENTS_DOC)
    const list = (doc && Array.isArray(doc.list)) ? doc.list : []
    const now = nowFn()
    let resolvedCount = 0
    const nextList = list.map((item) => {
      if (item && item.type === targetType && item.level !== 'resolved') {
        resolvedCount += 1
        return {
          ...item,
          level: 'resolved',
          resolvedAt: now,
          resolvedBy: 'opsAgent',
          resolutionNote: toSingleLine(note || '探针复测已恢复', 120)
        }
      }
      return item
    })
    if (resolvedCount === 0) {
      return { ok: false, error: `未找到未办的 ${targetType} 事故` }
    }
    const prevUpdatedAt = doc && doc.updatedAt
    const cond = prevUpdatedAt === undefined
      ? { updatedAt: _.exists(false) }
      : { updatedAt: prevUpdatedAt }
    const nextUpdatedAt = prevUpdatedAt === now ? now + 1 : now
    const res = await coll
      .where({ _id: INCIDENTS_DOC, ...cond })
      .update({ data: { list: nextList, updatedAt: nextUpdatedAt } })
    if (updatedCount(res) > 0) {
      return { ok: true, resolvedCount, type: targetType }
    }
  }
  return { ok: false, error: '并发写入冲突，消警未落库（下次巡检将重试）' }
}

/** 读取云端健康与事故全貌（不含用户 PII；严格区分读失败与文档不存在，坑 #18） */
async function readOpsSnapshot({ database = db, justHealedWatch = false } = {}) {
  const ids = [
    'meta__pacing',
    'meta__metrics',
    'meta__incidents',
    'meta__guardian',
    'meta__watchdog',
    'meta__orphans',
    'meta__audit',
    OPS_AGENT_DOC
  ]
  const results = await Promise.allSettled(ids.map((id) => readDocOrNull(database, STATE_COLLECTION, id)))
  const docs = {}
  const readErrors = []
  const failedIds = new Set()
  ids.forEach((id, idx) => {
    if (results[idx].status === 'fulfilled') {
      docs[id] = results[idx].value
    } else {
      docs[id] = null
      failedIds.add(id)
      readErrors.push({
        id,
        error: toSingleLine((results[idx].reason && results[idx].reason.message) || results[idx].reason, 120)
      })
    }
  })

  const now = Date.now()
  const pacingReadable = !failedIds.has('meta__pacing')
  const agentDocReadable = !failedIds.has(OPS_AGENT_DOC)

  // 坑 #18：meta__pacing 读失败时，绝不当成「巡检从未运行」来伪造 bad / 触发假补跑
  const health = pacingReadable
    ? summarizeHealth({
        now,
        pacing: docs['meta__pacing'],
        guardian: failedIds.has('meta__guardian') ? { at: now } : docs['meta__guardian'],
        watchdog: docs['meta__watchdog'],
        incidents: docs['meta__incidents']
      })
    : {
        level: 'warn',
        ok: false,
        reasons: ['meta__pacing 读取失败（本轮跳过心跳判定与自动补跑）'],
        heartbeatAgeMin: null,
        guardianAgeMin: null,
        failStreak: 0,
        incidentsOpen: Array.isArray(docs['meta__incidents'] && docs['meta__incidents'].list)
          ? docs['meta__incidents'].list.filter((x) => x && x.level !== 'resolved').length
          : 0,
        lastHealOk: null
      }

  const allIncidents = Array.isArray(docs['meta__incidents'] && docs['meta__incidents'].list)
    ? docs['meta__incidents'].list
    : []
  const openIncidents = allIncidents.filter((x) => x && x.level !== 'resolved').slice(0, 15)
  const recentAudit = Array.isArray(docs['meta__audit'] && docs['meta__audit'].list)
    ? docs['meta__audit'].list.slice(0, 8)
    : []

  return {
    now,
    agentDocReadable,
    prevAgentDoc: docs[OPS_AGENT_DOC],
    snapshot: {
      at: now,
      pacingReadable,
      justHealedWatch: !!justHealedWatch,
      health,
      openIncidents,
      metrics: docs['meta__metrics'] || null,
      orphans: docs['meta__orphans'] || null,
      recentAudit,
      readErrors
    }
  }
}

/** OpenAI 兼容 /chat/completions 模型适配器（支持按剩余预算夹紧超时 + 末步收敛禁工具） */
function buildLlmCaller() {
  const apiKey = (process.env.OPS_AGENT_API_KEY || '').trim()
  if (!apiKey) return null
  const baseUrl = (process.env.OPS_AGENT_BASE_URL || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, '')
  const model = (process.env.OPS_AGENT_MODEL || 'deepseek-chat').trim()

  return async (messages, tools, opts = {}) => {
    const remainingMs = Number(opts.remainingMs)
    const callTimeout = Number.isFinite(remainingMs)
      ? Math.min(15000, Math.max(3000, remainingMs - 1000))
      : 15000
    const body = {
      model,
      messages,
      temperature: 0.2,
      max_tokens: 700
    }
    if (!opts.forceFinal && Array.isArray(tools) && tools.length > 0) {
      body.tools = tools
      body.tool_choice = 'auto'
    }
    const res = await httpsJsonPost(
      `${baseUrl}/chat/completions`,
      body,
      { Authorization: `Bearer ${apiKey}` },
      callTimeout
    )
    if (res.statusCode < 200 || res.statusCode >= 300 || !res.json) {
      throw new Error(`LLM HTTP ${res.statusCode}: ${redactSecrets(String(res.body || '').slice(0, 120))}`)
    }
    const msg = res.json.choices && res.json.choices[0] && res.json.choices[0].message
    if (!msg) throw new Error('LLM 响应缺少 choices[0].message')
    return {
      content: msg.content || '',
      tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : []
    }
  }
}

/** 可选 Webhook 通知（兼容企微/钉钉/飞书文本结构，5s 超时 best-effort） */
async function sendWebhookIfConfigured(report) {
  const url = (process.env.OPS_AGENT_WEBHOOK_URL || '').trim()
  if (!url || report.severity === 'ok') return
  const lines = [
    `[开播喊我 OpsAgent · ${String(report.severity).toUpperCase()}]`,
    report.summary
  ]
  if (report.actionsTaken && report.actionsTaken.length) {
    lines.push(`已执行：${report.actionsTaken.join('；')}`)
  }
  if (report.issueUrl) {
    lines.push(`Issue：${report.issueUrl}`)
  }
  const text = lines.join('\n')
  try {
    const host = new URL(url).hostname.toLowerCase()
    const isFeishu = host === 'open.feishu.cn' || host === 'open.larksuite.com'
    const payload = isFeishu
      ? { msg_type: 'text', content: { text } }
      : { msgtype: 'text', text: { content: text } }
    const res = await httpsJsonPost(url, payload, {}, 5000)
    if (res.statusCode < 200 || res.statusCode >= 300) {
      console.warn(`[opsAgent] Webhook 返回非 2xx（HTTP ${res.statusCode}）`)
    }
  } catch (e) {
    console.warn('[opsAgent] Webhook 通知失败（忽略）:', redactSecrets(e && e.message))
  }
}

/**
 * 统一代码级写/外部策略门禁（不依赖提示词自觉，防提示词注入越权调用工具）。
 */
function createBeforeToolPolicy({ snapshot, justHealedWatch }) {
  // 仅允许探测当前快照中处于待办 stream-fail:* 状态的主播（或 fail-streak 时近期审计涉及的主播），
  // 防止提示词注入借 probe_douyin_streamer 探测任意不存在的账号并伪造失败探针解锁开 Issue。
  const allowedProbeIds = new Set()
  const openList = Array.isArray(snapshot && snapshot.openIncidents) ? snapshot.openIncidents : []
  let hasFailStreak = false
  for (const inc of openList) {
    const t = String((inc && inc.type) || '')
    if (t === 'fail-streak') hasFailStreak = true
    if (VALID_STREAM_FAIL_TYPE.test(t)) {
      allowedProbeIds.add(t.slice('stream-fail:'.length))
    }
  }
  if (hasFailStreak && Array.isArray(snapshot && snapshot.recentAudit)) {
    for (const a of snapshot.recentAudit) {
      const uid = String((a && a.uniqueId) || '').trim()
      if (uid && isValidUniqueId(uid) && uid !== '.' && uid !== '..') {
        allowedProbeIds.add(uid)
      }
    }
  }

  return function beforeTool(call, ctx) {
    const trace = ctx && typeof ctx.getTrace === 'function' ? ctx.getTrace() : { probes: [], toolCalls: [] }

    if (call.name === 'probe_douyin_streamer') {
      const uid = String((call.args && call.args.uniqueId) || '').trim()
      if (!isValidUniqueId(uid) || uid === '.' || uid === '..') {
        return { allow: false, reason: '非法抖音号，拒绝探测' }
      }
      if (!allowedProbeIds.has(uid)) {
        return { allow: false, reason: `仅允许探测当前待办异常涉及的主播（${uid} 不在白名单内）` }
      }
    }

    if (call.name === 'heal_watch_live') {
      if (!snapshot || snapshot.pacingReadable === false) {
        return { allow: false, reason: 'meta__pacing 读取失败，禁止基于未知状态补跑 watchLive' }
      }
      if (justHealedWatch) {
        return { allow: false, reason: 'guardian 刚刚已补跑过 watchLive，跳过重复补跑' }
      }
      const age = snapshot.health && snapshot.health.heartbeatAgeMin
      if (age !== null && age !== undefined && Number(age) <= 20) {
        return { allow: false, reason: `心跳年龄 ${age} 分钟未超过 20 分钟阈值，禁止误补跑` }
      }
    }

    if (call.name === 'resolve_transient_incident') {
      const targetType = String((call.args && call.args.type) || '').trim()
      if (!VALID_STREAM_FAIL_TYPE.test(targetType)) {
        return { allow: false, reason: '仅允许自动消警合法的 stream-fail:<uniqueId> 瞬时事故' }
      }
      const uid = targetType.slice('stream-fail:'.length)
      const verified = Array.isArray(trace.probes) && trace.probes.some((p) => p && p.ok === true && p.uniqueId === uid)
      if (!verified) {
        return { allow: false, reason: `必须先通过 probe_douyin_streamer 实测 ${uid} 恢复（ok=true）后才允许消警` }
      }
    }

    if (call.name === 'create_github_issue') {
      if (!isSevereEnoughForIssue(snapshot, trace)) {
        return { allow: false, reason: '当前未满足严重故障条件（非 bad 且无核心事故/失败探针），拦截开 Issue' }
      }
    }

    return { allow: true }
  }
}

/** 立即把刚建好的 Issue 指纹持久化，防后续步骤超时丢失 24h 去重记录 */
async function persistIssueDedupEarly(fp, url, { database = db } = {}) {
  if (!fp || !url) return
  try {
    await database
      .collection(STATE_COLLECTION)
      .doc(OPS_AGENT_DOC)
      .update({
        data: {
          [`issueHistory.${fp}`]: { at: Date.now(), url }
        }
      })
  } catch (e) {
    console.warn('[opsAgent] 提前落盘 issueHistory 失败（将由末尾合并兜底）:', e && e.message)
  }
}

/** 构建 5 个 dsh 风格插件并挂载到 Harness */
function buildOpsPlugins({ snapshot, issueHistory, onIssueCreated, justHealedWatch = false }) {
  return [
    {
      name: 'inspect_health_snapshot',
      description: '实时重读当前云端最新健康摘要、巡检心跳、最近指标、未办事故与判定审计摘要（只读）。',
      permission: 'read',
      maxCalls: 2,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_args, ctx) {
        const rem = Number(ctx && ctx.remainingMs)
        const timeoutMs = Number.isFinite(rem) ? Math.min(5000, Math.max(2000, rem - 1000)) : 5000
        try {
          const fresh = await withTimeout(readOpsSnapshot({ justHealedWatch }), timeoutMs, '快照刷新超时')
          return sanitizeSnapshotForPrompt(fresh.snapshot)
        } catch {
          return sanitizeSnapshotForPrompt(snapshot)
        }
      }
    },
    {
      name: 'probe_douyin_streamer',
      description: '实测抓取单个抖音主播直播间 SSR 状态，用于区分偶发抖动、单主播失效或抖音改版（只读）。',
      permission: 'read',
      maxCalls: 4,
      parameters: {
        type: 'object',
        properties: {
          uniqueId: { type: 'string', description: '主播抖音号（仅允许字母/数字/点/下划线/短横线）' }
        },
        required: ['uniqueId'],
        additionalProperties: false
      },
      async execute({ uniqueId }, ctx) {
        const uid = String(uniqueId || '').trim()
        if (!isValidUniqueId(uid)) {
          return { ok: false, uniqueId: uid, error: '非法抖音号' }
        }
        const rem = Number(ctx && ctx.remainingMs)
        const timeoutMs = Number.isFinite(rem) ? Math.min(10000, Math.max(3000, rem - 1000)) : 10000
        try {
          const info = await withTimeout(queryByUniqueId(uid), timeoutMs, '探针查询超时')
          return {
            ok: true,
            uniqueId: uid,
            status: info.status,
            roomStatus: info.roomStatus,
            hasNickname: !!info.nickname
          }
        } catch (e) {
          return {
            ok: false,
            uniqueId: uid,
            error: toSingleLine((e && e.message) || e, 160)
          }
        }
      }
    },
    {
      name: 'heal_watch_live',
      description: '在确认巡检心跳停摆超过 20 分钟时补调一轮 watchLive（单次运行最多允许调用一次）。',
      permission: 'write',
      maxCalls: 1,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_args, ctx) {
        const rem = Number(ctx && ctx.remainingMs)
        const timeoutMs = Number.isFinite(rem) ? Math.min(18000, Math.max(4000, rem - 1000)) : 18000
        try {
          // 传 singlePass:true 避免 watchLive 为第 2 扫等待 28s 导致此处 18s 误超时
          const r = await withTimeout(
            cloud.callFunction({ name: 'watchLive', data: { singlePass: true } }),
            timeoutMs,
            'watchLive 补跑超时'
          )
          return { ok: true, result: r.result || null }
        } catch (e) {
          return { ok: false, error: toSingleLine((e && e.message) || e, 160) }
        }
      }
    },
    {
      name: 'resolve_transient_incident',
      description: '将已经过探针复测确认恢复的瞬时 stream-fail:* 事故标记为 resolved，避免重复告警。',
      permission: 'write',
      maxCalls: 4,
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', description: '事故 type，仅允许 stream-fail:<uniqueId>' },
          note: { type: 'string', description: '简短消警说明（<=120字）' }
        },
        required: ['type', 'note'],
        additionalProperties: false
      },
      async execute({ type, note }) {
        const targetType = String(type || '').trim()
        return resolveIncidentWithCas(targetType, note)
      }
    },
    {
      name: 'create_github_issue',
      description: '遇到严重或持续未自愈故障时，在 GitHub 仓库自动提交运维 Issue 留痕（内置 24 小时同指纹去重）。',
      permission: 'external',
      maxCalls: 1,
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Issue 标题（简洁中文）' },
          body: { type: 'string', description: 'Markdown 格式诊断报告（含现象、探针证据与排查建议）' },
          fingerprint: { type: 'string', description: '去重指纹，例如 fail-streak 或 douyin-ssr-break' },
          severity: { type: 'string', enum: ['warn', 'high', 'critical'] }
        },
        required: ['title', 'body', 'fingerprint', 'severity'],
        additionalProperties: false
      },
      async execute({ title, body, fingerprint, severity }, ctx) {
        const fp = normalizeFingerprint(fingerprint)
        const gate = canOpenGithubIssue({ severity, fingerprint: fp, issueHistory, now: Date.now() })
        if (!gate.allowed) {
          return { ok: false, skipped: true, reason: gate.reason, existingUrl: gate.existingUrl || '' }
        }
        const token = (process.env.OPS_AGENT_GITHUB_TOKEN || '').trim()
        const repo = (process.env.OPS_AGENT_GITHUB_REPO || 'Dhuaing/bome-live').trim()
        if (!token) {
          return { ok: false, skipped: true, reason: '未配置 OPS_AGENT_GITHUB_TOKEN' }
        }
        if (!VALID_GITHUB_REPO.test(repo)) {
          return { ok: false, skipped: true, reason: 'OPS_AGENT_GITHUB_REPO 格式非法' }
        }
        const rem = Number(ctx && ctx.remainingMs)
        const timeoutMs = Number.isFinite(rem) ? Math.min(10000, Math.max(3000, rem - 1000)) : 10000
        const res = await httpsJsonPost(
          `https://api.github.com/repos/${repo}/issues`,
          {
            title: `[OpsAgent] ${toSingleLine(title || '线上巡检异常', 120)}`,
            body: `${String(body || '').slice(0, 3500)}\n\n---\n_由 bome-live opsAgent 自动生成 · fingerprint: \`${fp}\`_`,
            labels: ['ops-agent', 'incident']
          },
          {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json'
          },
          timeoutMs
        )
        if (res.statusCode < 200 || res.statusCode >= 300 || !res.json || !res.json.html_url) {
          return { ok: false, error: `GitHub API HTTP ${res.statusCode}` }
        }
        onIssueCreated(fp, res.json.html_url)
        await persistIssueDedupEarly(fp, res.json.html_url)
        return { ok: true, url: res.json.html_url, number: res.json.number }
      }
    }
  ]
}

exports.main = async (event = {}) => {
  const auth = isAuthorizedCaller()
  if (!auth.ok) {
    console.warn('[opsAgent] 拒绝未授权调用:', auth.reason)
    return { code: -1, message: auth.reason, data: null }
  }

  const trigger = toSingleLine((event && event.trigger) || auth.caller || 'manual', 40)
  const force = !!(event && event.force === true)
  const justHealedWatch = !!(event && event.justHealedWatch === true)

  let lockToken = ''
  try {
    const { now, agentDocReadable, prevAgentDoc, snapshot } = await readOpsSnapshot({ justHealedWatch })

    // 坑 #18：meta__ops_agent 读失败时直接中止，绝不用空档案覆盖历史记录与 24h Issue 去重表
    if (!agentDocReadable) {
      console.error('[opsAgent] meta__ops_agent 读取失败，本轮中止以防覆盖历史档案')
      return { code: -1, message: 'ops-agent-doc-read-failed', data: null }
    }

    // ── Router 层：健康态 0 Token 跳过 + 冷却防抖（严重升级可穿透） ──
    const routed = routeEvent({ snapshot, prevDoc: prevAgentDoc, now, force })
    if (routed.route === 'skip') {
      return {
        code: 0,
        message: `ops-agent-skip:${routed.reason}`,
        data: { skipped: true, reason: routed.reason, health: snapshot.health }
      }
    }

    // ── 并发互斥锁 + 双重检查（防 TOCTOU 竞态绕过冷却/去重） ──
    const lock = await acquireAgentLock(Date.now())
    if (!lock.ok) {
      return {
        code: 0,
        message: `ops-agent-skip:${lock.reason}`,
        data: { skipped: true, reason: lock.reason, health: snapshot.health }
      }
    }
    lockToken = lock.token

    const lockedNow = Date.now()
    const lockedPrevDoc = await readDocOrNull(db, STATE_COLLECTION, OPS_AGENT_DOC)
    const rechecked = routeEvent({ snapshot, prevDoc: lockedPrevDoc, now: lockedNow, force })
    if (rechecked.route === 'skip') {
      return {
        code: 0,
        message: `ops-agent-skip:${rechecked.reason}`,
        data: { skipped: true, reason: rechecked.reason, health: snapshot.health }
      }
    }

    // ── Harness 层：注册插件 + 集中代码级策略钩子 ──
    let createdIssueFingerprint = ''
    const basePrevDoc = lockedPrevDoc || prevAgentDoc
    const issueHistory = { ...((basePrevDoc && basePrevDoc.issueHistory) || {}) }
    const harness = createOpsHarness({
      plugins: buildOpsPlugins({
        snapshot,
        issueHistory,
        justHealedWatch,
        onIssueCreated: (fp, url) => {
          createdIssueFingerprint = fp
          if (fp && url) issueHistory[fp] = { at: Date.now(), url }
        }
      }),
      hooks: {
        beforeTool: createBeforeToolPolicy({ snapshot, justHealedWatch }),
        afterTool(call, result) {
          console.log(`[opsAgent] tool=${call.name}(${call.permission}) ok=${!(result && result.ok === false)}`)
        }
      }
    })

    // ── Worker 层：执行有界 ReAct 推理（或确定性兜底）──
    const llmCall = buildLlmCaller()
    const loopResult = await runAgentLoop({
      llmCall,
      harness,
      snapshot,
      deadlineMs: lockedNow + AGENT_BUDGET_MS
    })

    const report = {
      at: Date.now(),
      trigger,
      ...loopResult,
      llmError: redactSecrets(loopResult.llmError || ''),
      issueFingerprint: createdIssueFingerprint
    }

    // 带 inFlightToken CAS 条件落库并原子释放锁，防止超长停顿的旧实例覆盖新持锁者的锁与 issueHistory
    const latestPrev = await readDocOrNull(db, STATE_COLLECTION, OPS_AGENT_DOC).catch(() => basePrevDoc)
    const mergedDoc = mergeAgentHistory(latestPrev || basePrevDoc, report)
    const _ = db.command
    const updatePayload = {
      ...mergedDoc,
      issueHistory: _ && typeof _.set === 'function' ? _.set(mergedDoc.issueHistory) : mergedDoc.issueHistory,
      inFlightUntil: 0,
      inFlightToken: ''
    }
    const saved = await db
      .collection(STATE_COLLECTION)
      .where({ _id: OPS_AGENT_DOC, inFlightToken: lockToken })
      .update({ data: updatePayload })
    if (updatedCount(saved) > 0) {
      lockToken = ''
    } else {
      console.warn('[opsAgent] 锁租约已被其他实例接管，放弃覆盖 meta__ops_agent')
      lockToken = ''
    }

    await sendWebhookIfConfigured(report)

    return {
      code: 0,
      message: 'ops-agent-done',
      data: mergedDoc.latest
    }
  } catch (err) {
    console.error('[opsAgent] 运行异常:', err)
    return { code: -1, message: redactSecrets((err && err.message) || err), data: null }
  } finally {
    if (lockToken) await releaseAgentLock(lockToken)
  }
}

exports._internals = {
  redactSecrets,
  isPrivateHost,
  httpsJsonPost,
  writeStateDoc,
  acquireAgentLock,
  releaseAgentLock,
  resolveIncidentWithCas,
  createBeforeToolPolicy
}
