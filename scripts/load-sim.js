#!/usr/bin/env node
/**
 * 多用户行为 / 高并发仿真（本地，不碰线上）
 *
 * 目的：在可控的假数据库上，用真实云函数代码模拟大量用户同时做
 * 关注、取关、重复点击、攒额度、查额度、推送扣减、非法输入等行为，
 * 检查并发下的账本、关注记录和身份隔离是否仍然成立。
 *
 * 用法：
 *   node scripts/load-sim.js
 *   node scripts/load-sim.js --users 800 --concurrency 80 --latency 2
 *
 * 说明：
 * - 只替换 wx-server-sdk，云函数业务代码原样加载。
 * - 假数据库的 add / update(inc) / 条件更新都是「单事件循环内原子」，
 *   用来放大逻辑竞态，不模拟真实网络分区。
 * - 线上真实链路由 scripts/gateway-load.js 单独做只读压测。
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const Module = require('node:module');
const { performance } = require('node:perf_hooks');

// ── 参数 ────────────────────────────────────────────────────────────────
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}
const USERS = Number(arg('users', 500));
const CONCURRENCY = Number(arg('concurrency', 50));
const LATENCY_MS = Number(arg('latency', 2));
const ACTIONS_PER_USER = Number(arg('actions', 12));

// ── 假数据库 ────────────────────────────────────────────────────────────
const als = new AsyncLocalStorage();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => JSON.parse(JSON.stringify(v));

async function dbDelay() {
  if (LATENCY_MS <= 0) return;
  // 0.5x ~ 1.5x 抖动，模拟真实数据库往返
  await sleep(LATENCY_MS * (0.5 + Math.random()));
}

function dupError(id) {
  const e = new Error('database request fail');
  e.errCode = -502001;
  e.errMsg =
    'collection.add:fail -502001 database request fail. [FailedOperation.Insert] ' +
    `bulk write error: [{[{E11000 duplicate key error collection: t.sim index: _id_ dup key: { _id: "${id}" }}]}, {<nil>}]`;
  return e;
}
function notFoundError(id) {
  const e = new Error('document.get:fail document not exists');
  e.errCode = -502005;
  e.errMsg = `document.get:fail document not exists: ${id}`;
  return e;
}
function collectionMissingError(name) {
  const e = new Error(`collection not exists: ${name}`);
  e.errCode = -502005;
  e.errMsg = e.message;
  return e;
}

function isCmd(v) {
  return v && typeof v === 'object' && typeof v.__op === 'string';
}

function applyPatch(doc, data) {
  for (const [k, v] of Object.entries(data)) {
    if (isCmd(v) && v.__op === 'inc') {
      doc[k] = (Number(doc[k]) || 0) + v.value;
    } else {
      doc[k] = v;
    }
  }
}

function matches(doc, cond) {
  for (const [k, v] of Object.entries(cond || {})) {
    if (isCmd(v)) {
      if (v.__op === 'gt' && !(doc[k] > v.value)) return false;
      if (v.__op === 'inc') return false; // inc 不能用于 where
    } else if (doc[k] !== v) {
      return false;
    }
  }
  return true;
}

class Query {
  constructor(coll, cond) {
    this.coll = coll;
    this.cond = cond || {};
    this.order = null;
    this.skipN = 0;
    this.limitN = Infinity;
  }
  orderBy(field, dir) {
    this.order = { field, dir: dir === 'desc' ? -1 : 1 };
    return this;
  }
  skip(n) {
    this.skipN = n;
    return this;
  }
  limit(n) {
    this.limitN = n;
    return this;
  }
  async _rows() {
    await dbDelay();
    let rows = [...this.coll.rows.values()].filter((d) => matches(d, this.cond));
    if (this.order) {
      const { field, dir } = this.order;
      rows.sort((a, b) => (a[field] > b[field] ? dir : a[field] < b[field] ? -dir : 0));
    }
    return rows;
  }
  async get() {
    const rows = await this._rows();
    return { data: rows.slice(this.skipN, this.skipN + this.limitN).map(clone) };
  }
  async count() {
    const rows = await this._rows();
    return { total: rows.length };
  }
  async update({ data }) {
    const rows = await this._rows();
    const hit = rows.slice(this.skipN, this.skipN + this.limitN);
    for (const doc of hit) applyPatch(doc, data);
    return { stats: { updated: hit.length } };
  }
  async remove() {
    const rows = await this._rows();
    const hit = rows.slice(this.skipN, this.skipN + this.limitN);
    for (const doc of hit) this.coll.rows.delete(doc._id);
    return { stats: { removed: hit.length } };
  }
}

class DocRef {
  constructor(coll, id) {
    this.coll = coll;
    this.id = id;
  }
  async get() {
    await dbDelay();
    const doc = this.coll.rows.get(this.id);
    if (!doc) throw notFoundError(this.id);
    return { data: clone(doc) };
  }
  async update({ data }) {
    await dbDelay();
    const doc = this.coll.rows.get(this.id);
    if (!doc) return { stats: { updated: 0 } };
    applyPatch(doc, data);
    return { stats: { updated: 1 } };
  }
  async remove() {
    await dbDelay();
    const existed = this.coll.rows.delete(this.id);
    return { stats: { removed: existed ? 1 : 0 } };
  }
}

class Collection {
  constructor(name) {
    this.name = name;
    this.rows = new Map();
    this.seq = 0;
  }
  async add({ data }) {
    await dbDelay();
    const id = data._id !== undefined ? data._id : `auto_${++this.seq}`;
    if (this.rows.has(id)) throw dupError(id);
    this.rows.set(id, { ...clone(data), _id: id });
    return { _id: id };
  }
  doc(id) {
    return new DocRef(this, id);
  }
  where(cond) {
    return new Query(this, cond);
  }
}

class FakeDB {
  constructor() {
    this.collections = new Map();
    this.command = {
      inc: (value) => ({ __op: 'inc', value }),
      gt: (value) => ({ __op: 'gt', value })
    };
  }
  async createCollection(name) {
    await dbDelay();
    if (this.collections.has(name)) {
      const e = new Error('collection already exists');
      e.errCode = -501001;
      e.errMsg = e.message;
      throw e;
    }
    this.collections.set(name, new Collection(name));
    return { ok: true };
  }
  collection(name) {
    const coll = this.collections.get(name);
    if (!coll) throw collectionMissingError(name);
    return coll;
  }
  /** 测试辅助：直接建集合（不经过 ensureCollection） */
  seed(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Collection(name));
    return this.collections.get(name);
  }
}

