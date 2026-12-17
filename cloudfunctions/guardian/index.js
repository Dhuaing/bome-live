// 守护自检云函数（AI / 系统自我维护层）
//
// 触发：每天 08:00 / 20:00 定时器（config.json triggers）。
// 职责：读 watchState 的三份自监测文档，发现异常分级处理——
//   L1 自动自愈：心跳长时间停摆（watchLive 定时触发器失联/冷启动失败）
//              → 直接补调一轮 watchLive，把巡检拉回正轨（自愈，无需人）
//   L2 自动上报：持续失败退避 / 无主关注 / 额度账本异常
//              → 落 meta__incidents 文档（AI 值守脚本直接读它接手）
//   L3 人_工干预：L2 的事项若重复出现超过 IN N 次，由 AI/人再介入排查
//
// results.py：
//   - 自愈动作返回 summary，写 meta__guardian 文档（最近一次自检快照）
// 设计注意：云函数权限最小化——不依赖外部 DNS/网络（wx-server-sdk 环境内自洽）
//
// 另一个入口：action:'clientError' —— 小程序前端未捕获异常的上报口。
// 为什么放在 guardian：它是「自我维护层」，前端崩溃正是需要维护的信号；
// 单独建一个云函数不值当，写进 watchState 的 cerr__<openid> 文档即可（无新集合）。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const STATE_COLLECTION = 'watchState'
const INCIDENTS_DOC = 'meta__incidents'
const GUARDIAN_DOC = 'meta__guardian'

/** 认定心跳停摆的分钟阈值：watchLive 每分钟或最少 30 分钟冷却也该可见 */
const HEARTBEAT_STALE_MIN = 20
/** 事故文档最多保留条数 */
const MAX_INCIDENTS = 50

/** 前端上报字段上限（防大字符串撑爆文档） */
const CLIENT_ERROR_MAX = { message: 300, stack: 1500, page: 120, kind: 40 }
/** 同一用户两次上报的最小间隔：前端死循环报错会每分钟刷一次 */
const CLIENT_ERROR_THROTTLE_MS = 60 * 1000
/** 每个用户保留最近几条 */
const CLIENT_ERROR_KEEP = 5
/** 累计到这么多条就往 meta__incidents 记一条（提示 AI/人去看） */
const CLIENT_ERROR_REPORT_AT = 3
/** 前端上报文档前缀（cerr__<openid>） */
const CLIENT_ERROR_PREFIX = 'cerr__'

const { readDocOrNull } = require('./_shared/state-doc')
const { withTimeout } = require('./_shared/concurrency')
const { isDuplicateIncident } = require('./_shared/incidents')

/**
 * 读一条 watchState 文档（不存在 → null，其他读失败 → 抛错）。
 * 以前一律吞成 null：数据库抖动时会把「心跳档读不到」判成「巡检从未运行」，
 * 触发一次假自愈；事故档读不到还会被当成空档覆盖（坑 #18）。
 */
async function readStateDoc(docId) {
  return readDocOrNull(db, STATE_COLLECTION, docId)
}

/**
 * 事故追加（prepend) + 封口长度。
 * entry 可带 dedupeMs：同类型、未办且在窗口内的事故不重复追加，
 * 防持续性异常把 50 条上限刷满、挤掉真正的新事故。
 */
