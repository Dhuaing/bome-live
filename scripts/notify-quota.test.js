/**
 * notifyQuota 失败路径集成测试（mock wx-server-sdk，不碰线上）：
 * 账本写失败 → 返回 code -1，同时 meta__incidents 必须出现一条脱敏事故；
 * 成功路径不得产生事故。
 *
 * 2026-12-02 的教训：失败只有用户 toast + 云日志，15 天没人发现。
 * 这里钉住「失败一定有内部记录」这条线。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

const OPENID = 'oHM8Xxqre3r1cdrSxksDONTSPxJo';

/** fake 数据库状态：按 `${集合}/${id}` 存文档 */
const state = {
  docs: new Map(),
  failLedgerUpdate: true
};

function applyUpdate(doc, data) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && v.__op === 'inc') {
      doc[k] = (Number(doc[k]) || 0) + v.d;
    } else {
      doc[k] = v;
    }
  }
}

const fakeDb = {
  command: {
    inc: (d) => ({ __op: 'inc', d }),
    gt: (d) => ({ __op: 'gt', d })
  },
  async createCollection() {
    const e = new Error('collection already exists');
    e.errCode = -501001;
    throw e;
  },
  collection(name) {
    return {
      add: async ({ data }) => {
        if (name === 'subsQuota') {
          // 线上真实重复键形状：errCode 是通用码，重复信号只在 errMsg
          const e = new Error('database request fail');
          e.errCode = -502001;
          e.errMsg =
            'collection.add:fail -502001 database request fail. [FailedOperation.Insert] ' +
            `bulk write error: [{[{E11000 duplicate key error collection: t.x.subsQuota ` +
            `index: _id_ dup key: { _id: "${OPENID}" }}]}, {<nil>}]`;
          throw e;
        }
        const key = `${name}/${data._id}`;
        if (state.docs.has(key)) {
          const e = new Error('document already exists');
          e.errMsg = e.message;
          throw e;
        }
        state.docs.set(key, { ...data });
        return { _id: data._id };
      },
      doc(id) {
        const key = `${name}/${id}`;
        return {
          get: async () => {
            const doc = state.docs.get(key);
            if (!doc) {
              const e = new Error('document.get:fail document not exists');
              e.errMsg = e.message;
              throw e;
            }
            return { data: JSON.parse(JSON.stringify(doc)) };
          },
          update: async ({ data }) => {
            if (name === 'subsQuota' && state.failLedgerUpdate) {
              throw new Error('network down');
            }
            const doc = state.docs.get(key);
            if (!doc) return { stats: { updated: 0 } };
            applyUpdate(doc, data);
            return { stats: { updated: 1 } };
          }
        };
      }
    };
  }
};

const fakeSdk = {
  DYNAMIC_CURRENT_ENV: 'dynamic',
  init() {},
  database: () => fakeDb,
  getWXContext: () => ({ OPENID })
};

// 在 require 云函数前替换 wx-server-sdk
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'wx-server-sdk') return fakeSdk;
  return originalLoad.call(this, request, parent, isMain);
};
const notifyQuota = require('../cloudfunctions/notifyQuota/index.js');

const quotaIncidents = () => {
  const doc = state.docs.get('watchState/meta__incidents');
  return doc && Array.isArray(doc.list) ? doc.list.filter((x) => x.type === 'quota-earn-fail') : [];
};

test('earn 账本写失败：返回 -1，并写一条脱敏的 quota-earn-fail 事故', async () => {
  state.docs.clear();
  state.failLedgerUpdate = true;

  const res = await notifyQuota.main({
    action: 'earn',
    requestId: `test-${Date.now().toString(36)}-fail`
  });

  assert.strictEqual(res.code, -1);
  const list = quotaIncidents();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].level, 'warn');
  assert.strictEqual(list[0].dedupeMs, undefined);
  assert.ok(list[0].detail.includes('earn-commit'));
  assert.ok(!list[0].detail.includes(OPENID));
});

test('earn 账本写失败：24h 内重复失败不重复写事故', async () => {
  const res = await notifyQuota.main({
    action: 'earn',
    requestId: `test-${Date.now().toString(36)}-fail2`
  });
  assert.strictEqual(res.code, -1);
  assert.strictEqual(quotaIncidents().length, 1);
});

test('earn 成功：不产生事故', async () => {
  state.docs.clear();
  state.failLedgerUpdate = false;
  state.docs.set(`subsQuota/${OPENID}`, {
    _id: OPENID,
    quota: 5,
    totalEarned: 5,
    totalSpent: 0
  });

  const res = await notifyQuota.main({
    action: 'earn',
    requestId: `test-${Date.now().toString(36)}-ok`
  });

  assert.strictEqual(res.code, 0);
  assert.strictEqual(res.message, 'earned');
  assert.strictEqual(res.data.quota, 6);
  assert.strictEqual(res.data.totalEarned, 6);
  assert.strictEqual(quotaIncidents().length, 0);
});

test('get 成功：不写额度事故（事故类型只针对 earn）', async () => {
  state.docs.clear();
  const res = await notifyQuota.main({ action: 'get' });
  assert.strictEqual(res.code, 0);
  assert.strictEqual(quotaIncidents().length, 0);
});
