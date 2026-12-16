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

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

const STATE_COLLECTION = 'watchState'
const OPS_AGENT_DOC = 'meta__ops_agent'
const INCIDENTS_DOC = 'meta__incidents'
const AGENT_BUDGET_MS = 45 * 1000
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024

const { readDocOrNull } = require('./_shared/state-doc')
const { summarizeHealth } = require('./_shared/watchdog')
const { isValidUniqueId } = require('./_shared/follow-record')
const { queryByUniqueId } = require('./_shared/douyin-ssr')
const { withTimeout } = require('./_shared/concurrency')
const {
  routeEvent,
  canOpenGithubIssue,
  createOpsHarness,
  runAgentLoop,
  mergeAgentHistory
} = require('./_shared/ops-agent-core')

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

/** 轻量 HTTPS JSON POST（Node 内置 https，零三方依赖，带响应体上限与超时） */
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
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8')
    let settled = false
    const finish = (err, val) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(val)
    }

    const req = https.request(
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
        let data = ''
        let bytes = 0
        res.on('error', (e) => finish(e))
        res.on('data', (chunk) => {
          bytes += chunk.length
          if (bytes > MAX_HTTP_BODY_BYTES) {
            res.destroy()
            finish(new Error('HTTP 响应体超过上限'))
            return
          }
          data += chunk
        })
        res.on('end', () => {
          let json = null
          try { json = data ? JSON.parse(data) : null } catch { json = null }
          finish(null, { statusCode: res.statusCode, body: data, json })
        })
      }
    )

    req.on('error', (e) => finish(e))
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      finish(new Error(`HTTPS 请求超时（>${timeoutMs}ms）`))
    })
    req.write(bodyBuf)
    req.end()
  })
}

async function writeStateDoc(docId, data) {
  const coll = db.collection(STATE_COLLECTION)
  const r = await coll.doc(docId).update({ data })
  if (r && r.stats && r.stats.updated > 0) return
  try {
    await coll.add({ data: { _id: docId, ...data } })
  } catch {
    await coll.doc(docId).update({ data })
  }
}

/** 读取云端健康与事故全貌（不含用户 PII） */
async function readOpsSnapshot() {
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
  const results = await Promise.allSettled(ids.map((id) => readDocOrNull(db, STATE_COLLECTION, id)))
  const docs = {}
  const readErrors = []
  ids.forEach((id, idx) => {
    if (results[idx].status === 'fulfilled') docs[id] = results[idx].value
    else {
      docs[id] = null
      readErrors.push({ id, error: String((results[idx].reason && results[idx].reason.message) || results[idx].reason).slice(0, 120) })
    }
  })

  const now = Date.now()
  const health = summarizeHealth({
    now,
    pacing: docs['meta__pacing'],
    guardian: docs['meta__guardian'],
    watchdog: docs['meta__watchdog'],
    incidents: docs['meta__incidents']
  })
  const allIncidents = Array.isArray(docs['meta__incidents'] && docs['meta__incidents'].list)
    ? docs['meta__incidents'].list
    : []
  const openIncidents = allIncidents.filter((x) => x && x.level !== 'resolved').slice(0, 15)
  const recentAudit = Array.isArray(docs['meta__audit'] && docs['meta__audit'].list)
    ? docs['meta__audit'].list.slice(0, 8)
    : []

  return {
    now,
    prevAgentDoc: docs[OPS_AGENT_DOC],
    snapshot: {
      at: now,
      health,
      openIncidents,
      metrics: docs['meta__metrics'] || null,
      orphans: docs['meta__orphans'] || null,
      recentAudit,
      readErrors
    }
  }
}

