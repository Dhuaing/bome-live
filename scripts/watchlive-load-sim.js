#!/usr/bin/env node
/**
 * watchLive 定时巡检容量仿真（本地，不碰线上）
 *
 * 场景：同一个主播开播，N 个用户同时订阅。watchLive 每轮要逐个用户
 * 读状态、判定、发订阅消息、扣额度、写状态。这个脚本用真实 watchLive
 * 代码 + 假数据库 + 假云调用，测量单轮能处理多少用户、何时触发 35s 预算。
 *
 * 用法：
 *   node scripts/watchlive-load-sim.js --users 200 --latency 5
 *   node scripts/watchlive-load-sim.js --users 1000 --latency 10
 */
const Module = require('node:module');
const { performance } = require('node:perf_hooks');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}
const USERS = Number(arg('users', 200));
const LATENCY_MS = Number(arg('latency', 5));
const STREAMER = 'live1';
const NO_QUOTA_RATIO = Number(arg('no-quota-ratio', 0.1));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => JSON.parse(JSON.stringify(v));
async function dbDelay() {
  if (LATENCY_MS > 0) await sleep(LATENCY_MS * (0.5 + Math.random()));
}
function dupError(id) {
  const e = new Error('database request fail');
  e.errCode = -502001;
  e.errMsg = `E11000 duplicate key error index: _id_ dup key: { _id: "${id}" }`;
  return e;
}
function notFoundError() {
  const e = new Error('document not exists');
  e.errCode = -502005;
  e.errMsg = e.message;
  return e;
}
const isCmd = (v) => v && typeof v === 'object' && typeof v.__op === 'string';
function applyPatch(doc, data) {
  for (const [k, v] of Object.entries(data)) {
    if (isCmd(v) && v.__op === 'inc') doc[k] = (Number(doc[k]) || 0) + v.value;
    else doc[k] = v;
  }
}
function matches(doc, cond) {
  for (const [k, v] of Object.entries(cond || {})) {
    if (isCmd(v)) {
      if (v.__op === 'gt' && !(doc[k] > v.value)) return false;
    } else if (doc[k] !== v) return false;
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
  orderBy(f, d) {
    this.order = { f, d: d === 'desc' ? -1 : 1 };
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
      const { f, d } = this.order;
      rows.sort((a, b) => (a[f] > b[f] ? d : a[f] < b[f] ? -d : 0));
    }
    return rows;
  }
  async get() {
    const rows = await this._rows();
    return { data: rows.slice(this.skipN, this.skipN + this.limitN).map(clone) };
  }
  async count() {
    return { total: (await this._rows()).length };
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
    const d = this.coll.rows.get(this.id);
    if (!d) throw notFoundError();
    return { data: clone(d) };
  }
  async update({ data }) {
    await dbDelay();
    const d = this.coll.rows.get(this.id);
    if (!d) return { stats: { updated: 0 } };
    applyPatch(d, data);
    return { stats: { updated: 1 } };
  }
  async remove() {
    await dbDelay();
    return { stats: { removed: this.coll.rows.delete(this.id) ? 1 : 0 } };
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
  count() {
    return new Query(this, {}).count();
  }
  orderBy(f, d) {
    return new Query(this, {}).orderBy(f, d);
  }
  skip(n) {
    return new Query(this, {}).skip(n);
  }
  limit(n) {
    return new Query(this, {}).limit(n);
  }
  get() {
    return new Query(this, {}).get();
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
      throw e;
    }
    this.collections.set(name, new Collection(name));
    return { ok: true };
  }
  collection(name) {
    const c = this.collections.get(name);
    if (!c) throw new Error(`collection not exists: ${name}`);
    return c;
  }
  seed(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Collection(name));
    return this.collections.get(name);
  }
}

const db = new FakeDB();
const stats = { sends: 0, noQuota: 0, queryCalls: 0, guardianCalls: 0 };
let sendSeq = 0;

const fakeSdk = {
  DYNAMIC_CURRENT_ENV: 'sim',
  init() {},
  database: () => db,
  getWXContext: () => ({ OPENID: '' }),
  async callFunction({ name }) {
    if (name === 'getStreamerStatus') {
      stats.queryCalls += 1;
      await sleep(50); // 模拟云函数间调用 + 缓存/SSR 开销
      return {
        result: {
          code: 0,
          data: {
            uniqueId: STREAMER,
            nickname: '压测主播',
            status: 'living',
            liveStartTime: Date.now() - 60 * 1000,
            roomTitle: '压测直播间',
            roomUrl: `https://live.douyin.com/${STREAMER}`
          }
        }
      };
    }
    if (name === 'guardian') {
      stats.guardianCalls += 1;
      return { result: { code: 0 } };
    }
    return { result: { code: 0 } };
  },
  openapi: {
    subscribeMessage: {
      async send() {
        sendSeq += 1;
        if (sendSeq / USERS <= NO_QUOTA_RATIO) {
          const e = new Error('user no quota');
          e.errCode = 43101;
          e.errMsg = 'user refuse to accept the msg';
          throw e;
        }
        stats.sends += 1;
        await sleep(5);
        return { errCode: 0 };
      }
    }
  }
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return fakeSdk;
  return originalLoad.call(this, request, parent, isMain);
};

// 种子数据
db.seed('follows');
db.seed('watchState');
db.seed('subsQuota');
const now = Date.now();
for (let i = 0; i < USERS; i++) {
  const openid = `wl-user-${String(i).padStart(5, '0')}`;
  db.collection('follows').rows.set(`${openid}__${STREAMER}`, {
    _id: `${openid}__${STREAMER}`,
    _openid: openid,
    uniqueId: STREAMER,
    name: '压测主播',
    createdAt: now - 10000 + i
  });
  db.collection('watchState').rows.set(`${openid}__${STREAMER}`, {
    _id: `${openid}__${STREAMER}`,
    openid,
    uniqueId: STREAMER,
    status: 'offline',
    lastPushAt: 0,
    updatedAt: now - 60000
  });
  db.collection('subsQuota').rows.set(openid, {
    _id: openid,
    quota: 1,
    totalEarned: 1,
    totalSpent: 0
  });
}
// guardian 心跳正常，避免补跑
db.collection('watchState').rows.set('meta__guardian', { _id: 'meta__guardian', at: now });

const watchLive = require('../cloudfunctions/watchLive/index.js');

async function main() {
  console.log(`[watchlive-sim] users=${USERS} latency=${LATENCY_MS}ms streamer=${STREAMER}`);
  const t0 = performance.now();
  const res = await watchLive.main({});
  const ms = performance.now() - t0;
  console.log(`耗时: ${ms.toFixed(0)}ms  返回: ${JSON.stringify(res)}`);
  console.log(
    `发送成功: ${stats.sends}  无额度(43101): ${sendSeq - stats.sends}  查询调用: ${stats.queryCalls}  guardian: ${stats.guardianCalls}`
  );
  const metrics = db.collection('watchState').rows.get('meta__metrics');
  const pacing = db.collection('watchState').rows.get('meta__pacing');
  console.log('metrics:', JSON.stringify(metrics));
  console.log('pacing:', JSON.stringify(pacing));
  const pushed = metrics ? metrics.pushed : 0;
  console.log(
    `覆盖率: ${pushed}/${USERS} = ${((pushed / USERS) * 100).toFixed(1)}%  ` +
      `预算用尽: ${ms >= 35000 ? '是' : '否'}`
  );
}

main().catch((e) => {
  console.error('[watchlive-sim] 崩溃:', e);
  process.exit(2);
});
