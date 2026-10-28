// 关注 / 取关主播云函数
//
// 字段契约（与前端 services/streamer.ts 对齐）：
//   入参：{ uniqueId, name?, avatar?, roomUrl?, action: 'follow' | 'unfollow' }
//   返回：{ code: 0, data: { followed: boolean } }
//
// 注意：历史版本收的是 streamerId，与前端实际发送的 uniqueId 对不上，
// 导致微信端每次点关注都返回"参数不完整"。这里同时兼容两者。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const COLLECTION = 'follows'

/** 抖音号允许字母/数字/下划线/点/中划线 */
const VALID_UNIQUE_ID = /^[\w.-]+$/

/** 兼容 HTTP 网关调用（参数在 event.body / queryStringParameters） */
const { parseParams } = require('./_shared/parseParams')
const { sanitizeFollowFields } = require('./_shared/sanitize')

exports.main = async (event) => {
  try {
    const { OPENID } = cloud.getWXContext()
    if (!OPENID) {
      return { code: -1, message: '未获取到用户身份', data: null }
    }

    const params = parseParams(event, ['uniqueId', 'streamerId'])
    // 兼容老字段名 streamerId
    const uniqueId = String(params.uniqueId || params.streamerId || '').trim()
    const action = params.action

    if (!uniqueId || !VALID_UNIQUE_ID.test(uniqueId)) {
      return { code: -1, message: '抖音号不合法', data: null }
    }
    if (action !== 'follow' && action !== 'unfollow') {
      return { code: -1, message: '参数不完整', data: null }
    }

    const coll = db.collection(COLLECTION)
    const where = { _openid: OPENID, uniqueId }

    // 先查是否已存在，避免重复关注产生多条记录
    const existing = await coll.where(where).limit(1).get()
    const found = existing.data && existing.data[0]

    if (action === 'follow') {
      const now = Date.now()
      // 清洗展示字段：限长 + 只接受 http(s) 协议
      const fields = sanitizeFollowFields(params)
      const name = fields.name || (found && found.name) || uniqueId
      const avatar = fields.avatar || (found && found.avatar) || ''
      const roomUrl =
        fields.roomUrl || (found && found.roomUrl) || `https://live.douyin.com/${uniqueId}`

      if (found) {
        // 已存在则更新快照信息（昵称/头像可能变了）
        await coll.doc(found._id).update({ data: { name, avatar, roomUrl, updatedAt: now } })
      } else {
        await coll.add({
          data: {
            uniqueId,
            name,
            avatar,
            roomUrl,
            platform: 'douyin',
            category: '',
            description: '',
            createdAt: now,
            updatedAt: now
          }
        })
      }
      return { code: 0, message: '关注成功', data: { followed: true } }
    }

    // unfollow：不存在也算成功（幂等）
    if (found) {
      await coll.doc(found._id).remove()
    }
    return { code: 0, message: '已取消关注', data: { followed: false } }
  } catch (err) {
    console.error('[toggleFollow] error:', err)
    return { code: -1, message: err.message || '操作失败', data: null }
  }
}
