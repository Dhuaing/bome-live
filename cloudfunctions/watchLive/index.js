// 开播提醒云函数（定时触发器驱动）
//
// 取代本机 scripts/watch-live.js 的「必须开机」限制：
// - 每分钟由云开发定时触发器唤起（见 config.json triggers）
// - 跨用户读取云数据库 follows 集合（巡检的本职就是所有用户）
// - 状态查询复用 getStreamerStatus（云函数间调用，它自带 90s 缓存；
//   这里传 fresh=true 强制拿最新状态，避免缓存拖慢开播判定）
// - 判定复用 _shared/watch-rules（与本机脚本同一套规则）
// - 推送走微信订阅消息（一次性订阅：用户在小程序里点过「允许」才有额度）
// - 连续失败达到阈值记一条事故（只落日志/档案，不占用用户的通知额度）
//
// 状态与失败计数持久化在云数据库 watchState 集合（云函数实例可能被回收，
// 不能像本机脚本那样用进程内文件）。
//
// 部署：
//   微信开发者工具 → cloudfunctions/watchLive → 右键「上传并部署：云端安装依赖」
//   → 再右键该函数 → 「上传触发器」（首次部署必须做一次，否则 cron 不生效）
const cloud = require('wx-server-sdk')
const fs = require('fs')
const path = require('path')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const { evaluate, shouldAuditDecision } = require('./_shared/watch-rules')
const { buildSubsData } = require('./_shared/notify-data')
const { isDuplicateIncident } = require('./_shared/incidents')
const { MAX_AUDIT, buildAuditEntry, mergeAuditList } = require('./_shared/audit')
const { decideCooldownMinutes, computeWaitUntil, resolvePassPlan } = require('./_shared/pacing')
const { commitEvent } = require('./_shared/quota-ledger')
const { decideGuardianHeal } = require('./_shared/watchdog')
const { readDocOrNull } = require('./_shared/state-doc')
const { mapLimit, withTimeout } = require('./_shared/concurrency')
const { queryByUniqueId } = require('./_shared/douyin-ssr')

const FOLLOW_COLLECTION = 'follows'
const STATE_COLLECTION = 'watchState'
/** 订阅额度账本集合（docId = openid，一人一档） */
const QUOTA_COLLECTION = 'subsQuota'
const PAGE_SIZE = 100
/**
 * follows 游标分页的页数上限（防游标异常死循环）。
 * 200 页 = 2 万条，远超单轮 60s 能巡检的量；真到上限会 console.error 告警。
 */
const MAX_FOLLOW_PAGES = 200
// 自监控元数据文档（与用户状态同集合，docId 加 meta 前缀区分）：
// - PACING：下一轮是否跳过 + 每轮必写（哪怕跳轮），是定时器存活心跳
// - METRICS：最近一轮巡检的摘要与耗时，运行时调优的观测面
const PACING_DOC = 'meta__pacing'
const METRICS_DOC = 'meta__metrics'
/** 事故档案（与 guardian 共用；AI/值班从这份文档接手） */
const INCIDENTS_DOC = 'meta__incidents'
/** 事故档案上限（与 guardian 一致，防持续异常刷满挤掉新事故） */
const MAX_INCIDENTS = 50
/** 判定审计档案：最近 MAX_AUDIT 条值得复盘的判定（无 openid，独立于 CLS 保留期） */
const AUDIT_DOC = 'meta__audit'
/** 轮级互斥锁：同一时刻只允许一轮巡检在跑（guardian healWatch 补调与定时轮并发时防双推送双扣额度） */
const LOCK_DOC = 'meta__lock'
/** 轮锁自动过期：持锁轮被杀（实例回收/超时）后，最多这么久就有下一轮能接手 */
const LOCK_MS = 5 * 60 * 1000
/** guardian 的自检快照（由 guardian 每天 08:00/20:00 写） */
const GUARDIAN_DOC = 'meta__guardian'
/** 看守者档案：watchLive 补跑 guardian 的记录（守护者自己挂了不会知道） */
const WATCHDOG_DOC = 'meta__watchdog'

// 新环境兜底：集合缺失时自建（管理端 SDK），部署即可用
const { ensureCollection } = require('./_shared/ensure-collection')

/** 连续失败多少轮后记一条故障事故（只写 meta__incidents，不发订阅消息） */
const FAIL_INCIDENT_THRESHOLD = 3
/** 同一主播两次故障事故的最小间隔（同时作为事故去重窗口） */
const FAIL_INCIDENT_COOLDOWN_MS = 60 * 60 * 1000
/**
 * 无主关注档案里最多存几个 uniqueId 样本。
 * 全量写进单文档会随脏数据增长撑大文档（单文档有体积上限），
 * 而这份档案只用于「让人看见有人要修」，留样本 + 总数足够。
 */
const ORPHAN_SAMPLE_MAX = 20
/**
 * 单轮巡检预算：函数 timeout 60s = 42s 预算（支持轮内 28s 双扫）+ 18s 硬裕量
 * （留足 sendSubs 10s + finishRound + releaseRoundLock，防止触碰 60s 硬杀导致 5 分钟轮锁僵死）。
 */
const ROUND_BUDGET_MS = 42 * 1000
/**
 * 主播查询并发度。串行在主播数多时会把单轮拖到超时（实例硬杀 → 丢状态）；
 * 并发过高又容易触发抖音风控。4 路是吞吐与风险的折中。
 */