async function recordIncident(entry) {
  const prev = await readStateDoc(INCIDENTS_DOC)
  const list = (prev && Array.isArray(prev.list)) ? prev.list : []
  if (isDuplicateIncident(list, entry, entry.at)) return list
  // dedupeMs 只是去重策略，不落库
  const { dedupeMs: _dedupeMs, ...stored } = entry
  const nextList = [stored, ...list].slice(0, MAX_INCIDENTS)
  const patch = { list: nextList, updatedAt: stored.at }
  try {
    if (prev) {
      await db.collection(STATE_COLLECTION).doc(INCIDENTS_DOC).update({ data: patch })
    } else {
      // 坑 #6：先读后写（此处依据 prev==null 创建）
      await db.collection(STATE_COLLECTION).add({ data: { _id: INCIDENTS_DOC, ...patch } })
    }
  } catch (e) {
    // 冲突：重读最新列表再合并写回。
    // 不能用上面的旧 patch 重试——那会把并发期间新增的事故覆盖掉。
    try {
      const latest = await readStateDoc(INCIDENTS_DOC)
      const latestList = (latest && Array.isArray(latest.list)) ? latest.list : []
      if (isDuplicateIncident(latestList, entry, entry.at)) return latestList
      const merged = [stored, ...latestList].slice(0, MAX_INCIDENTS)
      const retryPatch = { list: merged, updatedAt: stored.at }
      const r = await db.collection(STATE_COLLECTION).doc(INCIDENTS_DOC).update({ data: retryPatch })
      if (!r || !r.stats || r.stats.updated === 0) {
        await db.collection(STATE_COLLECTION).add({ data: { _id: INCIDENTS_DOC, ...retryPatch } })
      }
      return merged
    } catch (e2) { /* 再失败就算了 */ }
  }
  return nextList
}

/**
 * 前端未捕获异常上报（action:'clientError'）。
 * 字段先裁剪再落库，同一用户 60s 内只记一条（前端 try/catch 死循环会刷屏）。
 * 累计到 CLIENT_ERROR_REPORT_AT 条时补一条 meta__incidents，
 * 这样 AI/值班脚本能从事故档案里看到「用户端在崩」，不必去翻每个用户的文档。
 */
async function recordClientError(event) {
  const { OPENID } = cloud.getWXContext()
  if (!OPENID) return { code: -1, message: '缺少身份', data: null }

  const docId = `${CLIENT_ERROR_PREFIX}${OPENID}`
  const now = Date.now()
  // 读失败不按「没有记录」处理：那样会绕过节流刷文档，且可能用空值覆盖历史。
  // 上报是尽力而为，读不通就如实拒绝，让前端静默放弃。
  let prev = null
  try {
    prev = await readStateDoc(docId)
  } catch (e) {
    console.warn('[guardian] 前端错误档案读取失败:', e.message)
    return { code: -1, message: 'read-failed', data: null }
  }
  const lastAt = Number(prev && prev.lastAt) || 0
  if (lastAt && now - lastAt < CLIENT_ERROR_THROTTLE_MS) {
    return { code: 0, message: 'throttled', data: { count: Number(prev && prev.count) || 0 } }
  }

  const clip = (v, max) => String(v == null ? '' : v).slice(0, max)
  const entry = {
    at: now,
    kind: clip(event.kind, CLIENT_ERROR_MAX.kind),
    message: clip(event.message, CLIENT_ERROR_MAX.message),
    stack: clip(event.stack, CLIENT_ERROR_MAX.stack),
    page: clip(event.page, CLIENT_ERROR_MAX.page)
  }
  const count = (Number(prev && prev.count) || 0) + 1
  const list = [entry, ...((prev && Array.isArray(prev.list)) ? prev.list : [])].slice(0, CLIENT_ERROR_KEEP)
  const patch = { list, count, lastAt: now }

  try {
    if (prev) {
      await db.collection(STATE_COLLECTION).doc(docId).update({ data: patch })
    } else {
      await db.collection(STATE_COLLECTION).add({ data: { _id: docId, ...patch } })
    }
  } catch (e) {
    // 上报失败不影响前端（前端侧是 fire-and-forget）
    console.warn('[guardian] 前端错误落库失败:', e.message)
    return { code: -1, message: 'write-failed', data: null }
  }

  console.warn(`[guardian] 前端异常上报 user=${OPENID.slice(0, 6)}… count=${count} kind=${entry.kind} msg=${entry.message}`)
  if (count === CLIENT_ERROR_REPORT_AT) {
    try {
      await recordIncident({
        at: now,
        type: 'client-error',
        level: 'info',
        detail: `用户 ${OPENID.slice(0, 6)}… 累计 ${count} 次前端异常：${entry.message || '(无消息)'}（页面 ${entry.page || '?'}）`
      })
    } catch (e) {
      // 上报已落库，事故档读失败不能反过来让前端收到失败
      console.warn('[guardian] 前端异常汇总写事故档失败:', e.message)
    }
  }
  return { code: 0, message: 'ok', data: { count } }
}

