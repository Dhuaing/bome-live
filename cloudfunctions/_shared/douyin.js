/**
 * 抖音 SSR 数据的纯解析规则（单一来源，可单测）。
 *
 * 背景：`room.status` 不是「2 就播、其余都不播」——历史上只认 2 为直播中、
 * 4 为未开播。若抖音改版把状态码换成别的值，旧逻辑会把所有房间静默判成
 * offline：查询「成功」、不触发失败告警、用户永远收不到提醒。这比解析
 * 直接抛错更危险，因为没有任何信号。
 *
 * 原则与项目一致：**失败不伪造数据**。只接受已确认的状态码，未知值一律
 * 抛错，交给 watchLive 的失败计数/告警链路暴露出来。
 */

/** 直播中 */
const ROOM_STATUS_LIVING = 2;
/** 未开播 / 已下播 */
const ROOM_STATUS_OFFLINE = 4;

const KNOWN_ROOM_STATUS = new Set([ROOM_STATUS_LIVING, ROOM_STATUS_OFFLINE]);

/**
 * 把 room.status 归一成 'living' | 'offline'。
 * 未知/缺失状态抛错（不静默当离线）。
 *
 * @param {{status?: unknown}|null|undefined} room SSR roomInfo.room
 * @returns {'living'|'offline'}
 */
function classifyRoomStatus(room) {
  const raw = room && room.status;
  const status = Number(raw);
  if (!Number.isFinite(status) || !KNOWN_ROOM_STATUS.has(status)) {
    throw new Error(`未知的直播间状态 status=${String(raw)}（抖音页面结构可能已变更）`);
  }
  return status === ROOM_STATUS_LIVING ? 'living' : 'offline';
}

module.exports = {
  classifyRoomStatus,
  ROOM_STATUS_LIVING,
  ROOM_STATUS_OFFLINE
};