const STREAMER_CONCURRENCY = 4
/**
 * 单主播查询硬超时。getStreamerStatus 内部是「首页 cookie + 直播间页」
 * 多次 HTTP，每层都有超时，叠加起来可能超过单轮预算；这里在外层封顶，
 * 保证 35s 预算 + 15s 在途查询 + 收尾 < 60s 函数超时。
 */
const QUERY_TIMEOUT_MS = 15 * 1000
/**
 * 单条订阅消息发送硬超时。成功路径每条发送前已判轮级 deadline，但单条
 * openapi 调用本身没有上限；卡住时会一直占着本轮预算，极端情况拖过 60s
 * 被实例硬杀。10s 远高于正常耗时（实测单轮 3s 级），到点按可重试失败处理：
 * 不落状态，下一轮按旧 prev 重判补发。
 */
const SEND_TIMEOUT_MS = 10 * 1000

/** 运行配置：模板 ID / 跳转路径 / 模板字段映射（获得模板后填 watch-config.json） */
function loadWatchConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'watch-config.json'), 'utf8'))
  } catch (e) {
    console.warn('[watchLive] watch-config.json 读取失败，仅巡检不推送:', e.message)
    return {}
  }
}

// ────────────────────────── 数据读取 ──────────────────────────

/**
 * 拉取全部用户的关注记录。
 * 注意：这里刻意【不按 openid 过滤】——巡检服务的就是所有人；
 * 与 getUserFollows/toggleFollow 里「必须带 _openid」的防同户泄漏不冲突。
 *
 * 按 _id 游标分页（_id 唯一、不可变；新记录是 openid__uniqueId，老记录是自动 id，都可比较）：
 * - 旧实现 skip 分页：翻页途中有人增删关注 → 偏移错位，已有记录被静默漏读；
 * - orderBy('createdAt') 在值重复/缺失时顺序不稳定；
 * - count() 失败退化成单页 → 第一页之后的关注全部静默丢失。
 * 游标下，途中新增且 _id 落在游标之前的记录本轮看不到、下一轮补上；
 * 已存在的记录不会被跳过。读失败直接抛错（外层 error-backoff），不返回半截名单。
 */
async function listAllFollows() {
  const coll = db.collection(FOLLOW_COLLECTION)
  const _ = db.command
  const all = []
  let lastId = null
  for (let page = 0; page < MAX_FOLLOW_PAGES; page++) {
    const query = lastId === null ? coll : coll.where({ _id: _.gt(lastId) })
    const res = await query.orderBy('_id', 'asc').limit(PAGE_SIZE).get()
    const batch = (res && res.data) || []
    if (batch.length === 0) return all
    const tailId = batch[batch.length - 1]._id
    if (typeof tailId !== 'string' || (lastId !== null && !(tailId > lastId))) {
      throw new Error(`follows 游标未前进（lastId=${lastId}, tail=${tailId}），中止分页`)
    }
    all.push(...batch)
    if (batch.length < PAGE_SIZE) return all
    lastId = tailId
  }
  console.error(`[watchLive] follows 超过 ${MAX_FOLLOW_PAGES} 页（${all.length} 条）上限，本轮只巡检这部分，需扩容/拆轮`)
  return all
}

/**
 * 读一条 watchState 文档。
 * 不存在 → null；**其他读失败一律抛错**（坑 #18：把权限/网络错误当成空状态，
 * 会让节奏档失效绕冷却、让健康摘要误报「从未运行」）。
 */
async function getStateDoc(docId) {
  return readDocOrNull(db, STATE_COLLECTION, docId)
}

/** update 返回的命中行数（拿不到 stats 时按 0 处理，交给回读确认） */
function updatedCount(res) {
  return (res && res.stats && Number(res.stats.updated)) || 0
}

/**
 * 幂等写一条 watchState 文档（patch 合并）。
 *
 * 云开发 doc().update() 对不存在的文档是「静默成功」的空操作（不报错也不创建），
 * 所以每次 update 都要看命中行数；命中 0 行时再回读一次区分：
 *   - 文档在，只是 patch 与现值相同 → 写入目标已达成
 *   - 文档不在 → 绝不能当成功
 *
 * add 失败时不按错误码/文案判断「_id 已存在」（12-02 事故：冲突是通用 -502001，
 * duplicate 只在 errMsg 里），而是行为验证：改走 update，命中或回读确认文档存在
 * 才算并发首建竞态；否则抛出 add 的原始错误，交给外层 error-backoff。
 * 读失败照常抛错（坑 #18），不当成「不存在」。
 */
async function putStateDoc(docId, patch) {
  const coll = db.collection(STATE_COLLECTION)
  const existing = await readDocOrNull(db, STATE_COLLECTION, docId)
  if (existing) {
    const res = await coll.doc(docId).update({ data: patch })
    if (updatedCount(res) > 0) return
    if (await readDocOrNull(db, STATE_COLLECTION, docId)) return
    // 读后被并发删除：落到下面重新创建
  }
  try {
    await coll.add({ data: Object.assign({ _id: docId }, patch) })
  } catch (addErr) {
    let res
    try {
      res = await coll.doc(docId).update({ data: patch })
    } catch (updateErr) {
      console.warn('[watchLive] putStateDoc(' + docId + ') add 失败后补 update 也失败:', updateErr.message)
      throw addErr
    }
    if (updatedCount(res) > 0) return
    if (await readDocOrNull(db, STATE_COLLECTION, docId)) return
    throw addErr
  }
}