/** OpenAI 兼容 /chat/completions 模型适配器 */
function buildLlmCaller() {
  const apiKey = (process.env.OPS_AGENT_API_KEY || '').trim()
  if (!apiKey) return null
  const baseUrl = (process.env.OPS_AGENT_BASE_URL || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, '')
  const model = (process.env.OPS_AGENT_MODEL || 'deepseek-chat').trim()

  return async (messages, tools) => {
    const res = await httpsJsonPost(
      `${baseUrl}/chat/completions`,
      {
        model,
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0.2,
        max_tokens: 700
      },
      { Authorization: `Bearer ${apiKey}` },
      15000
    )
    if (res.statusCode < 200 || res.statusCode >= 300 || !res.json) {
      throw new Error(`LLM HTTP ${res.statusCode}: ${String(res.body || '').slice(0, 160)}`)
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
    await httpsJsonPost(
      url,
      { msgtype: 'text', text: { content: text }, content: { text } },
      {},
      5000
    )
  } catch (e) {
    console.warn('[opsAgent] Webhook 通知失败（忽略）:', e.message)
  }
}

/** 构建 5 个 dsh 风格插件并挂载到 Harness */
function buildOpsPlugins({ snapshot, issueHistory, onIssueCreated }) {
  return [
    {
      name: 'inspect_health_snapshot',
      description: '读取当前云端最新健康摘要、巡检心跳、最近指标、未办事故与判定审计摘要（只读）。',
      permission: 'read',
      maxCalls: 2,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        return snapshot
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
      async execute({ uniqueId }) {
        const uid = String(uniqueId || '').trim()
        if (!isValidUniqueId(uid)) {
          return { ok: false, uniqueId: uid, error: '非法抖音号' }
        }
        try {
          const info = await withTimeout(queryByUniqueId(uid), 10000, '探针查询超时')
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
            error: String((e && e.message) || e).slice(0, 160)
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
      async execute() {
        try {
          const r = await withTimeout(
            cloud.callFunction({ name: 'watchLive', data: {} }),
            20 * 1000,
            'watchLive 补跑超时'
          )
          return { ok: true, result: r.result || null }
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e).slice(0, 160) }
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
        const doc = await readDocOrNull(db, STATE_COLLECTION, INCIDENTS_DOC)
        const list = (doc && Array.isArray(doc.list)) ? doc.list : []
        let resolvedCount = 0
        const nextList = list.map((item) => {
          if (item && item.type === targetType && item.level !== 'resolved') {
            resolvedCount += 1
            return {
              ...item,
              level: 'resolved',
              resolvedAt: Date.now(),
              resolvedBy: 'opsAgent',
              resolutionNote: String(note || '探针复测已恢复').slice(0, 120)
            }
          }
          return item
        })
        if (resolvedCount === 0) {
          return { ok: false, error: `未找到未办的 ${targetType} 事故` }
        }
        await writeStateDoc(INCIDENTS_DOC, { list: nextList, updatedAt: Date.now() })
        return { ok: true, resolvedCount, type: targetType }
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
      async execute({ title, body, fingerprint, severity }) {
        const fp = String(fingerprint || '').trim().slice(0, 80)
        const gate = canOpenGithubIssue({ severity, fingerprint: fp, issueHistory, now: Date.now() })
        if (!gate.allowed) {
          return { ok: false, skipped: true, reason: gate.reason, existingUrl: gate.existingUrl || '' }
        }
        const token = (process.env.OPS_AGENT_GITHUB_TOKEN || '').trim()
        const repo = (process.env.OPS_AGENT_GITHUB_REPO || 'Dhuaing/bome-live').trim()
        if (!token) {
          return { ok: false, skipped: true, reason: '未配置 OPS_AGENT_GITHUB_TOKEN' }
        }
        const res = await httpsJsonPost(
          `https://api.github.com/repos/${repo}/issues`,
          {
            title: `[OpsAgent] ${String(title || '线上巡检异常').slice(0, 120)}`,
            body: `${String(body || '').slice(0, 3500)}\n\n---\n_由 bome-live opsAgent 自动生成 · fingerprint: \`${fp}\`_`,
            labels: ['ops-agent', 'incident']
          },
          {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json'
          },
          10000
        )
        if (res.statusCode < 200 || res.statusCode >= 300 || !res.json || !res.json.html_url) {
          return { ok: false, error: `GitHub API HTTP ${res.statusCode}` }
        }
        onIssueCreated(fp)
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

  const trigger = String((event && event.trigger) || auth.caller || 'manual').slice(0, 40)
  const force = !!(event && event.force === true)

  try {
    const { now, prevAgentDoc, snapshot } = await readOpsSnapshot()

    // ── Router 层：健康态 0 Token 跳过 + 冷却防抖 ──
    const routed = routeEvent({ snapshot, prevDoc: prevAgentDoc, now, force })
    if (routed.route === 'skip') {
      return {
        code: 0,
        message: `ops-agent-skip:${routed.reason}`,
        data: { skipped: true, reason: routed.reason, health: snapshot.health }
      }
    }

    // ── Harness 层：注册插件 + 集中策略钩子 ──
    let createdIssueFingerprint = ''
    const issueHistory = (prevAgentDoc && prevAgentDoc.issueHistory) || {}
    const harness = createOpsHarness({
      plugins: buildOpsPlugins({
        snapshot,
        issueHistory,
        onIssueCreated: (fp) => { createdIssueFingerprint = fp }
      }),
      hooks: {
        beforeTool(call) {
          // 统一写策略门禁：只允许自动消警 stream-fail:*，防止误消核心系统事故
          if (call.name === 'resolve_transient_incident') {
            const targetType = String((call.args && call.args.type) || '').trim()
            if (!targetType.startsWith('stream-fail:')) {
              return { allow: false, reason: '仅允许自动消警 stream-fail:* 类瞬时事故' }
            }
          }
          return { allow: true }
        },
        afterTool(call, result) {
          console.log(`[opsAgent] tool=${call.name}(${call.permission}) ok=${!(result && result.ok === false)}`)
        }
      }
    })

    // ── Worker 层：执行 ReAct 推理（或确定性兜底）──
    const llmCall = buildLlmCaller()
    const loopResult = await runAgentLoop({
      llmCall,
      harness,
      snapshot,
      deadlineMs: now + AGENT_BUDGET_MS
    })

    const report = {
      at: Date.now(),
      trigger,
      ...loopResult,
      issueFingerprint: createdIssueFingerprint
    }

    const mergedDoc = mergeAgentHistory(prevAgentDoc, report)
    await writeStateDoc(OPS_AGENT_DOC, mergedDoc)
    await sendWebhookIfConfigured(report)

    return {
      code: 0,
      message: 'ops-agent-done',
      data: mergedDoc.latest
    }
  } catch (err) {
    console.error('[opsAgent] 运行异常:', err)
    return { code: -1, message: String((err && err.message) || err).slice(0, 200), data: null }
  }
}