/** 自愈动作：直接调一轮 watchLive 补位（冷启动失败/触发器失联都会被拉回） */
async function healWatch() {
  try {
    // 传 singlePass:true 避免 watchLive 等待 28s 做第 2 扫导致 25s 补跑超时误报
    const r = await withTimeout(
      cloud.callFunction({ name: 'watchLive', data: { singlePass: true } }),
      25 * 1000,
      'watchLive 补跑超时（>25s）'
    )
    return { action: 'watchLive-recalled', result: r.result || null, ok: true }
  } catch (e) {
    return { action: 'watchLive-recalled', error: String(e && e.message || e).slice(0, 200), ok: false }
  }
}

/**
 * 读多份运维档案：单份读失败不阻断其他判断。
 * 读失败 ≠ 文档不存在（坑 #18）：这里把失败如实收进 errors，
 * 由调用方决定「不做基于该档的自愈」，而不是当成空档。
 */
async function readStateDocs(ids) {
  const results = await Promise.allSettled(ids.map((id) => readStateDoc(id)))
  const docs = {}
  const errors = []
  ids.forEach((id, i) => {
    const r = results[i]
    if (r.status === 'fulfilled') {
      docs[id] = r.value
    } else {
      docs[id] = null
      errors.push({ id, error: String((r.reason && r.reason.message) || r.reason).slice(0, 200) })
    }
  })
  return { docs, errors }
}

/**
 * 写自检快照。
 * update 对不存在的文档是静默空操作（坑 #6）：updated=0 时再 add；
 * 并发首建撞 _id 则回退 update。比「先读再决定」少一次读、也少一个竞态窗口。
 */
async function writeGuardianSnapshot(patch) {
  const coll = db.collection(STATE_COLLECTION)
  const r = await coll.doc(GUARDIAN_DOC).update({ data: patch })
  if (r && r.stats && r.stats.updated > 0) return
  try {
    await coll.add({ data: { _id: GUARDIAN_DOC, ...patch } })
  } catch (e) {
    await coll.doc(GUARDIAN_DOC).update({ data: patch })
  }
}

/**
 * 1) 心跳年龄：watchLive 是否还在跑。
 * pacing 读失败时不做自愈——否则会把「数据库抖动」误判成「巡检停摆」，
 * 进而反向补跑 watchLive，白烧调用。
 */
async function checkHeartbeat({ at, pacing, readable, summary }) {
  if (!readable) {
    summary.checked.push({ key: 'heartbeat-age-min', value: 'read-failed' })
    return
  }
  const lastRound = Number(pacing && pacing.lastRoundAt) || 0
  const ageMin = MathRoundVal((at - lastRound) / 60000)
  summary.checked.push({ key: 'heartbeat-age-min', value: lastRound ? ageMin : 'never-run' })
  if (!lastRound || ageMin > HEARTBEAT_STALE_MIN) {
    summary.healed = await healWatch()
    summary.incidents.push({
      at, type: 'heartbeat-stale', level: 'warn',
      detail: `lastRoundAt 停摆 ${lastRound ? ageMin + ' 分钟' : '从未'}，已触发自动补跑`,
      healed: summary.healed && summary.healed.ok === true
    })
  }
}