/** 删除一条 watchState 文档（失败静默，不阻断巡检） */
async function removeStateDoc(docId) {
  try {
    await db.collection(STATE_COLLECTION).doc(docId).remove()
  } catch (e) {
    // ignore
  }
}

// ────────────────────────── 轮级互斥锁 ──────────────────────────

/**
 * 抢占轮锁（CAS，并发安全）。
 *
 * 为什么不用「条件更新 lockUntil<now」一把梭：两个并发实例都能看到
 * 锁已过期、都写入新过期时间、都拿到 updated=1——条件更新做不了
 * compare-and-swap。这里把**旧值**放进更新条件：写是原子的，后写者
 * 的条件对着已被先写者改过的文档求值必然失配（updated=0）。
 *
 * 无文档时用 add 占位（自定义 _id 冲突即有人抢先）。
 * 三次尝试都失败 = 确有他轮持锁，直接放弃本轮。
 */
async function acquireRoundLock(now) {
  const coll = db.collection(STATE_COLLECTION)
  const _ = db.command
  const token = `${now.toString(36)}x${Math.floor(Math.random() * 1e9).toString(36)}`
  const lockUntil = now + LOCK_MS

  for (let attempt = 0; attempt < 3; attempt++) {
    // 读失败不再当「没有锁」：真·读不通时直接抛错（外层转 error-backoff），
    // 而不是走 add 撞 _id 冲突 → 重试 → 最后报「他人持锁」，
    // 把一次数据库故障伪装成「有别的轮在跑」（坑 #18）。
    const got = await readDocOrNull(db, STATE_COLLECTION, LOCK_DOC)
    const prev = got && Object.keys(got).length ? got : null

    if (prev && Number(prev.lockUntil) > now) {
      return { ok: false } // 他人持锁中
    }

    if (!prev) {
      try {
        await coll.add({ data: { _id: LOCK_DOC, lockUntil, lockToken: token, lockedAt: now } })
        return { ok: true, token }
      } catch (e) {
        continue // 已被并发抢建，重读再判
      }
    }

    // 已过期 → CAS 抢占：条件带旧值（字段缺失时按「无该字段」匹配）
    const cond = prev.lockUntil === undefined || prev.lockUntil === null
      ? { lockUntil: _.exists(false) }
      : { lockUntil: Number(prev.lockUntil) || 0 }
    try {
      const r = await coll.where({ _id: LOCK_DOC, ...cond })
        .update({ data: { lockUntil, lockToken: token, lockedAt: now } })
      if (r && r.stats && r.stats.updated > 0) return { ok: true, token }
    } catch (e) {
      // 条件更新失败按持锁失败处理，不中断巡检主流程
    }
  }
  return { ok: false }
}

/**
 * 释放轮锁（条件带 token：只释放自己还持有的锁）。
 * 轮被杀/超过 LOCK_MS 后锁自动过期，他轮可接手——过期后本函数的
 * 释放因 token 已被覆盖而自然空操作，不会误放他人刚抢到的锁。
 */
async function releaseRoundLock(token) {
  try {
    await db.collection(STATE_COLLECTION)
      .where({ _id: LOCK_DOC, lockToken: token })
      .update({ data: { lockUntil: 0, lockToken: '', releasedAt: Date.now() } })
  } catch (e) {
    console.warn('[watchLive] 释放轮锁失败（将由 LOCK_MS 过期兜底）:', e.message)
  }
}

// ────────────────────────── 看守 guardian ──────────────────────────

/**
 * 看守 guardian：它超出 26h 没自检就补跑一次。
 *
 * guardian 是「每天 08:00/20:00」的定时任务，它自己挂了不会有任何感知
 * （2026-11-05 触发器丢失，18 天无人发现，期间零告警）。watchLive 每分钟
 * 都在跑，是系统里唯一持续活着的进程，由它顺手看守最省事。
 *
 * 递归防护：guardian 发现心跳停摆会反向补跑 watchLive，嵌套那一轮必须被
 * 拦住。做法是**先写 lastHealAt 再调用**——嵌套轮读到刚写的时间戳会判成
 * cooldown（decideGuardianHeal 见 _shared/watchdog.js）。
 */
async function watchGuardian(now) {
  const [g, w] = await Promise.all([getStateDoc(GUARDIAN_DOC), getStateDoc(WATCHDOG_DOC)])
  const d = decideGuardianHeal({
    now,
    guardianAt: g && g.at,
    lastHealAt: w && w.lastHealAt
  })
  if (!d.heal) return d

  console.error(`[watchLive] guardian 停摆判定=${d.reason}，补跑一次 guardian`)
  // 先落「补跑中」：让嵌套的那一轮 watchLive 立刻进入冷却，切断递归
  await putStateDoc(WATCHDOG_DOC, { lastHealAt: now, lastHealOk: null, lastHealReason: d.reason })

  let ok = false
  let error = ''
  try {
    // 补跑也要有硬上限：guardian 若卡住，不能把本轮巡检的 60s 预算一起吃光；
    // 传 skipOpsAgent:true 避免 guardian 同步等待 LLM 拖超时（会导致误标 lastHealOk=false）。
    const r = await withTimeout(
      cloud.callFunction({ name: 'guardian', data: { skipOpsAgent: true } }),
      20 * 1000,
      'guardian 补跑超时（>20s）'
    )
    ok = !!(r && r.result && r.result.code === 0)
    if (!ok) error = `guardian 返回 code=${r && r.result && r.result.code}`
  } catch (e) {
    error = String((e && e.message) || e).slice(0, 200)
  }

  await putStateDoc(WATCHDOG_DOC, {
    lastHealAt: now,
    lastHealOk: ok,
    lastHealReason: d.reason,
    lastHealError: error,
    lastHealCheckedAt: Date.now()
  })
  if (!ok) console.error('[watchLive] 补跑 guardian 失败:', error)
  return { ...d, healed: ok, error }
}

