// 关注/取关主播云函数
// 关注状态由前端本地存储管理，云函数仅返回成功
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

exports.main = async (event, context) => {
  try {
    const wxContext = cloud.getWXContext()
    const openid = wxContext.OPENID
    const { streamerId, action } = event

    if (!streamerId || !action) {
      return { code: -1, message: '参数不完整', data: null }
    }

    const followed = action === 'follow'
    return {
      code: 0,
      message: followed ? '关注成功' : '已取消关注',
      data: { followed, openid }
    }
  } catch (err) {
    console.error('[toggleFollow] error:', err)
    return { code: -1, message: err.message || '操作失败', data: null }
  }
}