const db = new FakeDB();

const fakeSdk = {
  DYNAMIC_CURRENT_ENV: 'sim',
  init() {},
  database: () => db,
  getWXContext: () => ({ OPENID: als.getStore() || '' })
};

// 必须在 require 云函数前替换
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return fakeSdk;
  return originalLoad.call(this, request, parent, isMain);
};

const toggleFollow = require('../cloudfunctions/toggleFollow/index.js');
const getUserFollows = require('../cloudfunctions/getUserFollows/index.js');
const notifyQuota = require('../cloudfunctions/notifyQuota/index.js');
const { commitEvent } = require('../cloudfunctions/_shared/quota-ledger.js');

// ── 指标 ────────────────────────────────────────────────────────────────
const metrics = {
  calls: 0,
  ok: 0,
  bizFail: 0,
  transportFail: 0,
  latencies: [],
  byAction: new Map()
};

function record(action, ms, kind) {
  metrics.calls += 1;
  metrics.latencies.push(ms);
  if (!metrics.byAction.has(action)) metrics.byAction.set(action, { n: 0, ok: 0, bizFail: 0, transportFail: 0 });
  const a = metrics.byAction.get(action);
  a.n += 1;
  a[kind] += 1;
  metrics[kind] += 1;
}

async function callAs(openid, action, fn) {
  const t = performance.now();
  try {
    const res = await als.run(openid, fn);
    const ms = performance.now() - t;
    if (res && res.code === 0) record(action, ms, 'ok');
    else record(action, ms, 'bizFail');
    return res;
  } catch (e) {
    record(action, performance.now() - t, 'transportFail');
    return { code: -1, message: `transport: ${e && e.message}`, data: null };
  }
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

// ── 仿真模型 ────────────────────────────────────────────────────────────
const STREAMERS = Array.from({ length: 60 }, (_, i) => `sim${100000 + i}`);
const results = {
  unexpected: [],
  invariants: []
};

function fail(msg) {
  if (results.unexpected.length < 30) results.unexpected.push(msg);
}

const expected = new Map(); // openid -> { follows:Set, earned:number }
function exp(openid) {
  if (!expected.has(openid)) expected.set(openid, { follows: new Set(), earned: 0 });
  return expected.get(openid);
}

let ridSeq = 0;
const newRid = (openid) => `sim-${openid.slice(-4)}-${Date.now().toString(36)}-${++ridSeq}`;

async function doFollow(openid, uniqueId) {
  const res = await callAs(openid, 'follow', () =>
    toggleFollow.main({ uniqueId, name: `主播${uniqueId}`, action: 'follow' })
  );
  if (res.code === 0) {
    exp(openid).follows.add(uniqueId);
  } else {
    fail(`follow ${uniqueId} 意外失败: ${res.message}`);
  }
  return res;
}

async function doUnfollow(openid, uniqueId) {
  const res = await callAs(openid, 'unfollow', () => toggleFollow.main({ uniqueId, action: 'unfollow' }));
  if (res.code === 0) {
    exp(openid).follows.delete(uniqueId);
  } else {
    fail(`unfollow ${uniqueId} 意外失败: ${res.message}`);
  }
  return res;
}

async function doEarn(openid, requestId) {
  const res = await callAs(openid, 'earn', () => notifyQuota.main({ action: 'earn', requestId }));
  if (res.code === 0 && res.message === 'earned') {
    exp(openid).earned += 1;
  }
  return res;
}

async function doGetQuota(openid) {
  return callAs(openid, 'quota-get', () => notifyQuota.main({ action: 'get' }));
}

async function doList(openid) {
  return callAs(openid, 'list', () => getUserFollows.main({}));
}

async function scenarioNormal(openid) {
  const n = ACTIONS_PER_USER;
  for (let i = 0; i < n; i++) {
    const r = Math.random();
    if (r < 0.32) {
      await doFollow(openid, STREAMERS[Math.floor(Math.random() * STREAMERS.length)]);
    } else if (r < 0.44) {
      await doUnfollow(openid, STREAMERS[Math.floor(Math.random() * STREAMERS.length)]);
    } else if (r < 0.6) {
      await doList(openid);
    } else if (r < 0.72) {
      await doGetQuota(openid);
    } else {
      await doEarn(openid, newRid(openid));
    }
  }
}

async function scenarioDoubleTap(openid) {
  const uniqueId = STREAMERS[Math.floor(Math.random() * STREAMERS.length)];
  const requestId = newRid(openid);
  // 快速双击：两路并发关注
  const [a, b] = await Promise.all([
    callAs(openid, 'double-follow', () => toggleFollow.main({ uniqueId, action: 'follow' })),
    callAs(openid, 'double-follow', () => toggleFollow.main({ uniqueId, action: 'follow' }))
  ]);
  if (a.code !== 0 || b.code !== 0) {
    fail(`双击关注应都成功，实际 ${a.code}/${b.code}：${a.message} | ${b.message}`);
  }
  exp(openid).follows.add(uniqueId);

  // 网络重试：同一个 requestId 两路并发攒额度
  const [e1, e2] = await Promise.all([
    callAs(openid, 'double-earn', () => notifyQuota.main({ action: 'earn', requestId })),
    callAs(openid, 'double-earn', () => notifyQuota.main({ action: 'earn', requestId }))
  ]);
  const earned = [e1, e2].filter((x) => x.code === 0 && x.message === 'earned').length;
  const dup = [e1, e2].filter((x) => x.code === 0 && x.message === 'duplicate-earn-ignored').length;
  if (earned !== 1 || dup !== 1) {
    fail(`同 requestId 并发应恰好 1 次记账，实际 earned=${earned} dup=${dup} (${e1.message}/${e2.message})`);
  } else {
    exp(openid).earned += 1;
  }
}

async function scenarioHoarder(openid) {
  // 连续攒额度，偶尔并发不同 requestId
  for (let i = 0; i < 20; i++) {
    if (i % 5 === 0) {
      const r1 = newRid(openid);
      const r2 = newRid(openid);
      const [a, b] = await Promise.all([doEarn(openid, r1), doEarn(openid, r2)]);
      if (a.code !== 0 || b.code !== 0) fail(`并发不同 requestId 攒额度失败: ${a.message}/${b.message}`);
    } else {
      await doEarn(openid, newRid(openid));
    }
  }
  await doGetQuota(openid);
}

async function scenarioOverLimit(openid) {
  let ok = 0;
  let rejected = 0;
  for (const id of STREAMERS) {
    const res = await callAs(openid, 'over-limit-follow', () =>
      toggleFollow.main({ uniqueId: id, action: 'follow' })
    );
    if (res.code === 0) {
      ok += 1;
      exp(openid).follows.add(id);
    } else {
      rejected += 1;
    }
    if (ok >= 50 && rejected > 0) break;
  }
  // 补满到上限之外，确认第 51 条起稳定拒绝
  for (let i = 0; i < 6; i++) {
    const id = `over${i}`;
    const res = await callAs(openid, 'over-limit-follow', () =>
      toggleFollow.main({ uniqueId: id, action: 'follow' })
    );
    if (res.code === 0) {
      ok += 1;
      exp(openid).follows.add(id);
      fail(`超过 50 上限仍关注成功: ${id}`);
    } else {
      rejected += 1;
    }
  }
  if (ok !== 50) fail(`关注上限应为 50，实际成功 ${ok}`);
  if (rejected < 6) fail(`超限拒绝次数异常: ${rejected}`);
}

async function scenarioInvalid(openid) {
  const cases = [
    { label: '空 uniqueId', event: { uniqueId: '', action: 'follow' } },
    { label: '超长 uniqueId', event: { uniqueId: 'a'.repeat(65), action: 'follow' } },
    { label: '非法字符', event: { uniqueId: 'bad id!', action: 'follow' } },
    { label: '未知 action', event: { uniqueId: 'sim100000', action: 'hack' } },
    { label: '缺少 action', event: { uniqueId: 'sim100000' } }
  ];
  for (const c of cases) {
    const res = await callAs(openid, 'invalid', () => toggleFollow.main(c.event));
    if (res.code === 0) fail(`非法输入被接受: ${c.label}`);
  }
  // 未登录（无 OPENID）
  const anon = await callAs(undefined, 'anonymous', () => toggleFollow.main({ uniqueId: 'sim100000', action: 'follow' }));
  if (anon.code === 0) fail('无 OPENID 的调用被接受');
  const anonQuota = await callAs(undefined, 'anonymous', () => notifyQuota.main({ action: 'get' }));
  if (anonQuota.code === 0) fail('无 OPENID 的额度读取被接受');
}

async function scenarioSpender(openid) {
  // 模拟 watchLive 推送成功后的额度扣减（直接走账本原子路径）
  for (let i = 0; i < 8; i++) {
    await callAs(openid, 'spend', async () => {
      const ledger = await commitEvent(db, 'subsQuota', openid, { type: 'spend' });
      return { code: 0, message: 'spent', data: ledger };
    });
  }
}

async function scenarioMixed(openid) {
  // 同一用户并发攒额度 + 推送扣减，检查账本不出现负数/倒挂
  const ops = [];
  for (let i = 0; i < 10; i++) {
    if (i % 2 === 0) {
      ops.push(doEarn(openid, newRid(openid)));
    } else {
      ops.push(
        callAs(openid, 'spend', async () => {
          const ledger = await commitEvent(db, 'subsQuota', openid, { type: 'spend' });
          return { code: 0, message: 'spent', data: ledger };
        })
      );
    }
  }
  await Promise.all(ops);
  await doGetQuota(openid);
}

async function scenarioLimitRace(openid) {
  // 先关注 49 个，再并发关注 2 个：读计数与写入之间的窗口可能顶破 50 上限
  for (let i = 0; i < 49; i++) await doFollow(openid, STREAMERS[i]);
  await Promise.all([doFollow(openid, STREAMERS[49]), doFollow(openid, STREAMERS[50])]);
}

function scenarioFor(i) {
  const openid = `sim-openid-${String(i).padStart(5, '0')}`;
  const bucket = i % 100;
  if (bucket < 55) return { openid, run: () => scenarioNormal(openid) };
  if (bucket < 65) return { openid, run: () => scenarioDoubleTap(openid) };
  if (bucket < 75) return { openid, run: () => scenarioHoarder(openid) };
  if (bucket < 80) return { openid, run: () => scenarioOverLimit(openid) };
  if (bucket < 85) return { openid, run: () => scenarioInvalid(openid) };
  if (bucket < 90) return { openid, run: () => scenarioSpender(openid) };
  if (bucket < 95) return { openid, run: () => scenarioMixed(openid) };
  if (bucket < 98) return { openid, run: () => scenarioNormal(openid) };
  return { openid, run: () => scenarioLimitRace(openid) };
}

// ── 执行 ────────────────────────────────────────────────────────────────
async function runPool(tasks, limit) {
  let next = 0;
  async function worker() {
    for (;;) {
      const idx = next++;
      if (idx >= tasks.length) return;
      await tasks[idx].run();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

async function main() {
  console.log(
    `[load-sim] users=${USERS} concurrency=${CONCURRENCY} latency=${LATENCY_MS}ms actions/user≈${ACTIONS_PER_USER}`
  );
  // 预建账本集合：spend 路径不经 ensureCollection
  db.seed('subsQuota');
  db.seed('subsQuotaEvents');

  const tasks = Array.from({ length: USERS }, (_, i) => scenarioFor(i));
  const t0 = performance.now();
  await runPool(tasks, CONCURRENCY);
  const elapsed = performance.now() - t0;

  // ── 不变量检查 ──
  const followsColl = db.collections.get('follows');
  const quotaColl = db.collections.get('subsQuota');
  const seenPair = new Set();
  const perUser = new Map();

  for (const doc of followsColl.rows.values()) {
    const key = `${doc._openid}|${doc.uniqueId}`;
    if (seenPair.has(key)) results.invariants.push(`重复关注记录: ${key}`);
    seenPair.add(key);
    if (!doc._openid) results.invariants.push(`关注记录缺 _openid: ${doc._id}`);
    if (doc._id !== `${doc._openid}__${doc.uniqueId}`) {
      results.invariants.push(`关注记录 _id 不是确定性主键: ${doc._id}`);
    }
    perUser.set(doc._openid, (perUser.get(doc._openid) || 0) + 1);
  }
  for (const [openid, n] of perUser) {
    if (n > 50) results.invariants.push(`用户关注数超上限: ${openid} = ${n}`);
  }

  let quotaDocs = 0;
  for (const [openid, doc] of quotaColl.rows) {
    quotaDocs += 1;
    if (!(doc.quota >= 0)) results.invariants.push(`额度为负: ${openid} = ${doc.quota}`);
    if (!(doc.totalEarned >= 0) || !(doc.totalSpent >= 0)) {
      results.invariants.push(`累计值异常: ${openid} earned=${doc.totalEarned} spent=${doc.totalSpent}`);
    }
    // 账本允许「虚低」：先 spend 后 earn 时 quota 会高于 earned-spent，
    // 但任何情况下当前余额都不应超过累计攒到的额度。
    if (doc.quota > (doc.totalEarned || 0)) {
      results.invariants.push(
        `额度超过累计攒入: ${openid} quota=${doc.quota} earned=${doc.totalEarned} spent=${doc.totalSpent}`
      );
    }
  }

  // 用户侧预期 vs 实际（关注集合 + 攒额度次数）
  for (const [openid, e] of expected) {
    const actual = [...followsColl.rows.values()]
      .filter((d) => d._openid === openid)
      .map((d) => d.uniqueId)
      .sort();
    const want = [...e.follows].sort();
    if (actual.join(',') !== want.join(',')) {
      results.invariants.push(
        `关注集合与预期不符: ${openid} 实际=${actual.length} 预期=${want.length}`
      );
    }
    const q = quotaColl.rows.get(openid);
    if (q && q.totalEarned !== e.earned) {
      results.invariants.push(`攒额度次数不符: ${openid} 实际=${q.totalEarned} 预期=${e.earned}`);
    }
    if (!q && e.earned > 0) {
      results.invariants.push(`有攒额度动作但无账本: ${openid} 预期=${e.earned}`);
    }
  }

  // 身份隔离：抽 20 个用户读自己的关注列表，不能出现别人的记录
  const sample = [...expected.keys()].slice(0, 20);
  for (const openid of sample) {
    const res = await doList(openid);
    if (res.code !== 0) {
      results.invariants.push(`关注列表读取失败: ${openid} ${res.message}`);
      continue;
    }
    const own = expected.get(openid).follows;
    for (const id of res.data.followedIds) {
      if (!own.has(id)) results.invariants.push(`跨用户数据泄露: ${openid} 读到 ${id}`);
    }
    if (res.data.streamers.some((s) => s._openid || s._id)) {
      results.invariants.push(`关注列表下发了内部字段: ${openid}`);
    }
  }

  // ── 输出 ──
  const p = (x) => `${x.toFixed(1)}ms`;
  console.log('\n== 吞吐 / 延迟 ==');
  console.log(`总调用: ${metrics.calls}  耗时: ${elapsed.toFixed(0)}ms  QPS: ${(metrics.calls / (elapsed / 1000)).toFixed(0)}`);
  console.log(
    `成功: ${metrics.ok}  业务拒绝: ${metrics.bizFail}  传输异常: ${metrics.transportFail}`
  );
  console.log(
    `延迟 p50=${p(percentile(metrics.latencies, 50))} p95=${p(percentile(metrics.latencies, 95))} p99=${p(
      percentile(metrics.latencies, 99)
    )} max=${p(Math.max(...metrics.latencies))}`
  );
  console.log('\n== 分动作 ==');
  for (const [action, a] of [...metrics.byAction].sort((x, y) => y[1].n - x[1].n)) {
    console.log(`  ${action.padEnd(18)} n=${String(a.n).padStart(5)} ok=${a.ok} bizFail=${a.bizFail} err=${a.transportFail}`);
  }

  console.log('\n== 数据面 ==');
  console.log(
    `follows=${followsColl.rows.size} 用户=${perUser.size} 账本=${quotaDocs} 幂等占位=${db.collections.get('subsQuotaEvents').rows.size}`
  );

  const issues = [...results.unexpected, ...results.invariants];
  console.log('\n== 结果 ==');
  if (!issues.length) {
    console.log('✅ 未发现不变量破坏或意外失败');
  } else {
    console.log(`❌ 发现 ${issues.length} 条问题（最多展示 200 条）：`);
    for (const msg of issues.slice(0, 200)) console.log(`  - ${msg}`);
  }
  process.exitCode = issues.length ? 1 : 0;
}

main().catch((e) => {
  console.error('[load-sim] 崩溃:', e);
  process.exit(2);
});