// ────────────────────────── 状态查询 ──────────────────────────

/**
 * 进程内直连抓取抖音直播间 SSR 状态（复用 _shared/douyin-ssr 的 30 分钟单飞 Cookie 缓存）。
 * 传入 deadline 时按剩余预算动态夹紧超时，防止 Pass 2 的单次慢请求冲破 42s 轮级预算。
 */
async function queryStatus(uniqueId, deadline) {
  const remaining = deadline ? deadline - Date.now() - 1000 : QUERY_TIMEOUT_MS
  const timeoutMs = deadline
    ? Math.min(QUERY_TIMEOUT_MS, Math.max(4000, remaining))
    : QUERY_TIMEOUT_MS
  try {
    const info = await withTimeout(
      queryByUniqueId(uniqueId),
      timeoutMs,
      `查询超时（>${Math.ceil(timeoutMs / 1000)}s）`
    )
    if (!info) {
      return { ok: false, error: '查询失败：无数据' }
    }
    return { ok: true, info }
  } catch (e) {
    return { ok: false, error: e.message || '查询失败：抓取异常' }
  }
}

// ────────────────────────── 订阅消息推送 ──────────────────────────

/**
 * 发一条订阅消息。
 * 一次性订阅的额度模型：用户每点一次「允许」攒一条额度，这里消费一条。
 * 常见失败码：
 *   43101 用户未订阅/额度不足（正常现象，不重试、不告警）
 *   200014 模板 ID 无效（配置错误，日志高亮）
 */
async function sendSubs(openid, templateId, page, data, miniprogramState) {
  if (!templateId) return { ok: false, errCode: 'CONFIG', errMsg: '模板 ID 未配置' }
  try {
    // 单条 openapi 调用必须有上限：卡住会一直占着本轮预算，极端情况拖过 60s
    await withTimeout(
      cloud.openapi.subscribeMessage.send({
        touser: openid,
        templateId,
        page,
        data,
        miniprogramState
      }),
      SEND_TIMEOUT_MS,
      '订阅消息发送超时'
    )
    return { ok: true }
  } catch (e) {
    return { ok: false, errCode: e.errCode || String(e), errMsg: e.errMsg || e.message }
  }
}

/** 订阅额度记账：推送成功扣 1 条（43101 表示平台侧已无额度 → 账本归零校准） */
async function recordQuotaEvent(openid, type) {
  try {
    await commitEvent(db, QUOTA_COLLECTION, openid, { type })
  } catch (e) {
    // 账本失败不影响推送主链路；显示层面宁虚低不虚高
    console.warn(`[watchLive] 额度记账失败 openid=${openid.slice(0, 6)}… type=${type}:`, e.message)
  }
}

// ────────────────────────── 主流程 ──────────────────────────

/**
 * 构造一条主播级查询失败事故（只构造，不落库）。
 *
 * 4 路并发巡检时，各主播以前各自对 meta__incidents 做「读整表 → 插一条 → 写回」，
 * 同一轮几个主播同时失败就会互相覆盖、丢事故。现在只往本轮 incidentEntries
 * 里 push，由 finishRound 统一合并、一次写入（与 auditEntries 同一模式）。
 */
function buildStreamIncident(uniqueId, failCount, error, at) {
  return {
    at,
    type: `stream-fail:${uniqueId}`,
    level: 'warn',
    detail: `${uniqueId} 连续 ${failCount} 轮查询失败：${String(error || '').slice(0, 120)}`,
    dedupeMs: FAIL_INCIDENT_COOLDOWN_MS
  }
}

/**
 * 把一批事故合并进现有列表（纯函数）。
 * 按时间从旧到新逐条过 isDuplicateIncident（同时对本批内部去重），
 * 新的在前，封口 MAX_INCIDENTS；dedupeMs 只是去重策略，不落库。
 * @returns {{list: object[], added: number}}
 */
function mergeIncidents(list, entries) {
  let merged = Array.isArray(list) ? list.slice() : []
  let added = 0
  const sorted = entries.slice().sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))
  for (const entry of sorted) {
    if (isDuplicateIncident(merged, entry, entry.at)) continue
    const { dedupeMs: _dedupeMs, ...stored } = entry
    merged = [stored, ...merged]
    added++
  }
  return { list: merged.slice(0, MAX_INCIDENTS), added }
}

/**
 * 本轮事故一次性落库。全是重复则不写。
 * 写档案失败只告警，不影响巡检主链路（事故内容已在 console.error 里留痕）。
 */
async function flushStreamIncidents(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return
  try {
    const prev = await getStateDoc(INCIDENTS_DOC)
    const { list, added } = mergeIncidents(prev && prev.list, entries)
    if (added === 0) return
    await putStateDoc(INCIDENTS_DOC, { list, updatedAt: Date.now() })
  } catch (e) {
    console.warn('[watchLive] 写事故档案失败（本轮 ' + entries.length + ' 条未落库，内容见上方 console.error）:', e.message)
  }
}

