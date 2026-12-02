/**
 * quota-incident 单测：额度记账失败 → 事故档的脱敏与去重。
 *
 * 2026-12-02：老用户攒额度失败 15 天，只有用户 toast 和云函数日志。
 * 这些用例钉住「失败可见」的边界：能写、不重复写、不泄露 openid、写失败要抛。
 */
const { test } = require('node:test');
const assert = require('node:assert');

const {
  buildQuotaIncident,
  summarizeError,
  recordQuotaIncident,
  DEDUPE_MS,
  DETAIL_MAX
} = require('../cloudfunctions/_shared/quota-incident');

const OPENID = 'oHM8Xxqre3r1cdrSxksDONTSPxJo';
const AT = 1_800_000_000_000;

/** 最小 fake 云数据库：只实现 state-doc / 事故写入用到的 doc/add/update */
function makeDb(seed = null) {
  const docs = new Map();
  if (seed) docs.set('meta__incidents', JSON.parse(JSON.stringify(seed)));
  const coll = {
    doc: (id) => ({
      get: async () => {
        const doc = docs.get(id);
        if (!doc) {
          const e = new Error('document.get:fail document not exists');
          e.errMsg = e.message;
          throw e;
        }
        return { data: JSON.parse(JSON.stringify(doc)) };
      },
      update: async ({ data }) => {
        if (!docs.has(id)) return { stats: { updated: 0 } };
        docs.set(id, { ...docs.get(id), ...JSON.parse(JSON.stringify(data)) });
        return { stats: { updated: 1 } };
      }
    }),
    add: async ({ data }) => {
      if (docs.has(data._id)) {
        const e = new Error('document.add:fail document already exists');
        e.errMsg = e.message;
        throw e;
      }
      docs.set(data._id, JSON.parse(JSON.stringify(data)));
      return { _id: data._id };
    }
  };
  return { collection: () => coll, _docs: docs };
}

test('summarizeError：按 openid 精确脱敏 + 兜底打码同形状串 + 截断', () => {
  const msg =
    `collection.add:fail E11000 duplicate key error collection: tnt-x.subsQuota ` +
    `index: _id_ dup key: { _id: "${OPENID}" }, other oABCDEFGHIJKLMNOPQRSTUVWXYZ1234`;
  const out = summarizeError(new Error(msg), OPENID);
  assert.ok(!out.includes(OPENID));
  assert.ok(!/o[A-Za-z0-9_-]{20,}/.test(out));
  assert.ok(out.includes('<openid>'));
  assert.ok(out.length <= DETAIL_MAX);
});

test('buildQuotaIncident：类型/级别/去重窗口，detail 带阶段与 errCode', () => {
  const e = new Error('database request fail');
  e.errCode = -502001;
  e.errMsg = 'collection.add:fail -502001 ...';
  const entry = buildQuotaIncident({ stage: 'earn-commit', err: e, openid: OPENID, at: AT });
  assert.strictEqual(entry.type, 'quota-earn-fail');
  assert.strictEqual(entry.level, 'warn');
  assert.strictEqual(entry.at, AT);
  assert.strictEqual(entry.dedupeMs, DEDUPE_MS);
  assert.ok(entry.detail.includes('earn-commit'));
  assert.ok(entry.detail.includes('-502001'));
});

test('recordQuotaIncident：首次失败写一条，dedupeMs 不落库', async () => {
  const db = makeDb();
  const wrote = await recordQuotaIncident(db, {
    stage: 'earn-commit',
    err: new Error('boom'),
    openid: OPENID,
    at: AT
  });
  assert.strictEqual(wrote, true);
  const doc = db._docs.get('meta__incidents');
  assert.strictEqual(doc.list.length, 1);
  assert.strictEqual(doc.list[0].type, 'quota-earn-fail');
  assert.strictEqual(doc.list[0].dedupeMs, undefined);
  assert.strictEqual(doc.updatedAt, AT);
});

test('recordQuotaIncident：24h 内同类未办 → 不重复写', async () => {
  const db = makeDb({
    _id: 'meta__incidents',
    list: [{ at: AT - 60 * 1000, type: 'quota-earn-fail', level: 'warn', detail: 'old' }]
  });
  const wrote = await recordQuotaIncident(db, {
    stage: 'earn-commit',
    err: new Error('boom'),
    openid: OPENID,
    at: AT
  });
  assert.strictEqual(wrote, false);
  assert.strictEqual(db._docs.get('meta__incidents').list.length, 1);
});

test('recordQuotaIncident：超过 24h 再次失败 → 追加一条（新在前）', async () => {
  const db = makeDb({
    _id: 'meta__incidents',
    list: [{ at: AT - DEDUPE_MS - 1, type: 'quota-earn-fail', level: 'warn', detail: 'old' }]
  });
  const wrote = await recordQuotaIncident(db, {
    stage: 'earn-event',
    err: new Error('boom'),
    openid: OPENID,
    at: AT
  });
  assert.strictEqual(wrote, true);
  const list = db._docs.get('meta__incidents').list;
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].at, AT);
});

test('recordQuotaIncident：已办事故不参与去重（修好后复发要能看到）', async () => {
  const db = makeDb({
    _id: 'meta__incidents',
    list: [{ at: AT - 60 * 1000, type: 'quota-earn-fail', level: 'resolved', detail: 'fixed' }]
  });
  const wrote = await recordQuotaIncident(db, {
    stage: 'earn-commit',
    err: new Error('boom'),
    openid: OPENID,
    at: AT
  });
  assert.strictEqual(wrote, true);
  assert.strictEqual(db._docs.get('meta__incidents').list.length, 2);
});

test('recordQuotaIncident：读失败必须抛错（由调用方 best-effort 兜底，不静默）', async () => {
  const db = makeDb();
  db.collection = () => ({
    doc: () => ({
      get: async () => {
        throw new Error('network down');
      }
    })
  });
  await assert.rejects(
    () => recordQuotaIncident(db, { stage: 'earn-commit', err: new Error('boom'), at: AT }),
    /network down/
  );
});
