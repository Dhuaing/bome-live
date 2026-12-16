'use strict'
// watchLive 内部函数单测：putStateDoc / mergeIncidents / listAllFollows
// 拦截 Module._load 注入假的 wx-server-sdk：不触网、不依赖云环境。
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const Module = require('module')

const INDEX = path.join(__dirname, '..', 'cloudfunctions', 'watchLive', 'index.js')
const SRC = fs.readFileSync(INDEX, 'utf8')
const { NOT_EXIST_CODE } = require('../cloudfunctions/_shared/state-doc')

/** 从源码读顶层常量（字符串/整数字面量），读不到返回 undefined */
function constOf(name) {
  const line = SRC.split('\n').find((l) => l.trim().startsWith('const ' + name + ' '))
  if (!line) return undefined
  const raw = line.slice(line.indexOf('=') + 1).trim().replace(/;$/, '')
  const q = raw[0]
  if (q === "'" || q === '`' || q === '"') return raw.slice(1, raw.indexOf(q, 1))
  const n = Number(raw.split(' ')[0].replace(/_/g, ''))
  return Number.isFinite(n) ? n : undefined
}

// ────────────────────────── 假数据库 ──────────────────────────

// 与 _shared/state-doc.js 共用同一个「不存在」错误码，避免假实现和源码漂移。
// 文案刻意不含 not exists / does not exist：让测试真正走 errCode 分支，
// 而不是被字符串兜底掩盖。
function notFoundError(id) {
  const msg = `document.get:fail document _id ${id} missing`
  const e = new Error(msg)
  e.errCode = NOT_EXIST_CODE
  e.errMsg = msg
  return e
}

function dupError(id) {
  const msg = `collection.add:fail -502001 database request fail. E11000 duplicate key error _id: ${id}`
  const e = new Error(msg)
  e.errCode = -502001
  e.errMsg = msg
  return e
}

function createFake() {
  const fake = { store: new Map(), calls: [], hooks: {} }
  let seq = 0
  const clone = (v) => JSON.parse(JSON.stringify(v))
  const tbl = (name) => {
    if (!fake.store.has(name)) fake.store.set(name, new Map())
    return fake.store.get(name)
  }
  // 每个操作先记录，再交给 hook（hook 可调用 impl 走默认实现）
  const run = async (op, info, impl) => {
    fake.calls.push({ op, ...info })
    const h = fake.hooks[op]
    return h ? h(info, impl) : impl()
  }
  fake.reset = () => { fake.store.clear(); fake.calls.length = 0; fake.hooks = {} }
  fake.seed = (name, docs) => { const t = tbl(name); for (const d of docs) t.set(d._id, clone(d)) }
  fake.drop = (name, id) => tbl(name).delete(id)
  fake.peek = (name, id) => { const d = tbl(name).get(id); return d ? clone(d) : null }
  fake.ops = (op) => fake.calls.filter((c) => c.op === op)

  const command = { gt: (v) => ({ $gt: v }) }
  function matches(doc, cond) {
    for (const [k, v] of Object.entries(cond || {})) {
      if (v && typeof v === 'object' && '$gt' in v) { if (!(doc[k] > v.$gt)) return false }
      else if (doc[k] !== v) return false
    }
    return true
  }
  function query(name, state) {
    return {
      where: (cond) => query(name, { ...state, where: cond }),
      orderBy: (field, dir) => query(name, { ...state, orderBy: [field, dir] }),
      limit: (n) => query(name, { ...state, limit: n }),
      get: () => run('query', { coll: name, ...state }, async () => {
        let rows = [...tbl(name).values()].filter((d) => matches(d, state.where))
        if (state.orderBy) {
          const [f, dir] = state.orderBy
          const sign = dir === 'desc' ? -1 : 1
          rows.sort((a, b) => (a[f] < b[f] ? -1 : a[f] > b[f] ? 1 : 0) * sign)
        }
        if (state.limit != null) rows = rows.slice(0, state.limit)
        return { data: rows.map(clone) }
      })
    }
  }
  function collection(name) {
    return {
      ...query(name, {}),
      doc: (id) => ({
        get: () => run('get', { coll: name, id }, async () => {
          const d = tbl(name).get(id)
          if (!d) throw notFoundError(id)
          return { data: clone(d) }
        }),
        update: ({ data }) => run('update', { coll: name, id, data }, async () => {
          const t = tbl(name)
          const d = t.get(id)
          if (!d) return { stats: { updated: 0 } }
          t.set(id, { ...d, ...clone(data) })
          return { stats: { updated: 1 } }
        }),
        remove: () => run('remove', { coll: name, id }, async () => ({ stats: { removed: tbl(name).delete(id) ? 1 : 0 } }))
      }),
      add: ({ data }) => run('add', { coll: name, data }, async () => {
        const t = tbl(name)
        const id = data._id || 'auto_' + ++seq
        if (t.has(id)) throw dupError(id)
        t.set(id, clone({ ...data, _id: id }))
        return { _id: id }
      })
    }
  }
  fake.db = { command, collection, createCollection: async (name) => { tbl(name); return {} }, serverDate: () => new Date() }
  return fake
}