/**
 * 一个主播的查询失败处理：累计计数，达到阈值后记一条事故档案。
 *
 * 只落日志/事故，绝不发给关注者：
 * - 回退主开播模板会把「开播查询异常」当成开播通知发给用户，还会消耗
 *   用户的一次性订阅额度（额度是模板级全局池，会挤掉真实开播提醒）；
 * - 告警模板未配置时，正确做法是让运维看见（meta__incidents + 云函数日志），
 *   而不是拿用户的通知通道试错。
 * 失败计数照常落库；主播恢复后由 handleStreamSuccess 清除。
 */
async function handleStreamFailure(uniqueId, error, incidentEntries = []) {
  const docId = `fail__${uniqueId}`
  const prev = (await getStateDoc(docId)) || {}
  const failCount = (prev.failCount || 0) + 1
  const failedAt = Date.now()
  const lastAlertAt = prev.lastAlertAt || 0
  const shouldRecord =
    failCount === FAIL_INCIDENT_THRESHOLD ||
    (failCount > FAIL_INCIDENT_THRESHOLD && failedAt - lastAlertAt > FAIL_INCIDENT_COOLDOWN_MS)

  const patch = {
    uniqueId,
    failCount,
    lastError: String(error || '').slice(0, 200),
    failedAt
  }
  // 冷却时刻与计数一次写入（与事故去重双保险，防同一主播每小时重复记事故）
  if (shouldRecord) patch.lastAlertAt = failedAt
  await putStateDoc(docId, patch)
  if (!shouldRecord) return

  console.error(`[watchLive] ${uniqueId} 连续失败 ${failCount} 轮: ${error}`)
  incidentEntries.push(buildStreamIncident(uniqueId, failCount, error, failedAt))
}

/**
 * 判断非推送轮的状态文档是否完全未变化（可跳过冗余 DB 写）。
 * 额外校验 prev.uniqueId === uniqueId，确保缺少字段的历史文档首轮自动补齐。
 */
function isStateUnchanged(prev, next, uniqueId) {
  return !!(
    prev &&
    prev.uniqueId === uniqueId &&
    prev.status === next.status &&
    (prev.roomTitle || '') === (next.roomTitle || '') &&
    (prev.sessionKey || 0) === (next.sessionKey || 0) &&
    (prev.lastPushAt || 0) === (next.lastPushAt || 0)
  )
}

/** 一个主播的查询成功处理：清失败计数，逐用户判定 + 推送 */
async function handleStreamSuccess(uniqueId, subscribers, info, config, roundStartedAt, deadline, auditEntries = []) {
  await removeStateDoc(`fail__${uniqueId}`)

  let pushed = 0
  for (const openid of subscribers) {
    // 预算用尽：剩余订阅者不写状态（保持旧 prev），下一轮按旧状态重判。
    // 推送是 at-least-once 语义，宁可晚一轮也不在超时前仓促写半截状态。
    if (deadline && Date.now() >= deadline) {
      console.warn(`[watchLive] 本轮预算用尽，${uniqueId} 剩余订阅者下轮重试`)
      break
    }
    const docId = `${openid}__${uniqueId}`
    const prev = await getStateDoc(docId)
    const { next, notify, decision } = evaluate(prev, info)

    // 记录状态转场与会触发提醒的判定，便于从云函数日志复盘误报。
    // 不写 openid、完整直播间标题或订阅额度；uniqueId 是公开主播标识。
    const auditWorthy = shouldAuditDecision(prev, decision, notify)
    /** 同一条判定同时写 CLS 日志与 meta__audit（两条通道，隐私字段一致） */
    const recordAudit = (result, errCode) => {
      if (!auditWorthy) return
      auditEntries.push(buildAuditEntry({
        roundAt: roundStartedAt,
        uniqueId,
        decision,
        notify,
        result,
        errCode,
        at: decision.checkedAt
      }))
    }
    if (auditWorthy) {
      console.log('[watchLive] 判定审计:', JSON.stringify({
        uniqueId,
        // 本轮巡检起点 + 本条判定时刻：让单行日志自带「哪一轮、什么时候」
        roundAt: roundStartedAt,
        checkedAt: decision.checkedAt,
        reason: decision.reason,
        previousStatus: decision.previousStatus,
        currentStatus: decision.currentStatus,
        previousStartTime: decision.previousStartTime,
        startTime: decision.startTime,
        driftMs: decision.driftMs,
        titlesComparable: decision.titlesComparable,
        sameTitle: decision.sameTitle,
        notify
      }))
    }

    const page = (config.page || '').includes('{uniqueId}')
      ? (config.page || '').replace('{uniqueId}', uniqueId)
      : config.page || 'pages/home/index'

    if (!notify) {
      // 不推送：状态/标题/场次锚点完全未变时跳过冗余写库（30s 双扫下省 ~90% 无效 DB 写）
      recordAudit('not-pushed', 0)
      if (!isStateUnchanged(prev, next, uniqueId)) {
        await putStateDoc(docId, { openid, uniqueId, ...next })
      }
      continue
    }

    // 要推送：改为「先推送、按结果落状态」的写时序。
    // 旧时序（先写状态再推）的坑：实例在写状态后、推送前被杀 → 状态已是
    // 「本场次已推」，下轮不再判推 → 推送永久丢失（丢的是用户攒的额度）。
    // 新时序按推送结果分档：
    // - ok            → 写 next（lastPushAt 锚点由 evaluate 带上，合并窗靠它）
    // - 43101（没额度）→ 归零账本 + 写 next：锚点保留防掉线重开时的重试风暴
    // - CONFIG/200014/47003 → 写 next + break：配置/参数问题对所有人都会失败，
    //   继续刷只会烧调用；落 next 防止配置修复后同轮补推刷量
    // - 其他瞬时失败  → 不写状态：下轮按旧 prev 重判自动重试（at-least-once，
    //   宁可重复判定也不丢推送）
    const r = await sendSubs(
      openid,
      config.templateId,
      page,
      buildSubsData(info, config.keys),
      config.miniprogramState || 'formal'
    )
    if (r.ok) {
      pushed += 1
      recordAudit('sent', 0)
      console.log('[watchLive] 提醒发送结果:', JSON.stringify({ uniqueId, roundAt: roundStartedAt, result: 'sent', errCode: 0 }))
      await recordQuotaEvent(openid, 'spend')
      await putStateDoc(docId, { openid, uniqueId, ...next })
    } else if (r.errCode === 43101) {
      // 平台确认没有额度：账本归零校准（防账本虚高）
      recordAudit('no-quota', r.errCode)
      console.warn('[watchLive] 提醒发送结果:', JSON.stringify({ uniqueId, roundAt: roundStartedAt, result: 'no-quota', errCode: r.errCode, errMsg: String(r.errMsg || '').slice(0, 120) }))
      await recordQuotaEvent(openid, 'zero')
      await putStateDoc(docId, { openid, uniqueId, ...next })
    } else if (r.errCode === 'CONFIG' || r.errCode === 200014 || r.errCode === 47003) {
      recordAudit('failed-final', r.errCode)
      console.warn('[watchLive] 提醒发送结果:', JSON.stringify({ uniqueId, roundAt: roundStartedAt, result: 'failed-final', errCode: r.errCode, errMsg: String(r.errMsg || '').slice(0, 120) }))
      console.error(`[watchLive] 推送配置问题(${r.errCode})，落状态并跳过本主播后续用户以防刷量`)
      await putStateDoc(docId, { openid, uniqueId, ...next })
      break
    } else {
      recordAudit('failed-retryable', r.errCode)
      console.warn('[watchLive] 提醒发送结果:', JSON.stringify({ uniqueId, roundAt: roundStartedAt, result: 'failed-retryable', errCode: r.errCode, errMsg: String(r.errMsg || '').slice(0, 120) }))
      console.warn(`[watchLive] 推送失败 err=${r.errCode}（状态未落，下轮重试）`)
    }
  }
  return pushed
}