/** 2) 查询连续失败指数退避是否已「卡在高位」 */
function checkFailStreak({ at, pacing, readable, summary }) {
  if (!readable) {
    summary.checked.push({ key: 'fail-streak', value: 'read-failed' })
    return
  }
  const streak = Number(pacing && pacing.failStreak) > 0 ? Number(pacing.failStreak) : 0
  summary.checked.push({ key: 'fail-streak', value: streak })
  if (streak >= 5) {
    summary.incidents.push({
      at, type: 'fail-streak', level: 'warn',
      detail: `连续 ${streak} 轮巡检失败，冷却已自动放大到 ${Number(pacing && pacing.waitUntil) > at ? (pacing && Math.round((Number(pacing.waitUntil) - at) / 60000)) : 0} 分钟——大概率抖音页面结构变更，需 AI/人接入修复`
    })
  }
}

/** 3) 无主关注（坑 #9 同类） */
function checkOrphans({ at, orphans, readable, summary }) {
  if (!readable) {
    summary.checked.push({ key: 'orphans', value: 'read-failed' })
    return
  }
  const orphanCount = Number(orphans && orphans.count) || 0
  summary.checked.push({ key: 'orphans', value: orphanCount })
  if (orphanCount > 0) {
    const ids = (orphans && Array.isArray(orphans.uniqueIds)) ? orphans.uniqueIds : []
    const more = orphans && orphans.sampled ? '（仅列样本）' : ''
    summary.incidents.push({
      at, type: 'orphans', level: 'info',
      detail: `存在 ${orphanCount} 条无主关注（已自动跳过订阅）：${ids.join(', ')}${more}`
    })
  }
}

/**
 * 4) 巡检表现：推送/失败异常 + 预算截断。
 * 截断事故按 24h 去重——主播数增长是持续状态，不必每轮刷新一条。
 */
function checkMetrics({ at, metrics, readable, summary }) {
  if (!readable || !metrics) return
  if (metrics.pushed > 0 && metrics.failedStreams && metrics.failedStreams > 2) {
    summary.incidents.push({
      at, type: 'push-under-fail', level: 'info',
      detail: `推送 ${metrics.pushed} 但失败 ${metrics.failedStreams} 主播——查是否抖音侧局部故障`
    })
  }
  const skipped = Number(metrics.skippedStreamers) || 0
  if (skipped > 0) {
    summary.incidents.push({
      at, type: 'round-truncated', level: 'warn',
      detail: `上一轮巡检预算用尽，跳过 ${skipped}/${Number(metrics.streamers) || 0} 个主播——需评估并发度或拆轮`,
      dedupeMs: 24 * 60 * 60 * 1000
    })
  }
}

/** 管理员/服务端门禁（仅限定时触发器、watchLive 看守调用或 ADMIN_OPENIDS 管理员执行自检） */
function isAuthorizedGuardianCaller() {
  const { OPENID } = cloud.getWXContext()
  if (!OPENID) return { ok: true }
  const raw = (process.env.ADMIN_OPENIDS || '').trim()
  if (!raw) return { ok: false, reason: '无权限执行 guardian 自检' }
  const admins = raw.split(',').map((s) => s.trim()).filter(Boolean)
  if (!admins.includes(OPENID)) return { ok: false, reason: '无权限执行 guardian 自检' }
  return { ok: true }
}

