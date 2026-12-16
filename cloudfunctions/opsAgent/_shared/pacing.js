/**
 * 巡检节奏自适应（纯函数，无 SDK 依赖，可本地测试）。
 *
 * 背景：定时触发器固定每分钟唤起 watchLive：
 * - 有主播在播（living）→ 分钟级（或轮内双扫），保住开播变化与新开场的及时性
 * - 全员离线          → 按 idleMinutes 节拍（配置 1 + 轮内双扫 = 平均 15 秒延迟）
 * - 存在查询失败      → 按 failMinutes 指数退避，给抖音侧留恢复时间，也摊薄告警轮次
 *
 * 云函数 watchLive 经 sync-cloud-shared.js 拿到副本。
 */

/** cron 抖动裕量：防止结束耗时把 N 分钟冷却多拖出整整 1 分钟（坑 #40） */
const COOLDOWN_JITTER_MARGIN_MS = 15 * 1000;

/** 取配置值：只接受有限数字（非数字/非法回退默认），防御配置文件坏数据 */
function pickPositiveInt(value, fallback, max = 30) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

/**
 * 计算下一轮冷却分钟数。
 *
 * 失败自愈策略（连续失败指数退避）：
 *   第 1 轮失败 → failMinutes；第 2 轮 → ×2；第 3 轮 → ×4 … 上限 30 分钟。
 */
function decideCooldownMinutes(ctx, cfg) {
  const idle = pickPositiveInt(cfg && cfg.idleMinutes, 2);
  const fail = pickPositiveInt(cfg && cfg.failMinutes, 2);
  const active = pickPositiveInt(cfg && cfg.activeMinutes, 1);

  if (ctx && ctx.anyLiving) return active;
  if (ctx && ctx.anyFailed) {
    const streak = ctx && Number(ctx.failStreak) > 0 ? Math.floor(Number(ctx.failStreak)) : 0;
    const backoff = Math.min(streak, 4); // ×2^streak，封顶 ×8
    return Math.min(Math.max(idle, fail) * Math.pow(2, backoff), 30);
  }
  return idle;
}

/**
 * 计算冷却截止时间戳 waitUntil（锚定 roundStartedAt，而非巡检结束的 Date.now()）。
 *
 * 历史坑 #40：旧代码用 Date.now() + cooldownMinutes * 60000，若本轮耗时 4 秒（15:00:04 结束）：
 * - cooldown=1 → waitUntil=15:01:04 → 把 15:01:00 的定时触发跳过，1 分钟变 2 分钟；
 * - cooldown=2 → waitUntil=15:02:04 → 把 15:02:00 的定时触发跳过，2 分钟变 3 分钟！
 *
 * 修正：
 * - cooldown <= 1 → 返回 0（不设冷却，永不误跳下一分钟触发）；
 * - cooldown > 1  → 锚定 roundStartedAt 并预扣 15 秒 cron 抖动裕量，确保第 N 分钟准点执行。
 */
function computeWaitUntil(roundStartedAt, cooldownMinutes) {
  const start = Number(roundStartedAt);
  const mins = Number(cooldownMinutes);
  if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(mins) || mins <= 1) {
    return 0;
  }
  const spanMs = Math.max(0, mins * 60 * 1000 - COOLDOWN_JITTER_MARGIN_MS);
  return start + spanMs;
}

/**
 * 计算单次 1 分钟触发内的亚分钟巡检计划（例如 passesPerMinute=2, passIntervalSec=28 → 每 30 秒扫一次）。
 * 主播数超过 maxSubMinuteStreamers 时自动降回单扫，防止挤占 60 秒函数超时预算。
 */
function resolvePassPlan(cfg, streamerCount) {
  const maxStreamers = pickPositiveInt(cfg && cfg.maxSubMinuteStreamers, 15, 100);
  const requested = pickPositiveInt(cfg && cfg.passesPerMinute, 1, 2);
  const rawInterval = Number(cfg && cfg.passIntervalSec);
  const intervalSec =
    Number.isFinite(rawInterval) && rawInterval >= 15 && rawInterval <= 35
      ? Math.floor(rawInterval)
      : 28;
  const count = Number(streamerCount);
  const passes =
    requested > 1 && Number.isFinite(count) && count > 0 && count <= maxStreamers ? requested : 1;
  return { passes, intervalMs: intervalSec * 1000 };
}

module.exports = {
  COOLDOWN_JITTER_MARGIN_MS,
  decideCooldownMinutes,
  computeWaitUntil,
  resolvePassPlan
};