exports.main = async (event = {}) => {
  const config = loadWatchConfig()
  const roundStartedAt = Date.now()
  const singlePass = !!(event && event.singlePass === true)
  try {
    // 集合兜底：follows / watchState 不存在则自建（首次部署后的第一轮会跑这里）
    await ensureCollection(db, FOLLOW_COLLECTION)
    await ensureCollection(db, STATE_COLLECTION)

    // ── 轮锁：同一时刻只允许一轮巡检在跑 ──
    // guardian healWatch 补调与每分钟定时轮并发时，无锁会双巡检双推送
    // （双扣用户额度）。拿不到锁直接返回：持锁轮负责本轮巡检。
    // 持锁轮被硬杀时锁由 LOCK_MS 过期兜底，不会永久卡死。
    const lock = await acquireRoundLock(roundStartedAt)
    if (!lock.ok) {
      console.log('[watchLive] 已有另一轮持有轮锁，本轮跳过')
      return { code: 0, message: 'lock-skip', pushed: 0 }
    }

    // 无论本轮怎么退出（正常/异常）都释放锁；实例被硬杀时由 LOCK_MS 过期兜底
    try {
      return await runRound(config, roundStartedAt, { singlePass })
    } finally {
      await releaseRoundLock(lock.token)
    }
  } catch (err) {
    console.error('[watchLive] 本轮异常:', err)
    // 定时触发场景下抛错会记录在云函数日志里，可被开发者工具看到。
    // 异常轮也退避，避免抖音侧故障时每分钟白烧触发器调用。
    // （failStreak 用现读值：本轮内 PACING 可能已被更新过。
    //   历史 bug：pacing 曾声明在 try 块内，此处越界引用 → ReferenceError
    //   被本 try 静默吞掉，「异常轮退避」整段是死代码）
    try {
      const prevPacing = await getStateDoc(PACING_DOC)
      const failStreak = (Number(prevPacing && prevPacing.failStreak) > 0 ? Number(prevPacing.failStreak) : 0) + 1
      const cooldownMinutes = decideCooldownMinutes({ anyLiving: false, anyFailed: true, failStreak }, config.pacing)
      await putStateDoc(PACING_DOC, {
        waitUntil: computeWaitUntil(roundStartedAt, cooldownMinutes),
        lastRoundAt: Date.now(),
        mode: 'error-backoff',
        failStreak
      })
    } catch (e) {
      // 状态写入失败不影响返回
    }
    return { code: -1, message: err.message || 'watchLive 异常' }
  }
}

/**
 * 关注记录 → 按主播聚合的 openid 集合。
 *
 * 同一主播多个用户关注：查询一次、状态各判各的。
 * 无主记录（_openid 缺失，坑 #9 同类）跳过——不生成 undefined__* 状态档，
 * 但计数上报（meta__orphans），系统自己把坏数据点亮而不是埋着。
 * Set 去重：同一用户对同一主播存在重复关注记录时（历史脏数据），
 * 只巡检/推送一次——重复推送会双扣用户额度。
 * String() 包裹：_openid 理论上可非字符串，后续 slice/拼接统一在此归一。
 */