async function runGuardianCheck(event = {}) {
  const auth = isAuthorizedGuardianCaller()
  if (!auth.ok) {
    console.warn('[guardian] 拒绝未授权自检调用')
    return { code: -1, message: auth.reason, data: null }
  }
  const at = Date.now()
  const summary = { at, checked: [], incidents: [], healed: null, readErrors: [] }

  try {
    const { docs, errors } = await readStateDocs(['meta__pacing', 'meta__metrics', 'meta__orphans'])
    summary.readErrors = errors
    if (errors.length) {
      console.error('[guardian] 运维档案读取失败:', JSON.stringify(errors))
      summary.incidents.push({
        at, type: 'state-read-failed', level: 'warn',
        detail: `运维档案读取失败：${errors.map((e) => e.id).join('、')}（本轮不做心跳自愈，避免误判）`
      })
    }
    const failedIds = new Set(errors.map((e) => e.id))
    const ctx = { at, summary }
    await checkHeartbeat({ ...ctx, pacing: docs['meta__pacing'], readable: !failedIds.has('meta__pacing') })
    checkFailStreak({ ...ctx, pacing: docs['meta__pacing'], readable: !failedIds.has('meta__pacing') })
    checkOrphans({ ...ctx, orphans: docs['meta__orphans'], readable: !failedIds.has('meta__orphans') })
    checkMetrics({ ...ctx, metrics: docs['meta__metrics'], readable: !failedIds.has('meta__metrics') })
  } catch (e) {
    // 兜底：自检自身异常也要留下证据，绝不让 guardian 静默死掉
    summary.fatal = true
    summary.error = String((e && e.message) || e).slice(0, 200)
    console.error('[guardian] 自检异常:', e)
    summary.incidents.push({
      at, type: 'guardian-error', level: 'error',
      detail: `自检异常：${summary.error}`
    })
  } finally {
    // 事故增补
    for (const inc of summary.incidents) {
      try {
        await recordIncident(inc)
      } catch (e) {
        console.error('[guardian] 写入事故档失败:', e.message, inc.type)
      }
    }
    // 快照总是写：即使本轮异常，at 也要推进——它是「守护者还活着」的唯一证据。
    // 写失败只能记日志（数据库整体不可用时也无力回天）。
    try {
      await writeGuardianSnapshot({
        at: summary.at,
        summary: summary.checked,
        healed: summary.healed,
        incidentCount: summary.incidents.length,
        readErrors: summary.readErrors,
        error: summary.error || ''
      })
    } catch (e) {
      console.error('[guardian] 快照写入失败:', e.message)
    }
  }

  // 事件驱动唤醒运维 Agent：仅在本轮产生新事故或档案仍有未办事故时触发（健康态零调用）。
  // 由 watchLive.watchGuardian 补跑时传 skipOpsAgent:true，避免嵌套等待冲破 watchLive 的 20s 预算。
  if (!(event && event.skipOpsAgent === true)) {
    try {
      const elapsed = Date.now() - at
      const remainingBudget = 50 * 1000 - elapsed
      if (remainingBudget >= 8000) {
        let hasOpen = summary.incidents.length > 0
        if (!hasOpen) {
          const incDoc = await readStateDoc(INCIDENTS_DOC)
          const list = (incDoc && Array.isArray(incDoc.list)) ? incDoc.list : []
          hasOpen = list.some((x) => x && x.level !== 'resolved')
        }
        if (hasOpen) {
          const opsTimeout = Math.min(25 * 1000, remainingBudget)
          await withTimeout(
            cloud.callFunction({
              name: 'opsAgent',
              data: {
                trigger: 'guardian',
                justHealedWatch: !!(summary.healed && summary.healed.ok === true)
              }
            }),
            opsTimeout,
            `opsAgent 调用超时（>${Math.round(opsTimeout / 1000)}s）`
          )
        }
      }
    } catch (e) {
      console.warn('[guardian] 触发 opsAgent 失败（不影响自检主流程）:', e.message)
    }
  }

  return {
    code: summary.fatal ? -1 : 0,
    message: summary.fatal ? 'guardian-error' : 'guardian-check-done',
    data: summary
  }
}

exports.main = async (event = {}) => {
  // 前端崩溃上报走独立入口（不参与自检流程）
  if (event && event.action === 'clientError') return recordClientError(event)
  return runGuardianCheck(event)
}

/** 四舍五入，undefined 安全 */
function MathRoundVal(x) {
  return Number.isFinite(x) ? Math.round(x) : 0
}
