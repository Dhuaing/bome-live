/**
 * 开播巡检的判定逻辑（纯函数，无副作用）。
 *
 * 共享源维护在本文件（cloudfunctions/_shared/watch-rules.js）：
 * - 云函数 watchLive 经 sync-cloud-shared.js 同步副本
 * - 本机脚本 scripts/watch-live.js 跨目录 require
 * 单一来源，不允许出现第二份手写副本。
 *
 * 从 watch-live.js 的 runRound 里抽出，使「该不该推送」这件事
 * 可以独立推理和测试，不与网络请求、文件读写混在一起。
 */

/** 持续直播时，认定"换了一场"的最小开播时间差，用于过滤 liveStartTime 不稳定造成的误判 */
const SESSION_CHANGE_MIN_MS = 5 * 60 * 1000;

/** 把云端返回的 status 归一到 living / offline */
function normalizeStatus(info) {
  return info && info.status === 'living' ? 'living' : 'offline';
}

/** 取有效的开播时间戳（无效一律归 0） */
function normalizeStartTime(info) {
  const t = info && info.liveStartTime;
  return t > 0 ? t : 0;
}

/**
 * 判断本轮是否需要推送。
 *
 * 三种情况：
 * 1. 首次见到该主播 → 不推（静默记录，避免补推历史开播）
 * 2. offline → living → 推
 * 3. 一直在播但开播时间跳变超过阈值 → 推（中间新开了一场）
 */
function shouldNotify(prev, current, startTime) {
  if (!prev) return false;
  if (prev.status === 'offline' && current === 'living') return true;
  if (prev.status !== 'living' || current !== 'living') return false;
  if (!prev.sessionKey || !startTime) return false;
  return Math.abs(startTime - prev.sessionKey) > SESSION_CHANGE_MIN_MS;
}

/**
 * 由「上次状态 + 本次查询结果」算出新的状态条目与是否推送。
 *
 * @param {object|undefined} prev 上次状态（无则视为首次）
 * @param {object} info 本次查询结果
 * @returns {{ next: object, notify: boolean, current: string }}
 */
function evaluate(prev, info) {
  const current = normalizeStatus(info);
  const startTime = normalizeStartTime(info);
  const notify = shouldNotify(prev, current, startTime);

  const next = {
    status: current,
    sessionKey: current === 'living' ? startTime || (prev && prev.sessionKey) || 0 : 0,
    lastCheckedAt: Date.now()
  };

  return { next, notify, current };
}

/** 组装推送文案（本机 nanobot 备用链路用的文本格式） */
function formatMessage(follow, info, fallbackRoomUrl) {
  const name = info.nickname || follow.name || follow.uniqueId;
  const lines = [`🔴 ${name} 开播了`];
  if (info.roomTitle) lines.push(`直播间：${info.roomTitle}`);
  if (info.viewerCount) lines.push(`在线人数：${info.viewerCount}`);
  lines.push(info.roomUrl || follow.roomUrl || fallbackRoomUrl);
  return lines.join('\n');
}

module.exports = { SESSION_CHANGE_MIN_MS, evaluate, formatMessage, shouldNotify };