function groupFollows(follows) {
  const orphans = []
  const byStreamer = new Map()
  for (const f of follows) {
    const id = f && f.uniqueId
    if (!id) continue
    if (!f._openid) {
      orphans.push(id)
      continue
    }
    const openid = String(f._openid)
    if (!byStreamer.has(id)) byStreamer.set(id, new Set())
    byStreamer.get(id).add(openid)
  }
  return { byStreamer, orphans }
}

/** 无主关注档案：只存样本，防单文档膨胀（坑 #18 延伸） */
async function recordOrphans(orphans) {
  console.error(`[watchLive] 发现 ${orphans.length} 条无主关注（_openid 缺失，跳过巡检订阅）: ${orphans.join(', ')}`)
  await putStateDoc('meta__orphans', {
    count: orphans.length,
    uniqueIds: orphans.slice(0, ORPHAN_SAMPLE_MAX),
    sampled: orphans.length > ORPHAN_SAMPLE_MAX,
    lastSeenAt: Date.now()
  })
}

/**
 * 记一次主播级失败（含事故档案）。自身不抛错——单主播的落库异常不能
 * 拖垮整轮并发任务，也不能让失败计数双写。
 */
async function recordStreamFailure(uniqueId, error, stats, incidentEntries) {
  stats.failedStreams += 1
  try {
    await handleStreamFailure(uniqueId, error, incidentEntries)
  } catch (e) {
    console.error(`[watchLive] 失败计数落库异常 ${uniqueId}:`, e.message)
  }
}

/**
 * 有限并发巡检 + 轮级预算。
 * deadline 到点后剩余主播只计入 skippedStreamers，不查询、不写状态，
 * 下一轮按旧 prev 重判即可（不会漏推送，只是晚一轮）。
 */
async function inspectStreamers(byStreamer, config, roundStartedAt, deadline, auditEntries, incidentEntries) {
  const stats = { pushed: 0, failedStreams: 0, livingStreams: 0, skippedStreamers: 0 }
  await mapLimit(Array.from(byStreamer.entries()), STREAMER_CONCURRENCY, async ([uniqueId, openidSet]) => {
    if (Date.now() >= deadline) {
      stats.skippedStreamers += 1
      return
    }
    const openids = Array.from(openidSet)
    try {
      const q = await queryStatus(uniqueId, deadline)
      if (!q.ok) {
        await recordStreamFailure(uniqueId, q.error, stats, incidentEntries)
        return
      }
      if (q.info && q.info.status === 'living') stats.livingStreams += 1
      stats.pushed += await handleStreamSuccess(
        uniqueId,
        openids,
        q.info,
        config,
        roundStartedAt,
        deadline,
        auditEntries
      )
    } catch (e) {
      // 查询/判定/推送的意外异常：收敛到本主播，不让整轮 reject
      console.error(`[watchLive] 主播 ${uniqueId} 处理异常:`, e && e.message)
      await recordStreamFailure(uniqueId, (e && e.message) || String(e), stats, incidentEntries)
    }
  })
  return stats
}

/** 落本轮结果：日志 + 下一轮冷却 + 运行指标 */
async function finishRound({ config, roundStartedAt, followsCount, byStreamer, orphans, pacing, stats, passesRun, auditEntries, incidentEntries }) {
  console.log(
    `[watchLive] 本轮完成：主播 ${byStreamer.size} 个 / 用户记录 ${followsCount} 条，扫 ${passesRun} 轮，推送 ${stats.pushed} 条（roundAt=${roundStartedAt}）`
  )

  // 连败轮数计数：任何一轮没有失败就清零；持续失败时指数退避由 pacing 纯函数处理
  const prevStreak = Number(pacing && pacing.failStreak) > 0 ? Number(pacing.failStreak) : 0
  const failStreak = stats.failedStreams > 0 ? prevStreak + 1 : 0
  let cooldownMinutes = decideCooldownMinutes(
    { anyLiving: stats.livingStreams > 0, anyFailed: stats.failedStreams > 0, failStreak },
    config.pacing
  )
  let mode = stats.failedStreams > 0 ? 'fail-backoff' : (stats.livingStreams > 0 ? 'active' : 'idle')

  // 预算用尽 ≠ 空闲：按 active 节奏尽快续扫剩余主播
  if (stats.skippedStreamers > 0 && stats.failedStreams === 0) {
    const resumeMinutes = Math.max(1, Number(config.pacing && config.pacing.activeMinutes) || 1)
    cooldownMinutes = Math.min(cooldownMinutes, resumeMinutes)
    mode = 'deadline-truncated'
  }

  // 用 computeWaitUntil 锚定 roundStartedAt（<=1 写 0，>1 扣 15s 抖动裕量，防坑 #40 跳轮漂移）
  await putStateDoc(PACING_DOC, {
    waitUntil: computeWaitUntil(roundStartedAt, cooldownMinutes),
    lastRoundAt: Date.now(),
    mode,
    failStreak
  })
  await putStateDoc(METRICS_DOC, {
    startedAt: roundStartedAt,
    durationMs: Date.now() - roundStartedAt,
    streamers: byStreamer.size,
    records: followsCount,
    pushed: stats.pushed,
    failedStreams: stats.failedStreams,
    livingStreams: stats.livingStreams,
    passesRun,
    // 本轮因预算用尽未巡检的主播数（>0 说明需要扩并发/拆轮）
    skippedStreamers: stats.skippedStreamers,
    // 无主关注自检（坑 #9 同类）：>0 时需要人工介入重绑/清理
    orphans: orphans.length,
    mode,
    nextCooldownMinutes: cooldownMinutes
  })

  // 事故档案落库：本轮所有主播的事故合并后一次写入（并发安全，见 buildStreamIncident）
  await flushStreamIncidents(incidentEntries)

  // 判定审计落库：只写「值得复盘」的条目，一轮最多写一次。
  // 独立于 CLS 日志保留期；失败不影响本轮结果。
  if (Array.isArray(auditEntries) && auditEntries.length > 0) {
    try {
      const prevAudit = await getStateDoc(AUDIT_DOC)
      const list = mergeAuditList(prevAudit && prevAudit.list, auditEntries, MAX_AUDIT)
      await putStateDoc(AUDIT_DOC, { list, updatedAt: Date.now() })
    } catch (e) {
      console.warn('[watchLive] 写判定审计档案失败:', e.message)
    }
  }

  return {
    code: 0,
    message: 'success',
    pushed: stats.pushed,
    mode,
    nextCooldownMinutes: cooldownMinutes,
    orphans: orphans.length,
    skippedStreamers: stats.skippedStreamers
  }
}

