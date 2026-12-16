/**
 * 额度记账失败 → 内部事故档（`watchState/meta__incidents`）
 *
 * 背景（2026-12-02）：老用户攒额度连续失败 15 天，唯一的信号是用户 toast
 * 「额度同步暂未完成」+ 云函数日志，没有任何内部记录，最后靠用户来报。
 *
 * 这里的定位是「最短可见闭环」：
 * - 失败写进现有事故档，由 duty 值班报告 / 管理员读数消费
 * - 不新建集合、不经过订阅消息通道（不占用户提醒额度、不打扰用户）
 * - 不记录 openid / requestId；错误文本里的 openid 一律打码
 * - 24h 去重：持续故障每天最多 1 条，不会刷满 meta__incidents 的 50 条上限
 *
 * 写入失败由调用方 best-effort 兜底（本模块只负责抛错），绝不改变账本语义。
 */
const { isDuplicateIncident } = require('./incidents')
const { readDocOrNull } = require('./state-doc')

const COLLECTION = 'watchState'
const DOC_ID = 'meta__incidents'
const MAX_INCIDENTS = 50
/** 同类型事故的判重窗口：1 天 1 条，既能看到复发，又不刷屏 */
const DEDUPE_MS = 24 * 60 * 60 * 1000
const DETAIL_MAX = 160

/**
 * 错误摘要脱敏：按已知 openid 精确替换 + 兜底打码 openid 形状的串，
 * 再压空白、截断。事故档可能被写进运维日志/交给外部模型排查，
 * 不能把用户标识带出去。
 */
function summarizeError(err, openid) {
  const raw = (err && (err.errMsg || err.message)) || String(err == null ? '' : err)
  let s = String(raw)
  if (openid) s = s.split(openid).join('<openid>')
  s = s.replace(/o[A-Za-z0-9_-]{20,}/g, '<openid>')
  return s.replace(/\s+/g, ' ').trim().slice(0, DETAIL_MAX)
}

/**
 * 纯函数：构造事故条目。
 * `dedupeMs` 只参与判重，recordQuotaIncident 落库前会剥掉。
 *
 * @param {{stage?: string, err?: unknown, openid?: string, at: number}} input
 */
function buildQuotaIncident({ stage, err, openid, at }) {
  const code = err && (err.errCode !== undefined ? err.errCode : err.code)
  const codeText = code === undefined || code === null ? '' : `${code} `
  const stageText = stage ? `（${stage}）` : ''
  return {
    at: Number(at) || Date.now(),
    type: 'quota-earn-fail',
    level: 'warn',
    detail: `额度记账失败${stageText}：${codeText}${summarizeError(err, openid) || '(无错误信息)'}`,
    dedupeMs: DEDUPE_MS
  }
}

/**
 * 追加一条额度事故。
 * @returns {Promise<boolean>} true=确实写了；false=窗口内已有同类未办事故
 */
async function recordQuotaIncident(db, input) {
  const entry = buildQuotaIncident(input)
  const prev = await readDocOrNull(db, COLLECTION, DOC_ID) // 读失败会抛，交给调用方兜底
  const list = prev && Array.isArray(prev.list) ? prev.list : []
  if (isDuplicateIncident(list, entry, entry.at)) return false

  const { dedupeMs: _dedupeMs, ...stored } = entry
  const patch = { list: [stored, ...list].slice(0, MAX_INCIDENTS), updatedAt: stored.at }

  if (prev) {
    const r = await db.collection(COLLECTION).doc(DOC_ID).update({ data: patch })
    if (r && r.stats && r.stats.updated > 0) return true
  }
  try {
    // 首次建档；与 guardian 并发首建时可能撞 _id，退回复读合并
    await db.collection(COLLECTION).add({ data: { _id: DOC_ID, ...patch } })
    return true
  } catch (e) {
    const latest = await readDocOrNull(db, COLLECTION, DOC_ID)
    const latestList = latest && Array.isArray(latest.list) ? latest.list : []
    if (isDuplicateIncident(latestList, entry, entry.at)) return false
    const merged = {
      list: [stored, ...latestList].slice(0, MAX_INCIDENTS),
      updatedAt: stored.at
    }
    const r = await db.collection(COLLECTION).doc(DOC_ID).update({ data: merged })
    if (r && r.stats && r.stats.updated > 0) return true
    throw e
  }
}

module.exports = {
  recordQuotaIncident,
  buildQuotaIncident,
  summarizeError,
  DEDUPE_MS,
  DETAIL_MAX
}