const fake = createFake()
const fakeSdk = {
  DYNAMIC_CURRENT_ENV: Symbol('DYNAMIC_CURRENT_ENV'),
  init() {},
  database: () => fake.db,
  getWXContext: () => ({}),
  openapi: {}
}
const origLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'wx-server-sdk') return fakeSdk
  return origLoad.call(this, request, ...rest)
}
let internals
try { internals = require(INDEX)._internals } finally { Module._load = origLoad }
const { putStateDoc, mergeIncidents, listAllFollows, isStateUnchanged } = internals

const SC = constOf('STATE_COLLECTION') || 'watchState'
const FC = constOf('FOLLOW_COLLECTION')
const MAX_INCIDENTS = constOf('MAX_INCIDENTS')
const MAX_FOLLOW_PAGES = constOf('MAX_FOLLOW_PAGES')

async function withConsole(method, fn) {
  const orig = console[method]
  const lines = []
  console[method] = (...a) => { lines.push(a.map(String).join(' ')) }
  try { await fn() } finally { console[method] = orig }
  return lines
}

// ────────────────────────── putStateDoc ──────────────────────────

const ID = 'unit-doc'

test('putStateDoc: 文档不存在 → add 创建，_id 与 patch 一并写入', async () => {
  fake.reset()
  await putStateDoc(ID, { a: 1 })
  assert.deepStrictEqual(fake.peek(SC, ID), { _id: ID, a: 1 })
  assert.strictEqual(fake.ops('add').length, 1)
  assert.strictEqual(fake.ops('update').length, 0)
})

test('putStateDoc: 文档已存在 → update 合并，不走 add', async () => {
  fake.reset()
  fake.seed(SC, [{ _id: ID, keep: true, a: 0 }])
  await putStateDoc(ID, { a: 2 })
  assert.deepStrictEqual(fake.peek(SC, ID), { _id: ID, keep: true, a: 2 })
  assert.strictEqual(fake.ops('add').length, 0)
})

test('putStateDoc: update 命中 0 行但回读仍在（数据无变化）→ 视为成功，不 add', async () => {
  fake.reset()
  fake.seed(SC, [{ _id: ID, a: 1 }])
  fake.hooks.update = async () => ({ stats: { updated: 0 } })
  await putStateDoc(ID, { a: 1 })
  assert.strictEqual(fake.ops('add').length, 0)
  assert.deepStrictEqual(fake.peek(SC, ID), { _id: ID, a: 1 })
})

test('putStateDoc: 读后被并发删除 → update 落空、回读为空 → 重新 add', async () => {
  fake.reset()
  fake.seed(SC, [{ _id: ID, stale: true }])
  let first = true
  fake.hooks.update = async (info, impl) => {
    if (first) { first = false; fake.drop(info.coll, info.id) }
    return impl()
  }
  await putStateDoc(ID, { a: 3 })
  assert.deepStrictEqual(fake.peek(SC, ID), { _id: ID, a: 3 })
  assert.strictEqual(fake.ops('add').length, 1)
})

test('putStateDoc: 读时不存在、add 前被并发创建 → add 撞 _id，补 update 合并成功', async () => {
  fake.reset()
  fake.hooks.add = async (info, impl) => {
    fake.seed(info.coll, [{ _id: ID, other: 'x' }])
    return impl()
  }
  await putStateDoc(ID, { a: 4 })
  assert.deepStrictEqual(fake.peek(SC, ID), { _id: ID, other: 'x', a: 4 })
  assert.strictEqual(fake.ops('update').length, 1)
})

test('putStateDoc: add 失败且补 update 抛错 → 抛出原始 add 错误并 warn', async () => {
  fake.reset()
  const addErr = new Error('add network down')
  fake.hooks.add = async () => { throw addErr }
  fake.hooks.update = async () => { throw new Error('update boom') }
  const warns = await withConsole('warn', async () => {
    await assert.rejects(putStateDoc(ID, { a: 5 }), (e) => e === addErr)
  })
  assert.ok(warns.some((l) => l.includes(ID) && l.includes('update boom')), warns.join(' | '))
})