/** 一轮巡检主体（持锁成功后才会进来）：看守 → 节奏门 → 巡检 → 自我调优 */
async function runRound(config, roundStartedAt, opts = {}) {
  const deadline = roundStartedAt + ROUND_BUDGET_MS

  // ── 1) 看守 guardian：放在节奏门之前 ──
  // 冷却期内也要检查，否则「巡检在正常跳轮 + guardian 已死」会互相掩盖。
  // 失败只记日志，不影响本轮巡检。
  try {
    await watchGuardian(roundStartedAt)
  } catch (e) {
    console.warn('[watchLive] watchdog 检查失败（不影响巡检）:', e.message)
  }

  // ── 2) 节奏门：冷却期内只刷新心跳不巡检，省 QPS ──
  // 注意：即使跳轮也必须写 PACING 文档——它是「定时器是否还活着」的心跳证据。
  // 读失败不降级成「没有冷却」（坑 #18）：那样每轮都会全量巡检、白烧调用量，
  // 异常应该抛给外层写 error-backoff，而不是被当成「第一次运行」。
  const pacing = await getStateDoc(PACING_DOC)
  if (pacing && Number(pacing.waitUntil) > roundStartedAt) {
    await putStateDoc(PACING_DOC, {
      lastRoundAt: roundStartedAt,
      waitUntil: pacing.waitUntil,
      mode: 'cooldown'
    })
    console.log(`[watchLive] 冷却期至 ${new Date(Number(pacing.waitUntil)).toISOString()}，本轮跳过（roundAt=${roundStartedAt}）`)
    return { code: 0, message: 'pacing-skip', pushed: 0 }
  }

  // ── 3) 拉取并分组 ──
  const follows = await listAllFollows()
  if (follows.length === 0) {
    // 空名单也进入冷却，空转每分钟查询集合没意义
    const cooldownMinutes = decideCooldownMinutes({ anyLiving: false, anyFailed: false }, config.pacing)
    await putStateDoc(PACING_DOC, {
      waitUntil: computeWaitUntil(roundStartedAt, cooldownMinutes),
      lastRoundAt: roundStartedAt,
      mode: 'idle-empty'
    })
    console.log('[watchLive] 关注列表为空，本轮跳过')
    return { code: 0, message: 'empty', pushed: 0 }
  }

  const { byStreamer, orphans } = groupFollows(follows)
  if (orphans.length > 0) await recordOrphans(orphans)

  // ── 4) 查询 + 判定（有限并发 + 受控轮内 30s 双扫） ──
  const auditEntries = []
  const incidentEntries = []
  const passPlan = resolvePassPlan(config.pacing, byStreamer.size)
  let passesRun = 1
  const stats = await inspectStreamers(byStreamer, config, roundStartedAt, deadline, auditEntries, incidentEntries)

  // 仅当未传 singlePass、第 1 扫全成功且剩余预算充裕时，等待到 passIntervalSec（~28s）后补做第 2 扫，
  // 把开播通知平均延迟从分钟级压到 ~15 秒（上限 30 秒），且不增加云函数调用次数。
  if (!opts.singlePass && passPlan.passes > 1 && stats.failedStreams === 0 && stats.skippedStreamers === 0) {
    const waitMs = roundStartedAt + passPlan.intervalMs - Date.now()
    if (waitMs > 0 && Date.now() + waitMs + 10000 < deadline) {
      await new Promise((resolve) => setTimeout(resolve, waitMs))
      passesRun = 2
      const pass2 = await inspectStreamers(byStreamer, config, roundStartedAt, deadline, auditEntries, incidentEntries)
      stats.pushed += pass2.pushed
      stats.failedStreams += pass2.failedStreams
      stats.livingStreams = pass2.skippedStreamers > 0
        ? Math.max(stats.livingStreams, pass2.livingStreams)
        : pass2.livingStreams
      stats.skippedStreamers += pass2.skippedStreamers
    }
  }

  // ── 5) 落结果并自我调优 ──
  return finishRound({
    config,
    roundStartedAt,
    followsCount: follows.length,
    byStreamer,
    orphans,
    pacing,
    stats,
    passesRun,
    auditEntries,
    incidentEntries
  })
}

// test-only: exposed for scripts/watch-live.internals.test.js, not part of the runtime API
exports._internals = { putStateDoc, mergeIncidents, listAllFollows, isStateUnchanged }
