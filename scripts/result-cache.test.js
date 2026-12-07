/**
 * result-cache 单测：TTL、fresh、并发合并、失败不污染缓存。
 */
const { test } = require('node:test')
const assert = require('node:assert')

const { createResultCache } = require('../cloudfunctions/_shared/result-cache')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('result-cache：TTL 内命中，过期后重新回源', async () => {
  let t = 1000
  const cache = createResultCache({ ttlMs: 100, now: () => t })
  let calls = 0
  const fetcher = async () => ({ n: ++calls })

  const first = await cache.load('k', fetcher)
  assert.deepStrictEqual(first, { value: { n: 1 }, hit: false, coalesced: false })

  const hit = await cache.load('k', fetcher)
  assert.deepStrictEqual(hit, { value: { n: 1 }, hit: true, coalesced: false })

  t += 101
  const expired = await cache.load('k', fetcher)
  assert.deepStrictEqual(expired, { value: { n: 2 }, hit: false, coalesced: false })
})

test('result-cache：fresh=true 跳过读缓存，但会刷新缓存', async () => {
  const cache = createResultCache({ ttlMs: 60_000 })
  let calls = 0
  const fetcher = async () => ({ n: ++calls })

  await cache.load('k', fetcher)
  const fresh = await cache.load('k', fetcher, { fresh: true })
  assert.deepStrictEqual(fresh, { value: { n: 2 }, hit: false, coalesced: false })

  const after = await cache.load('k', fetcher)
  assert.deepStrictEqual(after, { value: { n: 2 }, hit: true, coalesced: false })
})

test('result-cache：并发冷请求只回源一次，其余合并等待', async () => {
  const cache = createResultCache({ ttlMs: 60_000 })
  let calls = 0
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const fetcher = () => {
    calls += 1
    return gate.then(() => ({ ok: true }))
  }

  const pending = Array.from({ length: 5 }, () => cache.load('k', fetcher))
  release()
  const results = await Promise.all(pending)

  assert.strictEqual(calls, 1, '5 个并发请求只应触发 1 次回源')
  assert.strictEqual(results[0].coalesced, false)
  assert.strictEqual(results.slice(1).filter((r) => r.coalesced).length, 4)
  for (const r of results) assert.deepStrictEqual(r.value, { ok: true })
})

test('result-cache：fresh 并发也只回源一次', async () => {
  const cache = createResultCache({ ttlMs: 60_000 })
  let calls = 0
  const fetcher = async () => {
    calls += 1
    await sleep(10)
    return { n: calls }
  }

  const results = await Promise.all([
    cache.load('k', fetcher, { fresh: true }),
    cache.load('k', fetcher, { fresh: true }),
    cache.load('k', fetcher, { fresh: true })
  ])
  assert.strictEqual(calls, 1)
  assert.strictEqual(results.filter((r) => r.coalesced).length, 2)
})

test('result-cache：回源失败不污染缓存，下一次可重试', async () => {
  const cache = createResultCache({ ttlMs: 60_000 })
  let calls = 0
  const fetcher = async () => {
    calls += 1
    if (calls === 1) throw new Error('boom')
    return { n: calls }
  }

  await assert.rejects(() => cache.load('k', fetcher), /boom/)
  assert.strictEqual(cache.get('k'), null, '失败不应留下缓存')

  const ok = await cache.load('k', fetcher)
  assert.deepStrictEqual(ok, { value: { n: 2 }, hit: false, coalesced: false })
})

test('result-cache：超过容量淘汰最早写入的键', async () => {
  const cache = createResultCache({ ttlMs: 60_000, maxEntries: 2 })
  await cache.load('a', async () => 1)
  await cache.load('b', async () => 2)
  await cache.load('c', async () => 3)

  assert.strictEqual(cache.get('a'), null)
  assert.strictEqual(cache.get('b'), 2)
  assert.strictEqual(cache.get('c'), 3)
  assert.strictEqual(cache.size(), 2)
})

test('result-cache：ttlMs 非正数直接报错（不静默退化成无缓存）', () => {
  assert.throws(() => createResultCache({ ttlMs: 0 }), /ttlMs/)
  assert.throws(() => createResultCache({ ttlMs: -1 }), /ttlMs/)
})