test('putStateDoc: add 失败、补 update 0 行、回读为空 → 抛出原始 add 错误', async () => {
  fake.reset()
  const addErr = new Error('add rejected')
  fake.hooks.add = async () => { throw addErr }
  await assert.rejects(putStateDoc(ID, { a: 6 }), (e) => e === addErr)
  assert.strictEqual(fake.peek(SC, ID), null)
})

test('putStateDoc: add 失败、补 update 0 行、但回读存在 → 视为成功', async () => {
  fake.reset()
  fake.hooks.add = async (info) => {
    fake.seed(info.coll, [{ _id: ID, a: 7 }])
    throw new Error('dup')
  }
  fake.hooks.update = async () => ({ stats: { updated: 0 } })
  await putStateDoc(ID, { a: 7 })
  assert.deepStrictEqual(fake.peek(SC, ID), { _id: ID, a: 7 })
})

test('putStateDoc: 读失败（非「不存在」）→ 抛出原错误，不尝试 add', async () => {
  fake.reset()
  const readErr = new Error('get network down')
  fake.hooks.get = async () => { throw readErr }
  await assert.rejects(putStateDoc(ID, { a: 8 }), (e) => e === readErr)
  assert.strictEqual(fake.ops('add').length, 0)
})

// ────────────────────────── mergeIncidents ──────────────────────────

const NOW = 1800000000000
const DAY = 24 * 60 * 60 * 1000
const inc = (type, at, extra) => ({ type, at, level: 'warn', dedupeMs: DAY, ...extra })

test('mergeIncidents: 新事件插到最前、剥掉 dedupeMs、不改入参', () => {
  const list = [{ type: 'old', at: NOW - 10, level: 'warn' }]
  const entries = [inc('b', NOW + 2), inc('a', NOW + 1)]
  const listSnap = JSON.stringify(list)
  const entSnap = JSON.stringify(entries)
  const { list: out, added } = mergeIncidents(list, entries)
  assert.strictEqual(added, 2)
  assert.deepStrictEqual(out.map((x) => x.type), ['b', 'a', 'old'])
  assert.ok(out.every((x) => !('dedupeMs' in x)))
  assert.strictEqual(JSON.stringify(list), listSnap)
  assert.strictEqual(JSON.stringify(entries), entSnap)
})

test('mergeIncidents: 与已有未办同类事件在窗口内 → 跳过', () => {
  const list = [{ type: 'x', at: NOW - 1000, level: 'warn' }]
  const { list: out, added } = mergeIncidents(list, [inc('x', NOW)])
  assert.strictEqual(added, 0)
  assert.strictEqual(out.length, 1)
})

test('mergeIncidents: 同批次同类事件按时间先后去重，只留最早的', () => {
  const { list: out, added } = mergeIncidents([], [inc('y', NOW + 5, { n: 2 }), inc('y', NOW, { n: 1 })])
  assert.strictEqual(added, 1)
  assert.strictEqual(out.length, 1)
  assert.strictEqual(out[0].n, 1)
})

test('mergeIncidents: 已办（resolved）的同类事件不拦截新事件', () => {
  const list = [{ type: 'r', at: NOW - 1000, level: 'resolved' }]
  const { list: out, added } = mergeIncidents(list, [inc('r', NOW)])
  assert.strictEqual(added, 1)
  assert.strictEqual(out[0].level, 'warn')
})

test('mergeIncidents: list 不是数组 → 当作空列表', () => {
  const { list: out, added } = mergeIncidents(null, [inc('z', NOW)])
  assert.strictEqual(added, 1)
  assert.deepStrictEqual(out, [{ type: 'z', at: NOW, level: 'warn' }])
})

test('mergeIncidents: 超过 MAX_INCIDENTS 截断，保留最新', { skip: typeof MAX_INCIDENTS !== 'number' && '无法从源码解析 MAX_INCIDENTS' }, () => {
  const list = Array.from({ length: MAX_INCIDENTS }, (_, i) => ({ type: 'old' + i, at: NOW - 1 - i, level: 'warn' }))
  const { list: out, added } = mergeIncidents(list, [inc('fresh', NOW)])
  assert.strictEqual(added, 1)
  assert.strictEqual(out.length, MAX_INCIDENTS)
  assert.strictEqual(out[0].type, 'fresh')
  assert.strictEqual(out[out.length - 1].type, 'old' + (MAX_INCIDENTS - 2))
})

// ────────────────────────── listAllFollows ──────────────────────────

const fid = (i) => 'f' + String(i).padStart(8, '0')

/** 空集合跑一次，从 limit() 实参反推 PAGE_SIZE */
async function probePageSize() {
  fake.reset()
  const out = await listAllFollows()
  assert.deepStrictEqual(out, [])
  const q = fake.ops('query')
  assert.strictEqual(q.length, 1)
  return q[0].limit
}

