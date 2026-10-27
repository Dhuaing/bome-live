// 获取用户关注列表云函数
// 关注状态由前端本地存储管理，云函数返回空列表
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

exports.main = async (event, context) => {
  try {
    const wxContext = cloud.getWXContext()
    return {
      code: 0,
      message: 'success',
      data: { followedIds: [], openid: wxContext.OPENID }
    }
  } catch (err) {
    console.error('[getUserFollows] error:', err)
    return { code: -1, message: err.message || '获取关注列表失败', data: { followedIds: [] } }
  }
}
