#!/usr/bin/env node
/**
 * getStreamerStatus HTTP 网关只读压测（线上，低频、可中止）
 *
 * 目的：验证公开查询接口在并发下的延迟、错误率与缓存命中情况。
 * 安全边界：
 * - 只读，不写任何数据；
 * - 默认总请求数 < 100，逐级加压，错误率超阈值立即停止；
 * - 同一 uniqueId 有 25s 进程内缓存，正常不会把抖音打爆；
 * - 另用 3 个随机 uniqueId 验证「匿名请求可绕过限流」的风险。
 *
 * 用法：
 *   node scripts/gateway-load.js
 *   node scripts/gateway-load.js --host xxx --unique-id 54681081079
 */
const HOST = process.env.GATEWAY_HOST || 'bome-app-d6gb6gk0j89b15e5e-1488077222.ap-shanghai.app.tcloudbase.com';
const UNIQUE_ID = process.env.UNIQUE_ID || '54681081079';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}
const HOST_ARG = arg('host', HOST);
const ID_ARG = arg('unique-id', UNIQUE_ID);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function one(body, timeoutMs = 25000) {
  const t = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`https://${HOST_ARG}/getStreamerStatus`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {
      /* 非 JSON 响应 */
    }
    return {
      ms: Date.now() - t,
      status: res.status,
      bytes: text.length,
      code: json && json.code,
      message: json && json.message,
      source: json && json.data && json.data.source,
      ok: res.status === 200 && json && json.code === 0
    };
  } catch (e) {
    return { ms: Date.now() - t, status: 0, error: String(e.message || e), ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function pool(n, concurrency, makeBody) {
  let next = 0;
  const out = [];
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= n) return;
      out.push(await one(makeBody(i)));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, n) }, worker));
  return out;
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

function summarize(label, results) {
  const ok = results.filter((r) => r.ok).length;
  const codes = {};
  const sources = {};
  for (const r of results) {
    const key = r.error ? `ERR:${r.error.slice(0, 40)}` : `http${r.status}/code${r.code}`;
    codes[key] = (codes[key] || 0) + 1;
    if (r.source) sources[r.source] = (sources[r.source] || 0) + 1;
  }
  const lat = results.map((r) => r.ms);
  console.log(
    `\n[${label}] n=${results.length} ok=${ok} (${((ok / results.length) * 100).toFixed(0)}%) ` +
      `p50=${pct(lat, 50)}ms p95=${pct(lat, 95)}ms p99=${pct(lat, 99)}ms max=${Math.max(...lat)}ms`
  );
  console.log('  响应分布:', codes);
  if (Object.keys(sources).length) console.log('  数据来源:', sources);
  return { okRate: ok / results.length, results };
}

async function main() {
  console.log(`[gateway-load] host=${HOST_ARG} uniqueId=${ID_ARG}`);
  const all = [];

  // 1) 冷启动单发
  const warm = await one({ uniqueId: ID_ARG });
  summarize('warmup', [warm]);
  all.push(warm);

  // 2) 逐级加压（同一 uniqueId，命中 25s 缓存）
  for (const [n, c] of [
    [20, 5],
    [40, 20]
  ]) {
    const r = await pool(n, c, () => ({ uniqueId: ID_ARG }));
    const s = summarize(`same-id n=${n} concurrency=${c}`, r);
    all.push(...r);
    if (s.okRate < 0.8) {
      console.log('\n⚠️ 错误率超过 20%，停止加压，避免影响线上。');
      break;
    }
    await sleep(300);
  }

  // 3) 随机 uniqueId：验证匿名请求是否绕过限流 / 缓存
  const randoms = [];
  for (let i = 0; i < 3; i++) {
    const id = `probe${Date.now().toString(36)}${i}`;
    const r = await one({ uniqueId: id });
    randoms.push(r);
    console.log(
      `[random-id ${id}] ${r.ms}ms http=${r.status} code=${r.code} source=${r.source || '-'} msg=${String(
        r.message || ''
      ).slice(0, 40)}`
    );
    await sleep(200);
  }
  all.push(...randoms);

  // 4) 非法输入
  const invalidBodies = [
    {},
    { uniqueId: '' },
    { uniqueId: 'a'.repeat(200) },
    { streamerId: 'unknown-id' },
    { uniqueId: '../../etc/passwd' }
  ];
  const inv = [];
  for (const body of invalidBodies) {
    const r = await one(body);
    inv.push(r);
    console.log(
      `[invalid ${JSON.stringify(body).slice(0, 50)}] http=${r.status} code=${r.code} msg=${String(
        r.message || ''
      ).slice(0, 50)}`
    );
    await sleep(150);
  }
  summarize('invalid-input', inv);

  const total = all.length + inv.length;
  const ok = all.filter((r) => r.ok).length;
  console.log(`\n== 汇总 == 总请求=${total} 成功=${ok} 失败=${total - ok}`);
  process.exitCode = ok === all.length ? 0 : 1;
}

main().catch((e) => {
  console.error('[gateway-load] 崩溃:', e);
  process.exit(2);
});