test('listAllFollows: 空集合 → 一次查询返回 []，首查不带 where、按 _id 升序', async () => {
  assert.ok(FC, '无法从源码解析 FOLLOW_COLLECTION')
  const ps = await probePageSize()
  assert.ok(Number.isInteger(ps) && ps > 1, 'PAGE_SIZE=' + ps)
  const q = fake.ops('query')[0]
  assert.strictEqual(q.coll, FC)
  assert.strictEqual(q.where, undefined)
  assert.deepStrictEqual(q.orderBy, ['_id', 'asc'])
})

test('listAllFollows: 多页 + 尾页不满 → 全量按序返回，游标取上一页末尾 _id', async () => {
  const ps = await probePageSize()
  fake.reset()
  const docs = Array.from({ length: ps * 2 + 3 }, (_, i) => ({ _id: fid(i), uid: 'u' + i }))
  fake.seed(FC, docs.slice().reverse())
  const out = await listAllFollows()
  assert.deepStrictEqual(out.map((d) => d._id), docs.map((d) => d._id))
  const q = fake.ops('query')
  assert.strictEqual(q.length, 3)
  assert.strictEqual(q[1].where._id.$gt, fid(ps - 1))
  assert.strictEqual(q[2].where._id.$gt, fid(ps * 2 - 1))
})

test('listAllFollows: 恰好整页 → 多查一次空页后返回', async () => {
  const ps = await probePageSize()
  fake.reset()
  fake.seed(FC, Array.from({ length: ps }, (_, i) => ({ _id: fid(i) })))
  const out = await listAllFollows()
  assert.strictEqual(out.length, ps)
  assert.strictEqual(fake.ops('query').length, 2)
})

test('listAllFollows: 游标不前进 → 抛错中止，防死循环', async () => {
  const ps = await probePageSize()
  fake.reset()
  const page = Array.from({ length: ps }, (_, i) => ({ _id: fid(i) }))
  fake.hooks.query = async () => ({ data: page.map((d) => ({ ...d })) })
  await assert.rejects(listAllFollows(), /lastId=/)
  assert.strictEqual(fake.ops('query').length, 2)
})

test('listAllFollows: 末尾 _id 不是字符串 → 抛错', async () => {
  fake.reset()
  fake.hooks.query = async () => ({ data: [{ _id: 42 }] })
  await assert.rejects(listAllFollows(), /tail=42/)
})

test('listAllFollows: 超过页数上限 → 停止分页、console.error 告警、返回已取部分', async () => {
  const ps = await probePageSize()
  fake.reset()
  fake.hooks.query = async (info) => {
    const start = info.where ? Number(info.where._id.$gt.slice(1)) + 1 : 0
    return { data: Array.from({ length: info.limit }, (_, i) => ({ _id: fid(start + i) })) }
  }
  let out
  const errs = await withConsole('error', async () => { out = await listAllFollows() })
  const pages = fake.ops('query').length
  assert.ok(pages >= 1)
  if (typeof MAX_FOLLOW_PAGES === 'number') assert.strictEqual(pages, MAX_FOLLOW_PAGES)
  assert.strictEqual(out.length, pages * ps)
  assert.strictEqual(errs.length, 1)
  assert.ok(errs[0].includes(String(out.length)), errs[0])
})

// ────────────────────────── isStateUnchanged ──────────────────────────

test('isStateUnchanged: 状态/标题/场次/推送锚点与 uniqueId 均一致时跳过冗余写库', () => {
  const prev = { uniqueId: 'u1', status: 'offline', roomTitle: '标题', sessionKey: 0, lastPushAt: 1000 }
  const next = { status: 'offline', roomTitle: '标题', sessionKey: 0, lastPushAt: 1000, lastCheckedAt: 9999 }
  assert.strictEqual(isStateUnchanged(prev, next, 'u1'), true)
  // 任一关键字段变更都必须落库
  assert.strictEqual(isStateUnchanged(prev, { ...next, status: 'living' }, 'u1'), false)
  assert.strictEqual(isStateUnchanged(prev, { ...next, roomTitle: '新标题' }, 'u1'), false)
  assert.strictEqual(isStateUnchanged(prev, { ...next, sessionKey: 2000 }, 'u1'), false)
  assert.strictEqual(isStateUnchanged(prev, { ...next, lastPushAt: 3000 }, 'u1'), false)
  // 首次观测或历史旧文档缺少 uniqueId 必须补写
  assert.strictEqual(isStateUnchanged(null, next, 'u1'), false)
  assert.strictEqual(isStateUnchanged({ status: 'offline', roomTitle: '标题', sessionKey: 0, lastPushAt: 1000 }, next, 'u1'), false)
})